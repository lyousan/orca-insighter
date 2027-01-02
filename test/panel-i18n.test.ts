import fs from 'node:fs'
import path from 'node:path'
import { assert, test } from 'orca/testing'
import { BEST_PRACTICE_PROMPT } from '../src/domain/best-practice-prompt'
import { MCP_TOOLS } from '../src/mcp/server'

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

test('all plugin version declarations match 0.10.0', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'orca-plugin.json'), 'utf8'))
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
  const worker = fs.readFileSync(path.join(ROOT, 'src/worker/index.ts'), 'utf8')
  const cli = fs.readFileSync(path.join(ROOT, 'src/cli/runtime.ts'), 'utf8')
  const mcp = fs.readFileSync(path.join(ROOT, 'src/mcp/server.ts'), 'utf8')

  const workerMatch = worker.match(/const VERSION = '([^']+)'/)
  const cliMatch = cli.match(/const VERSION = '([^']+)'/)
  const mcpMatch = mcp.match(/serverInfo:\s*\{\s*name:\s*'orca-insighter',\s*version:\s*'([^']+)'\s*\}/)

  assert.equal(manifest.version, '0.10.0')
  assert.equal(pkg.version, '0.10.0')
  assert.equal(workerMatch?.[1], '0.10.0')
  assert.equal(cliMatch?.[1], '0.10.0')
  assert.equal(mcpMatch?.[1], '0.10.0')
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
  assert.deepEqual(cardIds, ['tokens', 'activity', 'time', 'invocations', 'space'])
  const handleCount = (ovSlice.match(/class="card-drag-handle"/g) || []).length
  assert.equal(handleCount, 5)
  assert.ok(html.includes('ui:overviewCardOrder'), 'Expected overview card order persistence key')
  assert.ok(
    /class="flow-card-tab active"[^>]*data-ovtab="activity"/.test(ovSlice),
    'Expected activity tab to be active by default in merged overview card'
  )
  assert.ok(ovSlice.includes('data-ovtab="rankings"'), 'Expected rankings tab inside merged overview card')
  assert.ok(ovSlice.includes('id="ov-panel-activity"') && ovSlice.includes('id="ov-panel-rankings"'), 'Expected both overview tab panels')
  const actCardStart = ovSlice.indexOf('data-card-id="activity"')
  const timeCardStart = ovSlice.indexOf('data-card-id="time"')
  const mergedCardHtml = ovSlice.slice(actCardStart, timeCardStart)
  assert.ok(mergedCardHtml.includes('id="rank-list"'), 'Expected #rank-list inside merged activity card')
  assert.ok(!ovSlice.includes('data-card-id="rankings"'), 'Expected separate rankings card to be removed')
  assert.ok(
    /\.flow-card-tabs\.ov-card-tabs\s*\{[^}]*border-bottom:\s*0/.test(html),
    'Expected .flow-card-tabs.ov-card-tabs to override .flow-card-tabs border-bottom to avoid double line'
  )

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
  assert.ok(headerHtml.includes('id="sel-project-mount"'), 'Expected #sel-project-mount inside #sticky-top')
  assert.ok(headerHtml.includes('id="sel-workspace-mount"'), 'Expected #sel-workspace-mount inside #sticky-top')
  assert.ok(headerHtml.includes('id="sel-daterange-mount"'), 'Expected #sel-daterange-mount inside #sticky-top')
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

test('requests list wires incremental auto-update helpers, fallback timer, and new-items banner', () => {
  const html = fs.readFileSync(PANEL_PATH, 'utf8')
  const { zh, en } = loadPanelDicts(html)
  assert.ok('reqNewAbove' in zh && 'reqNewAbove' in en, 'Expected reqNewAbove in both zh and en dictionaries')
  for (const sym of [
    'syncRequestsIncremental',
    'applyRequestsDelta',
    'reconcileRequestsFull',
    'reqFallbackTimer',
    'knownRevision',
    'requestsChanged',
    'req-new-banner',
    'req-card.is-new',
    'reqNewAbove',
  ]) {
    assert.ok(html.includes(sym), `Expected ${sym} in src/panel/index.html`)
  }
})

test('context severity thresholds calibrate 200K out of red and Overview wires searchable session dropdown', () => {
  const html = fs.readFileSync(PANEL_PATH, 'utf8')
  const { zh, en } = loadPanelDicts(html)

  const ctxFnMatch = html.match(/function contextUsageLevel\(pct, usedTokens\)\s*\{[\s\S]*?\n      \}/)
  const deltaFnMatch = html.match(/function contextDeltaLevel\(delta\)\s*\{[\s\S]*?\n      \}/)
  assert.ok(ctxFnMatch, 'Expected contextUsageLevel function in src/panel/index.html')
  assert.ok(deltaFnMatch, 'Expected contextDeltaLevel function in src/panel/index.html')

  const contextUsageLevel = Function(`return (${ctxFnMatch![0]})`)() as (pct: number | null, usedTokens: number | null) => string
  const contextDeltaLevel = Function(`return (${deltaFnMatch![0]})`)() as (delta: number | null) => string

  assert.equal(contextUsageLevel(null, 100_000), 'good')
  assert.equal(contextUsageLevel(null, 200_000), '')
  assert.equal(contextUsageLevel(null, 300_000), 'warn')
  assert.equal(contextUsageLevel(null, 500_000), 'err')
  assert.equal(contextUsageLevel(73.5, 200_000), '')
  assert.equal(contextUsageLevel(75, 204_000), 'warn')
  assert.equal(contextUsageLevel(90, 245_000), 'err')
  assert.equal(contextUsageLevel(50, 500_000), 'err')
  assert.equal(contextUsageLevel(30, 300_000), 'warn')
  assert.equal(contextDeltaLevel(20_000), '')
  assert.equal(contextDeltaLevel(40_000), 'warn')
  assert.equal(contextDeltaLevel(100_000), 'err')

  const headerStart = html.indexOf('<header id="sticky-top"')
  const headerEnd = html.indexOf('</header>', headerStart)
  const filterBarStart = html.indexOf('<div id="filter-bar"')
  const filterBarEnd = html.indexOf('<div id="sess-filter-bar"', filterBarStart)
  assert.ok(headerStart >= 0 && headerEnd > headerStart && filterBarStart > headerEnd && filterBarEnd > filterBarStart)
  assert.ok(!html.slice(headerStart, headerEnd).includes('id="sel-session-mount"'))
  assert.ok(html.slice(filterBarStart, filterBarEnd).includes('id="sel-session-mount"'))
  assert.ok(html.includes('const sessionSelect = createSearchableSelect('))
  assert.ok(!html.includes('session-pill-wrap'))
  assert.ok(!html.includes('session-filter-pill'))

  for (const key of ['fltAllSessions', 'fltSearchSessions', 'fltNoSessionsTitle']) {
    assert.ok(key in zh && key in en, `Expected ${key} in both zh and en dictionaries`)
  }
})

