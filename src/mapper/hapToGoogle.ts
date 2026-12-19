import { createHash, timingSafeEqual } from 'node:crypto'
import type { CharacteristicType, ServiceType } from '@homebridge/hap-client'
import type { AppConfig } from '../config.js'
import { clamp, kelvinToMireds, miredsToKelvin } from './color.js'

export interface GoogleSyncDevice {
  id: string
  type: string
  traits: string[]
  name: {
    name: string
    defaultNames?: string[]
    nicknames?: string[]
  }
  willReportState: boolean
  roomHint?: string
  attributes?: Record<string, unknown>
  deviceInfo?: {
    manufacturer?: string
    model?: string
    swVersion?: string
  }
  otherDeviceIds?: Array<{ deviceId: string }>
}

export interface FanSpeedPreset {
  name: string
  percent: number
}

export interface MappedDevice {
  id: string
  serviceType: string
  sync: GoogleSyncDevice
  requiresPin: boolean
  fanSpeeds?: FanSpeedPreset[]
  colorTempMinMireds?: number
  colorTempMaxMireds?: number
  availableThermostatModes?: string[]
  isHeaterCooler?: boolean
  isSmokeSensor?: boolean
  isCoSensor?: boolean
}

export interface HapWrite {
  type: string
  value: number | string | boolean
}

export interface GoogleExecution {
  command: string
  params?: Record<string, unknown>
}

export interface CommandMappingResult {
  writes: HapWrite[]
  challengeNeeded?: { type: 'pinNeeded' | 'challengeFailedPinNeeded' }
  errorCode?: string
  pendingState?: Record<string, unknown>
}

const SECURITY_SERVICE_TYPES = new Set(['LockMechanism', 'GarageDoorOpener', 'SecuritySystem'])
const GENERIC_SERIALS = new Set(['', 'n/a', 'na', 'default', 'unknown', 'none', '000000', '0000', '0', '123456', '12345678'])

function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8')
  const bufB = Buffer.from(b, 'utf8')
  if (bufA.length !== bufB.length) {
    return false
  }
  return timingSafeEqual(bufA, bufB)
}

function getChar(service: ServiceType, type: string): CharacteristicType | undefined {
  return service.serviceCharacteristics?.find((c) => c.type === type)
}

function hasChar(service: ServiceType, type: string): boolean {
  return Boolean(getChar(service, type))
}

function getVal(service: ServiceType, type: string): number | string | boolean | null | undefined {
  if (service.values && type in service.values && service.values[type] !== undefined) {
    return service.values[type]
  }
  return getChar(service, type)?.value
}

function numVal(service: ServiceType, type: string, fallback = 0): number {
  const v = getVal(service, type)
  if (typeof v === 'number' && !Number.isNaN(v)) {
    return v
  }
  if (typeof v === 'boolean') {
    return v ? 1 : 0
  }
  if (typeof v === 'string') {
    const n = Number(v)
    if (!Number.isNaN(n)) {
      return n
    }
  }
  return fallback
}

function boolVal(service: ServiceType, type: string): boolean {
  const v = getVal(service, type)
  return v === true || v === 1 || v === '1'
}

export function computeStableDeviceId(service: ServiceType): string {
  const username = (service.instance?.username ?? 'unknown').trim().toUpperCase()
  const rawSerial = String(service.accessoryInformation?.['Serial Number'] ?? '').trim()
  const normSerial = rawSerial.toLowerCase()

  let key: string
  if (!GENERIC_SERIALS.has(normSerial)) {
    key = `${username}|serial:${rawSerial}|${service.type}|${service.serviceName}`
  } else if (service.uniqueId) {
    key = `${username}|uid:${service.uniqueId}`
  } else {
    key = `${username}|${service.aid}|${service.iid}|${service.type}`
  }

  const digest = createHash('sha256').update(key).digest('hex').slice(0, 16)
  return `hb-${digest}`
}

export function shouldExposeService(
  service: ServiceType,
  config: AppConfig,
): { expose: boolean; reason?: string } {
  const username = (service.instance?.username ?? '').trim().toUpperCase()

  if (config.filters.instanceAllowList && config.filters.instanceAllowList.length > 0) {
    const allowed = new Set(config.filters.instanceAllowList.map((u) => u.trim().toUpperCase()))
    if (!allowed.has(username)) {
      return { expose: false, reason: `instance ${username} not in instanceAllowList` }
    }
  }

  if (config.filters.instanceDenyList && config.filters.instanceDenyList.length > 0) {
    const denied = new Set(config.filters.instanceDenyList.map((u) => u.trim().toUpperCase()))
    if (denied.has(username)) {
      return { expose: false, reason: `instance ${username} is in instanceDenyList` }
    }
  }

  if (config.filters.accessoryFilter && config.filters.accessoryFilter.length > 0) {
    const matched = config.filters.accessoryFilter.some((pattern) => {
      const re = new RegExp(pattern, 'i')
      return re.test(service.serviceName)
    })
    if (config.filters.accessoryFilterInverse) {
      if (!matched) {
        return { expose: false, reason: 'did not match inverted accessoryFilter' }
      }
    } else if (matched) {
      return { expose: false, reason: 'matched accessoryFilter' }
    }
  }

  if (
    SECURITY_SERVICE_TYPES.has(service.type) &&
    !config.security.twoFactorAuthPin &&
    !config.security.allowUnprotectedSecurityDevices
  ) {
    return {
      expose: false,
      reason: 'security device hidden until security.twoFactorAuthPin is set (or allowUnprotectedSecurityDevices is true)',
    }
  }

  return { expose: true }
}

