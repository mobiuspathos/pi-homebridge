import { generateKeyPairSync } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import type { ServiceType } from '@homebridge/hap-client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { hashPassword } from '../src/auth/password.js'
import type { HapSource } from '../src/hap/bridge.js'
import {
  extractHomebridgePins,
  GoogleSelfHostedPlatform,
  loadOrCreateCredentials,
} from '../src/homebridge/platform.js'
import type { GooglePluginConfig, HomebridgeAPI, HomebridgeLogging } from '../src/homebridge/types.js'
import type { HapWrite } from '../src/mapper/hapToGoogle.js'
import registerPlugin, { PLATFORM_NAME, PLUGIN_NAME } from '../src/plugin.js'

class MockHapSource implements HapSource {
  services: ServiceType[] = []
  async start(): Promise<void> {}
  async getServices(): Promise<ServiceType[]> {
    return this.services
  }
  async refreshService(service: ServiceType): Promise<ServiceType | undefined> {
    return service
  }
  async writeCharacteristics(service: ServiceType, writes: HapWrite[]): Promise<ServiceType | undefined> {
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
    serviceName: 'Living Lamp',
    serviceCharacteristics: [
      {
        aid: 2,
        iid: 11,
        uuid: 'u1',
        type: 'On',
        serviceType: 'Lightbulb',
        serviceName: 'Living Lamp',
        description: 'On',
        value: false,
        format: 'bool',
        perms: ['pr', 'pw', 'ev'],
        canRead: true,
        canWrite: true,
        ev: true,
      },
    ],
    accessoryInformation: { Manufacturer: 'Acme', Model: 'L1', 'Serial Number': 'PLUG-LAMP-1' },
    values: { On: false },
    instance: {
      name: 'homebridge',
      displayName: 'HB',
      ipAddress: '127.0.0.1',
      port: 51826,
      username: 'CC:22:3D:E3:CE:30',
      connectionFailedCount: 0,
      services: [],
      configurationNumber: '1',
    },
  }
}

function createFakeApi(storagePath: string): {
  api: HomebridgeAPI
  emitter: EventEmitter
  registered: Array<{ name: string; ctor: unknown }>
} {
  const emitter = new EventEmitter()
  const registered: Array<{ name: string; ctor: unknown }> = []
  const api: HomebridgeAPI = {
    user: {
      storagePath: () => storagePath,
      configPath: () => path.join(storagePath, 'config.json'),
    },
    registerPlatform: (name, ctor) => {
      registered.push({ name, ctor })
    },
    on: (event, listener) => {
      emitter.on(event, listener)
      return api
    },
  }
  return { api, emitter, registered }
}

function createFakeLog(): { log: HomebridgeLogging; messages: Record<string, string[]> } {
  const messages: Record<string, string[]> = { info: [], warn: [], error: [], debug: [] }
  const log: HomebridgeLogging = {
    info: (m) => messages.info.push(m),
    warn: (m) => messages.warn.push(m),
    error: (m) => messages.error.push(m),
    debug: (m) => messages.debug.push(m),
  }
  return { log, messages }
}

async function getFreePort(): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const srv = createServer()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address() as { port: number }
      srv.close(() => resolve(addr.port))
    })
  })
}

