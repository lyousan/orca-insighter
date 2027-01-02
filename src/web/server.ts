/**
 * Loopback-only local HTTP + SSE server for Orca Insighter's Standalone Widescreen Page.
 * Zero external npm dependencies: built solely on Node's built-in modules.
 */
import crypto from 'node:crypto'
import fsSync from 'node:fs'
import fs from 'node:fs/promises'
import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { WebServerInfoResponse } from '../protocol'

const BIND_HOST = '127.0.0.1'
const COOKIE_NAME = 'insighter_token'
const DEFAULT_HEARTBEAT_MS = 25_000
const DEFAULT_MAX_BODY_BYTES = 2 * 1024 * 1024 // 2 MiB
const DEFAULT_VERSION = '0.10.0'

const ALLOWED_WEB_MIME: Readonly<Record<string, string>> = {
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
  '.map': 'application/json; charset=utf-8',
}

export interface InsighterRpcDispatcher {
  dispatch(name: string, input: unknown): Promise<unknown>
  subscribe(listener: (event: string, payload: unknown) => void): () => void
}

export interface InsighterWebServerOptions {
  dispatcher: InsighterRpcDispatcher
  mode: 'worker' | 'cli'
  version?: string
  port?: number
  token?: string
  rootDir?: string
  heartbeatMs?: number
  maxBodyBytes?: number
  logger?: (message: string) => void
}

export interface StandaloneInjectMeta {
  mode: 'worker' | 'cli'
  token: string
  version: string
}

export function makeRpcError(code: string, message: string): Error & { code: string } {
  const err = new Error(message) as Error & { code: string }
  err.code = code
  return err
}

export function extractOptionalRpcKey(input: unknown): string | null {
  if (input === undefined || input === null) return null
  if (typeof input === 'string') {
    const trimmed = input.trim()
    return trimmed ? trimmed : null
  }
  if (typeof input === 'object' && !Array.isArray(input) && 'key' in input) {
    const raw = (input as { key?: unknown }).key
    if (raw === undefined || raw === null) return null
    if (typeof raw === 'string') {
      const trimmed = raw.trim()
      return trimmed ? trimmed : null
    }
  }
  throw makeRpcError('invalid_params', 'Expected optional string key')
}

export function extractRequiredRpcKey(input: unknown): string {
  const key = extractOptionalRpcKey(input)
  if (!key) throw makeRpcError('invalid_params', 'key is required')
  return key
}

export function extractRpcKeyValue<T = unknown>(input: unknown): { key: string; value: T } {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw makeRpcError('invalid_params', 'Expected { key, value } object')
  }
  const obj = input as { key?: unknown; value?: unknown }
  if (typeof obj.key !== 'string' || !obj.key.trim()) {
    throw makeRpcError('invalid_params', 'key is required')
  }
  if (!('value' in obj)) {
    throw makeRpcError('invalid_params', 'value is required')
  }
  return { key: obj.key.trim(), value: obj.value as T }
}

function resolvePluginRootDir(): string {
  const startDir = path.dirname(fileURLToPath(import.meta.url))
  let cur = startDir
  for (let i = 0; i < 6; i++) {
    if (fsSync.existsSync(path.join(cur, 'src', 'panel', 'index.html'))) {
      return cur
    }
    const parent = path.dirname(cur)
    if (parent === cur) break
    cur = parent
  }
  const cwd = process.cwd()
  if (fsSync.existsSync(path.join(cwd, 'src', 'panel', 'index.html'))) {
    return cwd
  }
  return path.resolve(startDir, '..', '..')
}

function escapeInlineJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029')
}

/**
 * Injects standalone surface attribute, bootstrap metadata, bridge script, stylesheet,
 * and shell controller script into `src/panel/index.html`.
 */
