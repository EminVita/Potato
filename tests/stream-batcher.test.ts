import { afterEach, describe, expect, it, vi } from 'vitest'
import { StreamBatcher } from '../src/main/ipc/stream-batcher'

afterEach(() => vi.useRealTimers())

describe('StreamBatcher', () => {
  it.each([16, 24, 33])('coalesces deltas by stream after %i ms', interval => {
    vi.useFakeTimers()
    const push = vi.fn()
    const batcher = new StreamBatcher(push, interval)
    batcher.enqueue({ type: 'text_delta', streamId: 'a', text: 'a' })
    batcher.enqueue({ type: 'text_delta', streamId: 'b', text: 'c' })
    batcher.enqueue({ type: 'text_delta', streamId: 'a', text: 'b' })
    vi.advanceTimersByTime(interval - 1)
    expect(push).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(push).toHaveBeenCalledExactlyOnceWith([
      { type: 'text_delta', streamId: 'a', text: 'ab' },
      { type: 'text_delta', streamId: 'b', text: 'c' },
    ])
  })

  it.each(['turn_end', 'error'] as const)('flushes pending text before %s', type => {
    vi.useFakeTimers()
    const push = vi.fn()
    const batcher = new StreamBatcher(push)
    const delta = { type: 'text_delta', streamId: 'session', text: 'tail' } as const
    const end = type === 'turn_end' ? { type, streamId: 'session' } as const
      : { type, streamId: 'session', message: 'failed' } as const
    batcher.enqueue(delta)
    batcher.enqueue(end)
    expect(push).toHaveBeenCalledExactlyOnceWith([delta, end])
    vi.advanceTimersByTime(33)
    batcher.flush()
    expect(push).toHaveBeenCalledTimes(1)
  })
})
