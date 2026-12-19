import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import readline from 'node:readline/promises'
import { stdin, stdout } from 'node:process'
import { hashPassword } from './auth/password.js'
import { ConfigSchema, loadConfig, resolveConfigPath } from './config.js'
import { HomeGraphClient } from './google/homegraph.js'
import { LiveHapSource } from './hap/bridge.js'
import { Logger } from './logger.js'
import { mapServiceToGoogleDevice, shouldExposeService } from './mapper/hapToGoogle.js'

function parseArgs(argv: string[]): { command: string; flags: Map<string, string | boolean> } {
  const [command = 'help', ...rest] = argv
  const flags = new Map<string, string | boolean>()
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i]
    if (!arg.startsWith('--')) continue
    const eqIdx = arg.indexOf('=')
    if (eqIdx > 0) {
      flags.set(arg.slice(2, eqIdx), arg.slice(eqIdx + 1))
    } else {
      const next = rest[i + 1]
      if (next && !next.startsWith('--')) {
        flags.set(arg.slice(2), next)
        i += 1
      } else {
        flags.set(arg.slice(2), true)
      }
    }
  }
  return { command, flags }
}

function getStringFlag(flags: Map<string, string | boolean>, name: string): string | undefined {
  const val = flags.get(name)
  return typeof val === 'string' ? val : undefined
}

async function detectHomebridgePin(): Promise<string | undefined> {
  const candidate = '/var/lib/homebridge/config.json'
  if (!existsSync(candidate)) {
    return undefined
  }
  try {
    const raw = JSON.parse(await readFile(candidate, 'utf8')) as { bridge?: { pin?: string } }
    const pin = raw.bridge?.pin
    if (typeof pin === 'string' && /^\d{3}-\d{2}-\d{3}$/.test(pin)) {
      return pin
    }
  } catch {
    return undefined
  }
  return undefined
}

async function promptLine(rl: readline.Interface, label: string, defaultValue?: string): Promise<string> {
  const suffix = defaultValue ? ` [${defaultValue}]` : ''
  const answer = (await rl.question(`${label}${suffix}: `)).trim()
  return answer || defaultValue || ''
}

async function cmdHashPassword(flags: Map<string, string | boolean>): Promise<void> {
  let password = getStringFlag(flags, 'password')
  if (!password) {
    const rl = readline.createInterface({ input: stdin, output: stdout })
    try {
      password = (await rl.question('Password to hash: ')).trim()
    } finally {
      rl.close()
    }
  }
  if (!password) {
    console.error('Error: password must not be empty')
    process.exit(1)
  }
  console.log(hashPassword(password))
}

