import { createVerify, generateKeyPairSync } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { HomeGraphClient, signServiceAccountJwt } from '../src/google/homegraph.js'
import { Logger } from '../src/logger.js'

describe('HomeGraphClient', () => {
  let tmpDir: string
  let privateKey: string
  let publicKey: string
  let saPath: string

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'hb-hg-test-'))
    const pair = generateKeyPairSync('rsa', { modulusLength: 2048 })
    privateKey = pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    publicKey = pair.publicKey.export({ type: 'spki', format: 'pem' }).toString()
    saPath = path.join(tmpDir, 'service-account.json')
    await writeFile(
      saPath,
      JSON.stringify({
        client_email: 'hb@test-proj.iam.gserviceaccount.com',
        private_key: privateKey,
        token_uri: 'https://oauth2.googleapis.com/token',
      }),
    )
  })

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true })
  })

  it('signs a valid RS256 JWT verifiable with the matching public key', () => {
    const jwt = signServiceAccountJwt(
      { client_email: 'hb@test-proj.iam.gserviceaccount.com', private_key: privateKey },
      1700000000,
    )
    const [headerB64, claimsB64, sigB64] = jwt.split('.')
    expect(sigB64).toBeTruthy()
    const verifier = createVerify('RSA-SHA256')
    verifier.update(`${headerB64}.${claimsB64}`)
    verifier.end()
    expect(verifier.verify(publicKey, Buffer.from(sigB64, 'base64url'))).toBe(true)

    const claims = JSON.parse(Buffer.from(claimsB64, 'base64url').toString('utf8')) as {
      iss: string
      scope: string
      iat: number
      exp: number
    }
    expect(claims.iss).toBe('hb@test-proj.iam.gserviceaccount.com')
    expect(claims.scope).toBe('https://www.googleapis.com/auth/homegraph')
    expect(claims.exp - claims.iat).toBe(3600)
  })

  it('exchanges JWT once, caches token, and calls reportState and requestSync', async () => {
    const mockFetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const target = String(url)
      if (target.includes('oauth2.googleapis.com/token')) {
        return new Response(JSON.stringify({ access_token: 'hg-access-tok', expires_in: 3600 }), { status: 200 })
      }
      expect((init?.headers as Record<string, string>)?.Authorization).toBe('Bearer hg-access-tok')
      return new Response('{}', { status: 200 })
    })

    const client = new HomeGraphClient(saPath, new Logger(), mockFetch as unknown as typeof fetch, () => 1_700_000_000_000)
    await client.init()
    expect(client.isEnabled()).toBe(true)

    expect(await client.reportState('owner-1', { 'hb-1': { on: true, online: true } })).toBe(true)
    expect(await client.requestSync('owner-1')).toBe(true)

    // Token exchange called only once, then reportState + requestSync
    expect(mockFetch).toHaveBeenCalledTimes(3)
    expect(String(mockFetch.mock.calls[1][0])).toContain('reportStateAndNotification')
    expect(String(mockFetch.mock.calls[2][0])).toContain('requestSync')
  })

  it('acts as a no-op when service account file is missing', async () => {
    const client = new HomeGraphClient(path.join(tmpDir, 'missing.json'), new Logger())
    await client.init()
    expect(client.isEnabled()).toBe(false)
    expect(await client.reportState('owner-1', {})).toBe(false)
    expect(await client.requestSync('owner-1')).toBe(false)
  })
})