function resolveRoomHint(serviceName: string, config: AppConfig): string | undefined {
  const hints = config.options.roomHints
  if (!hints) {
    return undefined
  }
  for (const [pattern, room] of Object.entries(hints)) {
    if (new RegExp(pattern, 'i').test(serviceName)) {
      return room
    }
  }
  return undefined
}

function buildFanSpeeds(speedChar: CharacteristicType): FanSpeedPreset[] {
  const minStep = speedChar.minStep ?? 1
  if (minStep > 1 && minStep <= 50) {
    const steps = Math.round(100 / minStep)
    if (steps === 2) {
      return [
        { name: 'low', percent: Math.round(minStep) },
        { name: 'high', percent: 100 },
      ]
    }
    if (steps === 3) {
      return [
        { name: 'low', percent: Math.round(minStep) },
        { name: 'medium', percent: Math.round(minStep * 2) },
        { name: 'high', percent: 100 },
      ]
    }
    if (steps >= 4 && steps <= 10) {
      return Array.from({ length: steps }, (_, i) => ({
        name: `speed ${i + 1}`,
        percent: i === steps - 1 ? 100 : Math.round((i + 1) * minStep),
      }))
    }
  }
  return [
    { name: 'low', percent: 33 },
    { name: 'medium', percent: 66 },
    { name: 'high', percent: 100 },
  ]
}

function buildThermostatModes(service: ServiceType): string[] {
  const targetChar = getChar(service, 'TargetHeatingCoolingState')
  const validValues = targetChar?.validValues ?? [0, 1, 2, 3]
  const modes: string[] = []
  if (validValues.includes(0)) modes.push('off')
  if (validValues.includes(1)) modes.push('heat')
  if (validValues.includes(2)) modes.push('cool')
  if (validValues.includes(3)) modes.push('heatcool')
  return modes.length > 0 ? modes : ['off', 'heat', 'cool', 'heatcool']
}

function buildHeaterCoolerModes(service: ServiceType): string[] {
  const targetChar = getChar(service, 'TargetHeaterCoolerState')
  const validValues = targetChar?.validValues ?? [0, 1, 2]
  const modes = ['off']
  if (validValues.includes(1)) modes.push('heat')
  if (validValues.includes(2)) modes.push('cool')
  if (validValues.includes(0)) modes.push('heatcool')
  return modes
}

function detectTempUnit(service: ServiceType, config: AppConfig): 'C' | 'F' {
  if (config.options.forceFahrenheit) {
    return 'F'
  }
  const unit = getVal(service, 'TemperatureDisplayUnits')
  return unit === 1 ? 'F' : 'C'
}

function buildBaseSync(
  service: ServiceType,
  id: string,
  type: string,
  traits: string[],
  config: AppConfig,
  attributes?: Record<string, unknown>,
): GoogleSyncDevice {
  const info = service.accessoryInformation ?? {}
  const deviceInfo: GoogleSyncDevice['deviceInfo'] = {}
  if (info.Manufacturer) deviceInfo.manufacturer = String(info.Manufacturer)
  if (info.Model) deviceInfo.model = String(info.Model)
  if (info['Firmware Revision']) deviceInfo.swVersion = String(info['Firmware Revision'])

  const sync: GoogleSyncDevice = {
    id,
    type,
    traits,
    name: {
      name: service.serviceName,
      defaultNames: [service.serviceName],
      nicknames: [service.serviceName],
    },
    willReportState: Boolean(config.homegraph.serviceAccountPath),
  }
  const roomHint = resolveRoomHint(service.serviceName, config)
  if (roomHint) {
    sync.roomHint = roomHint
  }
  if (attributes && Object.keys(attributes).length > 0) {
    sync.attributes = attributes
  }
  if (Object.keys(deviceInfo).length > 0) {
    sync.deviceInfo = deviceInfo
  }
  return sync
}

