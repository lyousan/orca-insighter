import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { runCli } from '../src/cli/cli'
import { InsighterService } from '../src/cli/runtime'
import type { WebServerInfoResponse } from '../src/protocol'
import { injectStandaloneHtml, InsighterWebServer, type InsighterRpcDispatcher } from '../src/web/server'
import { OrcaCliCollector } from '../src/worker/collectors/orca-cli'
import { PricingCatalogManager } from '../src/worker/collectors/pricing-catalog'
import { WorktreeSpaceCollector } from '../src/worker/collectors/worktree-space'
import { createWorkerRuntime } from '../src/worker/index'

const FIXTURES = path.resolve(process.cwd(), 'test/fixtures')

interface RawHttpResponse {
  status: number
  headers: http.IncomingHttpHeaders
  body: string
  rawBody: Buffer
}

function rawHttpRequest(opts: {
  port: number
  method?: string
  path: string
  headers?: Record<string, string>
  body?: string
}): Promise<RawHttpResponse> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: opts.port,
        method: opts.method ?? 'GET',
        path: opts.path,
        headers: opts.headers,
        agent: false,
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => chunks.push(chunk))
        res.on('end', () => {
          const rawBody = Buffer.concat(chunks)
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: rawBody.toString('utf8'),
            rawBody,
          })
        })
      }
    )
    req.on('error', reject)
    if (opts.body !== undefined) {
      req.write(opts.body)
    }
    req.end()
  })
}

function openSseStream(opts: {
  port: number
  path: string
  headers?: Record<string, string>
}): Promise<{
  status: number
  headers: http.IncomingHttpHeaders
  waitForText(predicate: (buf: string) => boolean, timeoutMs?: number): Promise<string>
  close(): void
}> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: opts.port,
        method: 'GET',
        path: opts.path,
        headers: opts.headers,
        agent: false,
      },
      (res) => {
        let buffer = ''
        const waiters: Array<{ predicate: (buf: string) => boolean; resolve: (buf: string) => void; timer: ReturnType<typeof setTimeout> }> = []

        const flushWaiters = () => {
          for (let i = waiters.length - 1; i >= 0; i--) {
            if (waiters[i].predicate(buffer)) {
              const w = waiters.splice(i, 1)[0]
              clearTimeout(w.timer)
              w.resolve(buffer)
            }
          }
        }

        res.on('data', (chunk: Buffer) => {
          buffer += chunk.toString('utf8')
          flushWaiters()
        })

        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          waitForText(predicate, timeoutMs = 3_000) {
            if (predicate(buffer)) return Promise.resolve(buffer)
            return new Promise<string>((resWait, rejWait) => {
              const timer = setTimeout(() => {
                rejWait(new Error(`Timed out waiting for SSE text; buffer was:\n${buffer}`))
              }, timeoutMs)
              waiters.push({ predicate, resolve: resWait, timer })
            })
          },
          close() {
            req.destroy()
            res.destroy()
          },
        })
      }
    )
    req.on('error', reject)
    req.end()
  })
}

function createTempFixtureDirs(tmp: string): { codexDir: string; piDir: string; agyDir: string } {
  const codexDir = path.join(tmp, 'codex')
  const piDir = path.join(tmp, 'pi')
  const agyOrcaDir = path.join(tmp, 'agy', 'hash1', 'brain', 'conv1', '.system_generated', 'logs')
  fs.mkdirSync(codexDir, { recursive: true })
  fs.mkdirSync(piDir, { recursive: true })
  fs.mkdirSync(agyOrcaDir, { recursive: true })
  fs.copyFileSync(path.join(FIXTURES, 'codex-session.jsonl'), path.join(codexDir, 'c1.jsonl'))
  fs.copyFileSync(path.join(FIXTURES, 'pi-session.jsonl'), path.join(piDir, 'p1.jsonl'))
  fs.copyFileSync(path.join(FIXTURES, 'agy-transcript.jsonl'), path.join(agyOrcaDir, 'transcript.jsonl'))
  return { codexDir, piDir, agyDir: path.join(tmp, 'agy') }
}

test('injectStandaloneHtml adds data-surface, head scripts/styles, escaped JSON, and body script', () => {
  const raw = '<!doctype html><html lang="en"><head><meta charset="utf-8"><style>body{}</style></head><body><main></main></body></html>'
  const out = injectStandaloneHtml(raw, {
    mode: 'worker',
    token: 'abc</script>def',
    version: '0.10.0',
  })
  assert.ok(out.includes('<html lang="en" data-surface="standalone">'), 'preserves lang and sets data-surface')
  assert.ok(out.includes('<link rel="icon" type="image/png" href="/assets/icon.png" />'))
  assert.ok(out.includes('window.__INSIGHTER_WEB__ = '))
  assert.ok(!out.includes('abc</script>def'), 'escapes </script> safely inside inline JSON')
  assert.ok(out.includes('abc\\u003c/script\\u003edef'))
  assert.ok(out.includes('<script src="/web/orca-bridge.js"></script>'))
  assert.ok(out.includes('<link rel="stylesheet" href="/web/standalone.css" />'))
  assert.ok(out.indexOf('/web/orca-bridge.js') < out.indexOf('<style>body{}</style>'))
  assert.ok(out.indexOf('<script src="/web/standalone.js"></script>') > out.indexOf('</main>'))
  assert.ok(out.indexOf('<script src="/web/standalone.js"></script>') < out.indexOf('</body>'))
})

