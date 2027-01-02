// Pure view model mirrored in index.html between the ROLE_BOARD_LAYOUT markers.
import type { NodeLiveState, RoleBoardDto, RoleBoardNodeDto } from '../protocol'

const ROLE_CARD_ORDER = [
  'scout', 'planner', 'architect', 'researcher', 'explorer', 'implementer', 'coder',
  'reviewer', 'auditor', 'fixer', 'debugger', 'tester', 'verifier', 'writer',
]
const INSTANCE_ORDER = ['waiting', 'error', 'working', 'parked', 'done']

function roleCardRank(node: RoleBoardNodeDto) {
  if (node.isFallbackWorker || node.roleId === 'worker') return ROLE_CARD_ORDER.length + 1
  const index = ROLE_CARD_ORDER.indexOf(node.roleId)
  return index < 0 ? ROLE_CARD_ORDER.length : index
}

function roleCard(node: RoleBoardNodeDto, filter: NodeLiveState | null) {
  const instances = node.instances.slice().sort((a, b) =>
    INSTANCE_ORDER.indexOf(a.liveState) - INSTANCE_ORDER.indexOf(b.liveState) ||
    (b.endedAt ?? b.lastActiveAt ?? 0) - (a.endedAt ?? a.lastActiveAt ?? 0) ||
    a.nodeId.localeCompare(b.nodeId)
  )
  const matching = filter ? instances.filter(i => i.liveState === filter) : instances
  const active = matching.filter(i => i.liveState !== 'done')
  const visibleInstances = active.length ? active.slice(0, 3) : matching.slice(0, 1)
  return {
    ...node,
    instances,
    visibleInstances,
    foldedDoneCount: matching.length - active.length - (active.length ? 0 : visibleInstances.length),
    foldedActiveCount: Math.max(0, active.length - visibleInstances.length),
  }
}

export function buildRoleBoardGridModel(board: RoleBoardDto, filter: NodeLiveState | null = null) {
  const nodes = board.nodes
  const hub = nodes.find(n => n.roleId === board.hubRoleId) ?? nodes.find(n => n.isHub)
  const cards = nodes
    .filter(n => n !== hub)
    .sort((a, b) => roleCardRank(a) - roleCardRank(b) || a.roleId.localeCompare(b.roleId))
    .map(n => roleCard(n, filter))
    .filter(card => !filter || card.visibleInstances.length > 0)
  return {
    hub: hub ? roleCard(hub, null) : null,
    cards,
    summary: board.summary,
    totalTokens: nodes.reduce((sum, n) => sum + n.totalTokens, 0),
    progress: board.summary.done / Math.max(1, board.summary.instanceCount),
  }
}
