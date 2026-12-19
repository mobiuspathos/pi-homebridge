export const PLATFORM_NAME = 'GoogleSmartHomeSelfHosted'
export const PLUGIN_NAME = 'homebridge-google-selfhosted'

export interface HomebridgeLogging {
  info: (message: string, ...parameters: unknown[]) => void
  warn: (message: string, ...parameters: unknown[]) => void
  error: (message: string, ...parameters: unknown[]) => void
  debug: (message: string, ...parameters: unknown[]) => void
}

export interface HomebridgeUser {
  storagePath: () => string
  configPath: () => string
}

export interface HomebridgePlatformConfig {
  platform: string
  name?: string
  [key: string]: unknown
}

export interface HomebridgeAPI {
  user: HomebridgeUser
  registerPlatform: (platformName: string, constructor: new (
    log: HomebridgeLogging,
    config: GooglePluginConfig,
    api: HomebridgeAPI,
  ) => unknown) => void
  on: ((event: 'didFinishLaunching', listener: () => void) => unknown)
    & ((event: 'shutdown', listener: () => void) => unknown)
}

export interface RoomHintEntry {
  pattern?: string
  room?: string
}

export interface GooglePluginConfig extends HomebridgePlatformConfig {
  projectId?: string
  oauthUsername?: string
  oauthPassword?: string
  oauthClientId?: string
  oauthClientSecret?: string
  host?: string
  port?: number
  agentUserId?: string
  serviceAccountPath?: string
  pin?: string
  twoFactorAuthPin?: string
  allowUnprotectedSecurityDevices?: boolean
  discoveryWaitSeconds?: number
  discoveryTimeoutSeconds?: number
  syncWaitTimeoutMs?: number
  instanceAllowList?: string[]
  instanceDenyList?: string[]
  accessoryFilter?: string[]
  accessoryFilterInverse?: boolean
  roomHints?: RoomHintEntry[] | Record<string, string>
  forceFahrenheit?: boolean
  showHeaterCoolerAsACUnit?: boolean
  debug?: boolean
}
