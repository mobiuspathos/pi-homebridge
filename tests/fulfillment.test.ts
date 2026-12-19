import { mkdtemp, rm } from 'node:fs/promises'
import type { Server } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import type { ServiceType } from '@homebridge/hap-client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { OAuthService } from '../src/auth/oauth.js'
import { hashPassword } from '../src/auth/password.js'
import { ConfigSchema, type AppConfig } from '../src/config.js'
import { FulfillmentHandler } from '../src/google/fulfillment.js'
import type { HomeGraphLike } from '../src/google/homegraph.js'
import { BridgeManager, type HapSource } from '../src/hap/bridge.js'
import { createHttpServer } from '../src/http/server.js'
import { Logger } from '../src/logger.js'
import type { HapWrite } from '../src/mapper/hapToGoogle.js'

class MockHapSource implements HapSource {
  services: ServiceType[] = []
  offlineIds = new Set<string>()
  writes: Array<{ name: string; writes: HapWrite[] }> = []

  async start(): Promise<void> {}
  async getServices(): Promise<ServiceType[]> {
    return this.services
  }
  async refreshService(service: ServiceType): Promise<ServiceType | undefined> {
    if (this.offlineIds.has(service.serviceName)) return undefined
    return service
  }
  async writeCharacteristics(service: ServiceType, writes: HapWrite[]): Promise<ServiceType | undefined> {
    if (this.offlineIds.has(service.serviceName)) return undefined
    this.writes.push({ name: service.serviceName, writes })
    for (const w of writes) {
      service.values[w.type] = w.value
    }
    return service
  }
  onServiceUpdate(): void {}
  onTopologyChange(): void {}
  async stop(): Promise<void> {}
}

function makeLight(): ServiceType {
  return {
    aid: 2,
    iid: 10,
    uuid: 'svc-Lightbulb',
    type: 'Lightbulb',
    humanType: 'Lightbulb',
    serviceName: 'Office Lamp',
    serviceCharacteristics: [
      { aid: 2, iid: 11, uuid: 'u1', type: 'On', serviceType: 'Lightbulb', serviceName: 'Office Lamp', description: 'On', value: false, format: 'bool', perms: ['pr', 'pw', 'ev'], canRead: true, canWrite: true, ev: true },
      { aid: 2, iid: 12, uuid: 'u2', type: 'Brightness', serviceType: 'Lightbulb', serviceName: 'Office Lamp', description: 'Brightness', value: 50, format: 'int', perms: ['pr', 'pw', 'ev'], canRead: true, canWrite: true, ev: true },
    ],
    accessoryInformation: { Manufacturer: 'Acme', Model: 'L1', 'Serial Number': 'LAMP-01' },
    values: { On: false, Brightness: 50 },
    instance: { name: 'homebridge', displayName: 'HB', ipAddress: '127.0.0.1', port: 51826, username: 'CC:22:3D:E3:CE:30', connectionFailedCount: 0, services: [], configurationNumber: '1' },
  }
}

function makeLock(): ServiceType {
  return {
    aid: 3,
    iid: 10,
    uuid: 'svc-LockMechanism',
    type: 'LockMechanism',
    humanType: 'LockMechanism',
    serviceName: 'Front Door Lock',
    serviceCharacteristics: [
      { aid: 3, iid: 11, uuid: 'u1', type: 'LockCurrentState', serviceType: 'LockMechanism', serviceName: 'Front Door Lock', description: 'LockCurrentState', value: 1, format: 'uint8', perms: ['pr', 'ev'], canRead: true, canWrite: false, ev: true },
      { aid: 3, iid: 12, uuid: 'u2', type: 'LockTargetState', serviceType: 'LockMechanism', serviceName: 'Front Door Lock', description: 'LockTargetState', value: 1, format: 'uint8', perms: ['pr', 'pw', 'ev'], canRead: true, canWrite: true, ev: true },
    ],
    accessoryInformation: { Manufacturer: 'Acme', Model: 'K1', 'Serial Number': 'LOCK-01' },
    values: { LockCurrentState: 1, LockTargetState: 1 },
    instance: { name: 'homebridge', displayName: 'HB', ipAddress: '127.0.0.1', port: 51826, username: 'CC:22:3D:E3:CE:30', connectionFailedCount: 0, services: [], configurationNumber: '1' },
  }
}

