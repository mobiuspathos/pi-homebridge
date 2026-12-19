import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { hashPassword } from '../auth/password.js'
import { parseConfig, type AppConfig } from '../config.js'
import type { HapSource } from '../hap/bridge.js'
import { Logger } from '../logger.js'
import { startBridgeRuntime, type BridgeRuntime } from '../runtime.js'
import type { GooglePluginConfig, HomebridgeAPI, HomebridgeLogging } from './types.js'

const HapPinRegex = /^\d{3}-\d{2}-\d{3}$/
const MacUsernameRegex = /^([A-Fa-f0-9]{2}:){5}[A-Fa-f0-9]{2}$/
const ScryptHashRegex = /^scrypt\$[0-9a-f]+\$[0-9a-f]+$/i

export interface ExtractedPins {
  pin?: string
  pins: Record<string, string>
  ownUsernames: string[]
}

export function extractHomebridgePins(homebridgeConfig: unknown): ExtractedPins {
  const result: ExtractedPins = { pins: {}, ownUsernames: [] }
  if (!homebridgeConfig || typeof homebridgeConfig !== 'object') {
    return result
  }

  const root = homebridgeConfig as {
    bridge?: { pin?: unknown; username?: unknown }
    platforms?: Array<{ _bridge?: { pin?: unknown; username?: unknown } }>
    accessories?: Array<{ _bridge?: { pin?: unknown; username?: unknown } }>
  }

  const seenUsernames = new Set<string>()
  const addUsername = (raw: unknown): string | undefined => {
    if (typeof raw !== 'string') return undefined
    const trimmed = raw.trim().toUpperCase()
    if (!MacUsernameRegex.test(trimmed)) return undefined
    if (!seenUsernames.has(trimmed)) {
      seenUsernames.add(trimmed)
      result.ownUsernames.push(trimmed)
    }
    return trimmed
  }

  if (root.bridge) {
    if (typeof root.bridge.pin === 'string' && HapPinRegex.test(root.bridge.pin.trim())) {
      result.pin = root.bridge.pin.trim()
    }
    addUsername(root.bridge.username)
  }

  const childBlocks = [
    ...(Array.isArray(root.platforms) ? root.platforms : []),
    ...(Array.isArray(root.accessories) ? root.accessories : []),
  ]

  for (const item of childBlocks) {
    const child = item?._bridge
    if (!child || typeof child !== 'object') continue
    const username = addUsername(child.username)
    if (username && typeof child.pin === 'string' && HapPinRegex.test(child.pin.trim())) {
      result.pins[username] = child.pin.trim()
    }
  }

  return result
}

export interface LoadedCredentials {
  clientId: string
  clientSecret: string
  generated: boolean
  credentialsPath?: string
}