test('flow timeline restores gantt and replaces feed with 2D vertical Event Flow Graph', () => {
  const html = fs.readFileSync(PANEL_PATH, 'utf8')
  const { zh, en } = loadPanelDicts(html)
  for (const sym of [
    'function computeEventGraphLayout(',
    'function renderEventGraph(',
    'function renderTimelineGantt(',
    'function orderGanttLanes(',
    '.evg-viewport',
    '.evg-node',
    '.evg-node-sub',
    '.evg-node-pills',
    '.evg-pill',
    '.evg-cost',
    '.is-coord',
    '.is-handoff',
    '.evg-edge-hit',
    '.evg-edge-tip',
    'data-evg-leg',
    'evgLensFlow',
    '.evg-edge-pill',
    '.evg-toolbar-card',
    '.evg-bar-main',
    '.evg-lens-group',
    '.evg-axis-col',
    '.evg-axis-head',
    '.evg-axis-track',
    'const EVG_AXIS_W =',
    'axisTrack.appendChild(el)',
    '.tl-lane.is-subagent',
    'id="tl-evg-actions"',
    'id="tl-gantt-actions"',
    'id="tl-gantt-legend"',
    'id="drawer-evg-section"',
    'function openEventDrawer(',
    'data-orchview="eventgraph"',
    'data-orchview="gantt"',
    'legSubagentActive',
    "source === 'session'",
  ]) {
    assert.ok(html.includes(sym), `Expected ${sym} in src/panel/index.html`)
  }
  assert.ok(!html.includes('buildSessionSubagentTopo'), 'Expected obsolete buildSessionSubagentTopo to be removed')
  assert.ok(!html.includes('applySessionTopoFallback'), 'Expected obsolete applySessionTopoFallback to be removed')
  assert.ok(!html.includes('data-orchview="feed"'), 'Expected Feed view toggle to be replaced by Event Flow Graph')
  assert.ok(!html.includes('renderTimelineFeed'), 'Expected obsolete renderTimelineFeed to be removed')
  assert.ok(!html.includes('collectFeedAnomalyBadges'), 'Expected obsolete collectFeedAnomalyBadges to be removed')
  assert.ok(!html.includes('class="evg-hud"') && !html.includes("hud.className = 'evg-hud'"), 'Expected floating .evg-hud to be moved into toolbar')
  assert.ok(!html.includes("modeTag.className = 'evg-mode-tag'"), 'Expected floating .evg-mode-tag to be removed')
  assert.ok(!html.includes('100vh'), 'Expected zero 100vh in src/panel/index.html')
  assert.ok(!/<(?:link|script|img)\b[^>]*\b(?:href|src)=["']https?:\/\//i.test(html), 'Expected zero external links in src/panel/index.html')

  // Verify no setInterval inside renderEventGraph
  const evgStart = html.indexOf('function renderEventGraph(')
  const evgEnd = html.indexOf('function renderTimeline(', evgStart)
  assert.ok(evgStart >= 0 && evgEnd > evgStart)
  assert.ok(!html.slice(evgStart, evgEnd).includes('setInterval'), 'Expected zero setInterval inside renderEventGraph')

  // Compact Event Graph time axis (HH:MM default <= 48px, HH:MM:SS <= 56px)
  const axisWMatch = html.match(/const EVG_AXIS_W = (\d+)/)
  const axisWSecMatch = html.match(/const EVG_AXIS_W_SEC = (\d+)/)
  assert.ok(axisWMatch && Number(axisWMatch[1]) <= 48, `Expected compact EVG_AXIS_W <= 48, got: ${axisWMatch?.[1]}`)
  assert.ok(axisWSecMatch && Number(axisWSecMatch[1]) <= 56, `Expected EVG_AXIS_W_SEC <= 56, got: ${axisWSecMatch?.[1]}`)
  assert.ok(html.includes('.evg-axis-col.is-sec'), 'Expected .evg-axis-col.is-sec rule for HH:MM:SS ticks')

  // Event Graph wheel listener supports 2-finger free scrolling + Ctrl/Meta pinch-to-zoom
  const evgWheelMatch = html.match(/evgVp\.addEventListener\(\s*'wheel',[\s\S]*?\{ passive: false \}\s*\)/)
  assert.ok(evgWheelMatch, 'Expected wheel event listener on evgVp')
  assert.ok(evgWheelMatch![0].includes('e.preventDefault()'), 'Expected evgVp wheel listener to preventDefault so 2-finger pan stays inside canvas')
  assert.ok(evgWheelMatch![0].includes('e.ctrlKey || e.metaKey'), 'Expected evgVp wheel listener to intercept Ctrl/Meta zoom')
  assert.ok(evgWheelMatch![0].includes('normalizeCanvasWheelDelta'), 'Expected evgVp wheel listener to use normalizeCanvasWheelDelta')
  assert.ok(evgWheelMatch![0].includes('state.evgTx -='), 'Expected evgVp wheel listener to pan evgTx')
  assert.ok(evgWheelMatch![0].includes('state.evgTy -='), 'Expected evgVp wheel listener to pan evgTy')

  // Hint text mentions both two-finger pan and pinch-to-zoom
  assert.ok(zh.evgLegHint.includes('双指') && zh.evgLegHint.includes('捏合'), `Expected zh.evgLegHint to mention 双指 and 捏合, got: ${zh.evgLegHint}`)
  assert.ok(/scroll to pan/i.test(en.evgLegHint) && /pinch/i.test(en.evgLegHint), `Expected en.evgLegHint to mention scroll to pan and Pinch, got: ${en.evgLegHint}`)

  // Verify standalone drawer no longer uses 100vh
  const standaloneCss = fs.readFileSync(path.join(ROOT, 'src/web/standalone.css'), 'utf8')
  const drawerRuleMatch = standaloneCss.match(/html\[data-surface="standalone"\]\s+\.drawer\s*\{[^}]*\}/)
  assert.ok(drawerRuleMatch && !drawerRuleMatch[0].includes('100vh'), 'Expected standalone .drawer not to use 100vh')

  for (const key of [
    'orchSourceOrcaBadge',
    'orchSourceSessionBadge',
    'orchSessionRunSublabel',
    'orchRunStripSub',
    'orchSessionStrip',
    'orchSessionStripMeta',
    'legSubagentActive',
    'viewEventGraph',
    'viewGantt',
    'ganttZoomOut',
    'ganttZoomIn',
    'legGanttHint',
    'evgAxisTitle',
    'evgSwitchToGantt',
    'evgChipStart',
    'evgChipEnd',
    'evgChipFork',
    'evgChipJoin',
    'evgChipCp',
    'evgChipRetry',
    'evgChipFollowUp',
    'evgChipSubagent',
    'evgChipPreflight',
    'evgChipOpen',
    'evgChipHandoff',
    'evgChipErrPulse',
    'evgPillCtx',
    'evgPillCache',
    'evgPillCompaction',
    'evgPillToolErr',
    'evgPillCacheCliff',
    'evgPillRework',
    'evgPillShared',
    'evgPillUnlinked',
    'evgReqShort',
    'evgMilestoneTasks',
    'evgMilestoneSubs',
    'evgMilestoneIssues',
    'evgJoinSkew',
    'evgForkBranches',
    'evgDrawerEndedAt',
    'evgDrawerCost',
    'evgDrawerCacheHit',
    'evgDrawerTokBreak',
    'evgDrawerBranch',
    'evgDrawerSkills',
    'evgDrawerMcp',
    'evgDrawerSignals',
    'evgDrawerHumanGate',
    'evgDrawerFailure',
    'evgDrawerTurns',
    'evgCoordBadge',
    'evgCoordRelay',
    'evgCoordJump',
    'evgCoordJumpTitle',
    'evgLensFlow',
    'evgHandoffDone',
    'evgHandoffQuestion',
    'evgHandoffInbox',
    'evgHandoffTransfer',
    'evgLegFlow',
    'evgLegSubagent',
    'evgLegDep',
    'evgEdgeFork',
    'evgEdgeJoin',
    'evgEdgeDep',
    'evgEdgeSubagent',
    'evgEdgeInbox',
    'evgEdgeFollowUp',
    'evgEdgeRetry',
    'evgEdgeSelfLoop',
    'evgEdgeCycle',
    'evgEdgeHeuristic',
    'evgEdgeClickHint',
    'evgEdgeBypass',
    'evgLoopCycle',
    'evgLoopUnrolled',
    'evgLensAll',
    'evgLensCritical',
    'evgLensSuspicious',
    'evgLensWait',
    'evgCpInferredNote',
    'evgRegionExpand',
    'evgRegionCollapse',
    'evgDrawerL2Title',
    'evgDrawerRulesTitle',
    'drawerJumpToEventGraph',
    'drawerJumpToBranch',
  ]) {
    assert.ok(key in zh && key in en, `Expected ${key} in both zh and en dictionaries`)
  }
})

test('panel wires API cost displays, turn/parallelism card, cost_desc sorts, and Settings pricing override editor', () => {
  const html = fs.readFileSync(PANEL_PATH, 'utf8')
  const { zh, en } = loadPanelDicts(html)
  for (const sym of [
    'kpi-total-cost',
    'kpi-unmatched-pill',
    'kpi-llm',
    'kpi-tool',
    'kpi-para-ratio',
    'pricing-settings-card',
    'btn-pricing-sync',
    'insight.pricing',
    'insight.refreshPricing',
    'data-sesssort="cost_desc"',
    'data-reqsort="cost_desc"',
    'wt-change-dist',
    'bar-cd-source',
    'bar-cd-test',
    'bar-cd-doc',
  ]) {
    assert.ok(html.includes(sym), `Expected ${sym} in src/panel/index.html`)
  }
  assert.ok(!html.includes('set-pricing-overrides'), 'Expected raw JSON pricing override textarea to be removed')
  assert.ok(!html.includes('btn-pricing-save-ov'), 'Expected raw JSON pricing override save button to be removed')
  for (const key of [
    'sortCost',
    'timeLlm',
    'timeTool',
    'paraTitle',
    'paraRatio',
    'pricingCardTitle',
    'pricingSyncNow',
    'pricingBtnResetOv',
    'pricingMatchBuiltinAlias',
    'pricingMatchIncludedFree',
    'pricingErrObject',
    'pricingPhInput',
    'pricingPhOutput',
    'pricingPhCacheRead',
    'pricingPhCacheWrite',
    'pricingReqShort',
    'spaceChangeDist',
    'changeCatSource',
    'changeCatTest',
    'changeCatDoc',
    'changeFilesShort',
    'aboutTimeHtml',
  ]) {
    assert.ok(key in zh && key in en, `Expected ${key} in both zh and en dictionaries`)
  }

  const applyLangMatch = html.match(/function applyLanguage\(nextPref\)\s*\{[\s\S]*?\n      \}/)
  assert.ok(applyLangMatch, 'Expected function applyLanguage(nextPref) in src/panel/index.html')
  const applyLangBody = applyLangMatch![0]
  assert.ok(applyLangBody.includes('renderPricingSection(state.pricingData)'), 'Expected applyLanguage to re-render pricing section')
  assert.ok(applyLangBody.includes('renderRequestsNewBanner()'), 'Expected applyLanguage to re-render requests new banner')
  assert.ok(applyLangBody.includes('state.diagLoadFailed'), 'Expected applyLanguage to preserve translated diag load failure')
})

test('panel wires cascading project/workspace/date-range selectors and overview activity heatmap/bar card', () => {
  const html = fs.readFileSync(PANEL_PATH, 'utf8')
  const { zh, en } = loadPanelDicts(html)
  for (const sym of [
    'sel-project-mount',
    'sel-workspace-mount',
    'sel-daterange-mount',
    'data-card-id="activity"',
    'data-actview="heatmap"',
    'data-actview="bar"',
    'insight.catalog',
    'ui:dateRange',
    'ui:activityChartMode',
  ]) {
    assert.ok(html.includes(sym), `Expected ${sym} in src/panel/index.html`)
  }
  assert.ok(!html.includes('data-actrange='), 'Expected inline activity date-range pills to be removed (unified with top-right date range)')
  assert.ok(!html.includes('act-range-bar'), 'Expected .act-range-bar container to be removed')
  for (const key of [
    'scopeAllProjects',
    'scopeAllWorkspaces',
    'scopeAllWsInProj',
    'scopeAllWsGlobal',
    'rangeToday',
    'range24h',
    'rangeYesterday',
    'range7d',
    'range30d',
    'rangeAll',
    'actCardTitle',
    'actViewHeatmap',
    'actViewBar',
    'actExpanding',
    'actLess',
    'actMore',
  ]) {
    assert.ok(key in zh && key in en, `Expected ${key} in both zh and en dictionaries`)
  }
})

test('panel wires global storage toggles, storage cleanup card, and colored change breakdown diffs', () => {
  const html = fs.readFileSync(PANEL_PATH, 'utf8')
  const { zh, en } = loadPanelDicts(html)
  for (const sym of [
    'storage-settings-card',
    'set-global-storage',
    'set-cleanup-on-remove',
    'data-cleanup="older_than_7d"',
    'data-cleanup="older_than_30d"',
    'data-cleanup="missing_workspaces"',
    'data-cleanup="all"',
    'insight.storage',
    'insight.cleanupStorage',
    'renderStorageSection(state.storageData)',
    '<span class="diff-add">+${c.insertions}</span>/<span class="diff-del">-${c.deletions}</span>',
  ]) {
    assert.ok(html.includes(sym), `Expected ${sym} in src/panel/index.html`)
  }
  for (const key of [
    'settingGlobalStorageLabel',
    'settingCleanupOnRemoveLabel',
    'storageCardTitle',
    'storageTotalSize',
    'storageArchivedSessions',
    'storageMissingWs',
    'storageClean7d',
    'storageClean30d',
    'storageCleanMissing',
    'storageCleanAll',
    'storageConfirmAgain',
  ]) {
    assert.ok(key in zh && key in en, `Expected ${key} in both zh and en dictionaries`)
  }
})

test('BEST_PRACTICE_PROMPT and Settings Skill/MCP install guide stay in sync with MCP_TOOLS and panel HTML', () => {
  const html = fs.readFileSync(PANEL_PATH, 'utf8')
  const { zh, en } = loadPanelDicts(html)

  assert.ok(!BEST_PRACTICE_PROMPT.includes('Git diff face'), 'Expected typo "Git diff face" to be fixed')
  for (const tool of MCP_TOOLS) {
    assert.ok(BEST_PRACTICE_PROMPT.includes(tool.name), `Expected ${tool.name} in BEST_PRACTICE_PROMPT`)
  }
  assert.ok(!BEST_PRACTICE_PROMPT.includes('run-use --takeover-legacy'), 'Expected mutation/takeover CLI commands to stay outside read-only BEST_PRACTICE_PROMPT')
  assert.ok(BEST_PRACTICE_PROMPT.includes('Read-only boundary'), 'Expected explicit read-only boundary note in BEST_PRACTICE_PROMPT')
  assert.ok(BEST_PRACTICE_PROMPT.includes('Default: DO NOT auto-continue.'), 'Expected opt-in default guidance in BEST_PRACTICE_PROMPT')

  // Settings guide now focuses on installing the Skill and configuring MCP
  for (const marker of [
    'id="guide-skill-pre"',
    'id="guide-mcp-pre"',
    'id="btn-copy-skill"',
    'id="btn-copy-mcp"',
    'npx skills add lyousan/orca-insighter',
    'bin/orca-insighter-mcp.mjs',
  ]) {
    assert.ok(html.includes(marker), `Expected ${marker} in Settings Skill/MCP install card`)
  }
  assert.ok(!html.includes('ln -sfn'), 'Expected manual symlink install command to be removed')
  assert.ok(!html.includes('mkdir -p ~/.agents/skills'), 'Expected manual skills mkdir command to be removed')
  assert.ok(!html.includes('shellSingleQuote'), 'Expected unused shellSingleQuote helper to be removed')
  assert.ok(zh.guideSkillHtml.includes('skills'), 'Expected zh.guideSkillHtml to reference skills CLI')
  assert.ok(en.guideSkillHtml.includes('skills'), 'Expected en.guideSkillHtml to reference skills CLI')
  assert.ok(!html.includes('id="guide-prompt-pre"'), 'Expected legacy prompt preview to be replaced by Skill/MCP install snippets')
  assert.ok(zh.guideMcpHtml.includes(String(MCP_TOOLS.length)), `Expected zh.guideMcpHtml to include tool count ${MCP_TOOLS.length}`)
  assert.ok(en.guideMcpHtml.includes(String(MCP_TOOLS.length)), `Expected en.guideMcpHtml to include tool count ${MCP_TOOLS.length}`)
})

test('space card splits Space and Changes sub-views with summary triggers, change treemap, and persistence', () => {
  const html = fs.readFileSync(PANEL_PATH, 'utf8')
  const { zh, en } = loadPanelDicts(html)
  for (const sym of [
    'data-spaceview="space"',
    'data-spaceview="changes"',
    'id="wt-summary-space"',
    'id="wt-summary-changes"',
    'id="wt-space-pane"',
    'id="wt-changes-pane"',
    'id="change-treemap-mount"',
    'id="btn-wt-diff-refresh"',
    'ui:spaceViewMode',
    'insighter:spaceViewMode:v1',
    'function setSpaceView(',
    'function syncSpaceViewButtons(',
    'function syncWorktreeActionButtons(',
    'function renderSpacePane(',
    'function renderChangesPane(',
    'spaceViewTouched',
    '#wt-branch-badge',
    'changeNodeColor(',
  ]) {
    assert.ok(html.includes(sym), `Expected ${sym} in src/panel/index.html`)
  }
  for (const key of [
    'spaceViewAria',
    'spaceViewSpace',
    'spaceViewChanges',
    'spaceRefreshDiff',
    'spaceRefreshingDiff',
    'spaceSampledAt',
    'spaceNotSampledYet',
    'spaceNotGitRepo',
    'changeCleanStatus',
    'changeCleanNote',
    'changeTreemapTitle',
    'changeLinesShort',
    'changeTreemapMetaLines',
    'changeTreemapMetaFiles',
    'changeTreemapNoteLines',
    'changeTreemapNoteUntracked',
    'changeTreemapNoteFiles',
    'badgeUntracked',
    'changeOtherFiles',
    'changeOtherDetail',
    'changeOtherFilesDetail',
    'changeCatMixed',
  ]) {
    assert.ok(key in zh && key in en, `Expected ${key} in both zh and en dictionaries`)
  }
})

test('panel inline script parses cleanly, removes legacy preset/bodapi symbols, and wires universal Retro UI', () => {
  const html = fs.readFileSync(PANEL_PATH, 'utf8')
  const scriptMatches = [...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi)]
  assert.ok(scriptMatches.length >= 1, 'Expected inline <script> in src/panel/index.html')
  for (const m of scriptMatches) {
    // Compile-only syntax check (does not execute DOM code)
    new Function(m[1])
  }

  for (const legacy of [
    'syncPresetButtons',
    'presetMode',
    'presetMeta',
    'data-setpreset',
    'ui:presetMode',
    'bodapi',
    'renderRetrospective',
    'view-retro',
    'retro-filter-bar',
    'btn-retro-copy-md',
    'btn-retro-export-md',
  ]) {
    assert.ok(!html.includes(legacy), `Expected legacy/removed symbol ${legacy} to be absent from panel HTML`)
  }

  for (const sym of [
    'flow-retro-card',
    'flow-retro-findings',
    'flow-tab-card',
    'flow-breakdown-panel',
    'flowRetroCollapsed: true',
    'hideFlowRetroCards',
    'insight.retro',
    'is-root',
    'meta-tag group',
    'toolErrorCount',
    'compactionCount',
    'abortedCount',
    'reworkCount',
  ]) {
    assert.ok(html.includes(sym), `Expected ${sym} in src/panel/index.html`)
  }

  const runStripStart = html.indexOf('id="orch-run-strip"')
  const retroCardStart = html.indexOf('id="flow-retro-card"')
  const retroCardEnd = html.indexOf('id="view-flow"', retroCardStart)
  assert.ok(runStripStart >= 0 && retroCardStart > runStripStart && retroCardEnd > retroCardStart, 'Expected #orch-run-strip and #flow-retro-card sections')
  const runStripHtml = html.slice(runStripStart, retroCardStart)
  assert.ok(runStripHtml.includes('id="tl-overview"'), 'Expected #tl-overview merged inside topmost #orch-run-strip card')
  const retroCardHtml = html.slice(retroCardStart, retroCardEnd)
  assert.ok(retroCardHtml.includes('id="flow-retro-findings"'), 'Expected findings inside #flow-retro-card')
  assert.ok(!retroCardHtml.includes('id="flow-retro-dim-tabs"'), 'Expected #flow-retro-card to be pure diagnostics')
  const retroOpenTag = html.slice(html.lastIndexOf('<div', retroCardStart), html.indexOf('>', retroCardStart) + 1)
  assert.ok(!retroOpenTag.includes('hidden'), 'Expected #flow-retro-card not to start hidden (prevents layout shift)')
  assert.ok(retroOpenTag.includes('is-loading'), 'Expected #flow-retro-card to start with is-loading placeholder')
  assert.ok(retroCardHtml.includes('flow-retro-skel-summary') && retroCardHtml.includes('flow-retro-skel-badge'), 'Expected skeleton spans inside #flow-retro-card')

  const flowStart = html.indexOf('id="view-flow"')
  const flowEnd = html.indexOf('id="view-requests"', flowStart)
  assert.ok(flowStart >= 0 && flowEnd > flowStart, 'Expected #view-flow section')
  const flowHtml = html.slice(flowStart, flowEnd)
  assert.ok(!flowHtml.includes('id="flow-main-grid"'), 'Expected obsolete 2-column #flow-main-grid to be removed')
  assert.ok(flowHtml.includes('id="flow-tab-card"'), 'Expected unified #flow-tab-card inside #view-flow')
  assert.ok(
    /class="flow-card-tab active"[^>]*data-flowtab="chart"/.test(flowHtml),
    'Expected chart tab to be active by default inside #flow-tab-card'
  )
  assert.ok(flowHtml.includes('data-flowtab="breakdown"'), 'Expected breakdown tab inside #flow-tab-card')
  const chartPanelIdx = flowHtml.indexOf('id="flow-chart-panel"')
  const bdPanelIdx = flowHtml.indexOf('id="flow-breakdown-panel"')
  assert.ok(chartPanelIdx >= 0 && bdPanelIdx > chartPanelIdx, 'Expected #flow-chart-panel and #flow-breakdown-panel inside #flow-tab-card')
  const bdSlice = flowHtml.slice(bdPanelIdx)
  assert.ok(bdSlice.includes('id="flow-retro-dim-tabs"') && bdSlice.includes('id="flow-retro-dim-list"'), 'Expected breakdown tabs and list inside #flow-breakdown-panel')

  assert.ok(html.includes('.drawer.open') && html.includes('translate3d(0, 100%, 0)') && html.includes('.drawer-backdrop.open'), 'Expected drawer slide/fade animation CSS')
  assert.ok(html.includes('function roleTagClass('), 'Expected roleTagClass helper')
  assert.ok(!html.includes('!isSub && lane.meta && lane.meta.role'), 'Expected Feed and Gantt to render role tags on subagents too')
})

