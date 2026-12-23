/**
 * Pluggable Preset adapter contract and default (generic) no-op preset.
 */
import type { PresetId, RunGraphResponse } from '../../protocol'
import type { RunSnapshot } from '../collectors/orca-cli'

export interface PresetAdapter {
  readonly id: PresetId
  detect(snapshot: RunSnapshot, graph: RunGraphResponse): boolean
  apply(graph: RunGraphResponse, snapshot: RunSnapshot): RunGraphResponse
}

export const defaultPreset: PresetAdapter = {
  id: 'default',
  detect: () => true,
  apply: (graph) => ({
    ...graph,
    presetId: 'default',
    retrospective: null,
  }),
}
