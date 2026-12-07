import { expect, it } from 'vitest'
import { registerHistoryTools } from '../src/main/core/context-manager/history-tools'
import { ToolRegistry } from '../src/main/core/tool-registry/tool-registry'
import type { Message } from '../src/shared/protocol'

it('searches full compressed sources, pairs results with arguments and isolates sessions and recent history', async () => {
  const registry = new ToolRegistry()
  const messages: Message[] = [
    { kind: 'tool_call', id: 'a', callId: 'c', groupId: 'g', name: 'read_file', argumentsJson: '{"path":"notes.txt"}', timestamp: 1 },
    { kind: 'tool_result', id: 'b', callId: 'c', name: 'read_file', isError: false, text: 'x'.repeat(2000) + 'receipt=123' + 'x'.repeat(9000), timestamp: 2 },
    { kind: 'user', id: 'd', text: 'recent only', timestamp: 3 },
  ]
  registerHistoryTools(registry, async id => id === 'one' ? { messages, segments: [{start: 0, end: 2, summary: 'checked'}] } : {segments: [], messages: []})
  const run = (name: string, args: object, sessionId = 'one') => registry.execute(name, args, {workspace: '.', signal: new AbortController().signal, sessionId}).then(JSON.parse)
  expect((await run('list_history_archives', {}))[0].active).toBe(true)
  expect((await run('search_history', {query: 'RECEIPT'})).hits[0].snippet).toContain('receipt=123')
  expect((await run('search_history', {query: 'recent'})).hits).toHaveLength(0)
  expect((await run('read_history_message', {id: 'b'})).text).toContain('notes.txt')
  expect((await run('read_history_message', {id: 'c', offset: 8000})).nextOffset).toBeNull()
  expect((await run('read_history_archive', {start: 0})).text).toContain('notes.txt')
  await expect(run('read_history_message', {id: 'b'}, 'other')).rejects.toThrow()
})
