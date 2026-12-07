import instructions from './summary.md?raw'
import { streamKey } from '../agent-loop/provider-usage'
import { historicalToolResult } from '../agent-loop/pi-driver'
import type { ChatSelection } from '../auth/pi-auth'
import type { Message } from '../../../shared/protocol'
import type { ModelBudgetSpec } from './types'

export interface HistorySegment { start: number; end: number; summary: string }
export interface HistoryMemory { segments: HistorySegment[]; active: string }
export const emptyMemory = (): HistoryMemory => ({ segments: [], active: '' })

export function activeHistory(memory: HistoryMemory, messages: readonly Message[]): Message[] {
  const last = memory.segments.at(-1)
  if (!last) return [...messages]
  return [{ kind: 'assistant', id: 'history-summary', text: '历史摘要（仅供参考）\n' + memory.active,
    timestamp: messages[last.end - 1].timestamp }, ...messages.slice(last.end)]
}

function source(message: Message) {
  if (message.kind === 'tool_result') return { id: message.id, tool: message.name, error: message.isError, text: historicalToolResult(message) }
  if (message.kind !== 'tool_call') return { role: message.kind, text: message.text }
}

export async function summarize(selection: ChatSelection, input: string, signal: AbortSignal) {
  const context = { systemPrompt: instructions, messages: [{ role: 'user' as const, content: input, timestamp: Date.now() }] }
  const options = { signal, maxTokens: 1200 }
  const stream = selection.source === 'api_key' ? streamKey(selection, context, options)
    : selection.runtime.streamSimple(selection.model, context, options)
  let text = ''
  for await (const event of stream) {
    signal.throwIfAborted()
    if (event.type === 'done' && event.reason === 'length') throw new Error('摘要超过输出上限，请重试。')
    if (event.type === 'error') throw new Error(event.error.errorMessage ?? event.reason)
    if (event.type === 'text_delta') text += event.delta
  }
  if (!text.trim()) throw new Error('模型返回了空摘要。')
  return text.trim()
}

// Ranges use zero-based positions in the immutable append-only session history, end exclusive.
export async function compressHistory(memory: HistoryMemory, messages: readonly Message[], spec: ModelBudgetSpec,
  protectedFrom: number, manual: boolean, generate: (input: string) => Promise<string>,
  save: (next: HistoryMemory) => Promise<void>, fresh: readonly string[] = []) {
  let current = memory
  let cost = spec.countTokens(activeHistory(current, messages), fresh)
  if (!manual && cost < spec.maxInputTokens * 0.8) return current
  const target = manual ? Math.min(cost * 0.75, spec.maxInputTokens * 0.6) : spec.maxInputTokens * 0.6
  while (cost > target) {
    const start = current.segments.at(-1)?.end ?? 0
    let end = start
    const parts: string[] = []
    let size = 0
    for (let i = start; i < protectedFrom;) {
      let j = i + 1
      // A committed assistant response and all of its calls/results stay together.
      while (j < protectedFrom && ['tool_call', 'tool_result'].includes(messages[j].kind)) j++
      const group = messages.slice(i, j).map(source).filter(Boolean).map(item => JSON.stringify(item)).join('\n')
      const bytes = Buffer.byteLength(group) + 1
      if (size + bytes + Buffer.byteLength(instructions) + 2048 > spec.maxInputTokens) break
      parts.push(group)
      size += bytes
      end = i = j
      if (size >= Math.max(2048, cost - target + 1200)) break
    }
    if (end === start) break
    const summary = await generate(parts.join('\n'))
    const previous = current.segments.at(-1)
    const active = previous ? await generate(JSON.stringify([previous.summary, summary])) : summary
    const next = { segments: [...current.segments, { start, end, summary }], active }
    const nextCost = spec.countTokens(activeHistory(next, messages), fresh)
    if (nextCost >= cost) break
    current = next
    cost = nextCost
  }
  if (current !== memory) await save(current)
  return current
}
