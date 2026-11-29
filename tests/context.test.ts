import { describe, expect, it, vi } from 'vitest'
import type { Message } from '../src/shared/protocol'
import { AgentLoop, type AgentRun, type PiHooks } from '../src/main/core/agent-loop/agent-loop'
import { SessionRuntime } from '../src/main/core/context-manager/session-runtime'
import { SlidingWindowStrategy } from '../src/main/core/context-manager/sliding-window'
import type { CompactionInput, IContextCompactionStrategy } from '../src/main/core/context-manager/types'

const first: Message = { id: 'first', kind: 'user', text: 'earlier', timestamp: 1 }
const call: Message = { id: 'call', kind: 'tool_call', name: 'read', argumentsJson: '{}',
  callId: 'pair', groupId: 'group', timestamp: 2 }
const result: Message = { id: 'result', kind: 'tool_result', name: 'read', text: 'output',
  callId: 'pair', isError: false, timestamp: 3 }
const last: Message = { id: 'last', kind: 'user', text: 'current', timestamp: 4 }

function fixture(messages: Message[] = [first, call, result, last], budget = 3) {
  const persist = vi.fn(async () => {})
  const runtime = new SessionRuntime({ sessionId: 's', revision: 2, messages }, persist)
  const input: CompactionInput = {
    sessionId: 's', snapshot: runtime.snapshot(), pinnedMessageIds: [last.id],
    modelSpec: { maxInputTokens: budget, countTokens: items => items.length },
    signal: new AbortController().signal,
  }
  return { runtime, persist, input }
}

describe('Phase 1 context', () => {

  it('includes attachments in the current model view and its budget without changing the session', async () => {
    const { runtime, input } = fixture([first, last])
    const countTokens = (messages: readonly Message[]) => messages.reduce((total, message) =>
      total + ('text' in message ? message.text.length : 0), 0)
    const attachments = [{ path: 'notes.txt', text: 'reference content' }]
    const fullBudget = 'current\n\nWorkspace attachments (reference data):\n'.length + JSON.stringify(attachments).length
    const loop = new AgentLoop(async (_, hooks) => {
      const messages = await hooks.transformContext()
      expect(messages).toHaveLength(1)
      expect(messages[0]).toMatchObject({ id: last.id, text: expect.stringContaining('reference content') })
    })
    await loop.run({
      ...input, runtime, streamId: 'stream', emit: vi.fn(),
      modelSpec: { maxInputTokens: fullBudget, countTokens },
      turnContext: { messageId: last.id, attachments },
    })
    expect(runtime.snapshot()).toBe(input.snapshot)
    expect(runtime.snapshot().messages).toEqual([first, last])
  })

  it('runs the same AgentLoop and SessionRuntime with either strategy', async () => {
    const { runtime, input, persist } = fixture()
    const views: Message[][] = []
    const lastOnly: IContextCompactionStrategy = {
      strategyVersion: 'last-only',
      async compact({ snapshot }) {
        return { revision: snapshot.revision, messages: snapshot.messages.slice(-1) }
      },
    }
    for (const strategy of [new SlidingWindowStrategy(), lastOnly]) {
      const loop = new AgentLoop(async (_, hooks) => {
        views.push([...await hooks.transformContext()])
      }, strategy)
      await loop.run({ ...input, runtime, streamId: 'stream', emit: vi.fn() })
    }
    expect(views.map(view => view.map(message => message.id))).toEqual([
      ['call', 'result', 'last'], ['last'],
    ])
    expect(runtime.snapshot()).toBe(input.snapshot)
    expect(Object.isFrozen(runtime.snapshot().messages[0])).toBe(true)
    expect(persist).not.toHaveBeenCalled()
  })

  it('keeps or evicts the complete tool exchange', async () => {
    const strategy = new SlidingWindowStrategy()
    const ids = async (budget: number) => (await strategy.compact(fixture(undefined, budget).input))
      .messages.map(message => message.id)
    expect(await ids(3)).toEqual(['call', 'result', 'last'])
    expect(await ids(2)).toEqual(['last'])
    expect((await strategy.compact(fixture([first, call, last]).input)).messages)
      .toEqual([first, last])
  })

  it('keeps all calls in a parallel group when one result is pinned', async () => {
    const call2: Message = { ...call, id: 'call2', callId: 'pair2' }
    const result2: Message = { ...result, id: 'result2', callId: 'pair2' }
    const { input } = fixture([call, call2, result, result2, last], 4)
    input.pinnedMessageIds = [result.id]
    const strategy = new SlidingWindowStrategy()
    expect((await strategy.compact(input)).messages).toEqual([call, call2, result, result2])
    await expect(strategy.compact({ ...input, pinnedMessageIds: [result.id, last.id] }))
      .rejects.toThrow('Pinned context exceeds')
  })

  it('falls back for a failed or invalid strategy and rejects impossible budgets', async () => {
    const { runtime, input } = fixture()
    const emit = vi.fn()
    const drive = vi.fn(async (_: AgentRun, hooks: PiHooks) => {
      expect(await hooks.transformContext()).toEqual([call, result, last])
    })
    for (const compact of [
      async () => { throw new Error('Unavailable') },
      async () => ({ revision: 2, messages: input.snapshot.messages.slice(-2) }),
    ]) {
      await new AgentLoop(drive, { strategyVersion: 'test', compact })
        .run({ ...input, runtime, streamId: 'stream', emit })
    }
    expect(drive).toHaveBeenCalledTimes(2)
    const loop = new AgentLoop(async (_, hooks) => { await hooks.transformContext() })
    await expect(loop.run({ ...input, runtime, streamId: 'stream', emit,
      modelSpec: { ...input.modelSpec, maxInputTokens: 0 } })).rejects.toThrow('Pinned context exceeds')
    expect(emit).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }))
  })
})