export async function loadOrCreateCredentials(
  dataDir: string,
  configuredClientId?: string,
  configuredClientSecret?: string,
): Promise<LoadedCredentials> {
  const trimmedId = configuredClientId?.trim()
  const trimmedSecret = configuredClientSecret?.trim()
  if (trimmedId && trimmedSecret) {
    return { clientId: trimmedId, clientSecret: trimmedSecret, generated: false }
  }

  const credentialsPath = path.join(dataDir, 'credentials.json')
  try {
    const raw = await readFile(credentialsPath, 'utf8')
    const parsed = JSON.parse(raw) as { clientId?: unknown; clientSecret?: unknown }
    if (
      typeof parsed.clientId === 'string' &&
      parsed.clientId.length >= 8 &&
      typeof parsed.clientSecret === 'string' &&
      parsed.clientSecret.length >= 16
    ) {
      return {
        clientId: parsed.clientId,
        clientSecret: parsed.clientSecret,
        generated: false,
        credentialsPath,
      }
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code
    if (code !== 'ENOENT') {
      // Regenerate cleanly if malformed
    }
  }

  const clientId = trimmedId && trimmedId.length >= 8 ? trimmedId : `hb-${randomBytes(12).toString('hex')}`
  const clientSecret =
    trimmedSecret && trimmedSecret.length >= 16 ? trimmedSecret : randomBytes(24).toString('base64url')

  await mkdir(dataDir, { recursive: true, mode: 0o700 })
  const tmpPath = `${credentialsPath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  await writeFile(tmpPath, `${JSON.stringify({ clientId, clientSecret }, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  })
  await rename(tmpPath, credentialsPath)

  return { clientId, clientSecret, generated: true, credentialsPath }
}

function normalizeRoomHints(
  raw: GooglePluginConfig['roomHints'],
): Record<string, string> | undefined {
  if (!raw) return undefined
  const out: Record<string, string> = {}
  if (Array.isArray(raw)) {
    for (const entry of raw) {
      const pattern = entry?.pattern?.trim()
      const room = entry?.room?.trim()
      if (pattern && room) {
        out[pattern] = room
      }
    }
  } else if (typeof raw === 'object') {
    for (const [pattern, room] of Object.entries(raw)) {
      if (pattern.trim() && typeof room === 'string' && room.trim()) {
        out[pattern.trim()] = room.trim()
      }
    }
  }
  return Object.keys(out).length > 0 ? out : undefined
}

export class GoogleSelfHostedPlatform {
  private runtime?: BridgeRuntime
  private started = false
  private stopped = false

  constructor(
    private readonly log: HomebridgeLogging,
    private readonly config: GooglePluginConfig,
    private readonly api: HomebridgeAPI,
    private readonly hapSourceFactory?: (cfg: AppConfig, logger: Logger) => HapSource,
  ) {
    if (!config || !config.projectId?.trim() || !config.oauthPassword?.trim()) {
      this.log.warn(
        'Google Smart Home (Self-Hosted) is not configured yet. Open Plugin Settings in Homebridge UI and set "projectId" and "oauthPassword" to start.',
      )
      return
    }

    this.api.on('didFinishLaunching', () => {
      void this.start()
    })
    this.api.on('shutdown', () => {
      void this.stop()
    })
  }

  // DynamicPlatformPlugin contract placeholder
  configureAccessory(_accessory: unknown): void {}

  async start(): Promise<void> {
    if (this.started || this.stopped) return
    this.started = true

    try {
      const storagePath = this.api.user.storagePath()
      const hbConfigPath = this.api.user.configPath()
      const dataDir = path.join(storagePath, 'google-selfhosted')
      await mkdir(dataDir, { recursive: true, mode: 0o700 })

      let extracted: ExtractedPins = { pins: {}, ownUsernames: [] }
      try {
        const hbRaw = JSON.parse(await readFile(hbConfigPath, 'utf8')) as unknown
        extracted = extractHomebridgePins(hbRaw)
      } catch (err) {
        this.log.warn(
          `Could not read Homebridge config at ${hbConfigPath}: ${err instanceof Error ? err.message : String(err)}`,
        )
      }

      const pin = this.config.pin?.trim() || extracted.pin
      if (!pin || !HapPinRegex.test(pin)) {
        this.log.error(
          'Could not determine Homebridge 8-digit PIN from config.json. Set "pin" (XXX-XX-XXX) in plugin settings or ensure bridge.pin exists in Homebridge config.json.',
        )
        return
      }

      const creds = await loadOrCreateCredentials(
        dataDir,
        this.config.oauthClientId,
        this.config.oauthClientSecret,
      )

      const rawPassword = this.config.oauthPassword!.trim()
      const passwordHash = ScryptHashRegex.test(rawPassword) ? rawPassword : hashPassword(rawPassword)

      let serviceAccountPath: string | undefined
      if (this.config.serviceAccountPath?.trim()) {
        const configured = this.config.serviceAccountPath.trim()
        serviceAccountPath = path.isAbsolute(configured)
          ? configured
          : path.resolve(storagePath, configured)
      } else {
        const autoPath = path.join(dataDir, 'service-account.json')
        if (existsSync(autoPath)) {
          serviceAccountPath = autoPath
        }
      }

      const appConfig = parseConfig({
        server: {
          host: this.config.host?.trim() || '127.0.0.1',
          port: this.config.port ?? 3842,
          dataDir,
        },
        homebridge: {
          pin,
          ...(Object.keys(extracted.pins).length > 0 ? { pins: extracted.pins } : {}),
          ...(extracted.ownUsernames.length > 0 ? { ownUsernames: extracted.ownUsernames } : {}),
          discoveryWaitSeconds: this.config.discoveryWaitSeconds ?? 30,
          discoveryTimeoutSeconds: this.config.discoveryTimeoutSeconds ?? 30,
          syncWaitTimeoutMs: this.config.syncWaitTimeoutMs ?? 10000,
          debug: Boolean(this.config.debug),
        },
        google: {
          projectId: this.config.projectId!.trim(),
          agentUserId: this.config.agentUserId?.trim() || 'homebridge-owner',
        },
        oauth: {
          clientId: creds.clientId,
          clientSecret: creds.clientSecret,
          username: this.config.oauthUsername?.trim() || 'admin',
          passwordHash,
          accessTokenTtlSeconds: 3600,
        },
        homegraph: {
          ...(serviceAccountPath ? { serviceAccountPath } : {}),
          reportStateDebounceMs: 500,
          requestSyncDebounceMs: 5000,
        },
        security: {
          ...(this.config.twoFactorAuthPin?.trim()
            ? { twoFactorAuthPin: this.config.twoFactorAuthPin.trim() }
            : {}),
          allowUnprotectedSecurityDevices: Boolean(this.config.allowUnprotectedSecurityDevices),
        },
        filters: {
          ...(this.config.instanceAllowList && this.config.instanceAllowList.length > 0
            ? { instanceAllowList: this.config.instanceAllowList }
            : {}),
          ...(this.config.instanceDenyList && this.config.instanceDenyList.length > 0
            ? { instanceDenyList: this.config.instanceDenyList }
            : {}),
          ...(this.config.accessoryFilter && this.config.accessoryFilter.length > 0
            ? { accessoryFilter: this.config.accessoryFilter }
            : {}),
          accessoryFilterInverse: Boolean(this.config.accessoryFilterInverse),
        },
        options: {
          forceFahrenheit: Boolean(this.config.forceFahrenheit),
          showHeaterCoolerAsACUnit: this.config.showHeaterCoolerAsACUnit ?? true,
          ...(normalizeRoomHints(this.config.roomHints)
            ? { roomHints: normalizeRoomHints(this.config.roomHints) }
            : {}),
        },
      })

      const logger = new Logger({
        debug: appConfig.homebridge.debug,
        secrets: [
          appConfig.homebridge.pin,
          appConfig.oauth.clientSecret,
          rawPassword,
          appConfig.security.twoFactorAuthPin ?? '',
          ...Object.values(appConfig.homebridge.pins ?? {}),
        ],
        sink: {
          debug: (msg) => this.log.debug(msg),
          info: (msg) => this.log.info(msg),
          warn: (msg) => this.log.warn(msg),
          error: (msg) => this.log.error(msg),
        },
      })

      const customHap = this.hapSourceFactory ? this.hapSourceFactory(appConfig, logger) : undefined
      this.runtime = await startBridgeRuntime(appConfig, logger, {
        hapSource: customHap,
      })

      if (this.stopped) {
        await this.runtime.stop()
        this.runtime = undefined
        return
      }

      const addr = this.runtime.server.address()
      const displayPort = typeof addr === 'object' && addr ? addr.port : appConfig.server.port
      this.log.info(
        `Endpoints ready on http://${appConfig.server.host}:${displayPort} (/oauth/authorize, /oauth/token, /smarthome, /healthz)`,
      )
      this.log.info(`Plugin data directory: ${dataDir}`)
      if (creds.generated && creds.credentialsPath) {
        this.log.info(
          `Generated OAuth credentials saved to ${creds.credentialsPath} — copy into Google Home Developer Console:`,
        )
        this.log.info(`  Client ID:     ${creds.clientId}`)
        this.log.info(`  Client Secret: ${creds.clientSecret}`)
      } else if (creds.credentialsPath) {
        this.log.info(`Using saved OAuth credentials from ${creds.credentialsPath}`)
      }
      if (!serviceAccountPath) {
        this.log.info(
          `HomeGraph optional: drop your service account JSON at ${path.join(dataDir, 'service-account.json')} for Report State & Request Sync.`,
        )
      }
    } catch (err) {
      this.log.error(
        `Failed to start Google Smart Home (Self-Hosted): ${err instanceof Error ? err.message : String(err)}`,
      )
    }
  }

  async stop(): Promise<void> {
    if (this.stopped) return
    this.stopped = true
    if (this.runtime) {
      await this.runtime.stop()
      this.runtime = undefined
    }
  }
}
