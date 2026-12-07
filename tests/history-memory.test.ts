import { expect, it, vi } from 'vitest'
import { activeHistory, compressHistory, emptyMemory } from '../src/main/core/context-manager/history-memory'
import type { Message } from '../src/shared/protocol'

const messages: Message[] = Array.from({ length: 8 }, (_, i) => ({
  kind: 'user', id: String(i), text: String(i).repeat(2200), timestamp: i,
}))
const spec = {
  maxInputTokens: 10000,
  countTokens: (items: readonly Message[]) => items.reduce((n, m) => n + ('text' in m ? m.text.length : 40), 0),
}

it('restores the two active segments and archives the older range without replaying its text', async () => {
  let memory = emptyMemory()
  for (let i = 0; i < 3; i++) {
    const input = vi.fn(async () => 'summary-' + i)
    const save = vi.fn(async () => {})
    memory = await compressHistory(memory, messages.slice(0, i + 2), spec, i + 1, true, input, save)
    expect(save).toHaveBeenCalledOnce()
    expect(input.mock.calls[0]).toEqual([expect.stringContaining(messages[i].id.repeat(100))])
    expect(memory.segments[i]).toMatchObject({ start: i, end: i + 1 })
  }
  const restored = activeHistory(JSON.parse(JSON.stringify(memory)), messages)
  expect(restored.slice(1)).toEqual(messages.slice(3))
  expect(memory.segments.slice(0, -2)).toEqual([{ start: 0, end: 1, summary: 'summary-0' }])
  expect(restored[0]).toMatchObject({ kind: 'assistant', text: expect.stringContaining('summary-2') })
})

it('skips automatic compression below threshold and leaves saved ranges untouched on model failure', async () => {
  const save = vi.fn(async () => {})
  const generate = vi.fn(async () => { throw Error('offline') })
  const memory = emptyMemory()
  expect(await compressHistory(memory, messages.slice(0, 2), spec, 1, false, generate, save)).toBe(memory)
  expect(generate).not.toHaveBeenCalled()
  await expect(compressHistory(memory, messages, spec, 6, false, generate, save)).rejects.toThrow('offline')
  expect(save).not.toHaveBeenCalled()
  expect(memory.segments).toEqual([])
})

it('does not spend a model call on the protected current request', async () => {
  const generate = vi.fn(async () => 'summary')
  const memory = emptyMemory()
  expect(await compressHistory(memory, messages, spec, 0, true, generate, async () => {})).toBe(memory)
  expect(generate).not.toHaveBeenCalled()
})
