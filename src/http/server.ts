import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { OAuthService } from '../auth/oauth.js'
import type { FulfillmentHandler } from '../google/fulfillment.js'
import type { HomeGraphLike } from '../google/homegraph.js'
import type { BridgeManager } from '../hap/bridge.js'
import type { Logger } from '../logger.js'

const MAX_BODY_BYTES = 64 * 1024

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
  })
  res.end(JSON.stringify(payload))
}

function readBody(req: IncomingMessage, maxBytes = MAX_BODY_BYTES): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let total = 0
    let done = false

    req.on('data', (chunk: Buffer) => {
      if (done) return
      total += chunk.length
      if (total > maxBytes) {
        done = true
        req.destroy()
        reject(new Error('PAYLOAD_TOO_LARGE'))
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (done) return
      done = true
      resolve(Buffer.concat(chunks).toString('utf8'))
    })
    req.on('error', (err) => {
      if (done) return
      done = true
      reject(err)
    })
  })
}

export interface ServerDeps {
  oauth: OAuthService
  fulfillment: FulfillmentHandler
  bridge: BridgeManager
  homegraph: HomeGraphLike
  logger: Logger
}

export function createHttpServer(deps: ServerDeps): Server {
  const { oauth, fulfillment, bridge, homegraph, logger } = deps

  return createServer(async (req, res) => {
    const method = (req.method ?? 'GET').toUpperCase()
    const url = new URL(req.url ?? '/', 'http://localhost')
    const pathname = url.pathname

    try {
      if (method === 'GET' && pathname === '/healthz') {
        sendJson(res, 200, {
          ok: true,
          linked: oauth.isLinked(),
          homegraphEnabled: homegraph.isEnabled(),
          devices: bridge.getDeviceCount(),
        })
        return
      }

      if (method === 'GET' && pathname === '/oauth/authorize') {
        oauth.handleAuthorizeGet(url, res)
        return
      }

      if (method === 'POST' && pathname === '/oauth/authorize') {
        const rawBody = await readBody(req)
        oauth.handleAuthorizePost(req, res, rawBody)
        return
      }

      if (method === 'POST' && pathname === '/oauth/token') {
        const rawBody = await readBody(req)
        await oauth.handleTokenPost(req, res, rawBody)
        return
      }

      if (method === 'GET' && pathname === '/oauth/userinfo') {
        oauth.handleUserInfoGet(req, res)
        return
      }

      if (method === 'POST' && pathname === '/smarthome') {
        const session = oauth.validateAccessToken(req.headers.authorization)
        if (!session) {
          sendJson(res, 401, { error: 'invalid_token' })
          return
        }
        const rawBody = await readBody(req)
        let parsed: Record<string, unknown>
        try {
          parsed = JSON.parse(rawBody) as Record<string, unknown>
        } catch {
          sendJson(res, 400, { error: 'invalid_json' })
          return
        }
        const response = await fulfillment.handleRequest(
          parsed as unknown as Parameters<FulfillmentHandler['handleRequest']>[0],
          session.agentUserId,
        )
        sendJson(res, 200, response)
        return
      }

      sendJson(res, 404, { error: 'not_found' })
    } catch (err) {
      if (err instanceof Error && err.message === 'PAYLOAD_TOO_LARGE') {
        sendJson(res, 413, { error: 'payload_too_large' })
        return
      }
      logger.error('Unhandled HTTP request error', {
        method,
        pathname,
        error: err instanceof Error ? err.message : String(err),
      })
      if (!res.headersSent) {
        sendJson(res, 500, { error: 'internal_error' })
      }
    }
  })
}
