import type { Message, ReadonlySessionSnapshot } from '../../../shared/protocol'
export type { ReadonlySessionSnapshot } from '../../../shared/protocol'

export interface ModelBudgetSpec {
  readonly maxInputTokens: number
  // Count the full projected request history, including message framing.
  // Implementations must supply a conservative upper bound for their model.
  countTokens(messages: readonly Message[], freshToolResultIds?: readonly string[]): number
}
export interface CompactionInput {
  sessionId: string
  snapshot: ReadonlySessionSnapshot
  modelSpec: ModelBudgetSpec
  pinnedMessageIds: readonly string[]
  signal: AbortSignal
}
export interface CompactContextView {
  readonly revision: number
  readonly messages: readonly Message[]
}
export interface IContextCompactionStrategy {
  compact(input: CompactionInput): Promise<CompactContextView>
}
