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

test('all plugin version declarations match 0.3.0', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'orca-plugin.json'), 'utf8'))
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
  const worker = fs.readFileSync(path.join(ROOT, 'src/worker/index.ts'), 'utf8')
  const cli = fs.readFileSync(path.join(ROOT, 'src/cli/runtime.ts'), 'utf8')
  const mcp = fs.readFileSync(path.join(ROOT, 'src/mcp/server.ts'), 'utf8')

  const workerMatch = worker.match(/const VERSION = '([^']+)'/)
  const cliMatch = cli.match(/const VERSION = '([^']+)'/)
  const mcpMatch = mcp.match(/serverInfo:\s*\{\s*name:\s*'orca-insighter',\s*version:\s*'([^']+)'\s*\}/)

  assert.equal(manifest.version, '0.3.0')
  assert.equal(pkg.version, '0.3.0')
  assert.equal(workerMatch?.[1], '0.3.0')
  assert.equal(cliMatch?.[1], '0.3.0')
  assert.equal(mcpMatch?.[1], '0.3.0')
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

test('overview cards default rankings before space with drag handles, persistence, request rate, and collapse animations', () => {
  const html = fs.readFileSync(PANEL_PATH, 'utf8')
  const ovStart = html.indexOf('id="overview-cards"')
  assert.ok(ovStart >= 0, 'Expected #overview-cards container in src/panel/index.html')
  const ovEnd = html.indexOf('<div class="footer num">', ovStart)
  const ovSlice = html.slice(ovStart, ovEnd)
  const cardIds = [...ovSlice.matchAll(/data-card-id="([^"]+)"/g)].map((m) => m[1])
  assert.deepEqual(cardIds, ['tokens', 'time', 'rankings', 'space'])
  const handleCount = (ovSlice.match(/class="card-drag-handle"/g) || []).length
  assert.equal(handleCount, 4)
  assert.ok(html.includes('ui:overviewCardOrder'), 'Expected overview card order persistence key')

  assert.ok(html.includes('reqLblRate'), 'Expected reqLblRate in request card rendering')
  assert.ok(html.includes('function fmtTokenRate('), 'Expected fmtTokenRate helper')
  assert.ok(html.includes('tokensPerSec'), 'Expected tokensPerSec integration')

  assert.ok(html.includes('.collapsible'), 'Expected .collapsible animation CSS')
  assert.ok(html.includes('grid-template-rows'), 'Expected grid-template-rows collapse transition')
  assert.ok(html.includes('prefers-reduced-motion'), 'Expected reduced motion media query')
  assert.ok(html.includes('function setCollapsibleOpen('), 'Expected setCollapsibleOpen helper')
  assert.ok(html.includes('function toggleRequestCard('), 'Expected toggleRequestCard helper')
  assert.ok(html.includes('function toggleSessionCard('), 'Expected toggleSessionCard helper')
})

test('sticky header isolates workspace+tabs, agents use non-semantic logos, and severity tokens are wired', () => {
  const html = fs.readFileSync(PANEL_PATH, 'utf8')

  const bodyRuleMatch = html.match(/html,\s*body\s*\{[^}]*\}/)
  assert.ok(bodyRuleMatch, 'Expected html, body CSS rule')
  assert.ok(bodyRuleMatch![0].includes('overflow-x: clip'), 'Expected html, body to use overflow-x: clip for sticky positioning')
  assert.ok(!bodyRuleMatch![0].includes('overflow-x: hidden'), 'Expected html, body not to use overflow-x: hidden')

  const headerStart = html.indexOf('<header id="sticky-top"')
  const headerEnd = html.indexOf('</header>', headerStart)
  const filterStripStart = html.indexOf('<div id="filter-strip"')
  const mainStart = html.indexOf('<main class="content">')
  assert.ok(headerStart >= 0 && headerEnd > headerStart, 'Expected <header id="sticky-top">')
  assert.ok(filterStripStart > headerEnd && mainStart > filterStripStart, 'Expected #filter-strip between </header> and <main>')

  const headerHtml = html.slice(headerStart, headerEnd)
  const filterStripHtml = html.slice(filterStripStart, mainStart)
  assert.ok(headerHtml.includes('id="ws-context-bar"'), 'Expected #ws-context-bar inside #sticky-top')
  assert.ok(headerHtml.includes('class="tab-header-row"'), 'Expected .tab-header-row inside #sticky-top')
  for (const id of ['filter-bar', 'sess-filter-bar', 'orch-filter-bar', 'req-filter-bar']) {
    assert.ok(!headerHtml.includes(`id="${id}"`), `Expected #${id} outside #sticky-top`)
    assert.ok(filterStripHtml.includes(`id="${id}"`), `Expected #${id} inside #filter-strip`)
  }

  const piColorMatch = html.match(/--c-pi:\s*([^;]+);/)
  assert.ok(piColorMatch, 'Expected --c-pi CSS variable')
  assert.notEqual(piColorMatch![1].trim().toLowerCase(), '#f59e0b', 'Expected --c-pi not to use ambiguous orange #f59e0b')
  assert.ok(html.includes('--c-subagent:'), 'Expected dedicated --c-subagent CSS variable')

  const iconFnStart = html.indexOf('function agentIconHtml(')
  assert.ok(iconFnStart >= 0, 'Expected agentIconHtml helper')
  const iconFnBody = html.slice(iconFnStart, iconFnStart + 1800)
  for (const provider of ['codex', 'agy', 'pi']) {
    assert.ok(iconFnBody.includes(`'${provider}'`) && iconFnBody.includes('<svg'), `Expected SVG branch for ${provider} in agentIconHtml`)
  }
  const tagFnStart = html.indexOf('function agentTagHtml(')
  assert.ok(tagFnStart >= 0, 'Expected agentTagHtml helper')
  assert.ok(html.slice(tagFnStart, tagFnStart + 600).includes('agentIconHtml('), 'Expected agentTagHtml to render agentIconHtml')

  for (const token of ['--lvl-good:', '--lvl-warn:', '--lvl-err:']) {
    assert.ok(html.includes(token), `Expected CSS variable ${token}`)
  }
  for (const fn of [
    'cacheHitLevel',
    'requestDurationLevel',
    'requestRateLevel',
    'contextUsageLevel',
    'sessionDurationLevel',
    'orchDurationLevel',
    'waitRatioLevel',
    'activeRatioLevel',
  ]) {
    const def = `function ${fn}(`
    assert.ok(html.includes(def), `Expected severity helper ${def}`)
    const callCount = (html.match(new RegExp(`\\b${fn}\\(`, 'g')) || []).length
    assert.ok(callCount >= 2, `Expected severity helper ${fn} to be defined and called`)
  }
})