describe('Homebridge plugin', () => {
  let tmpDir: string

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'hb-plugin-test-'))
    await writeFile(
      path.join(tmpDir, 'config.json'),
      JSON.stringify({
        bridge: {
          name: 'Homebridge',
          username: 'cc:22:3d:e3:ce:30',
          pin: '123-45-678',
        },
        platforms: [
          {
            platform: 'ExampleChild',
            _bridge: { username: 'aa:bb:cc:dd:ee:01', pin: '876-54-321' },
          },
        ],
        accessories: [
          {
            accessory: 'ExampleAcc',
            _bridge: { username: 'aa:bb:cc:dd:ee:02', pin: '111-22-333' },
          },
        ],
      }),
    )
  })

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true })
  })

  it('registers GoogleSmartHomeSelfHosted via default export', () => {
    const { api, registered } = createFakeApi(tmpDir)
    registerPlugin(api)
    expect(PLUGIN_NAME).toBe('homebridge-google-selfhosted')
    expect(registered).toEqual([{ name: PLATFORM_NAME, ctor: GoogleSelfHostedPlatform }])
  })

  it('logs warning and skips startup cleanly when unconfigured', () => {
    const { api, emitter } = createFakeApi(tmpDir)
    const { log, messages } = createFakeLog()
    const platform = new GoogleSelfHostedPlatform(log, { platform: PLATFORM_NAME }, api)
    expect(platform).toBeDefined()
    expect(messages.warn.some((m) => m.includes('not configured yet'))).toBe(true)
    expect(emitter.listenerCount('didFinishLaunching')).toBe(0)
  })

  it('extracts main bridge PIN and child bridge PINs from Homebridge config.json', () => {
    const extracted = extractHomebridgePins({
      bridge: { username: 'cc:22:3d:e3:ce:30', pin: '123-45-678' },
      platforms: [
        { platform: 'Child1', _bridge: { username: 'aa:bb:cc:dd:ee:01', pin: '876-54-321' } },
      ],
      accessories: [
        { accessory: 'Child2', _bridge: { username: 'aa:bb:cc:dd:ee:02', pin: '111-22-333' } },
      ],
    })
    expect(extracted.pin).toBe('123-45-678')
    expect(extracted.ownUsernames).toEqual([
      'CC:22:3D:E3:CE:30',
      'AA:BB:CC:DD:EE:01',
      'AA:BB:CC:DD:EE:02',
    ])
    expect(extracted.pins).toEqual({
      'AA:BB:CC:DD:EE:01': '876-54-321',
      'AA:BB:CC:DD:EE:02': '111-22-333',
    })
  })

  it('auto-generates and persists OAuth credentials across restarts', async () => {
    const dataDir = path.join(tmpDir, 'google-selfhosted')
    const first = await loadOrCreateCredentials(dataDir)
    expect(first.generated).toBe(true)
    expect(first.clientId).toMatch(/^hb-[0-9a-f]{24}$/)
    expect(first.clientSecret.length).toBeGreaterThanOrEqual(24)

    const second = await loadOrCreateCredentials(dataDir)
    expect(second.generated).toBe(false)
    expect(second.clientId).toBe(first.clientId)
    expect(second.clientSecret).toBe(first.clientSecret)

    const saved = JSON.parse(await readFile(path.join(dataDir, 'credentials.json'), 'utf8')) as {
      clientId: string
      clientSecret: string
    }
    expect(saved).toEqual({ clientId: first.clientId, clientSecret: first.clientSecret })
  })

  it('starts HTTP server with plain password, auto-detects service-account.json, handles OAuth+SYNC+EXECUTE, and shuts down cleanly', async () => {
    const dataDir = path.join(tmpDir, 'google-selfhosted')
    await mkdir(dataDir, { recursive: true })
    const pair = generateKeyPairSync('rsa', { modulusLength: 2048 })
    await writeFile(
      path.join(dataDir, 'service-account.json'),
      JSON.stringify({
        client_email: 'hb@plugin-proj.iam.gserviceaccount.com',
        private_key: pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
      }),
    )

    const { api } = createFakeApi(tmpDir)
    const { log, messages } = createFakeLog()
    const hap = new MockHapSource()
    hap.services = [makeLight()]
    const testPort = await getFreePort()

    const cfg: GooglePluginConfig = {
      platform: PLATFORM_NAME,
      projectId: 'plugin-proj',
      oauthUsername: 'owner',
      oauthPassword: 'plain-ui-password',
      host: '127.0.0.1',
      port: testPort,
      discoveryWaitSeconds: 0,
      discoveryTimeoutSeconds: 5,
      roomHints: [{ pattern: 'living', room: 'Living Room' }],
    }

    const platform = new GoogleSelfHostedPlatform(log, cfg, api, () => hap)
    await platform.start()

    try {
      const readyLine = messages.info.find((m) => m.includes('Endpoints ready on http://127.0.0.1:'))!
      expect(readyLine).toBeTruthy()
      const port = Number(readyLine.match(/:(\d+)/)![1])
      expect(port).toBe(testPort)
      const baseUrl = `http://127.0.0.1:${port}`

      const creds = JSON.parse(await readFile(path.join(dataDir, 'credentials.json'), 'utf8')) as {
        clientId: string
        clientSecret: string
      }

      // Health check confirms auto-detected HomeGraph service account
      const health = (await (await fetch(`${baseUrl}/healthz`)).json()) as {
        ok: boolean
        homegraphEnabled: boolean
      }
      expect(health.ok).toBe(true)
      expect(health.homegraphEnabled).toBe(true)

      // OAuth login with plain UI password
      const redirectUri = 'https://oauth-redirect.googleusercontent.com/r/plugin-proj'
      const getRes = await fetch(
        `${baseUrl}/oauth/authorize?client_id=${encodeURIComponent(creds.clientId)}&redirect_uri=${encodeURIComponent(redirectUri)}&response_type=code&state=s1`,
      )
      const html = await getRes.text()
      const csrf = html.match(/name="csrf" value="([^"]*)"/)![1]
      const cookie = (getRes.headers.get('set-cookie') ?? '').split(';')[0]
      const loginRes = await fetch(`${baseUrl}/oauth/authorize`, {
        method: 'POST',
        redirect: 'manual',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: cookie },
        body: new URLSearchParams({
          client_id: creds.clientId,
          redirect_uri: redirectUri,
          state: 's1',
          response_type: 'code',
          csrf,
          username: 'owner',
          password: 'plain-ui-password',
        }).toString(),
      })
      const code = new URL(loginRes.headers.get('location')!).searchParams.get('code')!
      const tokRes = await fetch(`${baseUrl}/oauth/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id: creds.clientId,
          client_secret: creds.clientSecret,
          grant_type: 'authorization_code',
          code,
          redirect_uri: redirectUri,
        }).toString(),
      })
      const { access_token: token } = (await tokRes.json()) as { access_token: string }

      // SYNC includes roomHint from UI array format
      const syncJson = (await (
        await fetch(`${baseUrl}/smarthome`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify({ requestId: 'p1', inputs: [{ intent: 'action.devices.SYNC' }] }),
        })
      ).json()) as { payload: { devices: Array<{ id: string; roomHint?: string }> } }
      expect(syncJson.payload.devices).toHaveLength(1)
      expect(syncJson.payload.devices[0].roomHint).toBe('Living Room')

      // EXECUTE toggles lamp on
      const deviceId = syncJson.payload.devices[0].id
      const execJson = (await (
        await fetch(`${baseUrl}/smarthome`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify({
            requestId: 'p2',
            inputs: [
              {
                intent: 'action.devices.EXECUTE',
                payload: {
                  commands: [
                    {
                      devices: [{ id: deviceId }],
                      execution: [{ command: 'action.devices.commands.OnOff', params: { on: true } }],
                    },
                  ],
                },
              },
            ],
          }),
        })
      ).json()) as { payload: { commands: Array<{ status: string }> } }
      expect(execJson.payload.commands[0].status).toBe('SUCCESS')
      expect(hap.services[0].values.On).toBe(true)

      await platform.stop()
      await expect(fetch(`${baseUrl}/healthz`)).rejects.toThrow()
    } finally {
      await platform.stop()
    }
  })

  it('also accepts a pre-hashed scrypt password in oauthPassword', async () => {
    const { api } = createFakeApi(tmpDir)
    const { log, messages } = createFakeLog()
    const hap = new MockHapSource()
    const testPort = await getFreePort()
    const platform = new GoogleSelfHostedPlatform(
      log,
      {
        platform: PLATFORM_NAME,
        projectId: 'hash-proj',
        oauthUsername: 'admin',
        oauthPassword: hashPassword('already-hashed'),
        port: testPort,
        discoveryWaitSeconds: 0,
      },
      api,
      () => hap,
    )
    const errSpy = vi.spyOn(log, 'error')
    await platform.start()
    try {
      expect(errSpy).not.toHaveBeenCalled()
      expect(messages.info.some((m) => m.includes('Endpoints ready'))).toBe(true)
    } finally {
      await platform.stop()
    }
  })
})
