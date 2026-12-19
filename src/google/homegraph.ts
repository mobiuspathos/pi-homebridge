import { createSign, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import type { Logger } from '../logger.js'

export interface ServiceAccountCredentials {
  client_email: string
  private_key: string
  token_uri?: string
}

export interface HomeGraphLike {
  isEnabled(): boolean
  reportState(
    agentUserId: string,
    states: Record<string, Record<string, unknown>>,
    notifications?: Record<string, Record<string, unknown>>,
  ): Promise<boolean>
  requestSync(agentUserId: string): Promise<boolean>
}

const HOMEGRAPH_SCOPE = 'https://www.googleapis.com/auth/homegraph'
const DEFAULT_TOKEN_URI = 'https://oauth2.googleapis.com/token'
const REPORT_STATE_URL = 'https://homegraph.googleapis.com/v1/devices:reportStateAndNotification'
const REQUEST_SYNC_URL = 'https://homegraph.googleapis.com/v1/devices:requestSync'

function base64UrlEncode(input: string | Buffer): string {
  return Buffer.from(input)
    .toString('base64')
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/g, '')
}

export function signServiceAccountJwt(
  creds: ServiceAccountCredentials,
  nowEpochSeconds: number = Math.floor(Date.now() / 1000),
): string {
  const tokenUri = creds.token_uri || DEFAULT_TOKEN_URI
  const header = base64UrlEncode(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))
  const claims = base64UrlEncode(
    JSON.stringify({
      iss: creds.client_email,
      scope: HOMEGRAPH_SCOPE,
      aud: tokenUri,
      iat: nowEpochSeconds,
      exp: nowEpochSeconds + 3600,
    }),
  )
  const unsigned = `${header}.${claims}`
  const signer = createSign('RSA-SHA256')
  signer.update(unsigned)
  signer.end()
  const signature = base64UrlEncode(signer.sign(creds.private_key))
  return `${unsigned}.${signature}`
}

export class HomeGraphClient implements HomeGraphLike {
  private creds: ServiceAccountCredentials | null = null
  private cachedAccessToken: string | null = null
  private cachedExpiresAt = 0

  constructor(
    private readonly serviceAccountPath: string | undefined,
    private readonly logger: Logger,
    private readonly fetchFn: typeof fetch = fetch,
    private readonly now: () => number = () => Date.now(),
  ) {}

  async init(): Promise<void> {
    if (!this.serviceAccountPath) {
      this.logger.info('HomeGraph disabled (no serviceAccountPath configured)')
      return
    }
    try {
      const raw = await readFile(this.serviceAccountPath, 'utf8')
      const parsed = JSON.parse(raw) as Partial<ServiceAccountCredentials>
      if (!parsed.client_email || !parsed.private_key) {
        this.logger.warn('HomeGraph service account JSON missing client_email or private_key; disabling')
        return
      }
      this.creds = {
        client_email: parsed.client_email,
        private_key: parsed.private_key,
        token_uri: parsed.token_uri || DEFAULT_TOKEN_URI,
      }
      this.logger.info('HomeGraph service account loaded', { clientEmail: this.creds.client_email })
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code
      if (code === 'ENOENT') {
        this.logger.warn('HomeGraph service account file not found; running in no-op mode', {
          path: this.serviceAccountPath,
        })
      } else {
        this.logger.warn('Failed to parse HomeGraph service account file; running in no-op mode', {
          error: err instanceof Error ? err.message : String(err),
        })
      }
    }
  }

  isEnabled(): boolean {
    return this.creds !== null
  }

  private async getAccessToken(): Promise<string> {
    if (!this.creds) {
      throw new Error('HomeGraph client is not configured')
    }
    const nowMs = this.now()
    if (this.cachedAccessToken && nowMs < this.cachedExpiresAt - 60_000) {
      return this.cachedAccessToken
    }

    const assertion = signServiceAccountJwt(this.creds, Math.floor(nowMs / 1000))
    const tokenUri = this.creds.token_uri || DEFAULT_TOKEN_URI
    const res = await this.fetchFn(tokenUri, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion,
      }).toString(),
      signal: AbortSignal.timeout(10_000),
    })

    if (!res.ok) {
      const text = await res.text()
      throw new Error(`OAuth token exchange failed (${res.status}): ${text.slice(0, 200)}`)
    }
    const json = (await res.json()) as { access_token: string; expires_in?: number }
    if (!json.access_token) {
      throw new Error('OAuth token response missing access_token')
    }
    this.cachedAccessToken = json.access_token
    this.cachedExpiresAt = nowMs + (json.expires_in ?? 3600) * 1000
    return this.cachedAccessToken
  }

  async reportState(
    agentUserId: string,
    states: Record<string, Record<string, unknown>>,
    notifications?: Record<string, Record<string, unknown>>,
  ): Promise<boolean> {
    if (!this.creds) {
      return false
    }
    try {
      const accessToken = await this.getAccessToken()
      const payload: Record<string, unknown> = {
        requestId: randomUUID(),
        agentUserId,
        payload: {
          devices: {
            states,
            ...(notifications && Object.keys(notifications).length > 0 ? { notifications } : {}),
          },
        },
      }
      const res = await this.fetchFn(REPORT_STATE_URL, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(10_000),
      })
      if (!res.ok) {
        const text = await res.text()
        this.logger.warn('HomeGraph reportState failed', { status: res.status, body: text.slice(0, 200) })
        return false
      }
      this.logger.debug('HomeGraph reportState succeeded', { devices: Object.keys(states).length })
      return true
    } catch (err) {
      this.logger.warn('HomeGraph reportState error', {
        error: err instanceof Error ? err.message : String(err),
      })
      return false
    }
  }

  async requestSync(agentUserId: string): Promise<boolean> {
    if (!this.creds) {
      return false
    }
    try {
      const accessToken = await this.getAccessToken()
      const res = await this.fetchFn(REQUEST_SYNC_URL, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ agentUserId, async: false }),
        signal: AbortSignal.timeout(10_000),
      })
      if (!res.ok) {
        const text = await res.text()
        this.logger.warn('HomeGraph requestSync failed', { status: res.status, body: text.slice(0, 200) })
        return false
      }
      this.logger.info('HomeGraph requestSync succeeded', { agentUserId })
      return true
    } catch (err) {
      this.logger.warn('HomeGraph requestSync error', {
        error: err instanceof Error ? err.message : String(err),
      })
      return false
    }
  }
}