export function mapServiceToGoogleDevice(
  service: ServiceType,
  config: AppConfig,
): MappedDevice | null {
  if (service.hidden) {
    return null
  }
  const exposure = shouldExposeService(service, config)
  if (!exposure.expose) {
    return null
  }

  const id = computeStableDeviceId(service)

  switch (service.type) {
    case 'Switch':
      return {
        id,
        serviceType: service.type,
        sync: buildBaseSync(service, id, 'action.devices.types.SWITCH', ['action.devices.traits.OnOff'], config),
        requiresPin: false,
      }

    case 'Outlet':
      return {
        id,
        serviceType: service.type,
        sync: buildBaseSync(service, id, 'action.devices.types.OUTLET', ['action.devices.traits.OnOff'], config),
        requiresPin: false,
      }

    case 'Lightbulb': {
      const traits = ['action.devices.traits.OnOff']
      const attributes: Record<string, unknown> = {}
      if (hasChar(service, 'Brightness')) {
        traits.push('action.devices.traits.Brightness')
      }
      const hasColor = hasChar(service, 'Hue') && hasChar(service, 'Saturation')
      const tempChar = getChar(service, 'ColorTemperature')
      let colorTempMinMireds: number | undefined
      let colorTempMaxMireds: number | undefined
      if (hasColor || tempChar) {
        traits.push('action.devices.traits.ColorSetting')
        if (hasColor) {
          attributes.colorModel = 'hsv'
        }
        if (tempChar) {
          colorTempMinMireds = tempChar.minValue ?? 140
          colorTempMaxMireds = tempChar.maxValue ?? 500
          attributes.colorTemperatureRange = {
            temperatureMinK: miredsToKelvin(colorTempMaxMireds),
            temperatureMaxK: miredsToKelvin(colorTempMinMireds),
          }
        }
      }
      return {
        id,
        serviceType: service.type,
        sync: buildBaseSync(service, id, 'action.devices.types.LIGHT', traits, config, attributes),
        requiresPin: false,
        colorTempMinMireds,
        colorTempMaxMireds,
      }
    }

    case 'Fan':
    case 'Fanv2': {
      const traits = ['action.devices.traits.OnOff']
      const attributes: Record<string, unknown> = {}
      const speedChar = getChar(service, 'RotationSpeed')
      let fanSpeeds: FanSpeedPreset[] | undefined
      if (speedChar) {
        traits.push('action.devices.traits.FanSpeed')
        fanSpeeds = buildFanSpeeds(speedChar)
        attributes.supportsFanSpeedPercent = true
        attributes.availableFanSpeeds = {
          speeds: fanSpeeds.map((s) => ({
            speed_name: s.name,
            speed_values: [{ speed_synonym: [s.name], lang: 'en' }],
          })),
          ordered: true,
        }
      }
      if (hasChar(service, 'RotationDirection')) {
        if (!traits.includes('action.devices.traits.FanSpeed')) {
          traits.push('action.devices.traits.FanSpeed')
        }
        attributes.reversible = true
      }
      return {
        id,
        serviceType: service.type,
        sync: buildBaseSync(service, id, 'action.devices.types.FAN', traits, config, attributes),
        requiresPin: false,
        fanSpeeds,
      }
    }

    case 'Thermostat': {
      const modes = buildThermostatModes(service)
      const targetTempChar = getChar(service, 'TargetTemperature')
      const attributes: Record<string, unknown> = {
        availableThermostatModes: modes,
        thermostatTemperatureUnit: detectTempUnit(service, config),
        thermostatTemperatureRange: {
          minThresholdCelsius: targetTempChar?.minValue ?? 10,
          maxThresholdCelsius: targetTempChar?.maxValue ?? 38,
        },
      }
      return {
        id,
        serviceType: service.type,
        sync: buildBaseSync(
          service,
          id,
          'action.devices.types.THERMOSTAT',
          ['action.devices.traits.TemperatureSetting'],
          config,
          attributes,
        ),
        requiresPin: false,
        availableThermostatModes: modes,
      }
    }

    case 'HeaterCooler': {
      const modes = buildHeaterCoolerModes(service)
      const heatChar = getChar(service, 'HeatingThresholdTemperature')
      const coolChar = getChar(service, 'CoolingThresholdTemperature')
      const minThresholdCelsius = Math.min(heatChar?.minValue ?? 10, coolChar?.minValue ?? 10)
      const maxThresholdCelsius = Math.max(heatChar?.maxValue ?? 35, coolChar?.maxValue ?? 35)
      const googleType = config.options.showHeaterCoolerAsACUnit
        ? 'action.devices.types.AC_UNIT'
        : 'action.devices.types.THERMOSTAT'
      const attributes: Record<string, unknown> = {
        availableThermostatModes: modes,
        thermostatTemperatureUnit: detectTempUnit(service, config),
        thermostatTemperatureRange: {
          minThresholdCelsius,
          maxThresholdCelsius,
        },
      }
      return {
        id,
        serviceType: service.type,
        sync: buildBaseSync(
          service,
          id,
          googleType,
          ['action.devices.traits.OnOff', 'action.devices.traits.TemperatureSetting'],
          config,
          attributes,
        ),
        requiresPin: false,
        availableThermostatModes: modes,
        isHeaterCooler: true,
      }
    }

    case 'WindowCovering':
      return {
        id,
        serviceType: service.type,
        sync: buildBaseSync(service, id, 'action.devices.types.BLINDS', ['action.devices.traits.OpenClose'], config),
        requiresPin: false,
      }

    case 'Door':
      return {
        id,
        serviceType: service.type,
        sync: buildBaseSync(service, id, 'action.devices.types.DOOR', ['action.devices.traits.OpenClose'], config),
        requiresPin: false,
      }

    case 'Window':
      return {
        id,
        serviceType: service.type,
        sync: buildBaseSync(service, id, 'action.devices.types.WINDOW', ['action.devices.traits.OpenClose'], config),
        requiresPin: false,
      }

    case 'GarageDoorOpener':
      return {
        id,
        serviceType: service.type,
        sync: buildBaseSync(service, id, 'action.devices.types.GARAGE', ['action.devices.traits.OpenClose'], config, {
          discreteOnlyOpenClose: true,
        }),
        requiresPin: true,
      }

    case 'LockMechanism':
      return {
        id,
        serviceType: service.type,
        sync: buildBaseSync(service, id, 'action.devices.types.LOCK', ['action.devices.traits.LockUnlock'], config),
        requiresPin: true,
      }

    case 'SecuritySystem':
      return {
        id,
        serviceType: service.type,
        sync: buildBaseSync(
          service,
          id,
          'action.devices.types.SECURITYSYSTEM',
          ['action.devices.traits.ArmDisarm'],
          config,
          {
            availableArmLevels: {
              levels: [
                { level_name: 'STAY', level_values: [{ level_synonym: ['stay', 'home'], lang: 'en' }] },
                { level_name: 'AWAY', level_values: [{ level_synonym: ['away'], lang: 'en' }] },
                { level_name: 'NIGHT', level_values: [{ level_synonym: ['night', 'sleep'], lang: 'en' }] },
              ],
              ordered: false,
            },
          },
        ),
        requiresPin: true,
      }

    case 'Television':
      return {
        id,
        serviceType: service.type,
        sync: buildBaseSync(service, id, 'action.devices.types.TV', ['action.devices.traits.OnOff'], config),
        requiresPin: false,
      }

    case 'TemperatureSensor':
      return {
        id,
        serviceType: service.type,
        sync: buildBaseSync(
          service,
          id,
          'action.devices.types.SENSOR',
          ['action.devices.traits.TemperatureControl'],
          config,
          {
            queryOnlyTemperatureControl: true,
            temperatureUnitForUX: config.options.forceFahrenheit ? 'F' : 'C',
          },
        ),
        requiresPin: false,
      }

    case 'HumiditySensor':
      return {
        id,
        serviceType: service.type,
        sync: buildBaseSync(
          service,
          id,
          'action.devices.types.SENSOR',
          ['action.devices.traits.HumiditySetting'],
          config,
          {
            queryOnlyHumiditySetting: true,
          },
        ),
        requiresPin: false,
      }

    case 'ContactSensor':
      return {
        id,
        serviceType: service.type,
        sync: buildBaseSync(
          service,
          id,
          'action.devices.types.SENSOR',
          ['action.devices.traits.OpenClose'],
          config,
          {
            discreteOnlyOpenClose: true,
            queryOnlyOpenClose: true,
          },
        ),
        requiresPin: false,
      }

    case 'MotionSensor':
      return {
        id,
        serviceType: service.type,
        sync: buildBaseSync(
          service,
          id,
          'action.devices.types.SENSOR',
          ['action.devices.traits.OccupancySensing'],
          config,
          {
            occupancySensorConfiguration: [{ occupancySensorType: 'MOTION' }],
          },
        ),
        requiresPin: false,
      }

    case 'SmokeSensor':
      return {
        id,
        serviceType: service.type,
        sync: buildBaseSync(
          service,
          id,
          'action.devices.types.SENSOR',
          ['action.devices.traits.SensorState'],
          config,
          {
            sensorStatesSupported: [
              {
                name: 'SmokeLevel',
                descriptiveCapabilities: { availableStates: ['no smoke detected', 'smoke detected'] },
              },
            ],
          },
        ),
        requiresPin: false,
        isSmokeSensor: true,
      }

    case 'CarbonMonoxideSensor':
      return {
        id,
        serviceType: service.type,
        sync: buildBaseSync(
          service,
          id,
          'action.devices.types.SENSOR',
          ['action.devices.traits.SensorState'],
          config,
          {
            sensorStatesSupported: [
              {
                name: 'CarbonMonoxideLevel',
                descriptiveCapabilities: { availableStates: ['carbon monoxide detected', 'no carbon monoxide detected'] },
              },
            ],
          },
        ),
        requiresPin: false,
        isCoSensor: true,
      }

    case 'Doorbell':
      return {
        id,
        serviceType: service.type,
        sync: {
          ...buildBaseSync(
            service,
            id,
            'action.devices.types.DOORBELL',
            ['action.devices.traits.ObjectDetection'],
            config,
          ),
          willReportState: true,
        },
        requiresPin: false,
      }

    default:
      return null
  }
}

