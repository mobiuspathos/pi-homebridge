export type LogLevel = 'debug' | 'info' | 'warn' | 'error'

export interface LogSink {
  debug?: (message: string) => void
  info?: (message: string) => void
  warn?: (message: string) => void
  error?: (message: string) => void
}

const SECRET_KEYS = [
  'authorization',
  'access_token',
  'refresh_token',
  'client_secret',
  'password',
  'passwordHash',
  'private_key',
  'twoFactorAuthPin',
  'pin',
  'challenge',
]

export function redactSecrets(input: string, extraSecrets: string[] = []): string {
  let out = input
  for (const secret of extraSecrets) {
    if (secret && secret.length >= 3) {
      out = out.split(secret).join('[REDACTED]')
    }
  }
  // Redact Bearer tokens and JSON/form secret values
  out = out.replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1[REDACTED]')
  out = out.replace(/(Basic\s+)[A-Za-z0-9+/=]+/gi, '$1[REDACTED]')
  out = out.replace(/(\b\d{3}-\d{2}-\d{3}\b)/g, '[REDACTED-PIN]')
  for (const key of SECRET_KEYS) {
    const jsonPattern = new RegExp(`("${key}"\\s*:\\s*")([^"]*)(")`, 'gi')
    out = out.replace(jsonPattern, '$1[REDACTED]$3')
    const kvPattern = new RegExp(`(${key}=)([^&\\s]+)`, 'gi')
    out = out.replace(kvPattern, '$1[REDACTED]')
  }
  return out
}

export class Logger {
  private readonly debugEnabled: boolean
  private readonly secrets: string[]
  private readonly sink?: LogSink

  constructor(opts: { debug?: boolean; secrets?: string[]; sink?: LogSink } = {}) {
    this.debugEnabled = Boolean(opts.debug)
    this.secrets = (opts.secrets ?? []).filter((s) => s.length >= 3)
    this.sink = opts.sink
  }

  private write(level: LogLevel, message: string, meta?: unknown): void {
    if (level === 'debug' && !this.debugEnabled) {
      return
    }
    const safeMsg = redactSecrets(message, this.secrets)
    let suffix = ''
    if (meta !== undefined) {
      try {
        const serialized = typeof meta === 'string' ? meta : JSON.stringify(meta)
        suffix = ` ${redactSecrets(serialized, this.secrets)}`
      } catch {
        suffix = ' [unserializable]'
      }
    }
    const formatted = `${safeMsg}${suffix}`

    if (this.sink) {
      const target =
        this.sink[level] ??
        (level === 'debug' ? this.sink.info : undefined) ??
        this.sink.info
      if (target) {
        target(formatted)
        return
      }
    }

    const ts = new Date().toISOString()
    const line = `${ts} [${level.toUpperCase()}] ${formatted}`
    if (level === 'error') {
      console.error(line)
    } else if (level === 'warn') {
      console.warn(line)
    } else {
      console.log(line)
    }
  }

  debug(message: string, meta?: unknown): void {
    this.write('debug', message, meta)
  }

  info(message: string, meta?: unknown): void {
    this.write('info', message, meta)
  }

  warn(message: string, meta?: unknown): void {
    this.write('warn', message, meta)
  }

  error(message: string, meta?: unknown): void {
    this.write('error', message, meta)
  }

  log(message: string): void {
    this.write('info', message)
  }
}