export function injectStandaloneHtml(html: string, meta: StandaloneInjectMeta): string {
  let out = html.replace(/<html\b([^>]*)>/i, (_match, attrs: string) => {
    if (/\bdata-surface\s*=/i.test(attrs)) {
      const updated = attrs.replace(/\bdata-surface\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/i, 'data-surface="standalone"')
      return `<html${updated}>`
    }
    return `<html${attrs} data-surface="standalone">`
  })

  const safeJson = escapeInlineJson({
    mode: meta.mode,
    token: meta.token,
    version: meta.version,
  })
  const headInject = [
    '    <link rel="icon" type="image/png" href="/assets/icon.png" />',
    `    <script>window.__INSIGHTER_WEB__ = ${safeJson};</script>`,
    '    <script src="/web/orca-bridge.js"></script>',
    '    <link rel="stylesheet" href="/web/standalone.css" />',
    '',
  ].join('\n')

  const headCloseIdx = out.search(/<\/head>/i)
  const styleIdx = out.search(/<style\b/i)
  if (styleIdx >= 0 && (headCloseIdx < 0 || styleIdx < headCloseIdx)) {
    out = out.slice(0, styleIdx) + headInject + out.slice(styleIdx)
  } else if (headCloseIdx >= 0) {
    out = out.slice(0, headCloseIdx) + headInject + out.slice(headCloseIdx)
  } else {
    out = headInject + out
  }

  const bodyCloseMatch = /<\/body>/i.exec(out)
  const bodyInject = '    <script src="/web/standalone.js"></script>\n  '
  if (bodyCloseMatch && bodyCloseMatch.index >= 0) {
    const idx = bodyCloseMatch.index
    out = out.slice(0, idx) + bodyInject + out.slice(idx)
  } else {
    out += '\n<script src="/web/standalone.js"></script>\n'
  }

  return out
}

function timingSafeTokenEqual(candidate: string | null | undefined, expected: string): boolean {
  if (!candidate || typeof candidate !== 'string') return false
  const a = Buffer.from(candidate, 'utf8')
  const b = Buffer.from(expected, 'utf8')
  if (a.length !== b.length) return false
  return crypto.timingSafeEqual(a, b)
}

function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {}
  if (!header) return out
  for (const part of header.split(';')) {
    const eq = part.indexOf('=')
    if (eq <= 0) continue
    const key = part.slice(0, eq).trim()
    const rawVal = part.slice(eq + 1).trim()
    if (!key) continue
    try {
      out[key] = decodeURIComponent(rawVal)
    } catch {
      out[key] = rawVal
    }
  }
  return out
}

function mapErrorToStatus(code: string): number {
  switch (code) {
    case 'invalid_params':
    case 'invalid_request':
      return 400
    case 'unauthorized':
      return 401
    case 'not_permitted':
    case 'capability_denied':
      return 403
    case 'not_found':
    case 'unknown_method':
      return 404
    case 'conflict':
      return 409
    case 'too_large':
      return 413
    case 'rate_limited':
      return 429
    case 'unavailable':
      return 503
    case 'timeout':
      return 504
    default:
      return 500
  }
}

class PayloadTooLargeError extends Error {
  readonly code = 'too_large'
  constructor(limit: number) {
    super(`Request body exceeds ${limit} bytes`)
  }
}

function readRequestBody(req: IncomingMessage, maxBytes: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let total = 0
    let done = false

    const finishErr = (err: Error) => {
      if (done) return
      done = true
      reject(err)
    }

    req.on('data', (chunk: Buffer | string) => {
      if (done) return
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      total += buf.length
      if (total > maxBytes) {
        req.pause()
        finishErr(new PayloadTooLargeError(maxBytes))
        return
      }
      chunks.push(buf)
    })
    req.on('end', () => {
      if (done) return
      done = true
      resolve(Buffer.concat(chunks).toString('utf8'))
    })
    req.on('error', (err) => {
      finishErr(err)
    })
    req.on('aborted', () => {
      finishErr(new Error('Request aborted'))
    })
  })
}

function sendJson(res: ServerResponse, status: number, payload: unknown, extraHeaders?: Record<string, string>): void {
  if (res.writableEnded || res.destroyed) return
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Content-Length': String(Buffer.byteLength(body, 'utf8')),
    ...(extraHeaders ?? {}),
  })
  res.end(body)
}

function sendHtml(res: ServerResponse, status: number, html: string, extraHeaders?: Record<string, string>): void {
  if (res.writableEnded || res.destroyed) return
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Content-Length': String(Buffer.byteLength(html, 'utf8')),
    ...(extraHeaders ?? {}),
  })
  res.end(html)
}