function closestFanSpeedName(percent: number, presets: FanSpeedPreset[] | undefined): string | undefined {
  if (!presets || presets.length === 0) {
    return undefined
  }
  let best = presets[0]
  let bestDiff = Math.abs(percent - best.percent)
  for (const preset of presets) {
    const diff = Math.abs(percent - preset.percent)
    if (diff < bestDiff) {
      best = preset
      bestDiff = diff
    }
  }
  return best.name
}

export function mapServiceToGoogleState(
  service: ServiceType,
  mapped: MappedDevice,
  config: AppConfig,
): Record<string, unknown> {
  const state: Record<string, unknown> = {
    online: true,
    status: 'SUCCESS',
  }

  switch (service.type) {
    case 'Switch':
    case 'Outlet':
      state.on = boolVal(service, 'On')
      break

    case 'Television':
      state.on = numVal(service, 'Active', 0) === 1
      break

    case 'Lightbulb': {
      state.on = boolVal(service, 'On')
      if (hasChar(service, 'Brightness')) {
        state.brightness = clamp(Math.round(numVal(service, 'Brightness', state.on ? 100 : 0)), 0, 100)
      }
      const hasColor = hasChar(service, 'Hue') && hasChar(service, 'Saturation')
      const hasTemp = hasChar(service, 'ColorTemperature')
      if (hasColor || hasTemp) {
        const color: Record<string, unknown> = {}
        if (hasColor) {
          color.spectrumHsv = {
            hue: clamp(numVal(service, 'Hue', 0), 0, 360),
            saturation: clamp(numVal(service, 'Saturation', 0) / 100, 0, 1),
            value: clamp((hasChar(service, 'Brightness') ? numVal(service, 'Brightness', 100) : 100) / 100, 0, 1),
          }
        }
        if (hasTemp) {
          color.temperatureK = miredsToKelvin(numVal(service, 'ColorTemperature', 300))
        }
        state.color = color
      }
      break
    }

    case 'Fan':
    case 'Fanv2': {
      state.on = service.type === 'Fanv2' ? numVal(service, 'Active', 0) === 1 : boolVal(service, 'On')
      if (hasChar(service, 'RotationSpeed')) {
        const pct = clamp(Math.round(numVal(service, 'RotationSpeed', 0)), 0, 100)
        state.currentFanSpeedPercent = pct
        const speedName = closestFanSpeedName(pct, mapped.fanSpeeds)
        if (speedName) {
          state.currentFanSpeedSetting = speedName
        }
      }
      break
    }

    case 'Thermostat': {
      const targetMode = numVal(service, 'TargetHeatingCoolingState', 0)
      const modeMap: Record<number, string> = { 0: 'off', 1: 'heat', 2: 'cool', 3: 'heatcool' }
      state.thermostatMode = modeMap[targetMode] ?? 'off'
      state.thermostatTemperatureAmbient = numVal(service, 'CurrentTemperature', 20)
      if (targetMode === 3 && hasChar(service, 'HeatingThresholdTemperature') && hasChar(service, 'CoolingThresholdTemperature')) {
        state.thermostatTemperatureSetpointLow = numVal(service, 'HeatingThresholdTemperature', 18)
        state.thermostatTemperatureSetpointHigh = numVal(service, 'CoolingThresholdTemperature', 24)
      } else {
        state.thermostatTemperatureSetpoint = numVal(service, 'TargetTemperature', 20)
      }
      if (hasChar(service, 'CurrentRelativeHumidity')) {
        state.thermostatHumidityAmbient = clamp(Math.round(numVal(service, 'CurrentRelativeHumidity', 0)), 0, 100)
      }
      break
    }

    case 'HeaterCooler': {
      const active = numVal(service, 'Active', 0) === 1
      const targetMode = numVal(service, 'TargetHeaterCoolerState', 0)
      const modeMap: Record<number, string> = { 0: 'heatcool', 1: 'heat', 2: 'cool' }
      state.on = active
      state.thermostatMode = active ? (modeMap[targetMode] ?? 'heatcool') : 'off'
      state.thermostatTemperatureAmbient = numVal(service, 'CurrentTemperature', 20)
      if (targetMode === 1) {
        state.thermostatTemperatureSetpoint = numVal(service, 'HeatingThresholdTemperature', 20)
      } else if (targetMode === 2) {
        state.thermostatTemperatureSetpoint = numVal(service, 'CoolingThresholdTemperature', 22)
      } else {
        state.thermostatTemperatureSetpointLow = numVal(service, 'HeatingThresholdTemperature', 18)
        state.thermostatTemperatureSetpointHigh = numVal(service, 'CoolingThresholdTemperature', 24)
      }
      break
    }

    case 'WindowCovering':
    case 'Door':
    case 'Window':
      state.openPercent = clamp(Math.round(numVal(service, 'CurrentPosition', 0)), 0, 100)
      break

    case 'GarageDoorOpener': {
      const doorState = numVal(service, 'CurrentDoorState', 1)
      // 0=OPEN, 1=CLOSED, 2=OPENING, 3=CLOSING, 4=STOPPED
      state.openPercent = doorState === 1 ? 0 : 100
      break
    }

    case 'LockMechanism': {
      const lockState = numVal(service, 'LockCurrentState', 1)
      // 0=UNSECURED, 1=SECURED, 2=JAMMED, 3=UNKNOWN
      state.isLocked = lockState === 1
      state.isJammed = lockState === 2
      break
    }

    case 'SecuritySystem': {
      const secState = numVal(service, 'SecuritySystemCurrentState', 3)
      // 0=STAY_ARM, 1=AWAY_ARM, 2=NIGHT_ARM, 3=DISARMED, 4=ALARM_TRIGGERED
      state.isArmed = secState !== 3
      const levelMap: Record<number, string> = { 0: 'STAY', 1: 'AWAY', 2: 'NIGHT' }
      if (levelMap[secState]) {
        state.currentArmLevel = levelMap[secState]
      }
      break
    }

    case 'TemperatureSensor':
      state.temperatureAmbientCelsius = numVal(service, 'CurrentTemperature', 20)
      state.temperatureSetpointCelsius = state.temperatureAmbientCelsius
      break

    case 'HumiditySensor':
      state.humidityAmbientPercent = clamp(Math.round(numVal(service, 'CurrentRelativeHumidity', 0)), 0, 100)
      break

    case 'ContactSensor': {
      // 0=CONTACT_DETECTED (closed), 1=CONTACT_NOT_DETECTED (open)
      const contactState = numVal(service, 'ContactSensorState', 0)
      state.openPercent = contactState === 0 ? 0 : 100
      break
    }

    case 'MotionSensor':
      state.occupancy = boolVal(service, 'MotionDetected') ? 'OCCUPIED' : 'UNOCCUPIED'
      break

    case 'SmokeSensor':
      state.currentSensorStateData = [
        {
          name: 'SmokeLevel',
          currentSensorState: numVal(service, 'SmokeDetected', 0) === 1 ? 'smoke detected' : 'no smoke detected',
        },
      ]
      break

    case 'CarbonMonoxideSensor':
      state.currentSensorStateData = [
        {
          name: 'CarbonMonoxideLevel',
          currentSensorState:
            numVal(service, 'CarbonMonoxideDetected', 0) === 1
              ? 'carbon monoxide detected'
              : 'no carbon monoxide detected',
        },
      ]
      break

    case 'Doorbell':
      break

    default:
      void config
      break
  }

  return state
}

