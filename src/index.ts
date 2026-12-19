import { loadConfig } from './config.js'
import { Logger } from './logger.js'
import { startBridgeRuntime } from './runtime.js'

async function main(): Promise<void> {
  const { config, configPath } = await loadConfig()
  const logger = new Logger({
    debug: config.homebridge.debug,
    secrets: [
      config.homebridge.pin,
      config.oauth.clientSecret,
      config.security.twoFactorAuthPin ?? '',
      ...Object.values(config.homebridge.pins ?? {}),
    ],
  })

  logger.info('Starting pi-homebridge-google', { configPath, host: config.server.host, port: config.server.port })

  const runtime = await startBridgeRuntime(config, logger)

  let shuttingDown = false
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return
    shuttingDown = true
    logger.info(`Received ${signal}; shutting down gracefully`)
    await runtime.stop()
    process.exit(0)
  }

  process.on('SIGINT', () => void shutdown('SIGINT'))
  process.on('SIGTERM', () => void shutdown('SIGTERM'))
}

main().catch((err) => {
  console.error('Fatal startup error:', err instanceof Error ? err.message : String(err))
  process.exit(1)
})
