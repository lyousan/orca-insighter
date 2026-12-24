import fs from 'node:fs'
import path from 'node:path'
import { assert, test } from 'orca/testing'

const ROOT = process.cwd()
const PANEL_PATH = path.join(ROOT, 'src/panel/index.html')

function loadPanelDicts(html: string): { zh: Record<string, string>; en: Record<string, string> } {
  const m = html.match(/const I18N = (\{[\s\S]*?\n      \})\n/)
  assert.ok(m, 'Expected const I18N = { ... } in src/panel/index.html')
  return Function(`return ${m![1]}`)() as { zh: Record<string, string>; en: Record<string, string> }
}

test('panel I18N dictionaries stay symmetric and cover all data-i18n attributes', () => {
  const html = fs.readFileSync(PANEL_PATH, 'utf8')
  const { zh, en } = loadPanelDicts(html)
  const zhKeys = Object.keys(zh)
  const enKeys = Object.keys(en)

  const onlyZh = zhKeys.filter((k) => !(k in en))
  const onlyEn = enKeys.filter((k) => !(k in zh))
  assert.deepEqual(onlyZh, [], `Keys only in zh: ${onlyZh.join(', ')}`)
  assert.deepEqual(onlyEn, [], `Keys only in en: ${onlyEn.join(', ')}`)

  const attrs = [...html.matchAll(/data-i18n(?:-(?:html|title|aria|placeholder))?="([^"]+)"/g)].map((x) => x[1])
  const missingZh = [...new Set(attrs)].filter((k) => !(k in zh))
  const missingEn = [...new Set(attrs)].filter((k) => !(k in en))
  assert.deepEqual(missingZh, [], `Missing zh keys for DOM attrs: ${missingZh.join(', ')}`)
  assert.deepEqual(missingEn, [], `Missing en keys for DOM attrs: ${missingEn.join(', ')}`)
})

test('top tab bar and ranking dimension tabs are wired for i18n with localized Chinese labels', () => {
  const html = fs.readFileSync(PANEL_PATH, 'utf8')
  const { zh, en } = loadPanelDicts(html)

  const topTabs = [
    ['overview', 'tabOverview'],
    ['sessions', 'tabSessions'],
    ['flow', 'tabFlow'],
    ['requests', 'tabRequests'],
    ['settings', 'tabSettings'],
  ] as const

  for (const [dataTab, key] of topTabs) {
    assert.ok(
      new RegExp(`data-tab="${dataTab}"[^>]*data-i18n="${key}"`).test(html),
      `Expected tab button ${dataTab} to bind data-i18n="${key}"`
    )
    assert.ok(/[\u4e00-\u9fff]/.test(zh[key]), `Expected zh.${key} to contain Chinese characters, got: ${zh[key]}`)
    assert.notEqual(zh[key], en[key], `Expected zh.${key} to differ from en.${key}`)
  }

  const dimTabs = [
    ['agent', 'dimAgent'],
    ['model', 'dimModel'],
    ['worktree', 'dimWorktree'],
    ['session', 'dimSession'],
  ] as const

  for (const [dim, key] of dimTabs) {
    assert.ok(
      new RegExp(`data-dim="${dim}"[^>]*data-i18n="${key}"`).test(html),
      `Expected ranking dim button ${dim} to bind data-i18n="${key}"`
    )
    assert.ok(key in zh && key in en, `Expected ${key} in both zh and en dictionaries`)
  }
})

test('SpaceSniffer treemap observes resizes without hard-clamping narrow sidebars', () => {
  const html = fs.readFileSync(PANEL_PATH, 'utf8')
  const start = html.indexOf('function renderSpaceSnifferTreemap(')
  assert.ok(start >= 0, 'Expected renderSpaceSnifferTreemap in src/panel/index.html')
  const body = html.slice(start, start + 6500)
  assert.ok(body.includes('ResizeObserver'), 'Expected renderSpaceSnifferTreemap to use ResizeObserver')
  assert.ok(!body.includes('Math.max(220'), 'Expected renderSpaceSnifferTreemap not to hard-clamp width to 220px')
})