function checkPinChallenge(
  config: AppConfig,
  challenge?: { pin?: string },
): { ok: true } | { ok: false; type: 'pinNeeded' | 'challengeFailedPinNeeded' } {
  const configuredPin = config.security.twoFactorAuthPin
  if (!configuredPin) {
    return { ok: true }
  }
  const provided = typeof challenge?.pin === 'string' ? challenge.pin.trim() : ''
  if (!provided) {
    return { ok: false, type: 'pinNeeded' }
  }
  if (!safeEqual(provided, configuredPin)) {
    return { ok: false, type: 'challengeFailedPinNeeded' }
  }
  return { ok: true }
}

export function mapGoogleCommandToHapWrites(
  execution: GoogleExecution,
  service: ServiceType,
  mapped: MappedDevice,
  config: AppConfig,
  challenge?: { pin?: string },
): CommandMappingResult {
  const params = execution.params ?? {}

  switch (execution.command) {
    case 'action.devices.commands.OnOff': {
      const on = Boolean(params.on)
      if (service.type === 'Fanv2' || service.type === 'Television' || service.type === 'HeaterCooler') {
        return { writes: [{ type: 'Active', value: on ? 1 : 0 }], pendingState: { on } }
      }
      return { writes: [{ type: 'On', value: on }], pendingState: { on } }
    }

    case 'action.devices.commands.BrightnessAbsolute': {
      if (!hasChar(service, 'Brightness')) {
        return { writes: [], errorCode: 'notSupported' }
      }
      const brightness = clamp(Math.round(Number(params.brightness ?? 0)), 0, 100)
      const writes: HapWrite[] = [{ type: 'Brightness', value: brightness }]
      if (hasChar(service, 'On')) {
        writes.unshift({ type: 'On', value: brightness > 0 })
      }
      return { writes, pendingState: { on: brightness > 0, brightness } }
    }

    case 'action.devices.commands.ColorAbsolute': {
      const color = (params.color as Record<string, unknown> | undefined) ?? {}
      const spectrumHsv = color.spectrumHsv as { hue?: number; saturation?: number; value?: number } | undefined
      if (spectrumHsv) {
        if (!hasChar(service, 'Hue') || !hasChar(service, 'Saturation')) {
          return { writes: [], errorCode: 'notSupported' }
        }
        const hue = clamp(Number(spectrumHsv.hue ?? 0), 0, 360)
        const saturation = clamp(Math.round(Number(spectrumHsv.saturation ?? 0) * 100), 0, 100)
        const value = clamp(Math.round(Number(spectrumHsv.value ?? 1) * 100), 0, 100)
        const writes: HapWrite[] = [
          { type: 'On', value: value > 0 },
          { type: 'Hue', value: hue },
          { type: 'Saturation', value: saturation },
        ]
        if (hasChar(service, 'Brightness')) {
          writes.push({ type: 'Brightness', value })
        }
        return {
          writes,
          pendingState: {
            on: value > 0,
            brightness: value,
            color: {
              spectrumHsv: {
                hue,
                saturation: saturation / 100,
                value: value / 100,
              },
            },
          },
        }
      }
      if (typeof color.temperature === 'number') {
        if (!hasChar(service, 'ColorTemperature')) {
          return { writes: [], errorCode: 'notSupported' }
        }
        const minMireds = mapped.colorTempMinMireds ?? 140
        const maxMireds = mapped.colorTempMaxMireds ?? 500
        const mireds = kelvinToMireds(color.temperature, minMireds, maxMireds)
        return {
          writes: [
            { type: 'On', value: true },
            { type: 'ColorTemperature', value: mireds },
          ],
          pendingState: {
            on: true,
            color: { temperatureK: miredsToKelvin(mireds) },
          },
        }
      }
      return { writes: [], errorCode: 'notSupported' }
    }

    case 'action.devices.commands.SetFanSpeed': {
      if (!hasChar(service, 'RotationSpeed')) {
        return { writes: [], errorCode: 'notSupported' }
      }
      let percent: number | undefined
      if (typeof params.fanSpeedPercent === 'number') {
        percent = clamp(Math.round(params.fanSpeedPercent), 0, 100)
      } else if (typeof params.fanSpeed === 'string' && mapped.fanSpeeds) {
        const target = params.fanSpeed.toLowerCase()
        const preset = mapped.fanSpeeds.find((p) => p.name.toLowerCase() === target)
        if (preset) {
          percent = preset.percent
        }
      }
      if (percent === undefined) {
        return { writes: [], errorCode: 'valueOutOfRange' }
      }
      const writes: HapWrite[] = []
      if (service.type === 'Fanv2') {
        writes.push({ type: 'Active', value: percent > 0 ? 1 : 0 })
      } else if (hasChar(service, 'On')) {
        writes.push({ type: 'On', value: percent > 0 })
      }
      writes.push({ type: 'RotationSpeed', value: percent })
      return {
        writes,
        pendingState: {
          on: percent > 0,
          currentFanSpeedPercent: percent,
          currentFanSpeedSetting: closestFanSpeedName(percent, mapped.fanSpeeds),
        },
      }
    }

    case 'action.devices.commands.Reverse': {
      if (!hasChar(service, 'RotationDirection')) {
        return { writes: [], errorCode: 'notSupported' }
      }
      const current = numVal(service, 'RotationDirection', 0)
      const next = current === 0 ? 1 : 0
      return { writes: [{ type: 'RotationDirection', value: next }] }
    }

    case 'action.devices.commands.ThermostatTemperatureSetpoint': {
      const setpoint = Number(params.thermostatTemperatureSetpoint)
      if (Number.isNaN(setpoint)) {
        return { writes: [], errorCode: 'valueOutOfRange' }
      }
      if (mapped.isHeaterCooler) {
        const mode = numVal(service, 'TargetHeaterCoolerState', 0)
        const targetChar = mode === 2 ? 'CoolingThresholdTemperature' : 'HeatingThresholdTemperature'
        return {
          writes: [{ type: targetChar, value: setpoint }],
          pendingState: { thermostatTemperatureSetpoint: setpoint },
        }
      }
      return {
        writes: [{ type: 'TargetTemperature', value: setpoint }],
        pendingState: { thermostatTemperatureSetpoint: setpoint },
      }
    }

    case 'action.devices.commands.ThermostatTemperatureSetRange': {
      const low = Number(params.thermostatTemperatureSetpointLow)
      const high = Number(params.thermostatTemperatureSetpointHigh)
      if (Number.isNaN(low) || Number.isNaN(high)) {
        return { writes: [], errorCode: 'valueOutOfRange' }
      }
      const writes: HapWrite[] = []
      if (hasChar(service, 'HeatingThresholdTemperature')) {
        writes.push({ type: 'HeatingThresholdTemperature', value: low })
      }
      if (hasChar(service, 'CoolingThresholdTemperature')) {
        writes.push({ type: 'CoolingThresholdTemperature', value: high })
      }
      if (writes.length === 0) {
        return { writes: [], errorCode: 'notSupported' }
      }
      return {
        writes,
        pendingState: {
          thermostatTemperatureSetpointLow: low,
          thermostatTemperatureSetpointHigh: high,
        },
      }
    }

    case 'action.devices.commands.ThermostatSetMode': {
      const mode = String(params.thermostatMode ?? '').toLowerCase()
      if (mapped.isHeaterCooler) {
        if (mode === 'off') {
          return { writes: [{ type: 'Active', value: 0 }], pendingState: { on: false, thermostatMode: 'off' } }
        }
        const hcMap: Record<string, number> = { heatcool: 0, auto: 0, heat: 1, cool: 2 }
        if (!(mode in hcMap)) {
          return { writes: [], errorCode: 'notSupported' }
        }
        return {
          writes: [
            { type: 'Active', value: 1 },
            { type: 'TargetHeaterCoolerState', value: hcMap[mode] },
          ],
          pendingState: { on: true, thermostatMode: mode === 'auto' ? 'heatcool' : mode },
        }
      }
      const tMap: Record<string, number> = { off: 0, heat: 1, cool: 2, heatcool: 3, auto: 3 }
      if (!(mode in tMap)) {
        return { writes: [], errorCode: 'notSupported' }
      }
      return {
        writes: [{ type: 'TargetHeatingCoolingState', value: tMap[mode] }],
        pendingState: { thermostatMode: mode === 'auto' ? 'heatcool' : mode },
      }
    }

    case 'action.devices.commands.OpenClose': {
      const openPercent = clamp(Math.round(Number(params.openPercent ?? 0)), 0, 100)
      if (service.type === 'GarageDoorOpener') {
        if (openPercent > 0) {
          const pinCheck = checkPinChallenge(config, challenge)
          if (!pinCheck.ok) {
            return { writes: [], challengeNeeded: { type: pinCheck.type } }
          }
        }
        // HAP TargetDoorState: 0=OPEN, 1=CLOSED
        return {
          writes: [{ type: 'TargetDoorState', value: openPercent > 0 ? 0 : 1 }],
          pendingState: { openPercent: openPercent > 0 ? 100 : 0 },
        }
      }
      if (!hasChar(service, 'TargetPosition')) {
        return { writes: [], errorCode: 'notSupported' }
      }
      return {
        writes: [{ type: 'TargetPosition', value: openPercent }],
        pendingState: { openPercent },
      }
    }

    case 'action.devices.commands.LockUnlock': {
      const lock = Boolean(params.lock)
      if (!lock) {
        const pinCheck = checkPinChallenge(config, challenge)
        if (!pinCheck.ok) {
          return { writes: [], challengeNeeded: { type: pinCheck.type } }
        }
      }
      // HAP LockTargetState: 0=UNSECURED, 1=SECURED
      return {
        writes: [{ type: 'LockTargetState', value: lock ? 1 : 0 }],
        pendingState: { isLocked: lock },
      }
    }

    case 'action.devices.commands.ArmDisarm': {
      const arm = Boolean(params.arm)
      if (!arm) {
        const pinCheck = checkPinChallenge(config, challenge)
        if (!pinCheck.ok) {
          return { writes: [], challengeNeeded: { type: pinCheck.type } }
        }
        return {
          writes: [{ type: 'SecuritySystemTargetState', value: 3 }],
          pendingState: { isArmed: false },
        }
      }
      const level = String(params.armLevel ?? 'AWAY').toUpperCase()
      const levelMap: Record<string, number> = { STAY: 0, AWAY: 1, NIGHT: 2 }
      const target = levelMap[level] ?? 1
      return {
        writes: [{ type: 'SecuritySystemTargetState', value: target }],
        pendingState: { isArmed: true, currentArmLevel: level in levelMap ? level : 'AWAY' },
      }
    }

    default:
      return { writes: [], errorCode: 'functionNotSupported' }
  }
}
