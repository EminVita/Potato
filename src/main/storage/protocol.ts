import type { InlineAnnotationThread, Message, ReadonlySessionSnapshot } from '../../shared/protocol'
import type { StoredChangeReview } from '../core/change-review/change-journal'

import type { HistoryMemory } from '../core/context-manager/history-memory'
export interface StorageOperations {
  memoryGet: { args: [id: string]; result: HistoryMemory | null }
  memorySave: { args: [id: string, memory: HistoryMemory]; result: null }
  usageList: { args: [sessionId: string]; result: import('../../shared/protocol').ModelUsage[] }
  usageSave: { args: [row: import('../../shared/protocol').ModelUsage]; result: string }
  reviewList: { args: []; result: { sessionId: string; review: StoredChangeReview }[] }
  reviewSave: { args: [sessionId: string, review: StoredChangeReview]; result: null }
  inlineList: { args: [sessionId: string]; result: InlineAnnotationThread[] }
  inlineSave: { args: [thread: InlineAnnotationThread]; result: null }
  inlineDelete: { args: [id: string]; result: null }
  create: { args: [sessionId: string]; result: ReadonlySessionSnapshot }
  list: { args: []; result: ReadonlySessionSnapshot[] }
  commit: { args: [sessionId: string, revision: number, messages: readonly Message[]]; result: null }
  events: { args: [afterSeq: number, throughSeq: number]; result: StorageEvent[] }
  lastSequence: { args: []; result: number }
  smoke: { args: []; result: number }
}

export interface StorageEvent {
  seq: number
  sessionId: string
  revision: number
  messages: Message[]
}

export type Operation = keyof StorageOperations
export type WorkerRequest = {
  [K in Operation]: { id: number; operation: K; args: StorageOperations[K]['args'] }
}[Operation]
export type WorkerReply = { id: number } & (
  { ok: true; result: unknown } | { ok: false; error: string }
)
