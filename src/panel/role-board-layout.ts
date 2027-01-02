/**
 * Pure zero-DOM radial star-layout engine for the Role-Centric Live Swarm Board.
 * Places the hub role (Coordinator / Lead / Root) at center and arranges all
 * other roles clockwise on an adaptive zero-overlap ellipse.
 * Inter-orbit chords bow outward away from the hub card so edges never slash
 * across the center node.
 * Mirrored inside src/panel/index.html (BEGIN/END ROLE_BOARD_LAYOUT).
 */
import type { RoleBoardDto, RoleBoardEdgeDto, RoleBoardNodeDto } from '../protocol'

export interface RoleBoardLayoutNode {
  roleId: string
  label: string
  isHub: boolean
  isFallbackWorker: boolean
  x: number
  y: number
  w: number
  h: number
  cx: number
  cy: number
  angle: number
  data: RoleBoardNodeDto
}

export interface RoleBoardLayoutPill {
  id: string
  edgeId: string
  text: string
  tone: '' | 'rework' | 'inferred' | 'active'
  x: number
  y: number
  w: number
  h: number
}

export interface RoleBoardLayoutEdge {
  id: string
  fromRoleId: string
  toRoleId: string
  kind: RoleBoardEdgeDto['kind']
  strength: RoleBoardEdgeDto['strength']
  isActive: boolean
  isBidirectional: boolean
  isHubEdge: boolean
  d: string
  arrowPoints: string
  pill: RoleBoardLayoutPill | null
  data: RoleBoardEdgeDto
}

export interface RoleBoardLayoutResult {
  stageWidth: number
  stageHeight: number
  centerX: number
  centerY: number
  orbitRx: number
  orbitRy: number
  showOrbitGuide: boolean
  nodes: RoleBoardLayoutNode[]
  edges: RoleBoardLayoutEdge[]
  pills: RoleBoardLayoutPill[]
}

interface Rect {
  x: number
  y: number
  w: number
  h: number
}

const ORBIT_ROLE_ORDER = [
  'planner',
  'architect',
  'researcher',
  'explorer',
  'implementer',
  'coder',
  'reviewer',
  'auditor',
  'fixer',
  'debugger',
  'tester',
  'verifier',
  'writer',
]

