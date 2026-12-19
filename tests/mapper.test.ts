import type { CharacteristicType, ServiceType } from '@homebridge/hap-client'
import { describe, expect, it } from 'vitest'
import { ConfigSchema, type AppConfig } from '../src/config.js'
import {
  computeStableDeviceId,
  mapGoogleCommandToHapWrites,
  mapServiceToGoogleDevice,
  mapServiceToGoogleState,
} from '../src/mapper/hapToGoogle.js'

function makeConfig(overrides: Record<string, unknown> = {}): AppConfig {
  return ConfigSchema.parse({
    homebridge: { pin: '031-45-154' },
    google: { projectId: 'proj-1' },
    oauth: {
      clientId: 'client-id-1234',
      clientSecret: 'client-secret-1234567890',
      username: 'admin',
      passwordHash: 'scrypt$00$00',
    },
    ...overrides,
  })
}

function makeChar(type: string, value: number | string | boolean, extra: Partial<CharacteristicType> = {}): CharacteristicType {
  return {
    aid: 1,
    iid: 10,
    uuid: `uuid-${type}`,
    type,
    serviceType: 'Test',
    serviceName: 'Test',
    description: type,
    value,
    format: typeof value === 'boolean' ? 'bool' : typeof value === 'number' ? 'float' : 'string',
    perms: ['pr', 'pw', 'ev'],
    canRead: true,
    canWrite: true,
    ev: true,
    ...extra,
  }
}

function makeService(
  type: string,
  serviceName: string,
  chars: Record<string, number | string | boolean>,
  opts: {
    username?: string
    serial?: string
    aid?: number
    iid?: number
    charMeta?: Record<string, Partial<CharacteristicType>>
  } = {},
): ServiceType {
  const serviceCharacteristics = Object.entries(chars).map(([k, v], i) =>
    makeChar(k, v, { iid: 10 + i, ...(opts.charMeta?.[k] ?? {}) }),
  )
  return {
    aid: opts.aid ?? 1,
    iid: opts.iid ?? 1,
    uuid: `svc-${type}`,
    type,
    humanType: type,
    serviceName,
    serviceCharacteristics,
    accessoryInformation: {
      Manufacturer: 'Acme',
      Model: 'M1',
      'Serial Number': opts.serial ?? `SN-${serviceName}`,
    },
    values: { ...chars },
    instance: {
      name: 'homebridge',
      displayName: 'Homebridge',
      ipAddress: '127.0.0.1',
      port: 51826,
      username: opts.username ?? 'CC:22:3D:E3:CE:30',
      connectionFailedCount: 0,
      services: [],
      configurationNumber: '1',
    },
  }
}

