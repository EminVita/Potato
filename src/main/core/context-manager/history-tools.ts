import type { Message } from '../../../shared/protocol'
import type { HistorySegment } from './history-memory'
import type { ToolRegistry } from '../tool-registry/tool-registry'
import { toolParameters } from '../tool-registry/workspace-files'

type Archive = { segments: HistorySegment[]; messages: readonly Message[] }
const integer = { type: 'integer', minimum: 0 }
const pageSize = 8000

function page(text: string, offset: number) {
  return { text: text.slice(offset, offset + pageSize), nextOffset: offset + pageSize < text.length ? offset + pageSize : null }
}

export function registerHistoryTools(registry: ToolRegistry, load: (sessionId: string) => Promise<Archive>) {
  async function archive(sessionId: string | undefined) {
    if (!sessionId) throw new Error('缺少会话。')
    const { segments, messages } = await load(sessionId)
    return { segments, messages: messages.slice(0, segments.at(-1)?.end ?? 0) }
  }
  registry.register({
    name: 'list_history_archives', description: 'List all compressed segments in this session, including active summary sources.',
    parameters: toolParameters({ page: integer }, []),
    async execute(args, ctx) {
      const { segments } = await archive(ctx.sessionId)
      const start = ((args as { page?: number }).page ?? 0) * 10
      return JSON.stringify(segments.slice(start, start + 10).map((s, index) => ({
        start: s.start, end: s.end, active: start + index >= segments.length - 2, overview: s.summary.slice(0, 400),
      })))
    },
  })
  registry.register({
    name: 'read_history_archive', description: 'Read original messages including tool arguments and results from a segment. Continue with offset.',
    parameters: toolParameters({ start: integer, offset: integer }, ['start']),
    async execute(args, ctx) {
      const { start, offset = 0 } = args as { start: number; offset?: number }
      const { segments, messages } = await archive(ctx.sessionId)
      const segment = segments.find(s => s.start === start)
      if (!segment) throw new Error('找不到此归档。')
      return JSON.stringify(page(messages.slice(start, segment.end).map(m => JSON.stringify(m)).join('\n'), offset))
    },
  })
  registry.register({
    name: 'read_history_message', description: 'Read original evidence by message ID or call ID. A tool result includes its paired original call arguments and result. Continue with offset.',
    parameters: toolParameters({ id: { type: 'string', minLength: 1 }, offset: integer }, ['id']),
    async execute(args, ctx) {
      const { id, offset = 0 } = args as { id: string; offset?: number }
      const { messages } = await archive(ctx.sessionId)
      const found = messages.find(m => m.id === id) ?? messages.find(m => 'callId' in m && m.callId === id)
      if (!found) throw new Error('找不到此历史消息。')
      const records = 'callId' in found ? messages.filter(m => 'callId' in m && m.callId === found.callId) : [found]
      return JSON.stringify(page(records.map(m => JSON.stringify(m)).join('\n'), offset))
    },
  })
  registry.register({
    name: 'search_history', description: 'Find exact case-insensitive keywords in full original compressed history, including tool arguments and untrimmed output. Returns source snippets and IDs for read_history_message.',
    parameters: toolParameters({ query: { type: 'string', minLength: 1 }, page: integer }, ['query']),
    async execute(args, ctx) {
      const { query, page = 0 } = args as { query: string; page?: number }
      const needle = query.trim().toLowerCase()
      if (!needle) throw new Error('请输入关键词。')
      const { messages } = await archive(ctx.sessionId)
      const hits = []
      let skipped = 0
      for (const m of messages) {
        const body = m.kind === 'tool_call' ? m.name + ' ' + m.argumentsJson : m.text
        const at = body.toLowerCase().indexOf(needle)
        if (at < 0 || skipped++ < page * 12) continue
        if (hits.length === 12) return JSON.stringify({ hits, nextPage: page + 1 })
        hits.push({ id: m.id, kind: m.kind, ...('callId' in m ? { callId: m.callId, tool: m.name } : {}),
          snippet: body.slice(Math.max(0, at - 100), at + Math.min(needle.length, 200) + 140) })
      }
      return JSON.stringify({ hits, nextPage: null })
    },
  })
}