test('all plugin version declarations match 0.2.0', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'orca-plugin.json'), 'utf8'))
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
  const worker = fs.readFileSync(path.join(ROOT, 'src/worker/index.ts'), 'utf8')
  const cli = fs.readFileSync(path.join(ROOT, 'src/cli/runtime.ts'), 'utf8')
  const mcp = fs.readFileSync(path.join(ROOT, 'src/mcp/server.ts'), 'utf8')

  const workerMatch = worker.match(/const VERSION = '([^']+)'/)
  const cliMatch = cli.match(/const VERSION = '([^']+)'/)
  const mcpMatch = mcp.match(/serverInfo:\s*\{\s*name:\s*'orca-insighter',\s*version:\s*'([^']+)'\s*\}/)

  assert.equal(manifest.version, '0.2.0')
  assert.equal(pkg.version, '0.2.0')
  assert.equal(workerMatch?.[1], '0.2.0')
  assert.equal(cliMatch?.[1], '0.2.0')
  assert.equal(mcpMatch?.[1], '0.2.0')
})

function readPngMeta(filePath: string): { width: number; height: number; bytes: number } {
  const buf = fs.readFileSync(filePath)
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  assert.ok(buf.length >= 24 && buf.subarray(0, 8).equals(sig), `Expected valid PNG: ${filePath}`)
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20), bytes: buf.length }
}

test('manifest icon, cover, and screenshots satisfy Orca manifest v2 constraints', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'orca-plugin.json'), 'utf8'))
  assert.equal(typeof manifest.icon, 'string')
  assert.ok(manifest.cover && typeof manifest.cover.path === 'string' && typeof manifest.cover.alt === 'string')
  assert.ok(Array.isArray(manifest.screenshots) && manifest.screenshots.length > 0 && manifest.screenshots.length <= 6)

  const iconMeta = readPngMeta(path.join(ROOT, manifest.icon))
  assert.equal(iconMeta.width, iconMeta.height, 'Expected square icon')
  assert.ok(iconMeta.width >= 128, `Expected icon >= 128px, got ${iconMeta.width}`)
  assert.ok(iconMeta.bytes <= 256 * 1024, `Expected icon <= 256 KB, got ${iconMeta.bytes}`)

  const coverMeta = readPngMeta(path.join(ROOT, manifest.cover.path))
  assert.ok(coverMeta.width >= 800 && coverMeta.height >= 500, `Expected cover >= 800x500, got ${coverMeta.width}x${coverMeta.height}`)
  assert.ok(coverMeta.bytes <= 1024 * 1024, `Expected cover <= 1024 KB, got ${coverMeta.bytes}`)
  assert.ok(manifest.cover.alt.length <= 160, 'Expected cover.alt <= 160 chars')

  const seenPaths = new Set<string>([manifest.icon, manifest.cover.path])
  for (const s of manifest.screenshots) {
    assert.ok(typeof s.path === 'string' && typeof s.alt === 'string' && s.alt.length > 0 && s.alt.length <= 160)
    if (s.caption !== undefined) {
      assert.ok(typeof s.caption === 'string' && s.caption.length <= 120)
    }
    const meta = readPngMeta(path.join(ROOT, s.path))
    assert.ok(
      meta.width >= 1280 && meta.height >= 800 && meta.width <= 2560 && meta.height <= 1600,
      `Expected screenshot in 1280x800..2560x1600, got ${meta.width}x${meta.height} for ${s.path}`
    )
    assert.ok(meta.bytes <= 1536 * 1024, `Expected screenshot <= 1536 KB for ${s.path}, got ${meta.bytes}`)
    seenPaths.add(s.path)
  }

  let totalBytes = 0
  for (const rel of seenPaths) totalBytes += fs.statSync(path.join(ROOT, rel)).size
  assert.ok(totalBytes <= 8 * 1024 * 1024, `Expected total images <= 8 MB, got ${totalBytes}`)
})