async function cmdInitConfig(flags: Map<string, string | boolean>): Promise<void> {
  const configPath = resolveConfigPath(getStringFlag(flags, 'config'))
  const force = flags.get('force') === true
  const nonInteractive = flags.get('non-interactive') === true

  if (existsSync(configPath) && !force) {
    console.error(`Refusing to overwrite existing ${configPath}. Pass --force to replace it.`)
    process.exit(1)
  }

  const detectedPin = await detectHomebridgePin()
  let projectId = getStringFlag(flags, 'project-id')
  let pin = getStringFlag(flags, 'pin') ?? detectedPin
  let username = getStringFlag(flags, 'username') ?? 'admin'
  let password = getStringFlag(flags, 'password')
  let twoFactorPin = getStringFlag(flags, 'two-factor-pin')

  if (!nonInteractive) {
    const rl = readline.createInterface({ input: stdin, output: stdout })
    try {
      projectId = await promptLine(rl, 'Google Home Developer Console Project ID', projectId)
      pin = await promptLine(rl, 'Homebridge 8-digit PIN (XXX-XX-XXX)', pin)
      username = await promptLine(rl, 'OAuth linking username', username)
      if (!password) {
        password = await promptLine(rl, 'OAuth linking password (min 8 chars)')
      }
      if (twoFactorPin === undefined) {
        twoFactorPin = await promptLine(rl, 'Optional 2FA PIN for locks/garage (blank to skip)', '')
      }
    } finally {
      rl.close()
    }
  }

  if (!projectId) {
    console.error('Error: --project-id is required')
    process.exit(1)
  }
  if (!pin || !/^\d{3}-\d{2}-\d{3}$/.test(pin)) {
    console.error('Error: --pin must match XXX-XX-XXX')
    process.exit(1)
  }
  if (!password || password.length < 8) {
    console.error('Error: --password is required and must be at least 8 characters')
    process.exit(1)
  }

  const clientId = `hb-${randomBytes(12).toString('hex')}`
  const clientSecret = randomBytes(24).toString('base64url')
  const configObj = ConfigSchema.parse({
    server: { host: '127.0.0.1', port: 3842, dataDir: './data' },
    homebridge: {
      pin,
      discoveryWaitSeconds: 60,
      discoveryTimeoutSeconds: 30,
      syncWaitTimeoutMs: 10000,
      debug: false,
    },
    google: {
      projectId,
      agentUserId: 'homebridge-owner',
    },
    oauth: {
      clientId,
      clientSecret,
      username,
      passwordHash: hashPassword(password),
      accessTokenTtlSeconds: 3600,
    },
    homegraph: {
      serviceAccountPath: './service-account.json',
      reportStateDebounceMs: 500,
      requestSyncDebounceMs: 5000,
    },
    security: {
      ...(twoFactorPin ? { twoFactorAuthPin: twoFactorPin } : {}),
      allowUnprotectedSecurityDevices: false,
    },
    filters: {
      accessoryFilter: ['^Debug ', '^Dummy '],
      accessoryFilterInverse: false,
    },
    options: {
      forceFahrenheit: false,
      showHeaterCoolerAsACUnit: true,
    },
  })

  await writeFile(configPath, `${JSON.stringify(configObj, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
  console.log(`Wrote ${configPath} (mode 0600)`)
  console.log('\nCopy these values into Google Home Developer Console:')
  console.log(`  Project ID:    ${configObj.google.projectId}`)
  console.log(`  Client ID:     ${configObj.oauth.clientId}`)
  console.log(`  Client Secret: ${configObj.oauth.clientSecret}`)
}

function checkBinary(name: string): string | null {
  try {
    return execFileSync('which', [name], { encoding: 'utf8' }).trim() || null
  } catch {
    return null
  }
}

function statusLine(level: 'PASS' | 'WARN' | 'FAIL', label: string, detail: string): void {
  console.log(`[${level}] ${label}: ${detail}`)
}

async function cmdDoctor(flags: Map<string, string | boolean>): Promise<void> {
  let failures = 0

  // 1. Node version
  const [major, minor] = process.versions.node.split('.').map(Number)
  if (major > 22 || (major === 22 && minor >= 12)) {
    statusLine('PASS', 'Node.js', `v${process.versions.node}`)
  } else {
    statusLine('FAIL', 'Node.js', `v${process.versions.node} (requires >= 22.12.0)`)
    failures += 1
  }

  // 2. Config load
  let loaded: Awaited<ReturnType<typeof loadConfig>>
  try {
    loaded = await loadConfig(getStringFlag(flags, 'config'))
    statusLine('PASS', 'config.json', loaded.configPath)
  } catch (err) {
    statusLine('FAIL', 'config.json', err instanceof Error ? err.message : String(err))
    process.exit(1)
  }
  const { config } = loaded

  // 3. Homebridge -I insecure mode check (Linux / Pi default path)
  const hbDefaults = '/etc/default/homebridge'
  if (existsSync(hbDefaults)) {
    const content = await readFile(hbDefaults, 'utf8')
    if (content.includes('-I')) {
      statusLine('PASS', 'Homebridge -I mode', `Found -I flag in ${hbDefaults}`)
    } else {
      statusLine('WARN', 'Homebridge -I mode', `-I not found in ${hbDefaults}; verify Insecure Mode is enabled in Homebridge UI`)
    }
  } else {
    statusLine('WARN', 'Homebridge -I mode', `${hbDefaults} not found (skip if non-standard install or running remotely)`)
  }

  // 4. HomeGraph service account
  if (config.homegraph.serviceAccountPath) {
    if (existsSync(config.homegraph.serviceAccountPath)) {
      try {
        const sa = JSON.parse(await readFile(config.homegraph.serviceAccountPath, 'utf8')) as {
          client_email?: string
          private_key?: string
        }
        if (sa.client_email && sa.private_key) {
          statusLine('PASS', 'HomeGraph key', `Valid JSON (${sa.client_email})`)
        } else {
          statusLine('FAIL', 'HomeGraph key', 'Missing client_email or private_key')
          failures += 1
        }
      } catch (err) {
        statusLine('FAIL', 'HomeGraph key', err instanceof Error ? err.message : String(err))
        failures += 1
      }
    } else {
      statusLine('WARN', 'HomeGraph key', `File not found at ${config.homegraph.serviceAccountPath} (Report State/Request Sync disabled)`)
    }
  } else {
    statusLine('WARN', 'HomeGraph key', 'Not configured (Report State/Request Sync disabled)')
  }

  // 5. Token store / linked status
  const tokenPath = path.join(config.server.dataDir, 'tokens.json')
  if (existsSync(tokenPath)) {
    try {
      const store = JSON.parse(await readFile(tokenPath, 'utf8')) as { linked?: boolean; refreshTokens?: unknown[] }
      const linked = Boolean(store.linked) && Array.isArray(store.refreshTokens) && store.refreshTokens.length > 0
      statusLine(linked ? 'PASS' : 'WARN', 'OAuth link', linked ? 'Google account is linked' : 'Token store exists but not currently linked')
    } catch {
      statusLine('WARN', 'OAuth link', 'Could not parse tokens.json')
    }
  } else {
    statusLine('WARN', 'OAuth link', 'Not yet linked (expected before first Google Home account link)')
  }

  // 6. Local /healthz check
  const healthUrl = `http://${config.server.host}:${config.server.port}/healthz`
  try {
    const res = await fetch(healthUrl, { signal: AbortSignal.timeout(2000) })
    if (res.ok) {
      const body = await res.text()
      statusLine('PASS', 'Daemon health', `${healthUrl} -> ${body}`)
    } else {
      statusLine('WARN', 'Daemon health', `${healthUrl} returned HTTP ${res.status}`)
    }
  } catch {
    statusLine('WARN', 'Daemon health', `${healthUrl} not reachable (start service with systemctl or npm start)`)
  }

  // 7. HTTPS tunnel binaries
  const tailscale = checkBinary('tailscale')
  const cloudflared = checkBinary('cloudflared')
  if (tailscale) {
    statusLine('PASS', 'Tailscale CLI', tailscale)
  } else if (cloudflared) {
    statusLine('PASS', 'cloudflared CLI', cloudflared)
  } else {
    statusLine('WARN', 'HTTPS tunnel', 'Neither tailscale nor cloudflared found on PATH')
  }

  // 8. Quick HAP discovery
  if (flags.get('skip-hap') !== true) {
    const logger = new Logger({ debug: false, secrets: [config.homebridge.pin] })
    const hap = new LiveHapSource({ ...config, homebridge: { ...config.homebridge, discoveryTimeoutSeconds: 8 } }, logger)
    try {
      await hap.start()
      const services = await hap.getServices()
      const exposed = services.filter((s) => mapServiceToGoogleDevice(s, config) !== null)
      if (services.length > 0) {
        statusLine('PASS', 'HAP discovery', `Found ${services.length} services (${exposed.length} exposed to Google)`)
      } else {
        statusLine('WARN', 'HAP discovery', '0 Homebridge services discovered (check Homebridge -I mode, PIN, and LAN mDNS)')
      }
    } catch (err) {
      statusLine('WARN', 'HAP discovery', err instanceof Error ? err.message : String(err))
    } finally {
      await hap.stop()
    }
  }

  if (failures > 0) {
    process.exit(1)
  }
}

async function cmdListDevices(flags: Map<string, string | boolean>): Promise<void> {
  const { config } = await loadConfig(getStringFlag(flags, 'config'))
  const logger = new Logger({ debug: config.homebridge.debug, secrets: [config.homebridge.pin] })
  const timeoutSec = Number(getStringFlag(flags, 'timeout') ?? 10)
  const hap = new LiveHapSource(
    { ...config, homebridge: { ...config.homebridge, discoveryTimeoutSeconds: Math.max(5, timeoutSec) } },
    logger,
  )
  try {
    await hap.start()
    const services = await hap.getServices()
    if (services.length === 0) {
      console.log('No Homebridge HAP services discovered.')
      return
    }
    const rows = services.map((s) => {
      const exposure = shouldExposeService(s, config)
      const mapped = mapServiceToGoogleDevice(s, config)
      return {
        name: s.serviceName,
        hapType: s.type,
        id: mapped?.id ?? '-',
        googleType: mapped?.sync.type.replace('action.devices.types.', '') ?? 'UNSUPPORTED',
        roomHint: mapped?.sync.roomHint ?? '-',
        status: exposure.expose ? (mapped ? 'EXPOSED' : 'UNSUPPORTED') : `FILTERED (${exposure.reason})`,
      }
    })
    console.table(rows)
  } finally {
    await hap.stop()
  }
}

async function cmdRequestSync(flags: Map<string, string | boolean>): Promise<void> {
  const { config } = await loadConfig(getStringFlag(flags, 'config'))
  const logger = new Logger({ debug: true })
  const hg = new HomeGraphClient(config.homegraph.serviceAccountPath, logger)
  await hg.init()
  if (!hg.isEnabled()) {
    console.error('Error: HomeGraph service account is not configured or missing.')
    process.exit(1)
  }
  const ok = await hg.requestSync(config.google.agentUserId)
  if (!ok) {
    process.exit(1)
  }
}

async function main(): Promise<void> {
  const { command, flags } = parseArgs(process.argv.slice(2))
  switch (command) {
    case 'init-config':
      await cmdInitConfig(flags)
      break
    case 'hash-password':
      await cmdHashPassword(flags)
      break
    case 'doctor':
      await cmdDoctor(flags)
      break
    case 'list-devices':
      await cmdListDevices(flags)
      break
    case 'request-sync':
      await cmdRequestSync(flags)
      break
    default:
      console.log(`Usage: node dist/cli.js <command> [options]

Commands:
  init-config     Generate config.json (mode 0600) with random OAuth credentials
  hash-password   Generate an scrypt password hash for config.json
  doctor          Verify Node, config, Homebridge -I mode, HomeGraph, tunnel, and HAP
  list-devices    Discover Homebridge HAP services and display Google mapping
  request-sync    Trigger an immediate HomeGraph requestSync`)
      break
  }
}

main().catch((err) => {
  console.error('CLI error:', err instanceof Error ? err.message : String(err))
  process.exit(1)
})
