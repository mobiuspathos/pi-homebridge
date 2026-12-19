import type { Server } from 'node:http'
import { OAuthService } from './auth/oauth.js'
import type { AppConfig } from './config.js'
import { FulfillmentHandler } from './google/fulfillment.js'
import { HomeGraphClient } from './google/homegraph.js'
import { BridgeManager, LiveHapSource, type HapSource, type StateUpdateCallbackPayload } from './hap/bridge.js'
import { createHttpServer } from './http/server.js'
import type { Logger } from './logger.js'

export interface BridgeRuntime {
  server: Server
  oauth: OAuthService
  bridge: BridgeManager
  homegraph: HomeGraphClient
  stop: () => Promise<void>
}

export interface StartRuntimeOptions {
  hapSource?: HapSource
  waitForBridgeInit?: boolean
}

export async function startBridgeRuntime(
  config: AppConfig,
  logger: Logger,
  options: StartRuntimeOptions = {},
): Promise<BridgeRuntime> {
  const oauth = new OAuthService(config, logger)
  await oauth.init()

  const homegraph = new HomeGraphClient(config.homegraph.serviceAccountPath, logger)
  await homegraph.init()

  const hapSource = options.hapSource ?? new LiveHapSource(config, logger)
  const bridge = new BridgeManager(hapSource, config, logger)

  // Debounced HomeGraph state reporting & requestSync
  let pendingStates: Record<string, Record<string, unknown>> = {}
  let pendingNotifications: Record<string, Record<string, unknown>> = {}
  let reportTimer: NodeJS.Timeout | undefined
  let syncTimer: NodeJS.Timeout | undefined

  const scheduleReportState = (update: StateUpdateCallbackPayload): void => {
    if (!homegraph.isEnabled() || !oauth.isLinked()) return
    Object.assign(pendingStates, update.states)
    if (update.notifications) {
      Object.assign(pendingNotifications, update.notifications)
    }
    if (reportTimer) return
    reportTimer = setTimeout(() => {
      const states = pendingStates
      const notifications = pendingNotifications
      pendingStates = {}
      pendingNotifications = {}
      reportTimer = undefined
      void homegraph.reportState(
        config.google.agentUserId,
        states,
        Object.keys(notifications).length > 0 ? notifications : undefined,
      )
    }, config.homegraph.reportStateDebounceMs)
  }

  const scheduleRequestSync = (): void => {
    if (!homegraph.isEnabled() || !oauth.isLinked()) return
    if (syncTimer) {
      clearTimeout(syncTimer)
    }
    syncTimer = setTimeout(() => {
      syncTimer = undefined
      void homegraph.requestSync(config.google.agentUserId)
    }, config.homegraph.requestSyncDebounceMs)
  }

  bridge.setCallbacks({
    onStateUpdate: scheduleReportState,
    onCatalogChanged: scheduleRequestSync,
  })

  const fulfillment = new FulfillmentHandler(config, bridge, oauth, homegraph, logger)
  const server = createHttpServer({ oauth, fulfillment, bridge, homegraph, logger })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(config.server.port, config.server.host, () => {
      server.off('error', reject)
      const addr = server.address()
      const displayPort = typeof addr === 'object' && addr ? addr.port : config.server.port
      logger.info(`HTTP server listening on http://${config.server.host}:${displayPort}`)
      resolve()
    })
  })

  const initPromise = bridge.init().catch((err) => {
    logger.error('Bridge initialization failed', {
      error: err instanceof Error ? err.message : String(err),
    })
  })
  if (options.waitForBridgeInit) {
    await initPromise
  }

  let stopped = false
  const stop = async (): Promise<void> => {
    if (stopped) return
    stopped = true
    if (reportTimer) {
      clearTimeout(reportTimer)
      reportTimer = undefined
    }
    if (syncTimer) {
      clearTimeout(syncTimer)
      syncTimer = undefined
    }
    await bridge.stop()
    await new Promise<void>((resolve) => {
      server.close(() => resolve())
    })
  }

  return { server, oauth, bridge, homegraph, stop }
}
