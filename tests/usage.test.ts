import { UsageRecorder } from '../src/main/storage/usage-recorder'
import { expect, it, vi } from 'vitest'
import { readLimits, readTokens } from '../src/main/core/agent-loop/provider-usage'
import { createCoordinatorRegistry } from '../src/main/core/subagent-manager/coordinator-tools'
import type { SubagentManager } from '../src/main/core/subagent-manager/subagent-manager'

it('distinguishes missing provider counters from an explicit zero', () => {
  expect(readTokens({ type: 'response.completed', response: {} })).toBeNull()
  expect(readTokens({ type: 'response.completed', response: { usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 } } }))
    .toEqual({ input: 0, output: 0, total: 0 })
  expect(readLimits({}, 'oauth')).toEqual([])
  expect(readLimits({ 'x-codex-primary-used-percent': 'bad' }, 'oauth')).toEqual([])
  expect(readLimits({ 'x-codex-primary-used-percent': '25' }, 'oauth')).toEqual(['主窗口剩余 75%'])
  expect(readLimits({ 'x-ratelimit-remaining-tokens': '0' }, 'api_key')).toEqual(['剩余 0 tokens'])
})

it('starts a worker only after a model is chosen and respects cancellation', async () => {
  const spawn = vi.fn(() => ({}))
  const registry = createCoordinatorRegistry({ spawn } as unknown as SubagentManager)
  let resolve!: (model: string | null) => void
  const promise = new Promise<string | null>(done => { resolve = done })
  const context = { workspace: '.', signal: new AbortController().signal, reviewTurnId: 'turn',
    chooseWorkerModel: () => promise }
  const dispatch = registry.execute('spawn_subagent', { goal: 'audit' }, context)
  expect(spawn).not.toHaveBeenCalled()
  resolve('worker-model')
  await dispatch
  expect(spawn).toHaveBeenCalledWith('audit', undefined, 'turn', 'worker-model')
  await registry.execute('spawn_subagent', { goal: 'cancel' }, { ...context, chooseWorkerModel: async () => null })
  expect(spawn).toHaveBeenCalledOnce()
})

it('retries only usage persistence with the same ID and clears the pending status', async () => {
  vi.useFakeTimers()
  try {
    const save = vi.fn().mockRejectedValueOnce(new Error('busy')).mockResolvedValue('session')
    const publish = vi.fn()
    const usage = new UsageRecorder(save, publish)
    const row = { id: 'response', turnId: 'turn', model: 'test', agent: 'Coordinator', tokens: {input: 1, output: 2, total: 3} }
    await usage.record(row, () => 'session')
    expect(usage.unsaved('session')).toEqual([{ ...row, unsaved: true }])
    await vi.advanceTimersByTimeAsync(250)
    expect(save.mock.calls).toEqual([[row], [row]])
    expect(publish).toHaveBeenLastCalledWith('session', row)
    expect(usage.unsaved('session')).toEqual([])
  } finally { vi.useRealTimers() }
})