test('diagnostics unify severity labels into calm 提醒/Notice and standalone button avoids silent external fallback', () => {
  const html = fs.readFileSync(PANEL_PATH, 'utf8')
  const { zh, en } = loadPanelDicts(html)

  for (const [k, v] of Object.entries(zh)) {
    assert.ok(!/严重|高危/.test(v), `Expected no 严重/高危 severity wording in zh.${k}, got: ${v}`)
  }
  assert.equal(zh.retroSevNotice, '提醒')
  assert.equal(en.retroSevNotice, 'Notice')
  assert.ok(zh.flowRetroNoticeBadge.includes('提醒'), `Expected zh.flowRetroNoticeBadge to use 提醒, got: ${zh.flowRetroNoticeBadge}`)
  assert.ok(en.flowRetroNoticeBadge.includes('Notice'), `Expected en.flowRetroNoticeBadge to use Notice, got: ${en.flowRetroNoticeBadge}`)
  assert.ok(!('retroSevCritical' in zh) && !('retroSevCritical' in en), 'Expected retroSevCritical removed')
  assert.ok(!('flowRetroCritBadge' in zh) && !('flowRetroCritBadge' in en), 'Expected flowRetroCritBadge removed')

  // Normal click should show inline banner with explicit Open External button instead of silently popping open system browser
  assert.ok(html.includes('btn-standalone-open-external'), 'Expected explicit Open External button in fallback banner')
  assert.ok(html.includes("target: wantExternal ? 'external' : 'orca'"), 'Expected target selection on #btn-open-standalone')

  // Branch graph uses crisp vector zoom (no CSS scale() bitmap upscaling)
  const applyBranchMatch = html.match(/function applyBranchTransform\(\)\s*\{[\s\S]*?\n      \}/)
  assert.ok(applyBranchMatch, 'Expected applyBranchTransform function')
  assert.ok(applyBranchMatch![0].includes("svg.setAttribute('width'"), 'Expected applyBranchTransform to scale native SVG dimensions')
  assert.ok(!/stage\.style\.transform\s*=[^\n]*scale\(/.test(applyBranchMatch![0]), 'Expected applyBranchTransform not to use CSS scale() bitmap upscaling')

  // Work time / execution duration / active ratio helpers never assume red error ('err')
  for (const fnName of ['requestDurationLevel', 'sessionDurationLevel', 'orchDurationLevel', 'waitRatioLevel', 'activeRatioLevel']) {
    const fnMatch = html.match(new RegExp(`function ${fnName}\\([^)]*\\)\\s*\\{[\\s\\S]*?\\n      \\}`))
    assert.ok(fnMatch, `Expected ${fnName}`)
    assert.ok(!fnMatch![0].includes("'err'"), `Expected ${fnName} to use calm warn instead of red err`)
  }

  // Idle-excluded Flow timing labels & responsive standalone tab docking
  for (const key of ['orchIdleExcluded', 'tlOvWait', 'tlOvIdle', 'drawerIdleExcluded']) {
    assert.ok(key in zh && key in en, `Expected idle-excluded i18n key ${key} in zh and en`)
  }
  const standaloneJs = fs.readFileSync(path.join(ROOT, 'src/web/standalone.js'), 'utf8')
  assert.ok(standaloneJs.includes('function syncTabsPlacement('), 'Expected responsive syncTabsPlacement in standalone.js')
  assert.ok(standaloneJs.includes('headerRight.insertBefore(tabsNav, utilsEl)'), 'Expected narrow-width docking before top-right utils')

  // Fix #5 & #7 regressions: clean up Branch Graph context on tab switch, guard 0-size viewport, notify hooks on filter/warning pill toggles
  const switchTabMatch = html.match(/function switchTab\(nextTab\)\s*\{[\s\S]*?\n      \}/)
  assert.ok(switchTabMatch && switchTabMatch[0].includes('destroyBranchCtx()'), 'Expected switchTab to call destroyBranchCtx() when leaving Flow')
  const fitMatch = html.match(/function fitAndCenterBranch\(\)\s*\{[\s\S]*?\n      \}/)
  assert.ok(fitMatch && fitMatch[0].includes('!vp.clientWidth || !vp.clientHeight'), 'Expected fitAndCenterBranch to guard zero-size hidden viewport')
  const clearBtnMatch = html.match(/function updateClearFiltersBtn\(\)\s*\{[\s\S]*?\n      \}/)
  assert.ok(clearBtnMatch && clearBtnMatch[0].includes('notifyStandaloneHooks()'), 'Expected updateClearFiltersBtn to notify standalone hooks')
  const renderWarnMatch = html.match(/function renderWarnings\(\)\s*\{[\s\S]*?\n      \}/)
  assert.ok(renderWarnMatch && renderWarnMatch[0].includes('notifyStandaloneHooks()'), 'Expected renderWarnings to notify standalone hooks')

  // Skills & MCP invocation stats + Branch Graph live status, reused-edge flow dots, focus camera, zoom scaling, drag-only pan
  for (const key of [
    'invCardTitle',
    'invMcpTitle',
    'invSkillsTitle',
    'invEmpty',
    'liveWorking',
    'liveWaiting',
    'liveParked',
    'liveDone',
    'branchTickerTitle',
    'legHandoff',
    'flowTabChart',
    'flowTabBreakdown',
    'branchCamFocus',
    'branchCamOverview',
    'evgCamFocus',
    'evgCamOverview',
    'flowRetroLoading',
    'ovInsightsTabAria',
    'branchFoldAll',
    'branchExpandAll',
  ]) {
    assert.ok(key in zh && key in en, `Expected new i18n key ${key} in zh and en`)
  }
  for (const removedKey of [
    'evgHudFit',
    'evgHud100',
    'evgHudFlow',
    'evgHudFlowTitle',
    'branchFlowToggle',
    'branchFlowToggleCount',
    'branchFlowToggleTitle',
  ]) {
    assert.ok(!(removedKey in zh) && !(removedKey in en), `Expected removed i18n key ${removedKey} absent from zh and en`)
  }
  for (const sym of [
    'id="card-invocations"',
    'function renderInvocations(',
    'id="branch-live-bar"',
    'id="branch-flow-ticker"',
    'function renderBranchLiveBar(',
    'function renderBranchFlowTicker(',
    'function extractFlowEdges(',
    'function scheduleFlowAutoRefresh(',
    'function buildTreePathBetween(',
    'function composeMotionPath(',
    'branch-flow-packet',
    'animateMotion',
    "branchCameraMode: 'focus'",
    "evgCameraMode: 'focus'",
    'function findBranchFocusTargets(',
    'function focusCurrentBranch(',
    'function syncBranchToolbarButtons(',
    'function findEvgFocusTargets(',
    'function focusCurrentEvg(',
    'function syncEvgToolbarButtons(',
    'function renderFlowRetroSkeleton(',
  ]) {
    assert.ok(html.includes(sym), `Expected ${sym} in src/panel/index.html`)
  }
  assert.ok(!html.includes('id="btn-branch-flow"'), 'Expected #btn-branch-flow toggle to be removed')
  assert.ok(!html.includes('id="btn-evg-100"'), 'Expected #btn-evg-100 button to be removed')
  assert.ok(!html.includes('branchShowFlow'), 'Expected branchShowFlow flag to be removed')
  assert.ok(!html.includes('evgShowFlow'), 'Expected evgShowFlow flag to be removed')
  assert.ok(!html.includes('branch-flow-path'), 'Expected extra curved branch-flow-path arcs to be removed')
  assert.ok(!html.includes('branch-flow-badge'), 'Expected floating branch-flow-badge overlays to be removed')

  // Zoom-scaled agent name & logo inside branch graph nodes
  assert.ok(
    /\.branch-node \.agent-tag\s*\{[^}]*var\(--bz,\s*1\)/.test(html),
    'Expected .branch-node .agent-tag to scale with var(--bz, 1)'
  )
  assert.ok(
    !/\.branch-node-bot \.agent-logo\s*\{\s*width:\s*11px;\s*height:\s*11px;\s*\}/.test(html),
    'Expected fixed 11px .branch-node-bot .agent-logo override to be removed'
  )

  // Two-finger free scrolling + Ctrl/Meta pinch-to-zoom + overscroll isolation
  const vpCssMatch = html.match(/\.branch-viewport\s*\{[^}]*\}/)
  assert.ok(vpCssMatch && vpCssMatch[0].includes('overscroll-behavior: none'), 'Expected .branch-viewport to set overscroll-behavior: none')
  const wheelBlockMatch = html.match(/vp\.addEventListener\(\s*'wheel',[\s\S]*?\{ passive: false \}\s*\)/)
  assert.ok(wheelBlockMatch, 'Expected wheel event listener in renderTreeBranch')
  assert.ok(wheelBlockMatch![0].includes('e.preventDefault()'), 'Expected wheel listener to preventDefault so 2-finger pan stays inside canvas')
  assert.ok(wheelBlockMatch![0].includes('e.ctrlKey || e.metaKey'), 'Expected wheel listener to intercept Ctrl/Meta zoom')
  assert.ok(wheelBlockMatch![0].includes('normalizeCanvasWheelDelta'), 'Expected wheel listener to use normalizeCanvasWheelDelta')
  assert.ok(wheelBlockMatch![0].includes('state.branchTx -='), 'Expected wheel listener to pan branchTx')
  assert.ok(wheelBlockMatch![0].includes('state.branchTy -='), 'Expected wheel listener to pan branchTy')
  assert.ok(html.includes('branchTouchPointers'), 'Expected Branch Graph to wire branchTouchPointers for 2-finger touch pan+pinch')
  assert.ok(zh.legBranchHint.includes('双指') && zh.legBranchHint.includes('捏合'), `Expected zh.legBranchHint to mention 双指 and 捏合, got: ${zh.legBranchHint}`)
  assert.ok(/scroll to pan/i.test(en.legBranchHint) && /pinch/i.test(en.legBranchHint), `Expected en.legBranchHint to mention scroll to pan and Pinch, got: ${en.legBranchHint}`)

  // No hover floating tooltip cards inside renderTreeBranch; click blank canvas clears active state
  const renderBranchStart = html.indexOf('function renderTreeBranch(')
  const renderBranchEnd = html.indexOf('function currentOrchView(', renderBranchStart)
  assert.ok(renderBranchStart >= 0 && renderBranchEnd > renderBranchStart, 'Expected renderTreeBranch function bounds')
  const renderBranchBody = html.slice(renderBranchStart, renderBranchEnd)
  assert.ok(!renderBranchBody.includes('showTmTooltip('), 'Expected renderTreeBranch not to show hover floating tooltips')
  assert.ok(!renderBranchBody.includes("createFlowPacketEl(rec.motion, 'idle'"), 'Expected renderTreeBranch not to fall back to ambient idle historical dots')
  const blankClickMatch = renderBranchBody.match(/vp\.addEventListener\('click',[\s\S]*?\n        \}\)/)
  assert.ok(blankClickMatch, 'Expected blank-canvas click handler in renderTreeBranch')
  assert.ok(blankClickMatch![0].includes('state.selectedNodeId = null'), 'Expected blank-canvas click to clear selectedNodeId')
  assert.ok(blankClickMatch![0].includes('state.branchHighlightEdge = null'), 'Expected blank-canvas click to clear branchHighlightEdge')

  // Symmetric fold/expand all & non-destructive passive focusCurrentBranch
  assert.ok(html.includes('function hasCollapsibleBranchNodes('), 'Expected hasCollapsibleBranchNodes helper')
  assert.ok(!html.includes('hasNestedCollapsibleBranchNodes'), 'Expected hasNestedCollapsibleBranchNodes to be removed')
  const expandBtnMatch = html.match(/\$\('btn-branch-expand'\)\.addEventListener\('click',[\s\S]*?\n      \}\)/)
  assert.ok(expandBtnMatch, 'Expected btn-branch-expand click handler')
  assert.ok(!expandBtnMatch![0].includes('depth >= 1'), 'Expected fold-all to collapse all parent nodes symmetrically')
  assert.ok(html.includes('focusCurrentBranch({ expand: false })'), 'Expected passive camera update not to undo manual collapse')
  assert.ok(html.includes('focusCurrentBranch({ expand: true })'), 'Expected explicit Current trigger to expand ancestors')

  // Settings card order: plugin settings, skill mcp, API pricing, runtime status, cleanup, about
  const setStart = html.indexOf('id="view-settings"')
  const setEnd = html.indexOf('</section>', setStart)
  assert.ok(setStart >= 0 && setEnd > setStart, 'Expected #view-settings section')
  const setSlice = html.slice(setStart, setEnd)
  const cardTitleOrder = [
    'settingsTitle',
    'guideTitle',
    'pricingCardTitle',
    'diagTitle',
    'storageCardTitle',
    'aboutTitle',
  ]
  const indices = cardTitleOrder.map((k) => setSlice.indexOf(`data-i18n="${k}"`))
  for (let i = 0; i < indices.length; i++) {
    assert.ok(indices[i] >= 0, `Expected ${cardTitleOrder[i]} inside #view-settings`)
    if (i > 0) {
      assert.ok(indices[i] > indices[i - 1], `Expected ${cardTitleOrder[i]} after ${cardTitleOrder[i - 1]} in #view-settings`)
    }
  }
})

