import { describe, expect, it } from 'vitest'
import { hashPassword, verifyPassword } from '../src/auth/password.js'

describe('password hashing', () => {
  it('hashes and verifies a valid password with unique salts', () => {
    const h1 = hashPassword('super-secret-pass')
    const h2 = hashPassword('super-secret-pass')
    expect(h1).toMatch(/^scrypt\$[0-9a-f]+\$[0-9a-f]+$/)
    expect(h1).not.toBe(h2)
    expect(verifyPassword('super-secret-pass', h1)).toBe(true)
    expect(verifyPassword('super-secret-pass', h2)).toBe(true)
  })

  it('rejects wrong passwords and malformed hashes', () => {
    const hash = hashPassword('correct-horse-battery-staple')
    expect(verifyPassword('wrong-password', hash)).toBe(false)
    expect(verifyPassword('', hash)).toBe(false)
    expect(verifyPassword('test', 'plain$abc$def')).toBe(false)
    expect(verifyPassword('test', 'scrypt$nothex$nothex')).toBe(false)
    expect(verifyPassword('test', 'scrypt$aa$bb')).toBe(false)
    expect(verifyPassword('test', '')).toBe(false)
  })

  it('throws on empty password during hashing', () => {
    expect(() => hashPassword('')).toThrow()
  })
})
