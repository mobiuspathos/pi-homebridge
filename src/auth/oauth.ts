import { randomBytes, timingSafeEqual } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import path from 'node:path'
import type { AppConfig } from '../config.js'
import type { Logger } from '../logger.js'
import { verifyPassword } from './password.js'

interface AuthCodeRecord {
  code: string
  clientId: string
  redirectUri: string
  agentUserId: string
  expiresAt: number
}

interface AccessTokenRecord {
  token: string
  agentUserId: string
  clientId: string
  expiresAt: number
}

interface RefreshTokenRecord {
  token: string
  agentUserId: string
  clientId: string
  createdAt: number
}

interface PersistedTokenStore {
  linked: boolean
  agentUserId: string
  accessTokens: AccessTokenRecord[]
  refreshTokens: RefreshTokenRecord[]
}

interface RateLimitEntry {
  failures: number
  windowStart: number
}

const AUTH_CODE_TTL_MS = 10 * 60 * 1000
const RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000
const RATE_LIMIT_MAX_FAILURES = 10

function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8')
  const bufB = Buffer.from(b, 'utf8')
  if (bufA.length !== bufB.length) {
    return false
  }
  return timingSafeEqual(bufA, bufB)
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const cookies: Record<string, string> = {}
  if (!cookieHeader) {
    return cookies
  }
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=')
    if (idx <= 0) {
      continue
    }
    const key = part.slice(0, idx).trim()
    const val = part.slice(idx + 1).trim()
    try {
      cookies[key] = decodeURIComponent(val)
    } catch {
      cookies[key] = val
    }
  }
  return cookies
}

function extractClientCredentials(
  headers: IncomingMessage['headers'],
  params: Record<string, string>,
): { clientId?: string; clientSecret?: string } {
  const authHeader = headers.authorization
  if (typeof authHeader === 'string' && authHeader.toLowerCase().startsWith('basic ')) {
    const encoded = authHeader.slice(6).trim()
    try {
      const decoded = Buffer.from(encoded, 'base64').toString('utf8')
      const sep = decoded.indexOf(':')
      if (sep >= 0) {
        return {
          clientId: decodeURIComponent(decoded.slice(0, sep)),
          clientSecret: decodeURIComponent(decoded.slice(sep + 1)),
        }
      }
    } catch {
      return {}
    }
  }
  return {
    clientId: params.client_id,
    clientSecret: params.client_secret,
  }
}

export function parseRequestBodyParams(rawBody: string, contentType: string | undefined): Record<string, string> {
  const trimmed = rawBody.trim()
  if (!trimmed) {
    return {}
  }
  const ct = (contentType ?? '').toLowerCase()
  if (ct.includes('application/json') || trimmed.startsWith('{')) {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>
    const out: Record<string, string> = {}
    for (const [k, v] of Object.entries(parsed)) {
      if (v !== undefined && v !== null) {
        out[k] = String(v)
      }
    }
    return out
  }
  const sp = new URLSearchParams(rawBody)
  const out: Record<string, string> = {}
  for (const [k, v] of sp.entries()) {
    out[k] = v
  }
  return out
}