describe('HAP to Google mapper', () => {
  it('computes deterministic stable device IDs unaffected by aid/iid when serial is valid', () => {
    const s1 = makeService('Switch', 'Desk Lamp', { On: false }, { serial: 'ABC-123', aid: 2, iid: 3 })
    const s2 = makeService('Switch', 'Desk Lamp', { On: true }, { serial: 'ABC-123', aid: 9, iid: 14 })
    expect(computeStableDeviceId(s1)).toBe(computeStableDeviceId(s2))
    expect(computeStableDeviceId(s1)).toMatch(/^hb-[0-9a-f]{16}$/)
  })

  it('maps Switch, Outlet, TV, WindowCovering, Door, Window, and sensors', () => {
    const cfg = makeConfig({ options: { forceFahrenheit: true, showHeaterCoolerAsACUnit: true } })
    const cases: Array<[ServiceType, string]> = [
      [makeService('Switch', 'Desk Switch', { On: true }), 'action.devices.types.SWITCH'],
      [makeService('Outlet', 'Coffee Outlet', { On: false }), 'action.devices.types.OUTLET'],
      [makeService('Television', 'Living TV', { Active: 1 }), 'action.devices.types.TV'],
      [makeService('WindowCovering', 'Blinds', { CurrentPosition: 50, TargetPosition: 50 }), 'action.devices.types.BLINDS'],
      [makeService('Door', 'Patio Door', { CurrentPosition: 0, TargetPosition: 0 }), 'action.devices.types.DOOR'],
      [makeService('Window', 'Attic Window', { CurrentPosition: 100, TargetPosition: 100 }), 'action.devices.types.WINDOW'],
      [makeService('TemperatureSensor', 'Patio Temp', { CurrentTemperature: 21.5 }), 'action.devices.types.SENSOR'],
      [makeService('HumiditySensor', 'Bath Humidity', { CurrentRelativeHumidity: 55 }), 'action.devices.types.SENSOR'],
      [makeService('ContactSensor', 'Back Door Contact', { ContactSensorState: 1 }), 'action.devices.types.SENSOR'],
      [makeService('MotionSensor', 'Hall Motion', { MotionDetected: true }), 'action.devices.types.SENSOR'],
      [makeService('SmokeSensor', 'Kitchen Smoke', { SmokeDetected: 0 }), 'action.devices.types.SENSOR'],
      [makeService('CarbonMonoxideSensor', 'Hall CO', { CarbonMonoxideDetected: 1 }), 'action.devices.types.SENSOR'],
      [makeService('Doorbell', 'Front Bell', { ProgrammableSwitchEvent: 0 }), 'action.devices.types.DOORBELL'],
    ]
    for (const [svc, expectedType] of cases) {
      const mapped = mapServiceToGoogleDevice(svc, cfg)
      expect(mapped, svc.type).not.toBeNull()
      expect(mapped!.sync.type).toBe(expectedType)
      const state = mapServiceToGoogleState(svc, mapped!, cfg)
      expect(state.online).toBe(true)
    }
  })

  it('converts Lightbulb HSV 0..1 <-> 0..100 and Kelvin <-> mireds', () => {
    const cfg = makeConfig()
    const bulb = makeService(
      'Lightbulb',
      'Office Lamp',
      { On: true, Brightness: 80, Hue: 120, Saturation: 50, ColorTemperature: 250 },
      { charMeta: { ColorTemperature: { minValue: 140, maxValue: 500 } } },
    )
    const mapped = mapServiceToGoogleDevice(bulb, cfg)!
    expect(mapped.sync.traits).toContain('action.devices.traits.ColorSetting')
    const state = mapServiceToGoogleState(bulb, mapped, cfg)
    expect(state.brightness).toBe(80)
    expect((state.color as { spectrumHsv: { saturation: number; value: number } }).spectrumHsv.saturation).toBeCloseTo(0.5)
    expect((state.color as { spectrumHsv: { saturation: number; value: number } }).spectrumHsv.value).toBeCloseTo(0.8)
    expect((state.color as { temperatureK: number }).temperatureK).toBe(4000)

    const hsvCmd = mapGoogleCommandToHapWrites(
      { command: 'action.devices.commands.ColorAbsolute', params: { color: { spectrumHsv: { hue: 240, saturation: 0.75, value: 0.6 } } } },
      bulb,
      mapped,
      cfg,
    )
    expect(hsvCmd.writes).toEqual([
      { type: 'On', value: true },
      { type: 'Hue', value: 240 },
      { type: 'Saturation', value: 75 },
      { type: 'Brightness', value: 60 },
    ])

    const kCmd = mapGoogleCommandToHapWrites(
      { command: 'action.devices.commands.ColorAbsolute', params: { color: { temperature: 2000 } } },
      bulb,
      mapped,
      cfg,
    )
    expect(kCmd.writes).toEqual([
      { type: 'On', value: true },
      { type: 'ColorTemperature', value: 500 },
    ])
  })

  it('maps Fan/Fanv2 speeds and reverse direction', () => {
    const cfg = makeConfig()
    const fan = makeService(
      'Fanv2',
      'Bedroom Fan',
      { Active: 1, RotationSpeed: 66, RotationDirection: 0 },
      { charMeta: { RotationSpeed: { minStep: 33.33 } } },
    )
    const mapped = mapServiceToGoogleDevice(fan, cfg)!
    expect(mapped.sync.type).toBe('action.devices.types.FAN')
    expect(mapped.fanSpeeds?.map((s) => s.name)).toEqual(['low', 'medium', 'high'])
    const state = mapServiceToGoogleState(fan, mapped, cfg)
    expect(state.currentFanSpeedSetting).toBe('medium')

    const speedWrite = mapGoogleCommandToHapWrites(
      { command: 'action.devices.commands.SetFanSpeed', params: { fanSpeed: 'high' } },
      fan,
      mapped,
      cfg,
    )
    expect(speedWrite.writes).toEqual([
      { type: 'Active', value: 1 },
      { type: 'RotationSpeed', value: 100 },
    ])

    const revWrite = mapGoogleCommandToHapWrites({ command: 'action.devices.commands.Reverse' }, fan, mapped, cfg)
    expect(revWrite.writes).toEqual([{ type: 'RotationDirection', value: 1 }])
  })

  it('keeps Thermostat wire values in Celsius even when forceFahrenheit is true', () => {
    const cfg = makeConfig({ options: { forceFahrenheit: true, showHeaterCoolerAsACUnit: true } })
    const tstat = makeService('Thermostat', 'Hallway Thermostat', {
      CurrentTemperature: 21,
      TargetTemperature: 22,
      CurrentHeatingCoolingState: 1,
      TargetHeatingCoolingState: 1,
      TemperatureDisplayUnits: 0,
    })
    const mapped = mapServiceToGoogleDevice(tstat, cfg)!
    expect(mapped.sync.attributes?.thermostatTemperatureUnit).toBe('F')
    const state = mapServiceToGoogleState(tstat, mapped, cfg)
    expect(state.thermostatTemperatureAmbient).toBe(21)
    expect(state.thermostatTemperatureSetpoint).toBe(22)

    const heater = makeService('HeaterCooler', 'Study AC', {
      Active: 1,
      CurrentTemperature: 23,
      TargetHeaterCoolerState: 2,
      HeatingThresholdTemperature: 18,
      CoolingThresholdTemperature: 22,
    })
    const hMapped = mapServiceToGoogleDevice(heater, cfg)!
    expect(hMapped.sync.type).toBe('action.devices.types.AC_UNIT')
    const setPoint = mapGoogleCommandToHapWrites(
      { command: 'action.devices.commands.ThermostatTemperatureSetpoint', params: { thermostatTemperatureSetpoint: 21 } },
      heater,
      hMapped,
      cfg,
    )
    expect(setPoint.writes).toEqual([{ type: 'CoolingThresholdTemperature', value: 21 }])
  })

  it('hides security devices without 2FA PIN and enforces PIN challenges when configured', () => {
    const noPinCfg = makeConfig()
    const lock = makeService('LockMechanism', 'Front Lock', { LockCurrentState: 1, LockTargetState: 1 })
    const garage = makeService('GarageDoorOpener', 'Main Garage', { CurrentDoorState: 1, TargetDoorState: 1 })
    const alarm = makeService('SecuritySystem', 'House Alarm', { SecuritySystemCurrentState: 3, SecuritySystemTargetState: 3 })
    expect(mapServiceToGoogleDevice(lock, noPinCfg)).toBeNull()
    expect(mapServiceToGoogleDevice(garage, noPinCfg)).toBeNull()
    expect(mapServiceToGoogleDevice(alarm, noPinCfg)).toBeNull()

    const pinCfg = makeConfig({ security: { twoFactorAuthPin: '4829' } })
    const lockM = mapServiceToGoogleDevice(lock, pinCfg)!
    const garageM = mapServiceToGoogleDevice(garage, pinCfg)!
    const alarmM = mapServiceToGoogleDevice(alarm, pinCfg)!

    // Locking requires no PIN
    expect(mapGoogleCommandToHapWrites({ command: 'action.devices.commands.LockUnlock', params: { lock: true } }, lock, lockM, pinCfg).writes)
      .toEqual([{ type: 'LockTargetState', value: 1 }])

    // Unlocking without PIN / wrong PIN / right PIN
    expect(mapGoogleCommandToHapWrites({ command: 'action.devices.commands.LockUnlock', params: { lock: false } }, lock, lockM, pinCfg).challengeNeeded)
      .toEqual({ type: 'pinNeeded' })
    expect(mapGoogleCommandToHapWrites({ command: 'action.devices.commands.LockUnlock', params: { lock: false } }, lock, lockM, pinCfg, { pin: '0000' }).challengeNeeded)
      .toEqual({ type: 'challengeFailedPinNeeded' })
    expect(mapGoogleCommandToHapWrites({ command: 'action.devices.commands.LockUnlock', params: { lock: false } }, lock, lockM, pinCfg, { pin: '4829' }).writes)
      .toEqual([{ type: 'LockTargetState', value: 0 }])

    // Garage open requires PIN; close does not
    expect(mapGoogleCommandToHapWrites({ command: 'action.devices.commands.OpenClose', params: { openPercent: 100 } }, garage, garageM, pinCfg).challengeNeeded)
      .toEqual({ type: 'pinNeeded' })
    expect(mapGoogleCommandToHapWrites({ command: 'action.devices.commands.OpenClose', params: { openPercent: 0 } }, garage, garageM, pinCfg).writes)
      .toEqual([{ type: 'TargetDoorState', value: 1 }])

    // Security disarm requires PIN
    expect(mapGoogleCommandToHapWrites({ command: 'action.devices.commands.ArmDisarm', params: { arm: false } }, alarm, alarmM, pinCfg).challengeNeeded)
      .toEqual({ type: 'pinNeeded' })
    expect(mapGoogleCommandToHapWrites({ command: 'action.devices.commands.ArmDisarm', params: { arm: true, armLevel: 'NIGHT' } }, alarm, alarmM, pinCfg).writes)
      .toEqual([{ type: 'SecuritySystemTargetState', value: 2 }])
  })

  it('applies instanceAllowList, instanceDenyList, accessoryFilter, inverse, and roomHints', () => {
    const cfg = makeConfig({
      filters: {
        instanceAllowList: ['CC:22:3D:E3:CE:30'],
        accessoryFilter: ['^Keep '],
        accessoryFilterInverse: true,
      },
      options: {
        roomHints: { kitchen: 'Kitchen' },
      },
    })
    const allowed = makeService('Switch', 'Keep Kitchen Plug', { On: false })
    const wrongName = makeService('Switch', 'Skip Lamp', { On: false })
    const wrongMac = makeService('Switch', 'Keep Other', { On: false }, { username: 'AA:BB:CC:DD:EE:FF' })

    const mapped = mapServiceToGoogleDevice(allowed, cfg)
    expect(mapped?.sync.roomHint).toBe('Kitchen')
    expect(mapServiceToGoogleDevice(wrongName, cfg)).toBeNull()
    expect(mapServiceToGoogleDevice(wrongMac, cfg)).toBeNull()

    const denyCfg = makeConfig({
      filters: { instanceDenyList: ['CC:22:3D:E3:CE:30'] },
    })
    expect(mapServiceToGoogleDevice(allowed, denyCfg)).toBeNull()
  })
})