function formatSseMessage(event: string, payload: unknown): string {
  const safeEvent = event.replace(/[\r\n]+/g, ' ').trim() || 'message'
  const json = JSON.stringify(payload ?? null)
  return `event: ${safeEvent}\ndata: ${json}\n\n`
}

export class InsighterWebServer {
  private readonly dispatcher: InsighterRpcDispatcher
  private readonly mode: 'worker' | 'cli'
  private readonly version: string
  private readonly requestedPort: number
  private readonly token: string
  private readonly rootDir: string
  private readonly heartbeatMs: number
  private readonly maxBodyBytes: number
  private readonly logger?: (message: string) => void

  private server: http.Server | null = null
  private port: number | null = null
  private startedAt: number | null = null
  private startPromise: Promise<WebServerInfoResponse> | null = null
  private unsubscribeDispatcher: (() => void) | null = null
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null
  private readonly sseClients = new Set<ServerResponse>()

  constructor(options: InsighterWebServerOptions) {
    this.dispatcher = options.dispatcher
    this.mode = options.mode
    this.version = options.version ?? DEFAULT_VERSION
    this.requestedPort = typeof options.port === 'number' && Number.isFinite(options.port) ? Math.max(0, Math.floor(options.port)) : 0
    this.token = options.token && options.token.trim().length > 0 ? options.token.trim() : crypto.randomBytes(16).toString('hex')
    this.rootDir = options.rootDir ?? resolvePluginRootDir()
    this.heartbeatMs = Math.max(1_000, options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS)
    this.maxBodyBytes = Math.max(1_024, options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES)
    this.logger = options.logger
  }

  getToken(): string {
    return this.token
  }

  getStatus(): WebServerInfoResponse {
    const running = this.server !== null && this.port !== null && this.startedAt !== null
    return {
      running,
      url: running ? `http://${BIND_HOST}:${this.port}/?token=${this.token}` : null,
      port: running ? this.port : null,
      startedAt: running ? this.startedAt : null,
      mode: this.mode,
    }
  }

  async start(): Promise<WebServerInfoResponse> {
    if (this.server && this.port !== null && this.startedAt !== null) {
      return this.getStatus()
    }
    if (this.startPromise) {
      return this.startPromise
    }

    this.startPromise = new Promise<WebServerInfoResponse>((resolve, reject) => {
      const server = http.createServer((req, res) => {
        void this.handleRequest(req, res).catch((err) => {
          const msg = err instanceof Error ? err.message : String(err)
          this.logger?.(`web server error: ${msg}`)
          sendJson(res, 500, { error: { code: 'action_failed', message: msg } })
        })
      })

      const onError = (err: Error) => {
        server.removeListener('listening', onListening)
        this.startPromise = null
        reject(err)
      }

      const onListening = () => {
        server.removeListener('error', onError)
        const addr = server.address() as AddressInfo | null
        if (!addr || typeof addr === 'string') {
          server.close()
          this.startPromise = null
          reject(new Error('Failed to bind local HTTP server'))
          return
        }
        this.server = server
        this.port = addr.port
        this.startedAt = Date.now()
        this.startPromise = null

        this.unsubscribeDispatcher = this.dispatcher.subscribe((event, payload) => {
          this.broadcastSse(event, payload)
        })

        this.heartbeatTimer = setInterval(() => {
          for (const client of this.sseClients) {
            if (client.writableEnded || client.destroyed) {
              this.sseClients.delete(client)
              continue
            }
            try {
              client.write(': ping\n\n')
            } catch {
              this.sseClients.delete(client)
            }
          }
        }, this.heartbeatMs)
        if (typeof this.heartbeatTimer.unref === 'function') {
          this.heartbeatTimer.unref()
        }

        const status = this.getStatus()
        this.logger?.(`Insighter standalone web server listening on http://${BIND_HOST}:${this.port} (${this.mode})`)
        resolve(status)
      }

      server.once('error', onError)
      server.once('listening', onListening)
      server.listen(this.requestedPort, BIND_HOST)
    })

    return this.startPromise
  }