test('Swarm Board is wired as default first Flow view with crisp vector zoom and lifecycle cleanup', () => {
  const html = fs.readFileSync(PANEL_PATH, 'utf8')
  const { zh, en } = loadPanelDicts(html)

  assert.ok('viewSwarmBoard' in zh && 'viewSwarmBoard' in en, 'Expected viewSwarmBoard in zh and en')
  assert.ok(
    /class="dim-btn active"[^>]*data-orchview="board"/.test(html),
    'Expected data-orchview="board" to be active by default'
  )
  assert.ok(html.includes("flowMode: 'board'"), "Expected default flowMode: 'board'")
  assert.ok(html.includes('id="flow-board-pane"'), 'Expected #flow-board-pane container')
  assert.ok(html.includes('id="rb-viewport"'), 'Expected #rb-viewport canvas')
  assert.ok(html.includes('id="rb-feed-card"'), 'Expected #rb-feed-card live feed')

  const switchTabMatch = html.match(/function switchTab\(nextTab\)\s*\{[\s\S]*?\n      \}/)
  assert.ok(switchTabMatch && switchTabMatch[0].includes('destroyRoleBoardCtx()'), 'Expected switchTab to call destroyRoleBoardCtx() when leaving Flow')

  const rbTransformMatch = html.match(/function applyRoleBoardTransform\(\)\s*\{[\s\S]*?\n      \}/)
  assert.ok(rbTransformMatch, 'Expected applyRoleBoardTransform function')
  assert.ok(rbTransformMatch![0].includes("svg.setAttribute('width'"), 'Expected applyRoleBoardTransform to scale native SVG dimensions')
  assert.ok(!/stage\.style\.transform\s*=[^\n]*scale\(/.test(rbTransformMatch![0]), 'Expected applyRoleBoardTransform not to use CSS scale()')
})

test('native Orca full-page plugin manifest, dual-surface styling, and panel/shell guards are wired', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'orca-plugin.json'), 'utf8'))
  assert.equal(manifest.engines?.orca, '>=1.4.330')
  assert.ok(Array.isArray(manifest.contributes?.panels))
  const sidebarPanel = manifest.contributes.panels.find((p: { id: string }) => p.id === 'insight')
  const pagePanel = manifest.contributes.panels.find((p: { id: string }) => p.id === 'insight-page')
  assert.ok(sidebarPanel, 'Expected sidebar panel id "insight"')
  assert.equal(sidebarPanel.entry, 'src/panel/index.html')
  assert.equal(sidebarPanel.whenHidden, 'keep')
  assert.notEqual(sidebarPanel.placement, 'page')
  assert.ok(pagePanel, 'Expected full-page panel id "insight-page"')
  assert.equal(pagePanel.entry, 'src/panel/index.html')
  assert.equal(pagePanel.placement, 'page')
  assert.equal(pagePanel.whenHidden, undefined, 'Expected full-page panel to omit whenHidden')

  const html = fs.readFileSync(PANEL_PATH, 'utf8')
  const { zh, en } = loadPanelDicts(html)
  assert.ok('openNativePageOpened' in zh && 'openNativePageOpened' in en, 'Expected openNativePageOpened in zh and en')
  assert.ok(html.includes("orca.plugin.request('insight.panelInfo')"), 'Expected insight.panelInfo probe in panel HTML')
  assert.ok(html.includes("orca.plugin.request('insight.openPage'"), 'Expected insight.openPage call in panel HTML')
  assert.ok(html.includes('function activateOrcaNativePageSurface()'), 'Expected activateOrcaNativePageSurface helper')
  assert.ok(html.includes("window.location.protocol === 'orca-plugin-frame:'"), 'Expected isolated guest protocol guard')

  const reorderStart = html.indexOf('function initOverviewCardReorder()')
  const reorderEnd = html.indexOf('function renderRankings(', reorderStart)
  const reorderBody = html.slice(reorderStart, reorderEnd)
  const dragStartMatch = reorderBody.match(/const startDrag = \(e\) => \{[\s\S]*?if \(e\.button !== 0/)
  assert.ok(
    dragStartMatch && dragStartMatch[0].includes("dataset.surface === 'standalone'"),
    'Expected startDrag to bail out when dataset.surface === standalone'
  )

  const standaloneCss = fs.readFileSync(path.join(ROOT, 'src/web/standalone.css'), 'utf8')
  assert.ok(
    standaloneCss.includes('html[data-surface="standalone"]:not([data-host-surface="orca-page"])'),
    'Expected hardcoded --orca-* overrides scoped away from orca-page'
  )
  assert.ok(
    standaloneCss.includes('html[data-surface="standalone"][data-host-surface="orca-page"]'),
    'Expected dedicated orca-page styles in standalone.css'
  )
  const orcaPageBlock = standaloneCss.match(
    /html\[data-surface="standalone"\]\[data-host-surface="orca-page"\],\s*html\[data-surface="standalone"\]\[data-host-surface="orca-page"\]\.dark\s*\{[\s\S]*?\n\}/
  )
  assert.ok(orcaPageBlock, 'Expected orca-page dark token block')
  assert.ok(!orcaPageBlock![0].includes('--orca-accent'), 'Expected orca-page not to bind --accent to --orca-accent')

  const standaloneJs = fs.readFileSync(path.join(ROOT, 'src/web/standalone.js'), 'utf8')
  assert.ok(standaloneJs.includes('standaloneMounted'), 'Expected idempotent standaloneMounted guard')
  assert.ok(
    standaloneJs.includes("document.documentElement.dataset.hostSurface === 'orca-page'"),
    'Expected isOrcaPage check in standalone.js'
  )
  const orcaPageBranch = standaloneJs.match(/if \(isOrcaPage\) \{[\s\S]*?\} else \{/)
  assert.ok(orcaPageBranch, 'Expected explicit orca-page branch in standalone.js')
  assert.ok(!orcaPageBranch![0].includes('standalone-header'), 'Expected orca-page branch not to create #standalone-header')
  assert.ok(!orcaPageBranch![0].includes('st-sse-dot'), 'Expected orca-page branch not to create #st-sse-dot')
  assert.ok(!orcaPageBranch![0].includes('st-btn-theme'), 'Expected orca-page branch not to create #st-btn-theme')
})
