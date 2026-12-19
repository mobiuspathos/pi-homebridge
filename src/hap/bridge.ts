import { randomBytes } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { HapClient, type ServiceType } from '@homebridge/hap-client'
import type { AppConfig } from '../config.js'
import type { Logger } from '../logger.js'
import {
  type GoogleSyncDevice,
  type HapWrite,
  type MappedDevice,
  mapServiceToGoogleDevice,
  mapServiceToGoogleState,
} from '../mapper/hapToGoogle.js'

type HapMonitorHandle = Awaited<ReturnType<HapClient['monitorCharacteristics']>>

export interface HapSource {
  start(): Promise<void>
  getServices(): Promise<ServiceType[]>
  refreshService(service: ServiceType): Promise<ServiceType | undefined>
  writeCharacteristics(service: ServiceType, writes: HapWrite[]): Promise<ServiceType | undefined>
  onServiceUpdate(handler: (services: ServiceType[]) => void): void
  onTopologyChange(handler: () => void): void
  stop(): Promise<void>
}

export class LiveHapSource implements HapSource {
  private client: HapClient | undefined
  private monitor: HapMonitorHandle | undefined
  private serviceUpdateHandler: ((services: ServiceType[]) => void) | undefined
  private topologyChangeHandler: (() => void) | undefined
  private stopped = false

  constructor(
    private readonly config: AppConfig,
    private readonly logger: Logger,
  ) {}

  onServiceUpdate(handler: (services: ServiceType[]) => void): void {
    this.serviceUpdateHandler = handler
  }

  onTopologyChange(handler: () => void): void {
    this.topologyChangeHandler = handler
  }

  async start(): Promise<void> {
    this.stopped = false
    const client = new HapClient({
      pin: this.config.homebridge.pin,
      pins: this.config.homebridge.pins,
      ownUsernames: this.config.homebridge.ownUsernames,
      logger: {
        debug: (m) => this.logger.debug(m),
        info: (m) => this.logger.info(m),
        warn: (m) => this.logger.warn(m),
        error: (m) => this.logger.error(m),
        log: (m) => this.logger.info(m),
      },
      config: {
        debug: this.config.homebridge.debug,
        discoveryTimeout: this.config.homebridge.discoveryTimeoutSeconds * 1000,
        instanceAllowList: this.config.filters.instanceAllowList,
        instanceDenyList: this.config.filters.instanceDenyList,
        autoStartDiscovery: false,
      },
    })
    this.client = client

    client.on('instance-discovered', () => {
      if (this.stopped) return
      this.topologyChangeHandler?.()
    })

    client.on('instance-configuration-changed', () => {
      if (this.stopped) return
      this.topologyChangeHandler?.()
    })

    const initialDiscovery = new Promise<void>((resolve) => {
      const done = () => {
        client.off('discovery-ended', done)
        client.off('discovery-stopped', done)
        client.off('discovery-terminated', done)
        resolve()
      }
      client.once('discovery-ended', done)
      client.once('discovery-stopped', done)
      client.once('discovery-terminated', done)
      // Give initial startup discovery at least discoveryTimeoutSeconds, capped reasonably if fast
      client.startDiscovery(this.config.homebridge.discoveryTimeoutSeconds * 1000)
    })

    await initialDiscovery
    await this.attachMonitor()
  }