test('InsighterWebServer enforces auth, cookie flow, Host/Origin checks, path traversal rejection, RPC, and SSE', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'insighter-web-unit-'))
  try {
    // Create a minimal rootDir with panel HTML, static web asset, disallowed .ts file, and icon
    fs.mkdirSync(path.join(tmp, 'src', 'panel'), { recursive: true })
    fs.mkdirSync(path.join(tmp, 'src', 'web'), { recursive: true })
    fs.mkdirSync(path.join(tmp, 'assets'), { recursive: true })
    fs.writeFileSync(
      path.join(tmp, 'src', 'panel', 'index.html'),
      '<!doctype html><html><head><title>Panel</title><style>body{color:#fff}</style></head><body><div>OK</div></body></html>',
      'utf8'
    )
    fs.writeFileSync(path.join(tmp, 'src', 'web', 'orca-bridge.js'), 'window.__BRIDGE__ = true;\n', 'utf8')
    fs.writeFileSync(path.join(tmp, 'src', 'web', 'standalone.css'), 'html[data-surface="standalone"]{color:red}\n', 'utf8')
    fs.writeFileSync(path.join(tmp, 'src', 'web', 'server.ts'), 'export const secret = 1\n', 'utf8')
    fs.copyFileSync(path.join(process.cwd(), 'assets', 'icon.png'), path.join(tmp, 'assets', 'icon.png'))

    const listeners = new Set<(event: string, payload: unknown) => void>()
    const dispatcher: InsighterRpcDispatcher = {
      async dispatch(name, input) {
        if (name === 'insight.echo') return { echoed: input ?? null }
        if (name === 'insight.failParams') {
          const err = new Error('bad param') as Error & { code: string }
          err.code = 'invalid_params'
          throw err
        }
        if (name === 'insight.failGeneric') {
          throw new Error('boom')
        }
        const err = new Error(`Unknown: ${name}`) as Error & { code: string }
        err.code = 'unknown_method'
        throw err
      },
      subscribe(listener) {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
    }

    const server = new InsighterWebServer({
      dispatcher,
      mode: 'cli',
      version: '0.10.0',
      port: 0,
      rootDir: tmp,
      maxBodyBytes: 2_048,
      heartbeatMs: 60_000,
    })

    const info = await server.start()
    try {
      assert.equal(info.running, true)
      assert.equal(info.mode, 'cli')
      assert.ok(info.port && info.port > 0)
      assert.ok(info.startedAt && info.startedAt > 0)
      const token = server.getToken()
      assert.equal(token.length, 32)
      assert.equal(info.url, `http://127.0.0.1:${info.port}/?token=${token}`)
      const port = info.port!

      // 1. Missing/wrong token on GET / -> 401 HTML
      const unauthRoot = await rawHttpRequest({ port, path: '/' })
      assert.equal(unauthRoot.status, 401)
      assert.ok(unauthRoot.body.includes('401'))
      const wrongRoot = await rawHttpRequest({ port, path: '/?token=deadbeef' })
      assert.equal(wrongRoot.status, 401)

      // 2. Valid ?token= on GET / -> 200 HTML with standalone injection + HttpOnly SameSite=Strict cookie
      const okRoot = await rawHttpRequest({ port, path: `/?token=${token}` })
      assert.equal(okRoot.status, 200)
      assert.ok(okRoot.body.includes('data-surface="standalone"'))
      assert.ok(okRoot.body.includes('/web/orca-bridge.js'))
      assert.ok(okRoot.body.includes('/web/standalone.css'))
      assert.ok(okRoot.body.includes('/web/standalone.js'))
      assert.ok(okRoot.body.includes('window.__INSIGHTER_WEB__'))
      const setCookie = okRoot.headers['set-cookie']?.[0] ?? ''
      assert.ok(setCookie.includes(`insighter_token=${token}`))
      assert.ok(setCookie.includes('HttpOnly'))
      assert.ok(setCookie.includes('SameSite=Strict'))
      assert.ok(setCookie.includes('Path=/'))

      // 3. Subsequent GET / and GET /api/health with Cookie alone (no query token) -> 200
      const cookieOnlyRoot = await rawHttpRequest({
        port,
        path: '/',
        headers: { Cookie: `insighter_token=${token}` },
      })
      assert.equal(cookieOnlyRoot.status, 200)
      const healthCookie = await rawHttpRequest({
        port,
        path: '/api/health',
        headers: { Cookie: `insighter_token=${token}` },
      })
      assert.equal(healthCookie.status, 200)
      const healthJson = JSON.parse(healthCookie.body)
      assert.equal(healthJson.ok, true)
      assert.equal(healthJson.mode, 'cli')
      assert.equal(healthJson.version, '0.10.0')

      // 4. Health without token -> 401
      const healthUnauth = await rawHttpRequest({ port, path: '/api/health' })
      assert.equal(healthUnauth.status, 401)

      // 5. Host header validation -> 403 on bad host
      const badHost = await rawHttpRequest({
        port,
        path: `/?token=${token}`,
        headers: { Host: `evil.com:${port}` },
      })
      assert.equal(badHost.status, 403)
      const badHostZero = await rawHttpRequest({
        port,
        path: `/api/health?token=${token}`,
        headers: { Host: `0.0.0.0:${port}` },
      })
      assert.equal(badHostZero.status, 403)

      // 6. Cross-origin Origin header on POST -> 403; loopback Origin -> 200
      const crossOriginPost = await rawHttpRequest({
        port,
        method: 'POST',
        path: '/api/rpc/insight.echo',
        headers: {
          'Content-Type': 'application/json',
          'X-Insighter-Token': token,
          Origin: 'https://evil.example',
        },
        body: JSON.stringify({ input: { hi: 1 } }),
      })
      assert.equal(crossOriginPost.status, 403)

      const sameOriginPost = await rawHttpRequest({
        port,
        method: 'POST',
        path: '/api/rpc/insight.echo',
        headers: {
          'Content-Type': 'application/json',
          'X-Insighter-Token': token,
          Origin: `http://localhost:${port}`,
        },
        body: JSON.stringify({ input: { hi: 1 } }),
      })
      assert.equal(sameOriginPost.status, 200)
      assert.deepEqual(JSON.parse(sameOriginPost.body), { output: { echoed: { hi: 1 } } })

      // 7. RPC auth, empty object body, error status mapping, payload size limit
      const rpcNoAuth = await rawHttpRequest({
        port,
        method: 'POST',
        path: '/api/rpc/insight.echo',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ input: 1 }),
      })
      assert.equal(rpcNoAuth.status, 401)

      const rpcEmptyObj = await rawHttpRequest({
        port,
        method: 'POST',
        path: '/api/rpc/insight.echo',
        headers: { 'Content-Type': 'application/json', Cookie: `insighter_token=${token}` },
        body: '{}',
      })
      assert.equal(rpcEmptyObj.status, 200)
      assert.deepEqual(JSON.parse(rpcEmptyObj.body), { output: { echoed: null } })

      const rpcUnknown = await rawHttpRequest({
        port,
        method: 'POST',
        path: '/api/rpc/insight.nope',
        headers: { 'Content-Type': 'application/json', 'X-Insighter-Token': token },
        body: '{}',
      })
      assert.equal(rpcUnknown.status, 404)
      assert.equal(JSON.parse(rpcUnknown.body).error.code, 'unknown_method')

      const rpcInvalidParams = await rawHttpRequest({
        port,
        method: 'POST',
        path: '/api/rpc/insight.failParams',
        headers: { 'Content-Type': 'application/json', 'X-Insighter-Token': token },
        body: '{}',
      })
      assert.equal(rpcInvalidParams.status, 400)
      assert.equal(JSON.parse(rpcInvalidParams.body).error.code, 'invalid_params')

      const rpcGenericErr = await rawHttpRequest({
        port,
        method: 'POST',
        path: '/api/rpc/insight.failGeneric',
        headers: { 'Content-Type': 'application/json', 'X-Insighter-Token': token },
        body: '{}',
      })
      assert.equal(rpcGenericErr.status, 500)
      assert.equal(JSON.parse(rpcGenericErr.body).error.code, 'action_failed')

      const rpcTooLarge = await rawHttpRequest({
        port,
        method: 'POST',
        path: '/api/rpc/insight.echo',
        headers: { 'Content-Type': 'application/json', 'X-Insighter-Token': token },
        body: JSON.stringify({ input: 'x'.repeat(4_000) }),
      })
      assert.equal(rpcTooLarge.status, 413)

      // 8. Static web assets + strict path-traversal rejection + .ts rejection + icon.png
      const jsAsset = await rawHttpRequest({ port, path: '/web/orca-bridge.js' })
      assert.equal(jsAsset.status, 200)
      assert.ok(String(jsAsset.headers['content-type']).includes('javascript'))
      assert.ok(jsAsset.body.includes('window.__BRIDGE__'))

      const cssAsset = await rawHttpRequest({ port, path: '/web/standalone.css' })
      assert.equal(cssAsset.status, 200)
      assert.ok(String(cssAsset.headers['content-type']).includes('text/css'))

      const trav1 = await rawHttpRequest({ port, path: '/web/../panel/index.html' })
      assert.equal(trav1.status, 403)
      const trav2 = await rawHttpRequest({ port, path: '/web/%2e%2e/panel/index.html' })
      assert.equal(trav2.status, 403)
      const trav3 = await rawHttpRequest({ port, path: '/web/..%2fpanel%2findex.html' })
      assert.equal(trav3.status, 403)
      const tsFile = await rawHttpRequest({ port, path: '/web/server.ts' })
      assert.equal(tsFile.status, 403)

      const iconRes = await rawHttpRequest({ port, path: '/assets/icon.png' })
      assert.equal(iconRes.status, 200)
      assert.equal(iconRes.headers['content-type'], 'image/png')
      assert.ok(iconRes.rawBody.length > 100)

      // 9. SSE: unauthenticated -> 401; authenticated -> ready + forwarded events
      const sseUnauth = await rawHttpRequest({ port, path: '/api/events' })
      assert.equal(sseUnauth.status, 401)

      const sse = await openSseStream({ port, path: `/api/events?token=${token}` })
      try {
        assert.equal(sse.status, 200)
        assert.ok(String(sse.headers['content-type']).includes('text/event-stream'))
        const readyBuf = await sse.waitForText((b) => b.includes('event: ready'))
        assert.ok(readyBuf.includes('"mode":"cli"'))

        for (const l of listeners) {
          l('insight.updated', { reason: 'scan', timestamp: 12345, statusBarText: 'ok', requestsChanged: true })
          l('settings.changed', { key: 'language' })
        }
        const evBuf = await sse.waitForText(
          (b) => b.includes('event: insight.updated') && b.includes('event: settings.changed')
        )
        assert.ok(evBuf.includes('"reason":"scan"'))
        assert.ok(evBuf.includes('"key":"language"'))
      } finally {
        sse.close()
      }
    } finally {
      await server.stop()
    }

    assert.equal(server.getStatus().running, false)
    assert.equal(server.getStatus().url, null)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('worker insight.openWeb / insight.webStatus lifecycle, RPC/settings/storage bridge, SSE, and clean deactivate shutdown', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'insighter-worker-web-'))
  try {
    const { codexDir, piDir, agyDir } = createTempFixtureDirs(tmp)
    const host = mockHost({
      settings: { historyDays: 14, language: 'en', pricingAutoSync: false, pricingOverridesJson: '{}' },
      storage: { 'ui:dateRange': '7d' },
      results: {
        'workspace.list': () => ({ workspaces: [], truncated: false }),
        'workspace.readContext': () => null,
        'statusBar.update': () => ({ ok: true }),
      },
    })
    const mockCli = new OrcaCliCollector(async () => ({ ok: true, result: { worktrees: [], runs: [], workers: [] } }))
    const mockSpace = new WorktreeSpaceCollector(async () => ({ ok: false, stdout: '' }))
    const mockPricing = new PricingCatalogManager({
      fetchImpl: (async () => {
        throw new Error('offline')
      }) as unknown as typeof fetch,
      diskCachePath: null,
    })

    let disposeRuntime: (() => Promise<void>) | null = null
    const worker = await mountWorker(
      {
        default(orca) {
          const runtime = createWorkerRuntime(orca, {
            roots: { codexDir, piDir, agyOrcaDir: agyDir, agyGeminiDir: path.join(tmp, 'missing-gem') },
            cli: mockCli,
            worktreeSpace: mockSpace,
            pricingCatalog: mockPricing,
            disableTimer: true,
          })
          disposeRuntime = () => runtime.dispose()
        },
        async deactivate() {
          await disposeRuntime?.()
        },
      },
      { host }
    )

    let serverPort = 0
    try {
      // Initially not running
      const before = (await worker.request('insight.webStatus')) as WebServerInfoResponse
      assert.equal(before.running, false)
      assert.equal(before.url, null)
      assert.equal(before.mode, 'worker')

      // Open lazily & verify idempotency
      const opened = (await worker.request('insight.openWeb', { open: true })) as WebServerInfoResponse
      assert.equal(opened.running, true)
      assert.equal(opened.mode, 'worker')
      assert.ok(opened.port && opened.port > 0)
      assert.ok(opened.url && opened.url.startsWith(`http://127.0.0.1:${opened.port}/?token=`))
      serverPort = opened.port!

      const openedAgain = (await worker.request('insight.openWeb', { open: false })) as WebServerInfoResponse
      assert.equal(openedAgain.url, opened.url)
      assert.equal(openedAgain.port, opened.port)

      const status = (await worker.request('insight.webStatus')) as WebServerInfoResponse
      assert.equal(status.running, true)
      assert.equal(status.url, opened.url)

      const token = new URL(opened.url!).searchParams.get('token')!

      // Hit live worker RPCs via HTTP
      const ovRes = await rawHttpRequest({
        port: serverPort,
        method: 'POST',
        path: '/api/rpc/insight.overview',
        headers: { 'Content-Type': 'application/json', 'X-Insighter-Token': token },
        body: JSON.stringify({ input: { scope: 'all' } }),
      })
      assert.equal(ovRes.status, 200)
      const ovOut = JSON.parse(ovRes.body).output
      assert.equal(ovOut.kpis.sessionCount, 3)

      // settings.get + settings.set + storage.* via HTTP
      const settingsRes = await rawHttpRequest({
        port: serverPort,
        method: 'POST',
        path: '/api/rpc/settings.get',
        headers: { 'Content-Type': 'application/json', 'X-Insighter-Token': token },
        body: '{}',
      })
      assert.equal(settingsRes.status, 200)
      assert.equal(JSON.parse(settingsRes.body).output.language, 'en')

      const sse = await openSseStream({ port: serverPort, path: `/api/events?token=${token}` })
      try {
        await sse.waitForText((b) => b.includes('event: ready'))

        const setRes = await rawHttpRequest({
          port: serverPort,
          method: 'POST',
          path: '/api/rpc/settings.set',
          headers: { 'Content-Type': 'application/json', 'X-Insighter-Token': token },
          body: JSON.stringify({ input: { key: 'language', value: 'zh' } }),
        })
        assert.equal(setRes.status, 200)

        const storageSetRes = await rawHttpRequest({
          port: serverPort,
          method: 'POST',
          path: '/api/rpc/storage.set',
          headers: { 'Content-Type': 'application/json', 'X-Insighter-Token': token },
          body: JSON.stringify({ input: { key: 'ui:testKey', value: { a: 1 } } }),
        })
        assert.equal(storageSetRes.status, 200)

        const storageGetRes = await rawHttpRequest({
          port: serverPort,
          method: 'POST',
          path: '/api/rpc/storage.get',
          headers: { 'Content-Type': 'application/json', 'X-Insighter-Token': token },
          body: JSON.stringify({ input: { key: 'ui:testKey' } }),
        })
        assert.equal(storageGetRes.status, 200)
        assert.deepEqual(JSON.parse(storageGetRes.body).output, { a: 1 })

        const storageKeysRes = await rawHttpRequest({
          port: serverPort,
          method: 'POST',
          path: '/api/rpc/storage.keys',
          headers: { 'Content-Type': 'application/json', 'X-Insighter-Token': token },
          body: '{}',
        })
        assert.equal(storageKeysRes.status, 200)
        assert.ok(JSON.parse(storageKeysRes.body).output.includes('ui:testKey'))

        const storageDelRes = await rawHttpRequest({
          port: serverPort,
          method: 'POST',
          path: '/api/rpc/storage.delete',
          headers: { 'Content-Type': 'application/json', 'X-Insighter-Token': token },
          body: JSON.stringify({ input: { key: 'ui:testKey' } }),
        })
        assert.equal(storageDelRes.status, 200)

        const refreshRes = await rawHttpRequest({
          port: serverPort,
          method: 'POST',
          path: '/api/rpc/insight.refresh',
          headers: { 'Content-Type': 'application/json', 'X-Insighter-Token': token },
          body: JSON.stringify({ input: { force: true } }),
        })
        assert.equal(refreshRes.status, 200)

        const sseBuf = await sse.waitForText((b) => b.includes('event: insight.updated'))
        assert.ok(sseBuf.includes('event: insight.updated'))
      } finally {
        sse.close()
      }
    } finally {
      await worker.deactivate()
    }

    // Verify server socket is closed after worker disposal
    let connectFailed = false
    try {
      await rawHttpRequest({ port: serverPort, path: '/' })
    } catch {
      connectFailed = true
    }
    assert.equal(connectFailed, true, 'worker HTTP server must shut down cleanly on dispose')
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('CLI web command enforces loopback host, covers full InsighterService RPC dispatcher & web-prefs persistence, and shuts down cleanly', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'insighter-cli-web-'))
  try {
    const { codexDir, piDir, agyDir } = createTempFixtureDirs(tmp)
    const globalDir = path.join(tmp, 'global-data')
    const mockCli = new OrcaCliCollector(async () => ({ ok: true, result: { worktrees: [], runs: [], workers: [] } }))
    const mockSpace = new WorktreeSpaceCollector(async () => ({ ok: false, stdout: '' }))
    const mockPricing = new PricingCatalogManager({
      fetchImpl: (async () => {
        throw new Error('offline')
      }) as unknown as typeof fetch,
      diskCachePath: null,
    })

    const service = new InsighterService({
      roots: { codexDir, piDir, agyOrcaDir: agyDir, agyGeminiDir: path.join(tmp, 'missing-gem') },
      cli: mockCli,
      worktreeSpace: mockSpace,
      pricingCatalog: mockPricing,
      defaultWorkspacePath: '/workspace/demo-repo',
      defaultHistoryDays: 14,
      refreshTtlMs: 0,
      globalDataDir: globalDir,
      globalStorageEnabled: true,
    })

    // Reject non-loopback --host
    const badHostRes = await runCli(['web', '--host', '0.0.0.0', '--no-open'], { service })
    assert.equal(badHostRes.exitCode, 1)
    assert.ok(badHostRes.stderr.includes('127.0.0.1'))

    // Reject invalid --port
    const badPortRes = await runCli(['web', '--port', '99999', '--no-open'], { service })
    assert.equal(badPortRes.exitCode, 1)
    assert.ok(badPortRes.stderr.includes('Invalid --port'))

    // Launch real CLI web command and abort cleanly
    const ac = new AbortController()
    let stdoutBuf = ''
    let openedUrl: string | null = null
    const cliPromise = runCli(['web', '--no-open', '--port', '0'], {
      service,
      signal: ac.signal,
      stdoutWrite: (chunk) => {
        stdoutBuf += chunk
      },
      openBrowser: (url) => {
        openedUrl = url
      },
      webPollIntervalMs: 0,
    })

    // Wait briefly for URL to be emitted to stdout
    const startWait = Date.now()
    while (!stdoutBuf.includes('http://127.0.0.1:') && Date.now() - startWait < 3_000) {
      await new Promise((r) => setTimeout(r, 20))
    }
    const urlMatch = stdoutBuf.match(/http:\/\/127\.0\.0\.1:(\d+)\/\?token=([a-f0-9]{32})/)
    assert.ok(urlMatch, `Expected loopback URL with 32-hex token in stdout, got: ${stdoutBuf}`)
    assert.equal(openedUrl, null, '--no-open must suppress browser launch')

    const port = Number(urlMatch![1])
    const token = urlMatch![2]

    const rpc = async (name: string, input?: unknown) => {
      const res = await rawHttpRequest({
        port,
        method: 'POST',
        path: `/api/rpc/${encodeURIComponent(name)}`,
        headers: { 'Content-Type': 'application/json', 'X-Insighter-Token': token },
        body: JSON.stringify({ input }),
      })
      return { status: res.status, json: JSON.parse(res.body) }
    }

    try {
      // Exercise ALL insight.* RPCs in CLI mode
      const st = await rpc('insight.status')
      assert.equal(st.status, 200)
      assert.equal(st.json.output.indexedSessions, 3)

      const cat = await rpc('insight.catalog', { force: false })
      assert.equal(cat.status, 200)
      assert.ok(Array.isArray(cat.json.output.projects))

      const ov = await rpc('insight.overview', { scope: 'all' })
      assert.equal(ov.status, 200)
      assert.equal(ov.json.output.kpis.sessionCount, 3)

      const act = await rpc('insight.tokenActivity', { scope: 'all', range: '7d' })
      assert.equal(act.status, 200)
      assert.ok(Array.isArray(act.json.output.barBuckets))

      const sess = await rpc('insight.sessions', { scope: 'all' })
      assert.equal(sess.status, 200)
      assert.ok(sess.json.output.items.length >= 1)
      const firstSid = sess.json.output.items[0].sessionId

      const ctx = await rpc('insight.sessionContext', { sessionId: firstSid })
      assert.equal(ctx.status, 200)
      assert.equal(ctx.json.output.sessionId, firstSid)

      const missingCtx = await rpc('insight.sessionContext', { sessionId: 'does-not-exist' })
      assert.equal(missingCtx.status, 404)

      const runs = await rpc('insight.runs', { scope: 'all' })
      assert.equal(runs.status, 200)
      assert.ok(Array.isArray(runs.json.output.runs))

      const missingRun = await rpc('insight.runGraph', { runId: 'session:missing' })
      assert.equal(missingRun.status, 404)

      const retro = await rpc('insight.retro', { subjectType: 'scope', scope: 'all' })
      assert.equal(retro.status, 200)
      assert.ok(retro.json.output.facts)

      const reqs = await rpc('insight.requests', { scope: 'all' })
      assert.equal(reqs.status, 200)
      assert.ok(reqs.json.output.totalMatched > 0)

      const space = await rpc('insight.worktreeSpace', { workspacePath: '/workspace/demo-repo' })
      assert.equal(space.status, 200)

      const storageStats = await rpc('insight.storage')
      assert.equal(storageStats.status, 200)

      const pricing = await rpc('insight.pricing')
      assert.equal(pricing.status, 200)
      assert.ok(Array.isArray(pricing.json.output.detectedModels))

      const refreshRes = await rpc('insight.refresh', { force: false })
      assert.equal(refreshRes.status, 200)
      assert.ok(refreshRes.json.output.fileCount >= 3)

      const syncWs = await rpc('insight.syncWorkspace', {})
      assert.equal(syncWs.status, 200)
      assert.equal(syncWs.json.output.activeWorkspacePath, '/workspace/demo-repo')

      const webSt = await rpc('insight.webStatus')
      assert.equal(webSt.status, 200)
      assert.equal(webSt.json.output.running, true)
      assert.equal(webSt.json.output.mode, 'cli')

      const openWeb = await rpc('insight.openWeb')
      assert.equal(openWeb.status, 200)
      assert.equal(openWeb.json.output.port, port)

      // Persist settings & storage into <globalDir>/web-prefs.json
      const setLang = await rpc('settings.set', { key: 'language', value: 'zh' })
      assert.equal(setLang.status, 200)
      const getLang = await rpc('settings.get', { key: 'language' })
      assert.equal(getLang.json.output, 'zh')

      const stSet = await rpc('storage.set', { key: 'ui:order', value: ['kpi', 'activity'] })
      assert.equal(stSet.status, 200)
      const stGet = await rpc('storage.get', { key: 'ui:order' })
      assert.deepEqual(stGet.json.output, ['kpi', 'activity'])
      const stKeys = await rpc('storage.keys')
      assert.deepEqual(stKeys.json.output, ['ui:order'])

      const prefsFile = path.join(globalDir, 'web-prefs.json')
      assert.ok(fs.existsSync(prefsFile), 'web-prefs.json should be persisted under globalDataDir')
      const prefsJson = JSON.parse(fs.readFileSync(prefsFile, 'utf8'))
      assert.equal(prefsJson.settings.language, 'zh')
      assert.deepEqual(prefsJson.storage['ui:order'], ['kpi', 'activity'])

      // Clean up storage key
      const stDel = await rpc('storage.delete', { key: 'ui:order' })
      assert.equal(stDel.status, 200)
      const stGetAfter = await rpc('storage.get', { key: 'ui:order' })
      assert.equal(stGetAfter.json.output, null)
    } finally {
      ac.abort()
    }

    const cliExit = await cliPromise
    assert.equal(cliExit.exitCode, 0)

    // Verify server shut down cleanly
    let refused = false
    try {
      await rawHttpRequest({ port, path: '/' })
    } catch {
      refused = true
    }
    assert.equal(refused, true, 'CLI web server must shut down cleanly on abort/signal')
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('OrcaCliCollector.openBrowserTab creates, reuses via tab switch, falls back from path selector, and handles failures cleanly', async () => {
  // 1. Fresh create when no matching tab exists
  const calls1: string[][] = []
  const cliCreate = new OrcaCliCollector(async (args) => {
    calls1.push(args)
    if (args[0] === 'tab' && args[1] === 'list') {
      return {
        ok: true,
        result: {
          tabs: [
            { browserPageId: 'other-page', index: 0, url: 'https://example.com/' },
          ],
        },
      }
    }
    if (args[0] === 'tab' && args[1] === 'create') {
      return { ok: true, result: { browserPageId: 'new-page-123' } }
    }
    return { ok: false, error: 'unexpected' }
  })

  const res1 = await cliCreate.openBrowserTab('http://127.0.0.1:43210/?token=abc', {
    originPrefix: 'http://127.0.0.1:43210/',
  })
  assert.deepEqual(res1, { ok: true, reused: false, pageId: 'new-page-123' })
  assert.deepEqual(calls1, [
    ['tab', 'list', '--worktree', 'active'],
    ['tab', 'create', '--url', 'http://127.0.0.1:43210/?token=abc', '--worktree', 'active', '--focus'],
  ])

  // 2. Dedup/reuse via tab switch --page when matching origin tab already exists
  const calls2: string[][] = []
  const cliReuse = new OrcaCliCollector(async (args) => {
    calls2.push(args)
    if (args[0] === 'tab' && args[1] === 'list') {
      return {
        ok: true,
        result: {
          tabs: [
            { browserPageId: 'existing-page-456', index: 2, url: 'http://127.0.0.1:43210/' },
          ],
        },
      }
    }
    if (args[0] === 'tab' && args[1] === 'switch') {
      return { ok: true, result: { ok: true } }
    }
    return { ok: false, error: 'should not create duplicate' }
  })

  const res2 = await cliReuse.openBrowserTab('http://127.0.0.1:43210/?token=abc', {
    originPrefix: 'http://127.0.0.1:43210/',
  })
  assert.deepEqual(res2, { ok: true, reused: true, pageId: 'existing-page-456' })
  assert.deepEqual(calls2, [
    ['tab', 'list', '--worktree', 'active'],
    ['tab', 'switch', '--page', 'existing-page-456', '--worktree', 'active', '--focus'],
  ])

  // 3. Explicit worktree path selector falls back to active when path selector fails
  const calls3: string[][] = []
  const cliFallbackSel = new OrcaCliCollector(async (args) => {
    calls3.push(args)
    if (args.includes('path:/repo/missing')) {
      return { ok: false, error: 'worktree not found' }
    }
    if (args[0] === 'tab' && args[1] === 'list') {
      return { ok: true, result: { tabs: [] } }
    }
    if (args[0] === 'tab' && args[1] === 'create') {
      return { ok: true, result: { tab: { browserPageId: 'fb-page-789' } } }
    }
    return { ok: false, error: 'unexpected' }
  })

  const res3 = await cliFallbackSel.openBrowserTab('http://127.0.0.1:50000/?token=xyz', {
    worktree: '/repo/missing',
    originPrefix: 'http://127.0.0.1:50000/',
  })
  assert.deepEqual(res3, { ok: true, reused: false, pageId: 'fb-page-789' })
  assert.deepEqual(calls3[0], ['tab', 'list', '--worktree', 'path:/repo/missing'])
  assert.deepEqual(calls3[1], ['tab', 'list', '--worktree', 'active'])
  assert.deepEqual(calls3[2], ['tab', 'create', '--url', 'http://127.0.0.1:50000/?token=xyz', '--worktree', 'active', '--focus'])

  // 3b. Falls back all the way to omitting --worktree when both path selector and active fail
  const calls3b: string[][] = []
  const cliNoWorktree = new OrcaCliCollector(async (args) => {
    calls3b.push(args)
    if (args.includes('--worktree')) {
      return { ok: false, error: 'worktree selector unavailable' }
    }
    if (args[0] === 'tab' && args[1] === 'list') {
      return { ok: true, result: { tabs: [] } }
    }
    if (args[0] === 'tab' && args[1] === 'create') {
      return { ok: true, result: { browserPageId: 'global-page-999' } }
    }
    return { ok: false, error: 'unexpected' }
  })
  const res3b = await cliNoWorktree.openBrowserTab('http://127.0.0.1:50001/?token=xyz', {
    worktree: '/folder/workspace',
    originPrefix: 'http://127.0.0.1:50001/',
  })
  assert.deepEqual(res3b, { ok: true, reused: false, pageId: 'global-page-999' })
  assert.ok(
    calls3b.some((c) => c[0] === 'tab' && c[1] === 'create' && !c.includes('--worktree')),
    'falls back to tab create without --worktree'
  )

  // 4. Graceful failure when CLI fails or throws
  const cliFail = new OrcaCliCollector(async () => ({ ok: false, error: 'orca desktop unavailable' }))
  const res4 = await cliFail.openBrowserTab('http://127.0.0.1:50000/?token=xyz')
  assert.equal(res4.ok, false)
  assert.equal(res4.error, 'orca desktop unavailable')

  const cliThrow = new OrcaCliCollector(async () => {
    throw new Error('ENOENT orca')
  })
  const res5 = await cliThrow.openBrowserTab('http://127.0.0.1:50000/?token=xyz')
  assert.equal(res5.ok, false)
  assert.ok(res5.error?.includes('ENOENT'))
})

test('worker insight.openWeb returns openedIn orca vs fallback none and CLI web supports --orca / --target', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'insighter-orca-tab-'))
  try {
    const { codexDir, piDir, agyDir } = createTempFixtureDirs(tmp)
    let failTabCreate = false
    const tabCalls: string[][] = []
    let existingTabUrl: string | null = null

    const mockCli = new OrcaCliCollector(async (args) => {
      if (args[0] === 'tab') {
        tabCalls.push(args)
        if (args[1] === 'list') {
          return {
            ok: true,
            result: {
              tabs: existingTabUrl
                ? [{ browserPageId: 'orca-page-1', index: 0, url: existingTabUrl }]
                : [],
            },
          }
        }
        if (args[1] === 'switch') {
          return failTabCreate ? { ok: false, error: 'switch failed' } : { ok: true, result: { ok: true } }
        }
        if (args[1] === 'create') {
          if (failTabCreate) return { ok: false, error: 'desktop_unavailable' }
          const urlIdx = args.indexOf('--url')
          existingTabUrl = urlIdx >= 0 ? args[urlIdx + 1] : null
          return { ok: true, result: { browserPageId: 'orca-page-1' } }
        }
      }
      return { ok: true, result: { worktrees: [], runs: [], workers: [] } }
    })

    const host = mockHost({
      settings: { historyDays: 14, language: 'en', pricingAutoSync: false, pricingOverridesJson: '{}' },
      results: {
        'workspace.list': () => ({ workspaces: [], truncated: false }),
        'workspace.readContext': () => null,
        'statusBar.update': () => ({ ok: true }),
      },
    })

    let disposeRuntime: (() => Promise<void>) | null = null
    const worker = await mountWorker(
      {
        default(orca) {
          const runtime = createWorkerRuntime(orca, {
            roots: { codexDir, piDir, agyOrcaDir: agyDir, agyGeminiDir: path.join(tmp, 'missing-gem') },
            cli: mockCli,
            worktreeSpace: new WorktreeSpaceCollector(async () => ({ ok: false, stdout: '' })),
            pricingCatalog: new PricingCatalogManager({
              fetchImpl: (async () => {
                throw new Error('offline')
              }) as unknown as typeof fetch,
              diskCachePath: null,
            }),
            disableTimer: true,
          })
          disposeRuntime = () => runtime.dispose()
        },
        async deactivate() {
          await disposeRuntime?.()
        },
      },
      { host }
    )

    try {
      // Default target -> opens in Orca tab
      const first = (await worker.request('insight.openWeb', { open: true })) as WebServerInfoResponse
      assert.equal(first.running, true)
      assert.equal(first.openedIn, 'orca')
      assert.equal(first.openError, null)
      assert.ok(tabCalls.some((c) => c[0] === 'tab' && c[1] === 'create'))

      // Second call -> reuses existing tab via tab switch
      const second = (await worker.request('insight.openWeb', { open: true, target: 'orca' })) as WebServerInfoResponse
      assert.equal(second.openedIn, 'orca')
      assert.equal(second.openError, null)
      assert.ok(tabCalls.some((c) => c[0] === 'tab' && c[1] === 'switch'))

      // target: 'external' -> skips Orca tab creation and returns openedIn: 'none'
      const prevLen = tabCalls.length
      const extRes = (await worker.request('insight.openWeb', { open: true, target: 'external' })) as WebServerInfoResponse
      assert.equal(extRes.openedIn, 'none')
      assert.equal(extRes.openError, null)
      assert.equal(tabCalls.length, prevLen)

      // open: false -> skips Orca tab creation
      const noOpenRes = (await worker.request('insight.openWeb', { open: false })) as WebServerInfoResponse
      assert.equal(noOpenRes.openedIn, 'none')
      assert.equal(tabCalls.length, prevLen)

      // Failure fallback -> returns openedIn: 'none' and openError
      existingTabUrl = null
      failTabCreate = true
      const fbRes = (await worker.request('insight.openWeb', { open: true, target: 'orca' })) as WebServerInfoResponse
      assert.equal(fbRes.running, true)
      assert.equal(fbRes.openedIn, 'none')
      assert.equal(fbRes.openError, 'desktop_unavailable')
    } finally {
      await worker.deactivate()
    }

    // CLI web --target validation and --orca invocation
    const service = new InsighterService({
      roots: { codexDir, piDir, agyOrcaDir: agyDir, agyGeminiDir: path.join(tmp, 'missing-gem') },
      cli: mockCli,
      worktreeSpace: new WorktreeSpaceCollector(async () => ({ ok: false, stdout: '' })),
      defaultWorkspacePath: '/workspace/demo-repo',
      refreshTtlMs: 0,
      globalDataDir: null,
    })

    const badTarget = await runCli(['web', '--target', 'safari', '--no-open'], { service })
    assert.equal(badTarget.exitCode, 1)
    assert.ok(badTarget.stderr.includes('Invalid --target'))

    const ac = new AbortController()
    let orcaOpenedUrl: string | null = null
    let extOpenedUrl: string | null = null
    const cliPromise = runCli(['web', '--orca', '--port', '0'], {
      service,
      signal: ac.signal,
      stdoutWrite: () => {},
      openOrcaTab: async (url) => {
        orcaOpenedUrl = url
        ac.abort()
        return { ok: true, reused: false, pageId: 'cli-page-1' }
      },
      openBrowser: (url) => {
        extOpenedUrl = url
      },
      webPollIntervalMs: 0,
    })
    const cliRes = await cliPromise
    assert.equal(cliRes.exitCode, 0)
    assert.ok(orcaOpenedUrl && (orcaOpenedUrl as string).startsWith('http://127.0.0.1:'))
    assert.equal(extOpenedUrl, null, 'external browser should not be invoked when Orca tab open succeeds')
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('CLI web-prefs concurrent initial load, atomic writes, globalStorageEnabled=false persistence, and pricingOverridesJson revision reset', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'insighter-web-prefs-'))
  try {
    const { codexDir, piDir, agyDir } = createTempFixtureDirs(tmp)
    const globalDir = path.join(tmp, 'global-data')
    fs.mkdirSync(globalDir, { recursive: true })
    const prefsPath = path.join(globalDir, 'web-prefs.json')
    fs.writeFileSync(
      prefsPath,
      JSON.stringify({
        settings: { language: 'zh', historyDays: 30 },
        storage: { 'ui:dateRange': '30d' },
      }),
      'utf8'
    )

    const makeSvc = () =>
      new InsighterService({
        roots: { codexDir, piDir, agyOrcaDir: agyDir, agyGeminiDir: path.join(tmp, 'missing-gem') },
        cli: new OrcaCliCollector(async () => ({ ok: true, result: { worktrees: [], runs: [], workers: [] } })),
        worktreeSpace: new WorktreeSpaceCollector(async () => ({ ok: false, stdout: '' })),
        pricingCatalog: new PricingCatalogManager({
          fetchImpl: (async () => {
            throw new Error('offline')
          }) as unknown as typeof fetch,
          diskCachePath: null,
        }),
        defaultWorkspacePath: '/workspace/demo-repo',
        defaultHistoryDays: 14,
        refreshTtlMs: 0,
        globalDataDir: globalDir,
        globalStorageEnabled: true,
      })

    // 1. Concurrent startup RPCs must ALL wait for the same initial disk load (no race returning defaults)
    const svc1 = makeSvc()
    const [langVal, allSettings, dateRangeVal] = await Promise.all([
      svc1.dispatchRpc('settings.get', { key: 'language' }),
      svc1.dispatchRpc('settings.get'),
      svc1.dispatchRpc('storage.get', { key: 'ui:dateRange' }),
    ])
    assert.equal(langVal, 'zh')
    assert.equal((allSettings as Record<string, unknown>).historyDays, 30)
    assert.equal(dateRangeVal, '30d')

    // 2. Concurrent settings.set + storage.set serialize atomically without corrupting web-prefs.json,
    //    and setting globalStorageEnabled: false STILL persists to disk across restart!
    const reqBefore = (await svc1.dispatchRpc('insight.requests', { scope: 'all' })) as { revision: number }
    const ovJson = JSON.stringify({ 'gpt-5': { input: 10, output: 20 } })
    await Promise.all([
      svc1.dispatchRpc('settings.set', { key: 'globalStorageEnabled', value: false }),
      svc1.dispatchRpc('settings.set', { key: 'pricingOverridesJson', value: ovJson }),
      svc1.dispatchRpc('storage.set', { key: 'ui:view', value: 'flow' }),
    ])

    // pricingOverridesJson / globalStorageEnabled change must bump requestsRevision (no stale 'unchanged' delta)
    const reqAfter = (await svc1.dispatchRpc('insight.requests', {
      scope: 'all',
      knownRevision: reqBefore.revision,
    })) as { revision: number; deltaMode?: string }
    assert.ok(reqAfter.revision > reqBefore.revision, 'pricingOverridesJson change must increment requestsRevision')
    assert.notEqual(reqAfter.deltaMode, 'unchanged')

    // Fresh service instance reads persisted globalStorageEnabled=false and ui:view cleanly
    const svc2 = makeSvc()
    assert.equal(await svc2.dispatchRpc('settings.get', { key: 'globalStorageEnabled' }), false)
    assert.equal(await svc2.dispatchRpc('storage.get', { key: 'ui:view' }), 'flow')
    assert.equal(await svc2.dispatchRpc('settings.get', { key: 'pricingOverridesJson' }), ovJson)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('OrcaCliCollector.openPluginPanel resolves pluginKey, caches, retries stale key, and worker handles insight.panelInfo / insight.openPage / open-panel', async () => {
  const calls: string[][] = []
  let listPlugins: Array<Record<string, unknown>> = [
    {
      pluginKey: 'other.plugin',
      name: 'Other',
      status: 'running',
      isDev: false,
      panels: [{ id: 'insight-page' }],
    },
    {
      pluginKey: 'lyousan.insighter',
      name: 'Insighter for Orca',
      status: 'idle',
      isDev: false,
      panels: [{ id: 'insight' }, { id: 'insight-page' }],
    },
    {
      pluginKey: 'local.insighter',
      name: 'Insighter for Orca',
      status: 'running',
      isDev: true,
      panels: [{ id: 'insight' }, { id: 'insight-page' }],
    },
  ]
  let failKeys = new Set<string>()
  const cli = new OrcaCliCollector(async (args) => {
    calls.push(args)
    if (args[0] === 'plugin' && args[1] === 'list') {
      return { ok: true, result: { plugins: listPlugins } }
    }
    if (args[0] === 'plugin' && args[1] === 'open') {
      if (failKeys.has(args[2])) return { ok: false, error: 'plugin_not_found' }
      return { ok: true, result: { ok: true } }
    }
    return { ok: true, result: { worktrees: [], runs: [], workers: [] } }
  })

  // 1. Picks running dev match with exact panelId & caches pluginKey
  const r1 = await cli.openPluginPanel('insight-page')
  assert.equal(r1.ok, true)
  assert.equal(r1.pluginKey, 'local.insighter')
  assert.equal(r1.panelId, 'insight-page')
  assert.equal(calls.filter((c) => c[1] === 'list').length, 1)
  assert.deepEqual(calls[1], ['plugin', 'open', 'local.insighter', '--panel', 'insight-page'])

  // 2. Second call uses cached pluginKey without calling plugin list again
  const r2 = await cli.openPluginPanel('insight-page')
  assert.equal(r2.ok, true)
  assert.equal(r2.pluginKey, 'local.insighter')
  assert.equal(calls.filter((c) => c[1] === 'list').length, 1)

  // 3. Stale cached pluginKey triggers one re-resolution and succeeds on replacement key
  failKeys = new Set(['local.insighter'])
  listPlugins = [
    {
      pluginKey: 'lyousan.insighter',
      name: 'Insighter for Orca',
      status: 'running',
      isDev: false,
      panels: [{ id: 'insight' }, { id: 'insight-page' }],
    },
  ]
  const r3 = await cli.openPluginPanel('insight-page')
  assert.equal(r3.ok, true)
  assert.equal(r3.pluginKey, 'lyousan.insighter')
  assert.equal(calls.filter((c) => c[1] === 'list').length, 2)

  // 4. Clean error return when CLI list is empty or throws
  const emptyCli = new OrcaCliCollector(async () => ({ ok: true, result: { plugins: [] } }))
  const rEmpty = await emptyCli.openPluginPanel('insight-page')
  assert.equal(rEmpty.ok, false)
  assert.equal(rEmpty.pluginKey, null)
  assert.ok(rEmpty.error && rEmpty.error.length > 0)

  const throwCli = new OrcaCliCollector(async () => {
    throw new Error('ENOENT orca')
  })
  const rThrow = await throwCli.openPluginPanel('insight-page')
  assert.equal(rThrow.ok, false)
  assert.ok(rThrow.error?.includes('ENOENT'))

  // 5. Worker insight.panelInfo, insight.openPage, and open-panel command
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'insighter-native-page-'))
  try {
    const { codexDir, piDir, agyDir } = createTempFixtureDirs(tmp)
    const workerCalls: string[][] = []
    let failWorkerOpen = false
    const mockWorkerCli = new OrcaCliCollector(async (args) => {
      workerCalls.push(args)
      if (args[0] === 'plugin' && args[1] === 'list') {
        return {
          ok: true,
          result: {
            plugins: [
              {
                pluginKey: 'local.insighter',
                name: 'Insighter for Orca',
                status: 'running',
                isDev: true,
                panels: [{ id: 'insight' }, { id: 'insight-page' }],
              },
            ],
          },
        }
      }
      if (args[0] === 'plugin' && args[1] === 'open') {
        if (failWorkerOpen) return { ok: false, error: 'desktop_unavailable' }
        return { ok: true, result: { ok: true } }
      }
      return { ok: true, result: { worktrees: [], runs: [], workers: [] } }
    })

    const host = mockHost({
      settings: { historyDays: 14, language: 'en', pricingAutoSync: false, pricingOverridesJson: '{}' },
      results: {
        'workspace.list': () => ({ workspaces: [{ id: 'w', kind: 'worktree', hostId: null, name: 'repo', path: '/repo', branch: 'main', project: null }], truncated: false }),
        'terminal.focus': ({ terminalId }: { terminalId: string }) => {
          if (terminalId === 'denied') throw Object.assign(new Error('denied'), { code: 'not_permitted' })
          return { focused: terminalId === 'alive' }
        },
        'agents.list': () => ({ agents: [{ terminalId: 'alive', sessionId: 'sid', title: 'test', agent: 'codex', state: 'working', stateStartedAt: 1 }] }),
        'workspace.open': ({ workspaceId }: { workspaceId: string }) => ({ opened: workspaceId === 'w' }),
        'workspace.readContext': () => null,
        'statusBar.update': () => ({ ok: true }),
      },
    })

    let disposeRuntime: (() => Promise<void>) | null = null
    const worker = await mountWorker(
      {
        default(orca) {
          const runtime = createWorkerRuntime(orca, {
            roots: { codexDir, piDir, agyOrcaDir: agyDir, agyGeminiDir: path.join(tmp, 'missing-gem') },
            cli: mockWorkerCli,
            worktreeSpace: new WorktreeSpaceCollector(async () => ({ ok: false, stdout: '' })),
            pricingCatalog: new PricingCatalogManager({
              fetchImpl: (async () => {
                throw new Error('offline')
              }) as unknown as typeof fetch,
              diskCachePath: null,
            }),
            disableTimer: true,
          })
          disposeRuntime = () => runtime.dispose()
        },
        async deactivate() {
          await disposeRuntime?.()
        },
      },
      { host }
    )

    try {
      const sidebarInfo = await worker.request('insight.panelInfo', undefined, { panel: 'insight' })
      const capabilities = { canFocusTerminal: true, canOpenWorkspace: true }
      assert.deepEqual(sidebarInfo, { panelId: 'insight', placement: 'sidebar', capabilities, initialSync: null })
      const focus = (target: object) => worker.request('insight.focusTarget', target)
      await worker.emit('agent.status.changed', {
        workspaceId: 'w', paneKey: 'pane', state: 'working',
        terminalId: 'alive', sessionId: 'tracked-session', receivedAt: Date.now(),
      })
      assert.deepEqual(await focus({ sessionId: 'tracked-session' }), { ok: true, mode: 'terminal', terminalId: 'alive' })
      assert.deepEqual(await focus({ terminalId: 'alive' }), { ok: true, mode: 'terminal', terminalId: 'alive' })
      assert.deepEqual(await focus({ sessionId: 'sid', workspacePath: '/repo' }), { ok: true, mode: 'terminal', terminalId: 'alive' })
      assert.deepEqual(await focus({ terminalId: 'old', workspacePath: '/repo' }),
        { ok: true, mode: 'workspace', workspaceId: 'w', fallbackFromTerminal: true })
      assert.deepEqual(await focus({ terminalId: 'denied', workspacePath: '/repo' }),
        { ok: false, mode: 'none', reason: 'not_permitted' })
      assert.deepEqual(await focus({}), { ok: false, mode: 'none', reason: 'target_unavailable' })

      const pageInfo = await worker.request('insight.panelInfo', undefined, { panel: 'insight-page' })
      assert.deepEqual(pageInfo, { panelId: 'insight-page', placement: 'page', capabilities, initialSync: null })

      const sync = { tab: 'flow', workspacePath: '/repo', projectId: null, rangeKey: '7d' }
      const openRes = await worker.request('insight.openPage', { panelId: 'insight-page', sync })
      assert.deepEqual(worker.posts.find(post => post.event === 'insight.pageSync')?.payload, sync)
      assert.deepEqual(await worker.request('insight.panelInfo', undefined, { panel: 'insight' }), sidebarInfo)
      assert.deepEqual(await worker.request('insight.panelInfo', undefined, { panel: 'insight-page' }), { ...pageInfo, initialSync: sync })
      assert.deepEqual(await worker.request('insight.panelInfo', undefined, { panel: 'insight-page' }), pageInfo)
      assert.deepEqual(openRes, {
        opened: true,
        pluginKey: 'local.insighter',
        panelId: 'insight-page',
        error: null,
      })
      assert.ok(workerCalls.some((c) => c[0] === 'plugin' && c[1] === 'open' && c[2] === 'local.insighter' && c[4] === 'insight-page'))

      failWorkerOpen = true
      const openFail = await worker.request('insight.openPage', { panelId: 'insight-page' })
      assert.equal(openFail.opened, false)
      assert.equal(openFail.error, 'desktop_unavailable')

      // open-panel command attempts native open and still resolves cleanly on failure
      const prevOpenCount = workerCalls.filter((c) => c[1] === 'open').length
      const cmdRes = await worker.command('open-panel')
      assert.equal(typeof cmdRes, 'string')
      assert.equal(workerCalls.filter((c) => c[1] === 'open').length, prevOpenCount + 1)
    } finally {
      await worker.deactivate()
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})
