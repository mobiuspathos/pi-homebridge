export function clamp(value: number, min: number, max: number): number {
  if (Number.isNaN(value)) {
    return min
  }
  return Math.min(max, Math.max(min, value))
}

export function miredsToKelvin(mireds: number): number {
  const safe = Math.max(1, mireds)
  return Math.round(1_000_000 / safe)
}

export function kelvinToMireds(kelvin: number, minMireds = 140, maxMireds = 500): number {
  const safe = Math.max(100, kelvin)
  return clamp(Math.round(1_000_000 / safe), minMireds, maxMireds)
}
