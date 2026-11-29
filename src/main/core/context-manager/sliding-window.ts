import type { Message } from '../../../shared/protocol'
import type { CompactContextView, CompactionInput, IContextCompactionStrategy } from './types'

function groups(messages: readonly Message[]) {
  const calls = new Map<string, Extract<Message, { kind: 'tool_call' }>>()
  const results = new Map<string, Message[]>()
  const positions = new Map(messages.map((message, index) => [message.id, index]))
  for (const message of messages) {
    if (message.kind === 'tool_call') {
      if (calls.has(message.callId)) throw new Error('Duplicate tool call ID')
      calls.set(message.callId, message)
    }
    if (message.kind === 'tool_result') {
      const items = results.get(message.callId) ?? []
      items.push(message)
      results.set(message.callId, items)
    }
  }
  const toolGroups = new Set([...calls.values()].map(call => call.groupId))
  const grouped = new Map<string, { ids: string[]; complete: boolean }>()
  for (const message of messages) {
    const call = message.kind === 'tool_result' ? calls.get(message.callId) : undefined
    const groupId = message.kind === 'tool_call' ? message.groupId : call?.groupId ?? (toolGroups.has(message.id) ? message.id : undefined)
    const key = groupId === undefined ? 'message:' + message.id : 'tool:' + groupId
    const group = grouped.get(key) ?? { ids: [], complete: true }
    group.ids.push(message.id)
    if (message.kind === 'tool_call' && results.get(message.callId)?.length !== 1) group.complete = false
    if (message.kind === 'tool_result' && (!call || call.name !== message.name ||
        positions.get(call.id)! >= positions.get(message.id)!)) group.complete = false
    grouped.set(key, group)
  }
  return [...grouped.values()]
}

function fits(input: CompactionInput, messages: readonly Message[]) {
  const cost = input.modelSpec.countTokens(messages)
  return Number.isSafeInteger(cost) && cost >= 0 && cost <= input.modelSpec.maxInputTokens
}

export function validateView(input: CompactionInput, view: CompactContextView): CompactContextView {
  const ids = new Set(view.messages.map(message => message.id))
  const original = input.snapshot.messages.filter(message => ids.has(message.id))
  if (view.revision !== input.snapshot.revision || original.length !== view.messages.length ||
      original.some((message, index) => message !== view.messages[index]) ||
      input.pinnedMessageIds.some(id => !ids.has(id)) || !fits(input, original)) {
    throw new Error('Invalid or over-budget context view')
  }
  for (const group of groups(input.snapshot.messages)) {
    if (group.ids.some(id => ids.has(id)) && (!group.complete || group.ids.some(id => !ids.has(id)))) {
      throw new Error('Incomplete tool group')
    }
  }
  return Object.freeze({ revision: view.revision, messages: Object.freeze(original) })
}

export class SlidingWindowStrategy implements IContextCompactionStrategy {
  readonly strategyVersion = 'sliding-window/v1'

  async compact(input: CompactionInput): Promise<CompactContextView> {
    input.signal.throwIfAborted()
    const pinned = new Set(input.pinnedMessageIds)
    const selected = new Set<string>()
    const history = input.snapshot.messages
    const ordered = groups(history)
    const optional: string[][] = []
    for (const group of ordered) {
      if (group.ids.some(id => pinned.has(id))) {
        if (!group.complete) throw new Error('Pinned tool group is incomplete')
        group.ids.forEach(id => selected.add(id))
      } else if (group.complete) {
        optional.push(group.ids)
      }
    }
    const view = () => history.filter(message => selected.has(message.id))
    if (!fits(input, view())) throw new Error('Pinned context exceeds the model budget')
    for (const ids of optional.reverse()) {
      input.signal.throwIfAborted()
      ids.forEach(id => selected.add(id))
      if (!fits(input, view())) {
        ids.forEach(id => selected.delete(id))
        break
      }
    }
    return validateView(input, { revision: input.snapshot.revision, messages: view() })
  }
}