function rbCmpStr(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function rbClamp(lo: number, hi: number, v: number): number {
  return v < lo ? lo : v > hi ? hi : v
}

function rbRound1(v: number): number {
  return Math.round(v * 10) / 10
}

function rbRectOverlaps(a: Rect, b: Rect, pad: number): boolean {
  return (
    a.x - pad < b.x + b.w &&
    a.x + a.w + pad > b.x &&
    a.y - pad < b.y + b.h &&
    a.y + a.h + pad > b.y
  )
}

function rbEstimatePillWidth(text: string): number {
  let w = 0
  for (let i = 0; i < text.length; i++) {
    w += text.charCodeAt(i) > 0x7f ? 10.2 : 6.1
  }
  return rbClamp(38, 136, Math.ceil(w) + 14)
}

function rbIntersectRect(cx: number, cy: number, w: number, h: number, tx: number, ty: number): { x: number; y: number } {
  const dx = tx - cx
  const dy = ty - cy
  if (Math.abs(dx) < 0.001 && Math.abs(dy) < 0.001) return { x: cx, y: cy }
  const hw = w / 2
  const hh = h / 2
  const sx = Math.abs(dx) > 0.001 ? hw / Math.abs(dx) : Infinity
  const sy = Math.abs(dy) > 0.001 ? hh / Math.abs(dy) : Infinity
  const s = Math.min(sx, sy)
  return { x: cx + dx * s, y: cy + dy * s }
}

function rbArrowPolygon(tipX: number, tipY: number, fromX: number, fromY: number, size: number): string {
  const dx = tipX - fromX
  const dy = tipY - fromY
  const len = Math.hypot(dx, dy) || 1
  const ux = dx / len
  const uy = dy / len
  const px = -uy
  const py = ux
  const backX = tipX - ux * size
  const backY = tipY - uy * size
  const wing = size * 0.56
  const x1 = backX + px * wing
  const y1 = backY + py * wing
  const x2 = backX - px * wing
  const y2 = backY - py * wing
  return `${rbRound1(tipX)},${rbRound1(tipY)} ${rbRound1(x1)},${rbRound1(y1)} ${rbRound1(x2)},${rbRound1(y2)}`
}

function rbQuadPoint(
  x0: number,
  y0: number,
  cx: number,
  cy: number,
  x1: number,
  y1: number,
  t: number
): { x: number; y: number } {
  const mt = 1 - t
  return {
    x: mt * mt * x0 + 2 * mt * t * cx + t * t * x1,
    y: mt * mt * y0 + 2 * mt * t * cy + t * t * y1,
  }
}

export function computeRoleBoardLayout(
  board: RoleBoardDto,
  options?: { viewportWidth?: number; viewportHeight?: number; locale?: 'zh' | 'en' }
): RoleBoardLayoutResult {
  const locale: 'zh' | 'en' = options?.locale === 'zh' ? 'zh' : 'en'
  const vpW = Math.max(320, Math.round(options?.viewportWidth ?? 640))
  const vpH = Math.max(240, Math.round(options?.viewportHeight ?? 440))

  if (!board || !board.nodes || board.nodes.length === 0) {
    return {
      stageWidth: vpW,
      stageHeight: vpH,
      centerX: vpW / 2,
      centerY: vpH / 2,
      orbitRx: 0,
      orbitRy: 0,
      showOrbitGuide: false,
      nodes: [],
      edges: [],
      pills: [],
    }
  }

  const isNarrow = vpW < 460
  const hubW = isNarrow ? 168 : 192
  const hubH = isNarrow ? 88 : 94
  const orbitW = isNarrow ? 152 : 174
  const orbitH = isNarrow ? 80 : 84
  const PAD = 38
  const NODE_GAP = 18
  const PILL_H = 18
  const PILL_NODE_PAD = 5
  const PILL_PILL_PAD = 4

  const hubData = board.nodes.find((n) => n.isHub || n.roleId === board.hubRoleId) ?? board.nodes[0]
  const orbitData = board.nodes.filter((n) => n.roleId !== hubData.roleId)

  // Semantic clockwise order -> custom roles by earliest start -> fallback worker last
  orbitData.sort((a, b) => {
    if (a.isFallbackWorker !== b.isFallbackWorker) return a.isFallbackWorker ? 1 : -1
    const ia = ORBIT_ROLE_ORDER.indexOf(a.roleId)
    const ib = ORBIT_ROLE_ORDER.indexOf(b.roleId)
    if (ia >= 0 && ib >= 0) return ia - ib
    if (ia >= 0) return -1
    if (ib >= 0) return 1
    const ta = a.startedAt ?? Number.MAX_SAFE_INTEGER
    const tb = b.startedAt ?? Number.MAX_SAFE_INTEGER
    if (ta !== tb) return ta - tb
    return rbCmpStr(a.roleId, b.roleId)
  })

  const rawNodes: RoleBoardLayoutNode[] = []
  let cx = 0
  let cy = 0
  let orbitRx = 0
  let orbitRy = 0
  let showOrbitGuide = false

  if (orbitData.length === 0) {
    rawNodes.push({
      roleId: hubData.roleId,
      label: hubData.label,
      isHub: true,
      isFallbackWorker: hubData.isFallbackWorker,
      x: -hubW / 2,
      y: -hubH / 2,
      w: hubW,
      h: hubH,
      cx: 0,
      cy: 0,
      angle: 0,
      data: hubData,
    })
  } else if (orbitData.length === 1) {
    const horiz = vpW >= 520
    const gap = horiz ? Math.max(88, Math.round((hubW + orbitW) * 0.25)) : 68
    const dist = horiz ? (hubW + orbitW) / 2 + gap : (hubH + orbitH) / 2 + gap
    const hx = horiz ? -dist / 2 : 0
    const hy = horiz ? 0 : -dist / 2
    const ox = horiz ? dist / 2 : 0
    const oy = horiz ? 0 : dist / 2
    rawNodes.push({
      roleId: hubData.roleId,
      label: hubData.label,
      isHub: true,
      isFallbackWorker: hubData.isFallbackWorker,
      x: hx - hubW / 2,
      y: hy - hubH / 2,
      w: hubW,
      h: hubH,
      cx: hx,
      cy: hy,
      angle: 0,
      data: hubData,
    })
    const o = orbitData[0]
    rawNodes.push({
      roleId: o.roleId,
      label: o.label,
      isHub: false,
      isFallbackWorker: o.isFallbackWorker,
      x: ox - orbitW / 2,
      y: oy - orbitH / 2,
      w: orbitW,
      h: orbitH,
      cx: ox,
      cy: oy,
      angle: horiz ? 0 : Math.PI / 2,
      data: o,
    })
  } else {
    showOrbitGuide = true
    const count = orbitData.length
    const minRx = (hubW + orbitW) / 2 + 46
    const minRy = (hubH + orbitH) / 2 + 44
    const aspect = vpW / Math.max(240, vpH)
    let rx = minRx
    let ry = minRy
    if (aspect > 1.2) {
      rx = Math.max(minRx, Math.round(minRy * Math.min(1.65, aspect * 0.92)))
    } else if (aspect < 0.92) {
      ry = Math.max(minRy, Math.round(minRx * 1.12))
    }

    const startAngle = count <= 4 ? -Math.PI * 5 / 6 : -Math.PI / 2
    const computeOrbitBoxes = (curRx: number, curRy: number): RoleBoardLayoutNode[] => {
      const arr: RoleBoardLayoutNode[] = []
      for (let i = 0; i < count; i++) {
        const ang = startAngle + (i * Math.PI * 2) / count
        const ncx = Math.cos(ang) * curRx
        const ncy = Math.sin(ang) * curRy
        const o = orbitData[i]
        arr.push({
          roleId: o.roleId,
          label: o.label,
          isHub: false,
          isFallbackWorker: o.isFallbackWorker,
          x: ncx - orbitW / 2,
          y: ncy - orbitH / 2,
          w: orbitW,
          h: orbitH,
          cx: ncx,
          cy: ncy,
          angle: ang,
          data: o,
        })
      }
      return arr
    }

    const hubBox: Rect = { x: -hubW / 2, y: -hubH / 2, w: hubW, h: hubH }
    let orbitNodes = computeOrbitBoxes(rx, ry)
    for (let iter = 0; iter < 30; iter++) {
      let hasOverlap = false
      for (let i = 0; i < orbitNodes.length; i++) {
        if (rbRectOverlaps(orbitNodes[i], hubBox, NODE_GAP)) {
          hasOverlap = true
          break
        }
        for (let j = i + 1; j < orbitNodes.length; j++) {
          if (rbRectOverlaps(orbitNodes[i], orbitNodes[j], NODE_GAP)) {
            hasOverlap = true
            break
          }
        }
        if (hasOverlap) break
      }
      if (!hasOverlap) break
      rx *= 1.08
      ry *= 1.08
      orbitNodes = computeOrbitBoxes(rx, ry)
    }

    orbitRx = rbRound1(rx)
    orbitRy = rbRound1(ry)
    rawNodes.push({
      roleId: hubData.roleId,
      label: hubData.label,
      isHub: true,
      isFallbackWorker: hubData.isFallbackWorker,
      x: -hubW / 2,
      y: -hubH / 2,
      w: hubW,
      h: hubH,
      cx: 0,
      cy: 0,
      angle: 0,
      data: hubData,
    })
    for (let i = 0; i < orbitNodes.length; i++) rawNodes.push(orbitNodes[i])
  }

  // Compute outer stage bounds with generous padding for outward chords & pills
  const chordPad = orbitData.length >= 2 ? 56 : 0
  let minX = -vpW / 2
  let maxX = vpW / 2
  let minY = -vpH / 2
  let maxY = vpH / 2
  for (let i = 0; i < rawNodes.length; i++) {
    const n = rawNodes[i]
    if (n.x - PAD - chordPad < minX) minX = n.x - PAD - chordPad
    if (n.x + n.w + PAD + chordPad > maxX) maxX = n.x + n.w + PAD + chordPad
    if (n.y - PAD - chordPad < minY) minY = n.y - PAD - chordPad
    if (n.y + n.h + PAD + chordPad > maxY) maxY = n.y + n.h + PAD + chordPad
  }

  const stageWidth = Math.max(vpW, Math.ceil(maxX - minX))
  const stageHeight = Math.max(vpH, Math.ceil(maxY - minY))
  const shiftX = (stageWidth - (minX + maxX)) / 2
  const shiftY = (stageHeight - (minY + maxY)) / 2
  cx = rbRound1(shiftX)
  cy = rbRound1(shiftY)

  const nodeByRole = new Map<string, RoleBoardLayoutNode>()
  const nodes: RoleBoardLayoutNode[] = rawNodes.map((n) => {
    const shifted: RoleBoardLayoutNode = {
      ...n,
      x: rbRound1(n.x + shiftX),
      y: rbRound1(n.y + shiftY),
      cx: rbRound1(n.cx + shiftX),
      cy: rbRound1(n.cy + shiftY),
    }
    nodeByRole.set(shifted.roleId, shifted)
    return shifted
  })

  // Edges & collision-free pills
  const validEdges = (board.edges || []).filter(
    (e) => e.fromRoleId !== e.toRoleId && nodeByRole.has(e.fromRoleId) && nodeByRole.has(e.toRoleId)
  )
  const pairSet = new Set<string>(validEdges.map((e) => `${e.fromRoleId}=>${e.toRoleId}`))
  const placedPills: Rect[] = []
  const edges: RoleBoardLayoutEdge[] = []
  const pills: RoleBoardLayoutPill[] = []

  const placePill = (
    edge: RoleBoardEdgeDto,
    midX: number,
    midY: number,
    normX: number,
    normY: number
  ): RoleBoardLayoutPill | null => {
    const needsPill =
      edge.count > 1 ||
      edge.reworkCount > 0 ||
      edge.kind === 'rework' ||
      edge.kind === 'retry' ||
      edge.strength === 'inferred'
    if (!needsPill) return null

    const infTag = locale === 'zh' ? '推断' : 'inf'
    const baseTxt =
      edge.kind === 'rework' || edge.kind === 'retry'
        ? `↻ ×${Math.max(1, edge.count)}`
        : edge.reworkCount > 0
          ? `↻${edge.reworkCount} · ×${edge.count}`
          : edge.count > 1
            ? `×${edge.count}`
            : infTag
    const text =
      edge.strength === 'inferred' && baseTxt !== infTag
        ? `${baseTxt} · ${infTag}`
        : baseTxt
    const w = rbEstimatePillWidth(text)
    const h = PILL_H
    const tone: RoleBoardLayoutPill['tone'] =
      edge.kind === 'rework' || edge.kind === 'retry' || edge.reworkCount > 0
        ? 'rework'
        : edge.strength === 'inferred'
          ? 'inferred'
          : edge.isActive
            ? 'active'
            : ''

    const candidateOffsets = [0, 14, -14, 28, -28, 42, -42, 56, -56]
    let chosenX = rbClamp(w / 2 + 4, stageWidth - w / 2 - 4, midX)
    let chosenY = rbClamp(h / 2 + 4, stageHeight - h / 2 - 4, midY)

    for (let k = 0; k < candidateOffsets.length; k++) {
      const off = candidateOffsets[k]
      const tx = rbClamp(w / 2 + 4, stageWidth - w / 2 - 4, midX + normX * off)
      const ty = rbClamp(h / 2 + 4, stageHeight - h / 2 - 4, midY + normY * off)
      const box: Rect = { x: tx - w / 2, y: ty - h / 2, w, h }
      let collides = false
      for (let i = 0; i < nodes.length; i++) {
        if (rbRectOverlaps(box, nodes[i], PILL_NODE_PAD)) {
          collides = true
          break
        }
      }
      if (!collides) {
        for (let i = 0; i < placedPills.length; i++) {
          if (rbRectOverlaps(box, placedPills[i], PILL_PILL_PAD)) {
            collides = true
            break
          }
        }
      }
      if (!collides) {
        chosenX = tx
        chosenY = ty
        break
      }
    }

    const finalBox: Rect = { x: chosenX - w / 2, y: chosenY - h / 2, w, h }
    // Last-resort vertical scan if densely packed
    let stillHits = false
    for (let i = 0; i < nodes.length; i++) {
      if (rbRectOverlaps(finalBox, nodes[i], PILL_NODE_PAD)) stillHits = true
    }
    for (let i = 0; i < placedPills.length; i++) {
      if (rbRectOverlaps(finalBox, placedPills[i], PILL_PILL_PAD)) stillHits = true
    }
    if (stillHits) {
      let found = false
      const stepY = PILL_H + PILL_PILL_PAD + 2
      for (let ring = 1; ring <= 14 && !found; ring++) {
        for (let dir = -1; dir <= 1 && !found; dir += 2) {
          const ty = rbClamp(h / 2 + 4, stageHeight - h / 2 - 4, chosenY + dir * ring * stepY)
          const cand: Rect = { x: chosenX - w / 2, y: ty - h / 2, w, h }
          let bad = false
          for (let i = 0; i < nodes.length; i++) {
            if (rbRectOverlaps(cand, nodes[i], PILL_NODE_PAD)) {
              bad = true
              break
            }
          }
          if (!bad) {
            for (let i = 0; i < placedPills.length; i++) {
              if (rbRectOverlaps(cand, placedPills[i], PILL_PILL_PAD)) {
                bad = true
                break
              }
            }
          }
          if (!bad) {
            chosenY = ty
            found = true
          }
        }
      }
    }

    const placed: Rect = { x: chosenX - w / 2, y: chosenY - h / 2, w, h }
    placedPills.push(placed)
    const pill: RoleBoardLayoutPill = {
      id: `rbp_${edge.id}`,
      edgeId: edge.id,
      text,
      tone,
      x: rbRound1(chosenX),
      y: rbRound1(chosenY),
      w,
      h,
    }
    pills.push(pill)
    return pill
  }

  for (let i = 0; i < validEdges.length; i++) {
    const edge = validEdges[i]
    const fromNode = nodeByRole.get(edge.fromRoleId)!
    const toNode = nodeByRole.get(edge.toRoleId)!
    const isHubEdge = fromNode.isHub || toNode.isHub
    const isBidirectional = pairSet.has(`${edge.toRoleId}=>${edge.fromRoleId}`)

    const dx = toNode.cx - fromNode.cx
    const dy = toNode.cy - fromNode.cy
    const dist = Math.hypot(dx, dy) || 1
    const ux = dx / dist
    const uy = dy / dist
    const nx = -uy
    const ny = ux

    let ctrlX = (fromNode.cx + toNode.cx) / 2
    let ctrlY = (fromNode.cy + toNode.cy) / 2
    let pillNx = nx
    let pillNy = ny

    if (isHubEdge) {
      const bow = isBidirectional ? 28 : 0
      ctrlX += nx * bow
      ctrlY += ny * bow
    } else {
      // Inter-orbit chord: always bow outward away from center (cx, cy)
      const midX = ctrlX
      const midY = ctrlY
      let outX = midX - cx
      let outY = midY - cy
      const outLen = Math.hypot(outX, outY)
      if (outLen > 0.001) {
        outX /= outLen
        outY /= outLen
      } else {
        outX = nx
        outY = ny
      }
      // Make sure outward direction aligns with the chord normal
      const dot = nx * outX + ny * outY
      const outNx = dot >= 0 ? nx : -nx
      const outNy = dot >= 0 ? ny : -ny
      const baseBow = isBidirectional
        ? (rbCmpStr(edge.fromRoleId, edge.toRoleId) < 0 ? 34 : 74)
        : 44
      const nearHub =
        Math.abs((toNode.cx - fromNode.cx) * (cy - fromNode.cy) - (toNode.cy - fromNode.cy) * (cx - fromNode.cx)) / dist <
        Math.max(hubW, hubH) * 0.72
      const finalBow = nearHub ? Math.max(baseBow, Math.max(orbitRx, orbitRy) * 0.56 + 42) : baseBow
      ctrlX = midX + outNx * finalBow
      ctrlY = midY + outNy * finalBow
      pillNx = outNx
      pillNy = outNy
    }

    const startPt = rbIntersectRect(fromNode.cx, fromNode.cy, fromNode.w, fromNode.h, ctrlX, ctrlY)
    const endPt = rbIntersectRect(toNode.cx, toNode.cy, toNode.w, toNode.h, ctrlX, ctrlY)
    const midPt = rbQuadPoint(startPt.x, startPt.y, ctrlX, ctrlY, endPt.x, endPt.y, 0.5)
    const prevPt = rbQuadPoint(startPt.x, startPt.y, ctrlX, ctrlY, endPt.x, endPt.y, 0.88)

    const d = `M ${rbRound1(startPt.x)} ${rbRound1(startPt.y)} Q ${rbRound1(ctrlX)} ${rbRound1(ctrlY)} ${rbRound1(endPt.x)} ${rbRound1(endPt.y)}`
    const arrowPoints = rbArrowPolygon(endPt.x, endPt.y, prevPt.x, prevPt.y, 7.5)
    const pill = placePill(edge, midPt.x, midPt.y, pillNx, pillNy)

    edges.push({
      id: edge.id,
      fromRoleId: edge.fromRoleId,
      toRoleId: edge.toRoleId,
      kind: edge.kind,
      strength: edge.strength,
      isActive: edge.isActive,
      isBidirectional,
      isHubEdge,
      d,
      arrowPoints,
      pill,
      data: edge,
    })
  }

  return {
    stageWidth,
    stageHeight,
    centerX: cx,
    centerY: cy,
    orbitRx,
    orbitRy,
    showOrbitGuide,
    nodes,
    edges,
    pills,
  }
}