  private async attachMonitor(services?: ServiceType[]): Promise<void> {
    if (!this.client || this.stopped) return
    try {
      const monitor = await this.client.monitorCharacteristics(services)
      this.monitor = monitor
      monitor.on('service-update', (updated) => {
        if (!this.stopped) {
          this.serviceUpdateHandler?.(updated)
        }
      })
      monitor.on('monitor-error', (instance, err) => {
        this.logger.warn('HAP monitor error', { instance: instance.displayName, error: err.message })
      })
    } catch (err) {
      this.logger.warn('Failed to start HAP characteristic monitor', {
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }

  async getServices(): Promise<ServiceType[]> {
    if (!this.client) return []
    const services = await this.client.getAllServices()
    if (!this.monitor && services.length > 0) {
      await this.attachMonitor(services)
    }
    return services
  }

  async refreshService(service: ServiceType): Promise<ServiceType | undefined> {
    if (!this.client) return undefined
    return this.client.refreshServiceCharacteristics(service)
  }

  async writeCharacteristics(service: ServiceType, writes: HapWrite[]): Promise<ServiceType | undefined> {
    if (!this.client) {
      throw new Error('HAP client not started')
    }
    const payload: Record<string, string | number | boolean> = {}
    for (const w of writes) {
      payload[w.type] = w.value
    }
    return this.client.setCharacteristicsByTypes(service, payload)
  }

  async stop(): Promise<void> {
    this.stopped = true
    this.monitor?.finish()
    this.monitor = undefined
    this.client?.destroy()
    this.client = undefined
  }
}

export interface DeviceEntry {
  service: ServiceType
  mapped: MappedDevice
}

export interface StateUpdateCallbackPayload {
  states: Record<string, Record<string, unknown>>
  notifications?: Record<string, Record<string, unknown>>
}

export class BridgeManager {
  private readonly cacheFilePath: string
  private devices = new Map<string, DeviceEntry>()
  private cachedSyncDevices: GoogleSyncDevice[] = []
  private lastCatalogFingerprint = ''
  private initialSyncReady = false
  private readinessPromise: Promise<void> | undefined
  private resolveReadiness: (() => void) | undefined
  private discoveryWaitTimer: NodeJS.Timeout | undefined
  private topologyRefreshTimer: NodeJS.Timeout | undefined
  private stopped = false

  private onStateUpdate?: (payload: StateUpdateCallbackPayload) => void
  private onCatalogChanged?: () => void

  constructor(
    private readonly hapSource: HapSource,
    private readonly config: AppConfig,
    private readonly logger: Logger,
  ) {
    this.cacheFilePath = path.join(config.server.dataDir, 'device-cache.json')
    this.readinessPromise = new Promise<void>((resolve) => {
      this.resolveReadiness = resolve
    })
  }

  setCallbacks(callbacks: {
    onStateUpdate?: (payload: StateUpdateCallbackPayload) => void
    onCatalogChanged?: () => void
  }): void {
    this.onStateUpdate = callbacks.onStateUpdate
    this.onCatalogChanged = callbacks.onCatalogChanged
  }

  async init(): Promise<void> {
    await this.loadCache()
    this.hapSource.onServiceUpdate((updatedServices) => this.handleServiceUpdates(updatedServices))
    this.hapSource.onTopologyChange(() => this.scheduleTopologyRefresh())

    const waitMs = this.config.homebridge.discoveryWaitSeconds * 1000
    if (waitMs > 0) {
      this.logger.info(`Waiting ${this.config.homebridge.discoveryWaitSeconds}s before initial HAP discovery`)
      await new Promise<void>((resolve) => {
        this.discoveryWaitTimer = setTimeout(resolve, waitMs)
      })
    }
    if (this.stopped) return

    await this.hapSource.start()
    await this.refreshCatalog(false)
    this.markReady()
  }

  private markReady(): void {
    if (!this.initialSyncReady) {
      this.initialSyncReady = true
      this.resolveReadiness?.()
    }
  }

  private async loadCache(): Promise<void> {
    try {
      const text = await readFile(this.cacheFilePath, 'utf8')
      const parsed = JSON.parse(text) as GoogleSyncDevice[]
      if (Array.isArray(parsed)) {
        this.cachedSyncDevices = parsed
        this.lastCatalogFingerprint = this.fingerprintCatalog(parsed)
        this.logger.info('Loaded cached Google device catalog', { count: parsed.length })
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code
      if (code !== 'ENOENT') {
        this.logger.warn('Failed to read device-cache.json', {
          error: err instanceof Error ? err.message : String(err),
        })
      }
    }
  }

  private async saveCache(syncDevices: GoogleSyncDevice[]): Promise<void> {
    const dir = path.dirname(this.cacheFilePath)
    const tmpPath = `${this.cacheFilePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
    await mkdir(dir, { recursive: true, mode: 0o700 })
    await writeFile(tmpPath, JSON.stringify(syncDevices, null, 2), { encoding: 'utf8', mode: 0o600 })
    await rename(tmpPath, this.cacheFilePath)
  }

  private fingerprintCatalog(syncDevices: GoogleSyncDevice[]): string {
    return JSON.stringify(
      [...syncDevices]
        .sort((a, b) => a.id.localeCompare(b.id))
        .map((d) => ({ id: d.id, type: d.type, name: d.name.name, traits: d.traits, roomHint: d.roomHint })),
    )
  }

  private scheduleTopologyRefresh(): void {
    if (this.stopped) return
    if (this.topologyRefreshTimer) {
      clearTimeout(this.topologyRefreshTimer)
    }
    this.topologyRefreshTimer = setTimeout(() => {
      void this.refreshCatalog(true)
    }, 2000)
  }

  async refreshCatalog(notifyIfChanged = true): Promise<DeviceEntry[]> {
    let services: ServiceType[]
    try {
      services = await this.hapSource.getServices()
    } catch (err) {
      this.logger.warn('Failed to fetch HAP services', {
        error: err instanceof Error ? err.message : String(err),
      })
      return [...this.devices.values()]
    }

    const next = new Map<string, DeviceEntry>()
    for (const service of services) {
      const mapped = mapServiceToGoogleDevice(service, this.config)
      if (!mapped) continue
      next.set(mapped.id, { service, mapped })
    }

    if (next.size > 0) {
      this.devices = next
      const syncList = [...next.values()].map((e) => e.mapped.sync)
      const fingerprint = this.fingerprintCatalog(syncList)
      this.cachedSyncDevices = syncList
      await this.saveCache(syncList)
      this.logger.info('Updated HAP device catalog', { exposedDevices: next.size, totalServices: services.length })
      if (notifyIfChanged && fingerprint !== this.lastCatalogFingerprint) {
        this.lastCatalogFingerprint = fingerprint
        this.onCatalogChanged?.()
      } else {
        this.lastCatalogFingerprint = fingerprint
      }
    } else if (this.cachedSyncDevices.length > 0) {
      this.logger.warn('Discovery returned 0 exposed devices; keeping cached catalog to protect Google Home rooms', {
        cachedCount: this.cachedSyncDevices.length,
      })
    } else {
      this.logger.info('Discovery returned 0 exposed devices')
    }

    return [...this.devices.values()]
  }

  private handleServiceUpdates(updatedServices: ServiceType[]): void {
    const states: Record<string, Record<string, unknown>> = {}
    const notifications: Record<string, Record<string, unknown>> = {}

    for (const updated of updatedServices) {
      const entry = [...this.devices.values()].find(
        (e) =>
          e.service.instance.username === updated.instance.username &&
          e.service.aid === updated.aid &&
          e.service.iid === updated.iid,
      )
      if (!entry) continue
      entry.service = updated

      if (entry.mapped.serviceType === 'Doorbell') {
        const eventVal = updated.values?.ProgrammableSwitchEvent
        if (eventVal !== undefined && eventVal !== null) {
          notifications[entry.mapped.id] = {
            ObjectDetection: {
              objects: { named: ['doorbell'] },
              priority: 0,
              detectionTimestamp: Date.now(),
            },
          }
        }
        continue
      }

      states[entry.mapped.id] = mapServiceToGoogleState(updated, entry.mapped, this.config)
    }

    if (Object.keys(states).length > 0 || Object.keys(notifications).length > 0) {
      this.onStateUpdate?.({
        states,
        notifications: Object.keys(notifications).length > 0 ? notifications : undefined,
      })
    }
  }

  async waitForSyncReady(): Promise<void> {
    if (this.initialSyncReady || !this.readinessPromise) {
      return
    }
    const timeoutMs = this.config.homebridge.syncWaitTimeoutMs
    await Promise.race([
      this.readinessPromise,
      new Promise<void>((resolve) => setTimeout(resolve, timeoutMs)),
    ])
  }

  async getSyncDevices(): Promise<GoogleSyncDevice[]> {
    await this.waitForSyncReady()
    if (this.devices.size > 0) {
      return [...this.devices.values()].map((e) => e.mapped.sync)
    }
    return this.cachedSyncDevices
  }

  getDevice(deviceId: string): DeviceEntry | undefined {
    return this.devices.get(deviceId)
  }

  getDeviceCount(): number {
    return this.devices.size || this.cachedSyncDevices.length
  }

  async refreshDeviceState(deviceId: string): Promise<Record<string, unknown>> {
    const entry = this.devices.get(deviceId)
    if (!entry) {
      return { online: false, status: 'OFFLINE' }
    }
    try {
      const refreshed = await this.hapSource.refreshService(entry.service)
      if (!refreshed) {
        return { online: false, status: 'OFFLINE' }
      }
      entry.service = refreshed
      return mapServiceToGoogleState(refreshed, entry.mapped, this.config)
    } catch (err) {
      this.logger.warn('Failed to refresh device state', {
        deviceId,
        error: err instanceof Error ? err.message : String(err),
      })
      return { online: false, status: 'OFFLINE' }
    }
  }

  async executeWrites(deviceId: string, writes: HapWrite[]): Promise<boolean> {
    const entry = this.devices.get(deviceId)
    if (!entry) {
      return false
    }
    const updated = await this.hapSource.writeCharacteristics(entry.service, writes)
    if (updated) {
      entry.service = updated
      return true
    }
    return false
  }

  async stop(): Promise<void> {
    this.stopped = true
    if (this.discoveryWaitTimer) {
      clearTimeout(this.discoveryWaitTimer)
      this.discoveryWaitTimer = undefined
    }
    if (this.topologyRefreshTimer) {
      clearTimeout(this.topologyRefreshTimer)
      this.topologyRefreshTimer = undefined
    }
    this.markReady()
    await this.hapSource.stop()
  }
}