function renderLoginPage(opts: {
  clientId: string
  redirectUri: string
  state: string
  scope: string
  csrfToken: string
  error?: string
}): string {
  const errorBlock = opts.error
    ? `<div class="error" role="alert">${escapeHtml(opts.error)}</div>`
    : ''
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Link Homebridge to Google</title>
  <style>
    :root { color-scheme: light dark; font-family: system-ui, -apple-system, sans-serif; }
    body { margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center; background: #0f172a; color: #f8fafc; padding: 16px; }
    .card { width: 100%; max-width: 400px; background: #1e293b; border: 1px solid #334155; border-radius: 16px; padding: 28px; box-shadow: 0 20px 40px rgba(0,0,0,0.35); }
    .badge { display: inline-flex; align-items: center; gap: 8px; font-weight: 600; font-size: 14px; color: #38bdf8; margin-bottom: 12px; }
    h1 { font-size: 22px; margin: 0 0 8px; }
    p { font-size: 14px; line-height: 1.5; color: #cbd5e1; margin: 0 0 20px; }
    label { display: block; font-size: 13px; font-weight: 600; margin-bottom: 6px; color: #e2e8f0; }
    input[type="text"], input[type="password"] { width: 100%; box-sizing: border-box; padding: 10px 12px; border-radius: 8px; border: 1px solid #475569; background: #0f172a; color: #f8fafc; font-size: 15px; margin-bottom: 14px; }
    button { width: 100%; padding: 12px; border: 0; border-radius: 10px; background: #0284c7; color: #fff; font-size: 15px; font-weight: 600; cursor: pointer; }
    button:hover { background: #0369a1; }
    .consent { font-size: 12px; color: #94a3b8; margin-top: 14px; line-height: 1.45; }
    .error { background: rgba(239,68,68,0.18); border: 1px solid #ef4444; color: #fecaca; border-radius: 8px; padding: 10px 12px; font-size: 13px; margin-bottom: 16px; }
  </style>
</head>
<body>
  <main class="card">
    <div class="badge">pi-homebridge-google</div>
    <h1>Link Account to Google</h1>
    <p>Sign in with your local Homebridge bridge credentials to link this Raspberry Pi instance.</p>
    ${errorBlock}
    <form method="POST" action="/oauth/authorize" autocomplete="on">
      <input type="hidden" name="client_id" value="${escapeHtml(opts.clientId)}">
      <input type="hidden" name="redirect_uri" value="${escapeHtml(opts.redirectUri)}">
      <input type="hidden" name="state" value="${escapeHtml(opts.state)}">
      <input type="hidden" name="scope" value="${escapeHtml(opts.scope)}">
      <input type="hidden" name="response_type" value="code">
      <input type="hidden" name="csrf" value="${escapeHtml(opts.csrfToken)}">
      <label for="username">Username</label>
      <input id="username" name="username" type="text" required autocomplete="username">
      <label for="password">Password</label>
      <input id="password" name="password" type="password" required autocomplete="current-password">
      <button type="submit">Authorize Google</button>
    </form>
    <p class="consent">By signing in, you are authorizing Google to control your Homebridge devices.</p>
  </main>
</body>
</html>`
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Pragma': 'no-cache',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
  })
  res.end(body)
}

function sendHtml(res: ServerResponse, status: number, html: string, extraHeaders: Record<string, string> = {}): void {
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' https://oauth-redirect.googleusercontent.com https://oauth-redirect-sandbox.googleusercontent.com;",
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    ...extraHeaders,
  })
  res.end(html)
}

export class OAuthService {
  private readonly tokenFilePath: string
  private readonly allowedRedirectUris: Set<string>
  private readonly authCodes = new Map<string, AuthCodeRecord>()
  private readonly rateLimits = new Map<string, RateLimitEntry>()
  private store: PersistedTokenStore
  private persistChain: Promise<void> = Promise.resolve()

  constructor(
    private readonly config: AppConfig,
    private readonly logger: Logger,
    private readonly now: () => number = () => Date.now(),
  ) {
    this.tokenFilePath = path.join(config.server.dataDir, 'tokens.json')
    this.allowedRedirectUris = new Set<string>([
      `https://oauth-redirect.googleusercontent.com/r/${config.google.projectId}`,
      `https://oauth-redirect-sandbox.googleusercontent.com/r/${config.google.projectId}`,
      ...(config.oauth.extraRedirectUris ?? []),
    ])
    this.store = {
      linked: false,
      agentUserId: config.google.agentUserId,
      accessTokens: [],
      refreshTokens: [],
    }
  }

  async init(): Promise<void> {
    try {
      const text = await readFile(this.tokenFilePath, 'utf8')
      const parsed = JSON.parse(text) as Partial<PersistedTokenStore>
      const now = this.now()
      this.store = {
        linked: Boolean(parsed.linked),
        agentUserId: parsed.agentUserId || this.config.google.agentUserId,
        accessTokens: Array.isArray(parsed.accessTokens)
          ? parsed.accessTokens.filter((t) => t && typeof t.token === 'string' && t.expiresAt > now)
          : [],
        refreshTokens: Array.isArray(parsed.refreshTokens)
          ? parsed.refreshTokens.filter((t) => t && typeof t.token === 'string')
          : [],
      }
      this.logger.info('Loaded persisted OAuth token store', {
        linked: this.isLinked(),
        activeAccessTokens: this.store.accessTokens.length,
        refreshTokens: this.store.refreshTokens.length,
      })
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code
      if (code !== 'ENOENT') {
        this.logger.warn('Failed to load tokens.json; starting with empty store', {
          error: err instanceof Error ? err.message : String(err),
        })
      }
    }
  }

  private async persist(): Promise<void> {
    const dir = path.dirname(this.tokenFilePath)
    const tmpPath = `${this.tokenFilePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
    const payload = JSON.stringify(this.store, null, 2)
    this.persistChain = this.persistChain.then(async () => {
      await mkdir(dir, { recursive: true, mode: 0o700 })
      await writeFile(tmpPath, payload, { encoding: 'utf8', mode: 0o600 })
      await rename(tmpPath, this.tokenFilePath)
    })
    await this.persistChain
  }

  isLinked(): boolean {
    return this.store.linked && this.store.refreshTokens.length > 0
  }

  private isRateLimited(ip: string): boolean {
    const entry = this.rateLimits.get(ip)
    if (!entry) {
      return false
    }
    if (this.now() - entry.windowStart > RATE_LIMIT_WINDOW_MS) {
      this.rateLimits.delete(ip)
      return false
    }
    return entry.failures >= RATE_LIMIT_MAX_FAILURES
  }

  private recordFailure(ip: string): void {
    const now = this.now()
    const entry = this.rateLimits.get(ip)
    if (!entry || now - entry.windowStart > RATE_LIMIT_WINDOW_MS) {
      this.rateLimits.set(ip, { failures: 1, windowStart: now })
      return
    }
    entry.failures += 1
  }

  private clearFailures(ip: string): void {
    this.rateLimits.delete(ip)
  }

  private validateAuthRequestParams(params: {
    clientId: string
    redirectUri: string
    responseType: string
  }): string | null {
    if (!params.clientId || !safeEqual(params.clientId, this.config.oauth.clientId)) {
      return 'Invalid client_id'
    }
    if (!params.redirectUri || !this.allowedRedirectUris.has(params.redirectUri)) {
      return 'Invalid redirect_uri'
    }
    if (params.responseType !== 'code') {
      return 'Unsupported response_type (expected code)'
    }
    return null
  }

  handleAuthorizeGet(url: URL, res: ServerResponse): void {
    const clientId = url.searchParams.get('client_id') ?? ''
    const redirectUri = url.searchParams.get('redirect_uri') ?? ''
    const responseType = url.searchParams.get('response_type') ?? ''
    const state = url.searchParams.get('state') ?? ''
    const scope = url.searchParams.get('scope') ?? ''

    const error = this.validateAuthRequestParams({ clientId, redirectUri, responseType })
    if (error) {
      sendJson(res, 400, { error: 'invalid_request', error_description: error })
      return
    }

    const csrfToken = randomBytes(24).toString('base64url')
    sendHtml(
      res,
      200,
      renderLoginPage({ clientId, redirectUri, state, scope, csrfToken }),
      {
        'Set-Cookie': `hb_oauth_csrf=${encodeURIComponent(csrfToken)}; HttpOnly; SameSite=Lax; Path=/oauth/authorize; Max-Age=600`,
      },
    )
  }

  handleAuthorizePost(req: IncomingMessage, res: ServerResponse, rawBody: string): void {
    let params: Record<string, string>
    try {
      params = parseRequestBodyParams(rawBody, req.headers['content-type'])
    } catch {
      sendJson(res, 400, { error: 'invalid_request', error_description: 'Malformed request body' })
      return
    }

    const clientId = params.client_id ?? ''
    const redirectUri = params.redirect_uri ?? ''
    const responseType = params.response_type ?? 'code'
    const state = params.state ?? ''
    const scope = params.scope ?? ''
    const csrfField = params.csrf ?? ''
    const cookies = parseCookies(req.headers.cookie)
    const csrfCookie = cookies.hb_oauth_csrf ?? ''

    const paramError = this.validateAuthRequestParams({ clientId, redirectUri, responseType })
    if (paramError) {
      sendJson(res, 400, { error: 'invalid_request', error_description: paramError })
      return
    }

    if (!csrfField || !csrfCookie || !safeEqual(csrfField, csrfCookie)) {
      const freshCsrf = randomBytes(24).toString('base64url')
      sendHtml(
        res,
        403,
        renderLoginPage({
          clientId,
          redirectUri,
          state,
          scope,
          csrfToken: freshCsrf,
          error: 'Session check failed. Please try signing in again.',
        }),
        {
          'Set-Cookie': `hb_oauth_csrf=${encodeURIComponent(freshCsrf)}; HttpOnly; SameSite=Lax; Path=/oauth/authorize; Max-Age=600`,
        },
      )
      return
    }

    const clientIp =
      (typeof req.headers['x-forwarded-for'] === 'string'
        ? req.headers['x-forwarded-for'].split(',')[0]?.trim()
        : undefined) ||
      req.socket.remoteAddress ||
      'unknown'

    if (this.isRateLimited(clientIp)) {
      this.logger.warn('OAuth login rate limited', { clientIp })
      sendHtml(
        res,
        429,
        renderLoginPage({
          clientId,
          redirectUri,
          state,
          scope,
          csrfToken: csrfCookie,
          error: 'Too many failed attempts. Please wait 15 minutes and try again.',
        }),
      )
      return
    }

    const username = params.username ?? ''
    const password = params.password ?? ''
    const userOk = safeEqual(username, this.config.oauth.username)
    const passOk = verifyPassword(password, this.config.oauth.passwordHash)

    if (!userOk || !passOk) {
      this.recordFailure(clientIp)
      this.logger.warn('Failed OAuth login attempt', { clientIp })
      sendHtml(
        res,
        401,
        renderLoginPage({
          clientId,
          redirectUri,
          state,
          scope,
          csrfToken: csrfCookie,
          error: 'Invalid username or password.',
        }),
      )
      return
    }

    this.clearFailures(clientIp)
    const code = randomBytes(32).toString('base64url')
    this.pruneExpiredCodes()
    this.authCodes.set(code, {
      code,
      clientId,
      redirectUri,
      agentUserId: this.config.google.agentUserId,
      expiresAt: this.now() + AUTH_CODE_TTL_MS,
    })

    const redirect = new URL(redirectUri)
    redirect.searchParams.set('code', code)
    if (state) {
      redirect.searchParams.set('state', state)
    }

    this.logger.info('Issued OAuth authorization code', { agentUserId: this.config.google.agentUserId })
    res.writeHead(302, {
      Location: redirect.toString(),
      'Cache-Control': 'no-store',
      'Set-Cookie': 'hb_oauth_csrf=; HttpOnly; SameSite=Lax; Path=/oauth/authorize; Max-Age=0',
    })
    res.end()
  }

  async handleTokenPost(req: IncomingMessage, res: ServerResponse, rawBody: string): Promise<void> {
    let params: Record<string, string>
    try {
      params = parseRequestBodyParams(rawBody, req.headers['content-type'])
    } catch {
      sendJson(res, 400, { error: 'invalid_request', error_description: 'Malformed request body' })
      return
    }

    const { clientId, clientSecret } = extractClientCredentials(req.headers, params)
    if (
      !clientId ||
      !clientSecret ||
      !safeEqual(clientId, this.config.oauth.clientId) ||
      !safeEqual(clientSecret, this.config.oauth.clientSecret)
    ) {
      this.logger.warn('Rejected OAuth token request: invalid client credentials')
      sendJson(res, 400, { error: 'invalid_client' })
      return
    }

    const grantType = params.grant_type
    const now = this.now()
    const ttl = this.config.oauth.accessTokenTtlSeconds

    if (grantType === 'authorization_code') {
      const code = params.code ?? ''
      const redirectUri = params.redirect_uri ?? ''
      const record = this.authCodes.get(code)
      this.authCodes.delete(code)

      if (
        !record ||
        record.expiresAt <= now ||
        !safeEqual(record.clientId, clientId) ||
        !safeEqual(record.redirectUri, redirectUri)
      ) {
        this.logger.warn('Rejected authorization_code exchange: invalid or expired code')
        sendJson(res, 400, { error: 'invalid_grant' })
        return
      }

      const accessToken = randomBytes(32).toString('base64url')
      const refreshToken = randomBytes(32).toString('base64url')
      this.store.accessTokens = this.store.accessTokens.filter((t) => t.expiresAt > now)
      this.store.accessTokens.push({
        token: accessToken,
        agentUserId: record.agentUserId,
        clientId,
        expiresAt: now + ttl * 1000,
      })
      this.store.refreshTokens.push({
        token: refreshToken,
        agentUserId: record.agentUserId,
        clientId,
        createdAt: now,
      })
      this.store.linked = true
      await this.persist()

      this.logger.info('OAuth account linked; issued access and refresh tokens', {
        agentUserId: record.agentUserId,
      })
      sendJson(res, 200, {
        token_type: 'Bearer',
        access_token: accessToken,
        refresh_token: refreshToken,
        expires_in: ttl,
      })
      return
    }

    if (grantType === 'refresh_token') {
      const refreshToken = params.refresh_token ?? ''
      const match = this.store.refreshTokens.find(
        (t) => safeEqual(t.token, refreshToken) && safeEqual(t.clientId, clientId),
      )
      if (!match) {
        this.logger.warn('Rejected refresh_token exchange: unknown refresh token')
        sendJson(res, 400, { error: 'invalid_grant' })
        return
      }

      const accessToken = randomBytes(32).toString('base64url')
      this.store.accessTokens = this.store.accessTokens.filter((t) => t.expiresAt > now)
      this.store.accessTokens.push({
        token: accessToken,
        agentUserId: match.agentUserId,
        clientId,
        expiresAt: now + ttl * 1000,
      })
      await this.persist()

      this.logger.debug('Refreshed OAuth access token', { agentUserId: match.agentUserId })
      sendJson(res, 200, {
        token_type: 'Bearer',
        access_token: accessToken,
        expires_in: ttl,
      })
      return
    }

    sendJson(res, 400, { error: 'unsupported_grant_type' })
  }

  validateAccessToken(authHeader: string | undefined): { agentUserId: string } | null {
    if (!authHeader || !authHeader.toLowerCase().startsWith('bearer ')) {
      return null
    }
    const token = authHeader.slice(7).trim()
    if (!token) {
      return null
    }
    const now = this.now()
    const match = this.store.accessTokens.find((t) => t.expiresAt > now && safeEqual(t.token, token))
    if (!match) {
      return null
    }
    return { agentUserId: match.agentUserId }
  }

  handleUserInfoGet(req: IncomingMessage, res: ServerResponse): void {
    const session = this.validateAccessToken(req.headers.authorization)
    if (!session) {
      sendJson(res, 401, { error: 'invalid_token' })
      return
    }
    sendJson(res, 200, {
      sub: session.agentUserId,
      name: this.config.oauth.username,
      email: `${this.config.oauth.username}@local.homebridge`,
    })
  }

  async revokeUser(agentUserId: string): Promise<void> {
    this.store.accessTokens = this.store.accessTokens.filter((t) => t.agentUserId !== agentUserId)
    this.store.refreshTokens = this.store.refreshTokens.filter((t) => t.agentUserId !== agentUserId)
    this.store.linked = this.store.refreshTokens.length > 0
    await this.persist()
    this.logger.info('Revoked OAuth tokens for user', { agentUserId })
  }

  private pruneExpiredCodes(): void {
    const now = this.now()
    for (const [k, v] of this.authCodes.entries()) {
      if (v.expiresAt <= now) {
        this.authCodes.delete(k)
      }
    }
  }
}
