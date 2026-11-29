import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Worker } from 'node:worker_threads'
import ts from 'typescript'
import { describe, expect, it, vi } from 'vitest'
import { InlineThreadService } from '../src/main/core/inline-thread/inline-thread-service'
import { SessionRuntime } from '../src/main/core/context-manager/session-runtime'
import type { Operation, StorageOperations, WorkerReply } from '../src/main/storage/protocol'
import type { InlineEvent, InlineTarget } from '../src/shared/protocol'
import { locateAnchor, projectText, projectionVersion } from '../src/renderer/text-projection'

const target: InlineTarget = {
  sessionId: 'session', targetMessageId: 'message',
  anchor: { revision: 1, textProjectionVersion: projectionVersion, startOffset: 0, endOffset: 4,
    exact: '词🚀词', prefix: '', suffix: '' },
}
const message = { id: 'message', kind: 'assistant', text: target.anchor.exact, timestamp: 1 } as const

function leaf(text: string) {
  return { nodeType: 3, nodeValue: text } as unknown as Node
}

function element(tag: string, children: Node[], decoration = false) {
  return { nodeType: 1, tagName: tag, childNodes: children,
    matches: (selector: string) => selector.split(', ').includes(tag.toLowerCase()) ||
      (decoration && selector.includes('[data-inline-decoration]')) } as unknown as Node
}

describe('inline annotation projection', () => {
  it('maps UTF-16 selections across nested code spans and table cells, excluding decorations', () => {
    const codeA = leaf('  词🚀')
    const codeB = leaf('尾')
    const cellA = leaf('甲')
    const cellB = leaf('乙')
    const root = element('DIV', [
      element('PRE', [element('CODE', [element('SPAN', [codeA]), element('SPAN', [codeB])])]),
      element('SPAN', [leaf('badge')], true),
      element('TABLE', [element('TR', [element('TD', [cellA]), element('TD', [cellB])])]),
    ])
    const projection = projectText(root)
    expect(projection.text).toBe('  词🚀尾\n甲\t乙\n')
    expect(projection.capture({ startContainer: codeA, startOffset: 2, endContainer: codeB, endOffset: 1 }, 1))
      .toMatchObject({ startOffset: 2, endOffset: 6, exact: '词🚀尾' })
    expect(projection.capture({ startContainer: cellA, startOffset: 0, endContainer: cellB, endOffset: 1 }, 1)?.exact)
      .toBe('甲\t乙')
    const anchor = projection.capture({ startContainer: codeA, startOffset: 2, endContainer: codeB, endOffset: 1 }, 1)!
    const restoredStart = leaf('  词')
    const restoredEnd = leaf('🚀尾')
    const range = { setStart: vi.fn(), setEnd: vi.fn() }
    Object.assign(restoredStart, { ownerDocument: { createRange: () => range } })
    const rerendered = projectText(element('DIV', [element('PRE', [restoredStart, restoredEnd])]))
    const position = locateAnchor(rerendered.text, anchor, 2)!
    expect(rerendered.rangeAt(position, position + anchor.exact.length)).toBe(range)
    expect(range.setStart).toHaveBeenCalledWith(restoredStart, 2)
    expect(range.setEnd).toHaveBeenCalledWith(restoredEnd, 3)
  })

  it('uses stable offsets, falls back to context after a revision, and rejects ambiguous or missing quotes', () => {
    const anchor = { ...target.anchor, startOffset: 5, endOffset: 9, exact: '词🚀词' }
    expect(locateAnchor('词🚀词/词🚀词', anchor, 1)).toBe(5)
    expect(locateAnchor('词🚀词/词🚀词', anchor, 2)).toBeUndefined()
    expect(locateAnchor('词🚀词/词🚀词', { ...anchor, prefix: '/' }, 2)).toBe(5)
    expect(locateAnchor('已删除', anchor, 2)).toBeUndefined()
  })
})