  async stop(): Promise<void> {
    if (this.startPromise) {
      try {
        await this.startPromise
      } catch {
        // ignore startup failure during stop
      }
    }

    if (this.unsubscribeDispatcher) {
      try {
        this.unsubscribeDispatcher()
      } catch {
        // ignore
      }
      this.unsubscribeDispatcher = null
    }

    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = null
    }

    for (const client of [...this.sseClients]) {
      this.sseClients.delete(client)
      try {
        client.end()
        client.destroy()
      } catch {
        // ignore
      }
    }

    const server = this.server
    this.server = null
    this.port = null
    this.startedAt = null

    if (!server) return

    await new Promise<void>((resolve) => {
      let finished = false
      const done = () => {
        if (finished) return
        finished = true
        resolve()
      }
      server.close(() => done())
      if (typeof server.closeAllConnections === 'function') {
        try {
          server.closeAllConnections()
        } catch {
          // ignore
        }
      }
      const fallback = setTimeout(done, 1_500)
      if (typeof fallback.unref === 'function') fallback.unref()
    })
  }

  private broadcastSse(event: string, payload: unknown): void {
    if (this.sseClients.size === 0) return
    const frame = formatSseMessage(event, payload)
    for (const client of this.sseClients) {
      if (client.writableEnded || client.destroyed) {
        this.sseClients.delete(client)
        continue
      }
      try {
        client.write(frame)
      } catch {
        this.sseClients.delete(client)
      }
    }
  }

  private isAllowedHost(hostHeader: string | undefined): boolean {
    if (!hostHeader || this.port === null) return false
    const normalized = hostHeader.trim().toLowerCase()
    if (normalized === `127.0.0.1:${this.port}` || normalized === `localhost:${this.port}`) {
      return true
    }
    if (this.port === 80 && (normalized === '127.0.0.1' || normalized === 'localhost')) {
      return true
    }
    return false
  }

  private isAllowedOrigin(originHeader: string | undefined): boolean {
    if (originHeader === undefined) return true
    if (this.port === null) return false
    const normalized = originHeader.trim().toLowerCase()
    if (normalized === `http://127.0.0.1:${this.port}` || normalized === `http://localhost:${this.port}`) {
      return true
    }
    if (this.port === 80 && (normalized === 'http://127.0.0.1' || normalized === 'http://localhost')) {
      return true
    }
    return false
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!this.isAllowedHost(req.headers.host)) {
      sendJson(res, 403, { error: { code: 'not_permitted', message: 'Forbidden Host header' } })
      return
    }

    const method = (req.method ?? 'GET').toUpperCase()
    if (method === 'POST' && !this.isAllowedOrigin(req.headers.origin)) {
      sendJson(res, 403, { error: { code: 'not_permitted', message: 'Forbidden cross-origin request' } })
      return
    }

    const rawUrl = req.url ?? '/'
    const queryIdx = rawUrl.indexOf('?')
    const rawPathname = queryIdx >= 0 ? rawUrl.slice(0, queryIdx) : rawUrl

    // Reject path traversal sequences on raw path BEFORE URL normalization can collapse them.
    if (rawPathname.startsWith('/web/')) {
      if (method !== 'GET' && method !== 'HEAD') {
        sendJson(res, 405, { error: { code: 'invalid_request', message: 'Method not allowed' } })
        return
      }
      await this.handleStaticWebAsset(rawPathname.slice('/web/'.length), method === 'HEAD', res)
      return
    }

    let url: URL
    try {
      url = new URL(rawUrl, `http://${BIND_HOST}:${this.port ?? 0}`)
    } catch {
      sendJson(res, 400, { error: { code: 'invalid_request', message: 'Malformed request URL' } })
      return
    }

    const pathname = url.pathname
    const cookies = parseCookies(req.headers.cookie)
    const cookieToken = cookies[COOKIE_NAME]
    const queryToken = url.searchParams.get('token')
    const headerToken = typeof req.headers['x-insighter-token'] === 'string' ? req.headers['x-insighter-token'] : null

    // GET /
    if ((method === 'GET' || method === 'HEAD') && pathname === '/') {
      const queryMatch = timingSafeTokenEqual(queryToken, this.token)
      const cookieMatch = timingSafeTokenEqual(cookieToken, this.token)
      if (!queryMatch && !cookieMatch) {
        sendHtml(
          res,
          401,
          '<!doctype html><html><head><meta charset="utf-8"><title>401 Unauthorized</title></head>' +
            '<body style="font-family:system-ui,sans-serif;padding:32px;background:#111318;color:#e6e9ef">' +
            '<h1>401 Unauthorized</h1><p>Missing or invalid Insighter access token.</p></body></html>'
        )
        return
      }

      const panelHtmlPath = path.join(this.rootDir, 'src', 'panel', 'index.html')
      let rawHtml: string
      try {
        rawHtml = await fs.readFile(panelHtmlPath, 'utf8')
      } catch {
        sendHtml(res, 500, '<h1>500 Internal Server Error</h1><p>Panel HTML entry not found.</p>')
        return
      }

      const injected = injectStandaloneHtml(rawHtml, {
        mode: this.mode,
        token: this.token,
        version: this.version,
      })

      const extraHeaders: Record<string, string> = {}
      if (queryMatch) {
        extraHeaders['Set-Cookie'] = `${COOKIE_NAME}=${this.token}; HttpOnly; SameSite=Strict; Path=/`
      }

      if (method === 'HEAD') {
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'Content-Length': String(Buffer.byteLength(injected, 'utf8')),
          ...extraHeaders,
        })
        res.end()
        return
      }
      sendHtml(res, 200, injected, extraHeaders)
      return
    }

    // GET /api/health
    if ((method === 'GET' || method === 'HEAD') && pathname === '/api/health') {
      const ok =
        timingSafeTokenEqual(headerToken, this.token) ||
        timingSafeTokenEqual(queryToken, this.token) ||
        timingSafeTokenEqual(cookieToken, this.token)
      if (!ok) {
        sendJson(res, 401, { error: { code: 'unauthorized', message: 'Invalid or missing token' } })
        return
      }
      sendJson(res, 200, {
        ok: true,
        mode: this.mode,
        version: this.version,
        startedAt: this.startedAt,
      })
      return
    }

    // GET /api/events (SSE)
    if (method === 'GET' && pathname === '/api/events') {
      const ok =
        timingSafeTokenEqual(queryToken, this.token) ||
        timingSafeTokenEqual(cookieToken, this.token) ||
        timingSafeTokenEqual(headerToken, this.token)
      if (!ok) {
        sendJson(res, 401, { error: { code: 'unauthorized', message: 'Invalid or missing token' } })
        return
      }

      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      })
      if (typeof res.flushHeaders === 'function') {
        res.flushHeaders()
      }

      this.sseClients.add(res)
      const cleanup = () => {
        this.sseClients.delete(res)
      }
      req.once('close', cleanup)
      res.once('close', cleanup)
      res.once('error', cleanup)

      try {
        res.write(
          formatSseMessage('ready', {
            mode: this.mode,
            version: this.version,
            ts: Date.now(),
          })
        )
      } catch {
        cleanup()
      }
      return
    }

    // POST /api/rpc/:name
    if (method === 'POST' && pathname.startsWith('/api/rpc/')) {
      const ok = timingSafeTokenEqual(headerToken, this.token) || timingSafeTokenEqual(cookieToken, this.token)
      if (!ok) {
        sendJson(res, 401, { error: { code: 'unauthorized', message: 'Invalid or missing token' } })
        return
      }

      const rawName = pathname.slice('/api/rpc/'.length)
      let rpcName: string
      try {
        rpcName = decodeURIComponent(rawName).trim()
      } catch {
        sendJson(res, 400, { error: { code: 'invalid_request', message: 'Invalid RPC method name' } })
        return
      }
      if (!rpcName || rpcName.includes('/')) {
        sendJson(res, 400, { error: { code: 'invalid_request', message: 'Invalid RPC method name' } })
        return
      }

      let rawBody: string
      try {
        rawBody = await readRequestBody(req, this.maxBodyBytes)
      } catch (err) {
        if (err instanceof PayloadTooLargeError) {
          sendJson(res, 413, { error: { code: 'too_large', message: err.message } })
          return
        }
        sendJson(res, 400, { error: { code: 'invalid_request', message: err instanceof Error ? err.message : 'Failed to read body' } })
        return
      }

      let input: unknown = undefined
      if (rawBody.trim().length > 0) {
        let parsed: unknown
        try {
          parsed = JSON.parse(rawBody)
        } catch {
          sendJson(res, 400, { error: { code: 'invalid_request', message: 'Invalid JSON request body' } })
          return
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          sendJson(res, 400, { error: { code: 'invalid_request', message: 'Request body must be a JSON object' } })
          return
        }
        input = (parsed as { input?: unknown }).input
      }

      try {
        const output = await this.dispatcher.dispatch(rpcName, input)
        sendJson(res, 200, { output: output === undefined ? null : output })
      } catch (err) {
        const e = err as Error & { code?: unknown }
        const code = typeof e?.code === 'string' && e.code ? e.code : 'action_failed'
        const message = e instanceof Error ? e.message : String(err)
        sendJson(res, mapErrorToStatus(code), { error: { code, message } })
      }
      return
    }

    // GET /assets/icon.png
    if ((method === 'GET' || method === 'HEAD') && pathname === '/assets/icon.png') {
      const iconPath = path.join(this.rootDir, 'assets', 'icon.png')
      try {
        const data = await fs.readFile(iconPath)
        res.writeHead(200, {
          'Content-Type': 'image/png',
          'Cache-Control': 'public, max-age=3600',
          'X-Content-Type-Options': 'nosniff',
          'Content-Length': String(data.length),
        })
        if (method === 'HEAD') {
          res.end()
        } else {
          res.end(data)
        }
      } catch {
        sendJson(res, 404, { error: { code: 'not_found', message: 'Icon not found' } })
      }
      return
    }

    sendJson(res, 404, { error: { code: 'not_found', message: 'Not found' } })
  }

  private async handleStaticWebAsset(rawRest: string, headOnly: boolean, res: ServerResponse): Promise<void> {
    const lowerRaw = rawRest.toLowerCase()
    if (
      !rawRest ||
      rawRest.includes('..') ||
      rawRest.includes('/') ||
      rawRest.includes('\\') ||
      rawRest.includes('\0') ||
      lowerRaw.includes('%2e') ||
      lowerRaw.includes('%2f') ||
      lowerRaw.includes('%5c') ||
      lowerRaw.includes('%00')
    ) {
      sendJson(res, 403, { error: { code: 'not_permitted', message: 'Forbidden path' } })
      return
    }

    let fileName: string
    try {
      fileName = decodeURIComponent(rawRest)
    } catch {
      sendJson(res, 400, { error: { code: 'invalid_request', message: 'Invalid asset path' } })
      return
    }

    if (
      !fileName ||
      fileName !== path.basename(fileName) ||
      fileName.includes('..') ||
      !/^[a-zA-Z0-9._-]+$/.test(fileName)
    ) {
      sendJson(res, 403, { error: { code: 'not_permitted', message: 'Forbidden path' } })
      return
    }

    const ext = path.extname(fileName).toLowerCase()
    const mime = ALLOWED_WEB_MIME[ext]
    if (!mime) {
      sendJson(res, 403, { error: { code: 'not_permitted', message: 'Asset type not permitted' } })
      return
    }

    const webDir = path.resolve(this.rootDir, 'src', 'web')
    const targetPath = path.resolve(webDir, fileName)
    if (!targetPath.startsWith(webDir + path.sep)) {
      sendJson(res, 403, { error: { code: 'not_permitted', message: 'Forbidden path' } })
      return
    }

    try {
      const stat = await fs.stat(targetPath)
      if (!stat.isFile()) {
        sendJson(res, 404, { error: { code: 'not_found', message: 'Asset not found' } })
        return
      }
      const data = await fs.readFile(targetPath)
      res.writeHead(200, {
        'Content-Type': mime,
        'Cache-Control': 'no-cache',
        'X-Content-Type-Options': 'nosniff',
        'Content-Length': String(data.length),
      })
      if (headOnly) {
        res.end()
      } else {
        res.end(data)
      }
    } catch {
      sendJson(res, 404, { error: { code: 'not_found', message: 'Asset not found' } })
    }
  }
}