describe('End-to-end Smart Home HTTP fulfillment', () => {
  let tmpDir: string
  let config: AppConfig
  let server: Server
  let baseUrl: string
  let hap: MockHapSource
  let reportStateSpy: ReturnType<typeof vi.fn>
  const password = 'integration-test-pass'

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'hb-fulfill-test-'))
    config = ConfigSchema.parse({
      server: { dataDir: tmpDir },
      homebridge: { pin: '031-45-154', discoveryWaitSeconds: 0, discoveryTimeoutSeconds: 5, syncWaitTimeoutMs: 2000 },
      google: { projectId: 'test-proj', agentUserId: 'user-1' },
      oauth: {
        clientId: 'hb-client-1234',
        clientSecret: 'hb-client-secret-1234567890',
        username: 'admin',
        passwordHash: hashPassword(password),
      },
      security: { twoFactorAuthPin: '9911' },
    })

    hap = new MockHapSource()
    hap.services = [makeLight(), makeLock()]

    reportStateSpy = vi.fn().mockResolvedValue(true)
    const homegraph: HomeGraphLike = {
      isEnabled: () => true,
      reportState: reportStateSpy,
      requestSync: vi.fn().mockResolvedValue(true),
    }

    const logger = new Logger()
    const oauth = new OAuthService(config, logger)
    await oauth.init()
    const bridge = new BridgeManager(hap, config, logger)
    await bridge.init()
    const fulfillment = new FulfillmentHandler(config, bridge, oauth, homegraph, logger)
    server = createHttpServer({ oauth, fulfillment, bridge, homegraph, logger })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const addr = server.address() as { port: number }
    baseUrl = `http://127.0.0.1:${addr.port}`
  })

  afterEach(async () => {
    server.close()
    await rm(tmpDir, { recursive: true, force: true })
  })

  async function obtainAccessToken(): Promise<string> {
    const redirectUri = 'https://oauth-redirect.googleusercontent.com/r/test-proj'
    const getRes = await fetch(
      `${baseUrl}/oauth/authorize?client_id=${config.oauth.clientId}&redirect_uri=${encodeURIComponent(redirectUri)}&response_type=code&state=s1`,
    )
    const html = await getRes.text()
    const csrf = html.match(/name="csrf" value="([^"]*)"/)![1]
    const cookie = (getRes.headers.get('set-cookie') ?? '').split(';')[0]
    const loginRes = await fetch(`${baseUrl}/oauth/authorize`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: cookie },
      body: new URLSearchParams({
        client_id: config.oauth.clientId,
        redirect_uri: redirectUri,
        state: 's1',
        response_type: 'code',
        csrf,
        username: 'admin',
        password,
      }).toString(),
    })
    const code = new URL(loginRes.headers.get('location')!).searchParams.get('code')!
    const tokRes = await fetch(`${baseUrl}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: config.oauth.clientId,
        client_secret: config.oauth.clientSecret,
        grant_type: 'authorization_code',
        code,
        redirect_uri: redirectUri,
      }).toString(),
    })
    return ((await tokRes.json()) as { access_token: string }).access_token
  }

  it('serves healthz, enforces Bearer auth, runs SYNC/QUERY/EXECUTE/DISCONNECT, and preserves device cache', async () => {
    const health = await (await fetch(`${baseUrl}/healthz`)).json()
    expect(health).toEqual({ ok: true, linked: false, homegraphEnabled: true, devices: 2 })

    // Missing Bearer token -> 401
    const unauth = await fetch(`${baseUrl}/smarthome`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ requestId: 'r0', inputs: [{ intent: 'action.devices.SYNC' }] }),
    })
    expect(unauth.status).toBe(401)

    const token = await obtainAccessToken()

    // SYNC
    const syncRes = await fetch(`${baseUrl}/smarthome`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ requestId: 'r1', inputs: [{ intent: 'action.devices.SYNC' }] }),
    })
    expect(syncRes.status).toBe(200)
    const syncJson = (await syncRes.json()) as {
      payload: { agentUserId: string; devices: Array<{ id: string; name: { name: string } }> }
    }
    expect(syncJson.payload.agentUserId).toBe('user-1')
    const lampId = syncJson.payload.devices.find((d) => d.name.name === 'Office Lamp')!.id
    const lockId = syncJson.payload.devices.find((d) => d.name.name === 'Front Door Lock')!.id

    // QUERY
    const queryRes = await (
      await fetch(`${baseUrl}/smarthome`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          requestId: 'r2',
          inputs: [{ intent: 'action.devices.QUERY', payload: { devices: [{ id: lampId }] } }],
        }),
      })
    ).json() as { payload: { devices: Record<string, { on: boolean; brightness: number }> } }
    expect(queryRes.payload.devices[lampId].on).toBe(false)
    expect(queryRes.payload.devices[lampId].brightness).toBe(50)

    // EXECUTE (lamp on + lock unlock missing PIN)
    const execJson = (await (
      await fetch(`${baseUrl}/smarthome`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          requestId: 'r3',
          inputs: [
            {
              intent: 'action.devices.EXECUTE',
              payload: {
                commands: [
                  {
                    devices: [{ id: lampId }],
                    execution: [{ command: 'action.devices.commands.OnOff', params: { on: true } }],
                  },
                  {
                    devices: [{ id: lockId }],
                    execution: [{ command: 'action.devices.commands.LockUnlock', params: { lock: false } }],
                  },
                ],
              },
            },
          ],
        }),
      })
    ).json()) as { payload: { commands: Array<{ ids: string[]; status: string; challengeNeeded?: { type: string } }> } }
    expect(execJson.payload.commands[0].status).toBe('SUCCESS')
    expect(execJson.payload.commands[1].status).toBe('ERROR')
    expect(execJson.payload.commands[1].challengeNeeded).toEqual({ type: 'pinNeeded' })
    expect(reportStateSpy).toHaveBeenCalledTimes(1)

    // Offline device handling
    hap.offlineIds.add('Office Lamp')
    const offlineQuery = (await (
      await fetch(`${baseUrl}/smarthome`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          requestId: 'r4',
          inputs: [{ intent: 'action.devices.QUERY', payload: { devices: [{ id: lampId }] } }],
        }),
      })
    ).json()) as { payload: { devices: Record<string, { online: boolean; status: string }> } }
    expect(offlineQuery.payload.devices[lampId]).toEqual({ online: false, status: 'OFFLINE' })

    // Restart cache protection: empty discovery keeps cached SYNC catalog
    const emptyHap = new MockHapSource()
    const restartedBridge = new BridgeManager(emptyHap, config, new Logger())
    await restartedBridge.init()
    const cachedSync = await restartedBridge.getSyncDevices()
    expect(cachedSync).toHaveLength(2)

    // DISCONNECT revokes token
    const discRes = await fetch(`${baseUrl}/smarthome`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ requestId: 'r5', inputs: [{ intent: 'action.devices.DISCONNECT' }] }),
    })
    expect(discRes.status).toBe(200)
    const afterDisc = await fetch(`${baseUrl}/smarthome`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ requestId: 'r6', inputs: [{ intent: 'action.devices.SYNC' }] }),
    })
    expect(afterDisc.status).toBe(401)
  })
})