describe('InlineThreadService', () => {
  it('isolates the main history, rejects concurrent replies and retries the cancelled comment', async () => {
    const commit = vi.fn(async () => {})
    const runtime = new SessionRuntime({ sessionId: 'session', revision: 1, messages: [message] }, commit)
    const original = runtime.snapshot()
    const request = vi.fn(async () => null)
    const batches: InlineEvent[] = []
    const explain = vi.fn<ConstructorParameters<typeof InlineThreadService>[1]>()
      .mockImplementationOnce(async (_thread, signal, delta) => {
        delta('片')
        delta('段')
        await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
      })
      .mockImplementationOnce(async (_thread, _signal, delta) => delta('已解释'))
    const service = new InlineThreadService({ request }, explain, events => batches.push(...events))
    const thread = await service.createAndReply(target, '什么意思？')
    await expect(service.reply(thread.id, '并发')).rejects.toThrow('正在处理')
    service.cancel(thread.id)
    await vi.waitFor(() => expect(service.list('session')[0].messages.at(-1)?.status).toBe('cancelled'))
    const retry = await service.retry(thread.id)
    expect(retry.messages).toHaveLength(2)
    expect(retry.messages.at(-1)?.replyId).not.toBe(thread.messages.at(-1)?.replyId)
    await vi.waitFor(() => expect(service.list('session')[0].messages.at(-1)).toMatchObject({
      content: '已解释', status: 'completed',
    }))
    expect(batches.find(event => event.type === 'text_delta')).toMatchObject({
      threadId: thread.id, replyId: thread.messages.at(-1)?.replyId, text: '片段', offset: 0,
    })
    expect(runtime.snapshot()).toEqual(original)
    expect(commit).not.toHaveBeenCalled()
    await service.resolve(thread.id, 'detached')
    expect(service.list('session')[0]).toMatchObject({ status: 'detached', originalQuote: target.anchor.exact })
    await service.rebind(thread.id, target)
    expect(service.list('session')[0].status).toBe('open')
  })

  it('restores threads from a reopened SQLite worker and recovers interrupted replies', async () => {
    const folder = await mkdtemp(join(process.cwd(), 'tests', '.inline-sqlite-'))
    const path = join(folder, 'sqlite-worker.mjs')
    const workers: Worker[] = []
    function connect() {
      const worker = new Worker(path, { workerData: join(folder, 'data.sqlite') })
      workers.push(worker)
      let id = 0
      return {
        worker,
        request<K extends Operation>(operation: K, ...args: StorageOperations[K]['args']) {
          const requestId = ++id
          return new Promise<StorageOperations[K]['result']>((resolve, reject) => {
            const receive = (reply: WorkerReply) => {
              if (reply.id !== requestId) return
              worker.off('message', receive)
              worker.off('error', reject)
              if (reply.ok) resolve(reply.result as StorageOperations[K]['result'])
              else reject(new Error(reply.error))
            }
            worker.on('message', receive)
            worker.once('error', reject)
            worker.postMessage({ id: requestId, operation, args })
          })
        },
      }
    }
    try {
      const source = await readFile(new URL('../src/main/storage/sqlite-worker.ts', import.meta.url), 'utf8')
      await writeFile(path, ts.transpileModule(source, {
        compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext },
      }).outputText)
      const first = connect()
      await first.request('create', 'session')
      await first.request('commit', 'session', 1, [message])
      const service = new InlineThreadService(first, () => new Promise(() => {}), () => {})
      const created = await service.createAndReply(target, '原来的留言')
      await first.worker.terminate()
      const second = connect()
      const restored = new InlineThreadService(second, async () => {}, () => {})
      await restored.restore('session')
      expect(restored.list('other')).toEqual([])
      expect(restored.list('session')[0]).toMatchObject({ id: created.id, anchor: target.anchor, status: 'open',
        messages: [{ content: '原来的留言' }, { status: 'cancelled' }] })
      await restored.delete(created.id)
      expect(await second.request('inlineList', 'session')).toEqual([])
    } finally {
      await Promise.all(workers.map(worker => worker.terminate()))
      await rm(folder, { recursive: true, force: true })
    }
  })
})
