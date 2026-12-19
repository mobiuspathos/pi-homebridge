import { mkdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { z } from 'zod'

const HapPinRegex = /^\d{3}-\d{2}-\d{3}$/
const MacUsernameRegex = /^([A-Fa-f0-9]{2}:){5}[A-Fa-f0-9]{2}$/

function isValidRegex(pattern: string): boolean {
  try {
    // eslint-disable-next-line no-new
    new RegExp(pattern, 'i')
    return true
  } catch {
    return false
  }
}

export const ConfigSchema = z.object({
  server: z
    .object({
      host: z.string().min(1).default('127.0.0.1'),
      port: z.number().int().min(1).max(65535).default(3842),
      dataDir: z.string().min(1).default('./data'),
    })
    .default({}),
  homebridge: z.object({
    pin: z.string().regex(HapPinRegex, 'PIN must match XXX-XX-XXX format'),
    pins: z
      .record(
        z.string().regex(MacUsernameRegex, 'Bridge username must be MAC format XX:XX:XX:XX:XX:XX'),
        z.string().regex(HapPinRegex, 'Bridge PIN must match XXX-XX-XXX format'),
      )
      .optional(),
    ownUsernames: z
      .array(z.string().regex(MacUsernameRegex, 'Username must be MAC format XX:XX:XX:XX:XX:XX'))
      .optional(),
    discoveryWaitSeconds: z.number().int().min(0).max(300).default(60),
    discoveryTimeoutSeconds: z.number().int().min(5).max(300).default(30),
    syncWaitTimeoutMs: z.number().int().min(500).max(60000).default(10000),
    debug: z.boolean().default(false),
  }),
  google: z.object({
    projectId: z.string().min(1, 'google.projectId is required'),
    agentUserId: z.string().min(1).default('homebridge-owner'),
  }),
  oauth: z.object({
    clientId: z.string().min(8, 'oauth.clientId must be at least 8 characters'),
    clientSecret: z.string().min(16, 'oauth.clientSecret must be at least 16 characters'),
    username: z.string().min(1, 'oauth.username is required'),
    passwordHash: z
      .string()
      .regex(/^scrypt\$[0-9a-f]+\$[0-9a-f]+$/i, 'oauth.passwordHash must be in scrypt$<salt>$<hash> format'),
    accessTokenTtlSeconds: z.number().int().min(60).max(86400).default(3600),
    extraRedirectUris: z.array(z.string().url()).optional(),
  }),
  homegraph: z
    .object({
      serviceAccountPath: z.string().min(1).optional(),
      reportStateDebounceMs: z.number().int().min(0).max(30000).default(500),
      requestSyncDebounceMs: z.number().int().min(0).max(60000).default(5000),
    })
    .default({}),
  security: z
    .object({
      twoFactorAuthPin: z
        .string()
        .regex(/^[0-9]{4,10}$/, 'security.twoFactorAuthPin must be 4-10 digits')
        .optional(),
      allowUnprotectedSecurityDevices: z.boolean().default(false),
    })
    .default({}),
  filters: z
    .object({
      instanceAllowList: z.array(z.string().regex(MacUsernameRegex)).optional(),
      instanceDenyList: z.array(z.string().regex(MacUsernameRegex)).optional(),
      accessoryFilter: z
        .array(
          z.string().min(1).refine(isValidRegex, {
            message: 'Each accessoryFilter entry must be a valid regular expression',
          }),
        )
        .optional(),
      accessoryFilterInverse: z.boolean().default(false),
    })
    .default({}),
  options: z
    .object({
      forceFahrenheit: z.boolean().default(false),
      showHeaterCoolerAsACUnit: z.boolean().default(true),
      roomHints: z
        .record(
          z.string().min(1).refine(isValidRegex, {
            message: 'Each roomHints key must be a valid regular expression',
          }),
          z.string().min(1),
        )
        .optional(),
    })
    .default({}),
})

export type AppConfig = z.infer<typeof ConfigSchema>

export function resolveConfigPath(explicitPath?: string): string {
  return path.resolve(explicitPath || process.env.CONFIG_PATH || './config.json')
}

export function resolvePathRelativeToConfig(configPath: string, targetPath: string): string {
  if (path.isAbsolute(targetPath)) {
    return targetPath
  }
  return path.resolve(path.dirname(configPath), targetPath)
}

export function parseConfig(raw: unknown): AppConfig {
  return ConfigSchema.parse(raw)
}

export async function loadConfig(explicitPath?: string): Promise<{ config: AppConfig; configPath: string }> {
  const configPath = resolveConfigPath(explicitPath)
  const rawText = await readFile(configPath, 'utf8')
  let parsedJson: unknown
  try {
    parsedJson = JSON.parse(rawText)
  } catch (err) {
    throw new Error(`Invalid JSON in ${configPath}: ${err instanceof Error ? err.message : String(err)}`)
  }
  const config = parseConfig(parsedJson)

  // Resolve relative runtime paths against config directory for predictable systemd execution
  const resolvedDataDir = resolvePathRelativeToConfig(configPath, config.server.dataDir)
  config.server.dataDir = resolvedDataDir
  if (config.homegraph.serviceAccountPath) {
    config.homegraph.serviceAccountPath = resolvePathRelativeToConfig(
      configPath,
      config.homegraph.serviceAccountPath,
    )
  }

  await mkdir(resolvedDataDir, { recursive: true, mode: 0o700 })
  return { config, configPath }
}
