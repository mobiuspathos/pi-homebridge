import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto'

const SCRYPT_KEY_LEN = 64
const SCRYPT_SALT_LEN = 16
const SCRYPT_PARAMS = { N: 16384, r: 8, p: 1 }

export function hashPassword(plain: string): string {
  if (!plain || plain.length === 0) {
    throw new Error('Password must not be empty')
  }
  const salt = randomBytes(SCRYPT_SALT_LEN)
  const derived = scryptSync(plain, salt, SCRYPT_KEY_LEN, SCRYPT_PARAMS)
  return `scrypt$${salt.toString('hex')}$${derived.toString('hex')}`
}

export function verifyPassword(plain: string, stored: string): boolean {
  if (typeof plain !== 'string' || typeof stored !== 'string') {
    return false
  }
  const parts = stored.split('$')
  if (parts.length !== 3 || parts[0] !== 'scrypt') {
    return false
  }
  const [, saltHex, hashHex] = parts
  if (!saltHex || !hashHex || !/^[0-9a-f]+$/i.test(saltHex) || !/^[0-9a-f]+$/i.test(hashHex)) {
    return false
  }
  if (saltHex.length % 2 !== 0 || hashHex.length % 2 !== 0) {
    return false
  }
  const salt = Buffer.from(saltHex, 'hex')
  const expected = Buffer.from(hashHex, 'hex')
  if (salt.length === 0 || expected.length === 0) {
    return false
  }
  let derived: Buffer
  try {
    derived = scryptSync(plain, salt, expected.length, SCRYPT_PARAMS)
  } catch {
    return false
  }
  if (derived.length !== expected.length) {
    return false
  }
  return timingSafeEqual(derived, expected)
}
