import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { OAuthService } from '../src/auth/oauth.js'
import { hashPassword } from '../src/auth/password.js'
import { ConfigSchema, type AppConfig } from '../src/config.js'
import { Logger } from '../src/logger.js'

function readBody(req: NodeJS.ReadableStream): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

async function startOAuthServer(oauth: OAuthService): Promise<{ server: Server; baseUrl: string }> {
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost')
    if (req.method === 'GET' && url.pathname === '/oauth/authorize') {
      oauth.handleAuthorizeGet(url, res)
      return
    }
    if (req.method === 'POST' && url.pathname === '/oauth/authorize') {
      oauth.handleAuthorizePost(req, res, await readBody(req))
      return
    }
    if (req.method === 'POST' && url.pathname === '/oauth/token') {
      await oauth.handleTokenPost(req, res, await readBody(req))
      return
    }
    if (req.method === 'GET' && url.pathname === '/oauth/userinfo') {
      oauth.handleUserInfoGet(req, res)
      return
    }
    res.writeHead(404).end()
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address() as { port: number }
  return { server, baseUrl: `http://127.0.0.1:${addr.port}` }
}

function extractInputValue(html: string, name: string): string {
  const re = new RegExp(`name="${name}" value="([^"]*)"`)
  const m = html.match(re)
  return m ? m[1] : ''
}

describe('OAuthService', () => {
  let tmpDir: string
  let config: AppConfig
  let nowMs: number
  const password = 'test-oauth-password-123'
  const projectId = 'my-home-proj'
  const redirectUri = `https://oauth-redirect.googleusercontent.com/r/${projectId}`

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'hb-oauth-test-'))
    nowMs = Date.now()
    config = ConfigSchema.parse({
      server: { dataDir: tmpDir },
      homebridge: { pin: '031-45-154' },
      google: { projectId, agentUserId: 'owner-1' },
      oauth: {
        clientId: 'hb-client-id-1234',
        clientSecret: 'hb-client-secret-1234567890',
        username: 'admin',
        passwordHash: hashPassword(password),
        accessTokenTtlSeconds: 60,
      },
    })
  })

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true })
  })

  async function completeLogin(baseUrl: string, state: string, user = 'admin', pass = password) {
    const getRes = await fetch(
      `${baseUrl}/oauth/authorize?client_id=${encodeURIComponent(config.oauth.clientId)}&redirect_uri=${encodeURIComponent(redirectUri)}&response_type=code&state=${encodeURIComponent(state)}`,
    )
    expect(getRes.status).toBe(200)
    const html = await getRes.text()
    expect(html).toContain('authorizing Google to control your Homebridge devices')
    const csrf = extractInputValue(html, 'csrf')
    const cookie = (getRes.headers.get('set-cookie') ?? '').split(';')[0]

    const postRes = await fetch(`${baseUrl}/oauth/authorize`, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Cookie: cookie,
      },
      body: new URLSearchParams({
        client_id: config.oauth.clientId,
        redirect_uri: redirectUri,
        state,
        scope: 'email name',
        response_type: 'code',
        csrf,
        username: user,
        password: pass,
      }).toString(),
    })
    return postRes
  }

  it('rejects disallowed redirect_uri', async () => {
    const oauth = new OAuthService(config, new Logger(), () => nowMs)
    const { server, baseUrl } = await startOAuthServer(oauth)
    try {
      const res = await fetch(
        `${baseUrl}/oauth/authorize?client_id=${encodeURIComponent(config.oauth.clientId)}&redirect_uri=${encodeURIComponent('https://evil.example.com/cb')}&response_type=code&state=abc`,
      )
      expect(res.status).toBe(400)
    } finally {
      server.close()
    }
  })

  it('runs auth code flow (form auth), preserves state verbatim, refreshes, persists, and revokes', async () => {
    const oauth = new OAuthService(config, new Logger(), () => nowMs)
    await oauth.init()
    const { server, baseUrl } = await startOAuthServer(oauth)
    try {
      const trickyState = 'abc+/=123:xyz state!'
      const loginRes = await completeLogin(baseUrl, trickyState)
      expect(loginRes.status).toBe(302)
      const loc = new URL(loginRes.headers.get('location')!)
      expect(loc.origin + loc.pathname).toBe(redirectUri)
      expect(loc.searchParams.get('state')).toBe(trickyState)
      const code = loc.searchParams.get('code')!
      expect(code.length).toBeGreaterThan(20)

      // Exchange code via form body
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
      expect(tokRes.status).toBe(200)
      const tok = (await tokRes.json()) as { access_token: string; refresh_token: string; expires_in: number }
      expect(tok.expires_in).toBe(60)
      expect(oauth.isLinked()).toBe(true)

      // Replaying the same authorization code must fail
      const replayRes = await fetch(`${baseUrl}/oauth/token`, {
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
      expect(replayRes.status).toBe(400)

      // Userinfo succeeds with valid Bearer token
      const uiRes = await fetch(`${baseUrl}/oauth/userinfo`, {
        headers: { Authorization: `Bearer ${tok.access_token}` },
      })
      expect(uiRes.status).toBe(200)
      const ui = (await uiRes.json()) as { sub: string }
      expect(ui.sub).toBe('owner-1')

      // Advance past expiry -> access token rejected
      nowMs += 61_000
      expect(oauth.validateAccessToken(`Bearer ${tok.access_token}`)).toBeNull()

      // Reload fresh instance from disk to verify persistence across restart
      const oauth2 = new OAuthService(config, new Logger(), () => nowMs)
      await oauth2.init()
      expect(oauth2.isLinked()).toBe(true)
      const { server: server2, baseUrl: baseUrl2 } = await startOAuthServer(oauth2)
      try {
        // Refresh token exchange via HTTP Basic Auth header
        const basic = Buffer.from(`${config.oauth.clientId}:${config.oauth.clientSecret}`).toString('base64')
        const refreshRes = await fetch(`${baseUrl2}/oauth/token`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            Authorization: `Basic ${basic}`,
          },
          body: new URLSearchParams({
            grant_type: 'refresh_token',
            refresh_token: tok.refresh_token,
          }).toString(),
        })
        expect(refreshRes.status).toBe(200)
        const refreshed = (await refreshRes.json()) as { access_token: string }
        expect(oauth2.validateAccessToken(`Bearer ${refreshed.access_token}`)).toEqual({ agentUserId: 'owner-1' })

        // DISCONNECT revocation clears tokens
        await oauth2.revokeUser('owner-1')
        expect(oauth2.isLinked()).toBe(false)
        expect(oauth2.validateAccessToken(`Bearer ${refreshed.access_token}`)).toBeNull()
      } finally {
        server2.close()
      }
    } finally {
      server.close()
    }
  })

  it('rate limits repeated failed login attempts', async () => {
    const oauth = new OAuthService(config, new Logger(), () => nowMs)
    const { server, baseUrl } = await startOAuthServer(oauth)
    try {
      for (let i = 0; i < 10; i += 1) {
        const res = await completeLogin(baseUrl, 's', 'admin', 'wrong-pass')
        expect(res.status).toBe(401)
      }
      const blocked = await completeLogin(baseUrl, 's', 'admin', password)
      expect(blocked.status).toBe(429)
    } finally {
      server.close()
    }
  })
})
