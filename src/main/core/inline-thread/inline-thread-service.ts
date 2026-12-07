import { randomUUID } from 'node:crypto'
import type { InlineAnnotationThread, InlineEvent, InlineMessage, InlineTarget } from '../../../shared/protocol'
import type { StorageClient } from '../../storage/storage-client'
import { StreamBatcher } from '../../ipc/stream-batcher'

export type Explain = (thread: InlineAnnotationThread, signal: AbortSignal, delta: (text: string) => void) => Promise<void>

export class InlineThreadService {
  private readonly threads = new Map<string, InlineAnnotationThread>()
  private readonly runs = new Map<string, AbortController>()
  private readonly writes = new Set<string>()
  private readonly batcher: StreamBatcher<InlineEvent>

  constructor(private readonly storage: Pick<StorageClient, 'request'>, private readonly explain: Explain,
    push: (events: InlineEvent[]) => void) {
    this.batcher = new StreamBatcher(push)
  }

  async restore(sessionId: string) {
    for (const thread of await this.storage.request('inlineList', sessionId)) {
      const interrupted = thread.messages.find(message => message.status === 'streaming')
      if (interrupted) {
        interrupted.status = 'cancelled'
        thread.version++
        await this.storage.request('inlineSave', thread)
      }
      this.threads.set(thread.id, thread)
    }
  }

  list(sessionId: string) {
    return structuredClone([...this.threads.values()].filter(thread => thread.sessionId === sessionId))
  }

  createAndReply(target: InlineTarget, comment: string) {
    if (typeof comment !== 'string') throw new Error('请输入留言。')
    const { prefix, suffix, exact } = target.anchor
    return this.start({
      ...target, id: randomUUID(), originalQuote: exact, context: prefix + exact + suffix,
      status: 'open', version: 0, messages: [],
    }, comment)
  }

  reply(id: string, comment: string) {
    if (typeof comment !== 'string') throw new Error('请输入留言。')
    return this.start(this.get(id), comment)
  }

  retry(id: string) {
    const thread = this.get(id)
    const last = thread.messages.at(-1)
    if (last?.status !== 'failed' && last?.status !== 'cancelled') throw new Error('没有可重试的回复。')
    return this.start(thread)
  }

  cancel(id: string) {
    this.get(id)
    this.runs.get(id)?.abort()
  }

  cancelAll() {
    for (const run of this.runs.values()) run.abort()
  }

  resolve(id: string, status: 'resolved' | 'detached') {
    const thread = this.get(id)
    if (status === 'detached' && thread.status !== 'open') return structuredClone(thread)
    return this.update({ ...thread, status })
  }

  rebind(id: string, target: InlineTarget) {
    const thread = this.get(id)
    if (thread.sessionId !== target.sessionId || thread.status !== 'detached') throw new Error('无法重新绑定此评论。')
    return this.update({ ...thread, ...target, status: 'open' })
  }

  async delete(id: string) {
    const thread = this.get(id)
    this.assertIdle(id)
    this.writes.add(id)
    try {
      await this.storage.request('inlineDelete', id)
      this.threads.delete(id)
      this.batcher.enqueue({ type: 'deleted', streamId: id, threadId: id, replyId: '',
        seq: thread.version + 1, sessionId: thread.sessionId })
    } finally {
      this.writes.delete(id)
    }
  }

  private get(id: string) {
    const thread = this.threads.get(id)
    if (!thread) throw new Error('找不到此评论。')
    return thread
  }

  private assertIdle(id: string) {
    if (this.runs.has(id) || this.writes.has(id)) throw new Error('此评论正在处理。')
  }

  private async update(thread: InlineAnnotationThread) {
    this.assertIdle(thread.id)
    this.writes.add(thread.id)
    try {
      await this.save(thread)
      return structuredClone(thread)
    } finally {
      this.writes.delete(thread.id)
    }
  }

  private async save(thread: InlineAnnotationThread, finished = false) {
    thread.version++
    await this.storage.request('inlineSave', thread)
    if (finished) this.runs.delete(thread.id)
    this.threads.set(thread.id, thread)
    this.batcher.enqueue({ ...this.eventBase(thread), type: 'state', thread: structuredClone(thread) })
  }

  private eventBase(thread: InlineAnnotationThread) {
    const replyId = thread.messages.at(-1)?.replyId ?? ''
    return { streamId: replyId || thread.id, threadId: thread.id, replyId, seq: thread.version }
  }

  private async start(previous: InlineAnnotationThread, comment?: string) {
    const { id } = previous
    this.assertIdle(id)
    if (previous.status === 'resolved') throw new Error('此评论已解决。')
    if (comment !== undefined && (typeof comment !== 'string' || !comment.trim() || comment.length > 12000)) throw new Error('请输入留言。')
    const controller = new AbortController()
    const thread = structuredClone(previous)
    const createdAt = Date.now()
    if (comment !== undefined) {
      thread.messages.push({ replyId: randomUUID(), role: 'user', status: 'completed', content: comment.trim(), createdAt })
    } else {
      thread.messages.pop()
    }
    const reply: InlineMessage = { replyId: randomUUID(), role: 'assistant', status: 'streaming', content: '', createdAt }
    thread.messages.push(reply)
    this.runs.set(id, controller)
    try {
      await this.save(thread)
    } catch (error) {
      this.runs.delete(id)
      throw error
    }
    const initial = structuredClone(thread)
    void this.generate(thread, reply, controller).catch(error => console.error('Could not persist inline reply', error))
    return initial
  }

  private async generate(thread: InlineAnnotationThread, reply: InlineMessage, controller: AbortController) {
    let status: InlineMessage['status']
    let failureReason: string | undefined
    try {
      await this.explain(structuredClone(thread), controller.signal, text => {
        if (controller.signal.aborted) return
        const offset = reply.content.length
        reply.content += text
        thread.version++
        this.batcher.enqueue({ ...this.eventBase(thread), type: 'text_delta', text, offset })
      })
      status = controller.signal.aborted ? 'cancelled' : 'completed'
    } catch (error) {
      status = controller.signal.aborted ? 'cancelled' : 'failed'
      if (status === 'failed') {
        failureReason = error instanceof Error ? error.message : String(error)
        console.error('Inline reply failed:', error)
      }
    }
    const finished = {
      ...thread,
      messages: [...thread.messages.slice(0, -1), { ...reply, status, ...(failureReason ? { error: failureReason } : {}) }],
    }
    try {
      await this.save(finished, true)
    } catch (error) {
      // Keep the reply usable in the current window if the terminal write fails.
      this.runs.delete(thread.id)
      this.threads.set(thread.id, finished)
      this.batcher.enqueue({ ...this.eventBase(finished), type: 'state', thread: structuredClone(finished) })
      throw error
    }
  }
}
