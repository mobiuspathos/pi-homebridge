import type { OAuthService } from '../auth/oauth.js'
import type { AppConfig } from '../config.js'
import type { BridgeManager } from '../hap/bridge.js'
import type { Logger } from '../logger.js'
import { type GoogleExecution, mapGoogleCommandToHapWrites } from '../mapper/hapToGoogle.js'
import type { HomeGraphLike } from './homegraph.js'

interface SmartHomeRequest {
  requestId: string
  inputs: Array<{
    intent: string
    payload?: Record<string, unknown>
  }>
}

interface ExecuteCommandResult {
  ids: string[]
  status: 'SUCCESS' | 'PENDING' | 'OFFLINE' | 'ERROR'
  states?: Record<string, unknown>
  errorCode?: string
  challengeNeeded?: { type: 'pinNeeded' | 'challengeFailedPinNeeded' }
}

export class FulfillmentHandler {
  constructor(
    private readonly config: AppConfig,
    private readonly bridge: BridgeManager,
    private readonly oauth: OAuthService,
    private readonly homegraph: HomeGraphLike,
    private readonly logger: Logger,
  ) {}

  async handleRequest(body: SmartHomeRequest, agentUserId: string): Promise<Record<string, unknown>> {
    const requestId = body.requestId ?? ''
    const input = body.inputs?.[0]
    if (!input) {
      return { requestId, payload: { errorCode: 'protocolError' } }
    }

    switch (input.intent) {
      case 'action.devices.SYNC': {
        const devices = await this.bridge.getSyncDevices()
        this.logger.info('Handled SYNC intent', { requestId, deviceCount: devices.length })
        return {
          requestId,
          payload: {
            agentUserId,
            devices,
          },
        }
      }

      case 'action.devices.QUERY': {
        const queryDevices = (input.payload?.devices as Array<{ id: string }> | undefined) ?? []
        const entries = await Promise.allSettled(
          queryDevices.map(async (d) => ({
            id: d.id,
            state: await this.bridge.refreshDeviceState(d.id),
          })),
        )
        const devices: Record<string, Record<string, unknown>> = {}
        entries.forEach((result, idx) => {
          const fallbackId = queryDevices[idx]?.id
          if (result.status === 'fulfilled') {
            devices[result.value.id] = result.value.state
          } else if (fallbackId) {
            devices[fallbackId] = { online: false, status: 'OFFLINE' }
          }
        })
        this.logger.debug('Handled QUERY intent', { requestId, count: Object.keys(devices).length })
        return {
          requestId,
          payload: { devices },
        }
      }

      case 'action.devices.EXECUTE': {
        const commands =
          (input.payload?.commands as
            | Array<{
                devices: Array<{ id: string }>
                execution: Array<GoogleExecution & { challenge?: { pin?: string } }>
              }>
            | undefined) ?? []

        const results: ExecuteCommandResult[] = []
        const reportedStates: Record<string, Record<string, unknown>> = {}

        for (const cmd of commands) {
          for (const target of cmd.devices ?? []) {
            const entry = this.bridge.getDevice(target.id)
            if (!entry) {
              results.push({ ids: [target.id], status: 'OFFLINE', errorCode: 'deviceOffline' })
              continue
            }

            let deviceFailed = false
            const mergedState: Record<string, unknown> = { online: true }

            for (const exec of cmd.execution ?? []) {
              const mapped = mapGoogleCommandToHapWrites(
                exec,
                entry.service,
                entry.mapped,
                this.config,
                exec.challenge,
              )

              if (mapped.challengeNeeded) {
                results.push({
                  ids: [target.id],
                  status: 'ERROR',
                  errorCode: 'challengeNeeded',
                  challengeNeeded: mapped.challengeNeeded,
                })
                deviceFailed = true
                break
              }

              if (mapped.errorCode) {
                results.push({
                  ids: [target.id],
                  status: 'ERROR',
                  errorCode: mapped.errorCode,
                })
                deviceFailed = true
                break
              }

              try {
                const ok = await this.bridge.executeWrites(target.id, mapped.writes)
                if (!ok) {
                  results.push({
                    ids: [target.id],
                    status: 'OFFLINE',
                    errorCode: 'deviceOffline',
                  })
                  deviceFailed = true
                  break
                }
                Object.assign(mergedState, mapped.pendingState ?? {})
              } catch (err) {
                this.logger.warn('EXECUTE write failed', {
                  deviceId: target.id,
                  command: exec.command,
                  error: err instanceof Error ? err.message : String(err),
                })
                results.push({
                  ids: [target.id],
                  status: 'OFFLINE',
                  errorCode: 'deviceOffline',
                })
                deviceFailed = true
                break
              }
            }

            if (!deviceFailed) {
              results.push({
                ids: [target.id],
                status: 'SUCCESS',
                states: mergedState,
              })
              reportedStates[target.id] = { ...mergedState, status: 'SUCCESS' }
            }
          }
        }

        if (Object.keys(reportedStates).length > 0 && this.homegraph.isEnabled()) {
          void this.homegraph.reportState(agentUserId, reportedStates)
        }

        this.logger.info('Handled EXECUTE intent', { requestId, resultCount: results.length })
        return {
          requestId,
          payload: { commands: results },
        }
      }

      case 'action.devices.DISCONNECT': {
        await this.oauth.revokeUser(agentUserId)
        this.logger.info('Handled DISCONNECT intent', { requestId, agentUserId })
        return {}
      }

      default:
        this.logger.warn('Unsupported Smart Home intent', { intent: input.intent, requestId })
        return {
          requestId,
          payload: { errorCode: 'notSupported' },
        }
    }
  }
}
