import { useEffect, useLayoutEffect, useRef, useState, type MouseEvent } from 'react'
import type { InlineAnnotationThread, InlineTarget } from '../shared/protocol'
import { AnnotationMarkdown } from './annotation-markdown'
import { locateAnchor, projectText } from './text-projection'

export function useInlineThreads(sessionId: string, report: (error: unknown) => void) {
  const [threads, setThreads] = useState<Record<string, InlineAnnotationThread>>({})
  const versions = useRef(new Map<string, number>())
  function apply(thread: InlineAnnotationThread) {
    if ((versions.current.get(thread.id) ?? -1) >= thread.version) return
    versions.current.set(thread.id, thread.version)
    setThreads(current => ({ ...current, [thread.id]: thread }))
  }
  useEffect(() => window.harness.onInlineStream(events => {
    for (const event of events) {
      const { threadId, seq } = event
      if (event.type === 'state') {
        apply(event.thread)
        continue
      }
      if ((versions.current.get(threadId) ?? -1) >= seq) continue
      if (event.type === 'deleted') {
        versions.current.set(threadId, seq)
        setThreads(current => {
          const next = { ...current }
          delete next[threadId]
          return next
        })
      } else {
        setThreads(current => {
          const thread = current[threadId]
          const reply = thread?.messages.at(-1)
          if (!reply || reply.replyId !== event.replyId || seq <= thread.version || reply.content.length < event.offset) return current
          return { ...current, [threadId]: { ...thread, version: seq,
            messages: [...thread.messages.slice(0, -1), { ...reply, content: reply.content + event.text.slice(reply.content.length - event.offset) }] } }
        })
      }
    }
  }), [])
  useEffect(() => {
    if (sessionId) void window.harness.inlineList(sessionId).then(items => items.forEach(apply)).catch(report)
  }, [sessionId])
  return { threads: Object.values(threads).filter(thread => thread.sessionId === sessionId), apply }
}

export function AnnotatableMessage({ messageId, sessionId, revision, text, threads, selectedThreadId, open, capture, report }: {
  messageId: string; sessionId: string; revision: number; text: string; threads: InlineAnnotationThread[]
  selectedThreadId?: string; open: (id: string) => void; capture: (target: InlineTarget, point: { x: number; y: number }) => void
  report: (error: unknown) => void
}) {
  const body = useRef<HTMLDivElement>(null)
  const detaching = useRef(new Set<string>())
  const locatedRanges = useRef<Array<{ threadId: string; range: Range }>>([])
  const [hovering, setHovering] = useState(false)

  useLayoutEffect(() => {
    const projection = projectText(body.current!)
    const normalRanges: Range[] = []
    const activeRanges: Range[] = []
    const nextLocated: Array<{ threadId: string; range: Range }> = []
    for (const thread of threads) {
      const last = thread.messages.at(-1)
      if (thread.status !== 'open') continue
      const start = locateAnchor(projection.text, thread.anchor, revision)
      const range = start === undefined ? undefined : projection.rangeAt(start, start + thread.anchor.exact.length)
      if (range) {
        nextLocated.push({ threadId: thread.id, range })
        if (thread.id === selectedThreadId) activeRanges.push(range)
        else normalRanges.push(range)
      } else if (last?.status !== 'streaming' && !detaching.current.has(thread.id)) {
        detaching.current.add(thread.id)
        void window.harness.inlineResolve(thread.id, 'detached').catch(report)
          .finally(() => detaching.current.delete(thread.id))
      }
    }
    locatedRanges.current = nextLocated
    const registry = CSS.highlights
    if (!registry) return
    const normal = registry.get('inline-annotation') ?? new Highlight()
    const active = registry.get('inline-annotation-active') ?? new Highlight()
    registry.set('inline-annotation', normal)
    registry.set('inline-annotation-active', active)
    for (const range of normalRanges) normal.add(range)
    for (const range of activeRanges) active.add(range)
    return () => {
      for (const range of normalRanges) normal.delete(range)
      for (const range of activeRanges) active.delete(range)
    }
  }, [text, revision, threads, selectedThreadId])

  function findHitThread(clientX: number, clientY: number): string | undefined {
    for (let i = locatedRanges.current.length - 1; i >= 0; i--) {
      const { threadId, range } = locatedRanges.current[i]
      for (const rect of range.getClientRects()) {
        if (clientX >= rect.left && clientX <= rect.right && clientY >= rect.top && clientY <= rect.bottom) {
          return threadId
        }
      }
    }
    return undefined
  }

  function handleClick(event: MouseEvent) {
    const selection = window.getSelection()
    if (selection && !selection.isCollapsed) return
    const hit = findHitThread(event.clientX, event.clientY)
    if (hit) open(hit)
  }

  function handleMouseMove(event: MouseEvent) {
    const hit = Boolean(findHitThread(event.clientX, event.clientY))
    if (hit !== hovering) setHovering(hit)
  }

  function contextMenu(event: MouseEvent) {
    const selection = window.getSelection()
    if (!selection?.rangeCount || selection.isCollapsed) return
    const range = selection.getRangeAt(0).cloneRange()
    if (!body.current?.contains(range.startContainer) || !body.current.contains(range.endContainer)) return
    const anchor = projectText(body.current).capture(range, revision)
    if (!anchor) return
    event.preventDefault()
    capture({ sessionId, targetMessageId: messageId, anchor }, { x: event.clientX, y: event.clientY })
  }

  return <>
    <div className="annotation-source" data-hover-annotation={hovering} ref={body}
      onClick={handleClick} onMouseMove={handleMouseMove} onMouseLeave={() => setHovering(false)}
      onContextMenu={contextMenu}><AnnotationMarkdown text={text} /></div>
    {threads.filter(thread => thread.status === 'open').map(thread => <button data-inline-decoration
      className="annotation-marker" key={thread.id} onClick={() => open(thread.id)} title={thread.anchor.exact}>评论</button>)}
  </>
}

export function AnnotationPanel({ sessionId, threads, selected, setSelected, target, onCreated, onRebind, report }: {
  sessionId: string; threads: InlineAnnotationThread[]; selected?: string; setSelected: (id: string) => void
  target?: InlineTarget; onCreated: (thread: InlineAnnotationThread) => void
  onRebind: (id: string | undefined) => void; report: (error: unknown) => void
}) {
  const [comment, setComment] = useState('')
  const [busy, setBusy] = useState(false)
  const thread = threads.find(thread => thread.id === selected)
  const last = thread?.messages.at(-1)
  const streaming = last?.status === 'streaming'
  const creating = target?.sessionId === sessionId
  async function act(action: () => Promise<unknown>) {
    setBusy(true)
    try { await action() } catch (error) { report(error) } finally { setBusy(false) }
  }
  return <section className="annotation-panel">
    <nav aria-label="评论列表">
      {threads.map(item => <button key={item.id} aria-current={selected === item.id}
        onClick={() => { setComment(''); onRebind(undefined); setSelected(item.id) }}>
        {item.status === 'detached' ? '游离 · ' : item.status === 'resolved' ? '已解决 · ' : ''}{item.originalQuote.slice(0, 60)}
      </button>)}
    </nav>
    {!threads.length && !creating && <p>这条会话还没有评论。</p>}
    {(creating || thread) && <>
      <blockquote>{creating ? target.anchor.exact : thread?.originalQuote}</blockquote>
      {!creating && thread?.messages.map(message => <div key={message.replyId} className="annotation-reply">
        <strong>{message.role === 'user' ? '你' : '局部解释'}</strong>
        <div>{message.content}</div>
        {message.content && <MessageFooter timestamp={message.createdAt} text={message.content} />}
        {message.status === 'streaming' && <small role="status">生成中…</small>}
        {message.status === 'failed' && <small>回复失败{message.error ? `：${message.error}` : ''}</small>}
        {message.status === 'cancelled' && <small>已取消</small>}
      </div>)}
      {(creating || thread?.status !== 'resolved') && <form onSubmit={event => {
        event.preventDefault()
        if (!comment.trim() || busy || (!creating && streaming)) return
        void act(async () => {
          const result = creating
            ? await window.harness.inlineCreate(target, comment)
            : await window.harness.inlineReply(thread!.id, comment)
          setComment('')
          onCreated(result)
        })
      }}>
        <textarea value={comment} onChange={event => setComment(event.target.value)} aria-label="评论内容"
          placeholder={creating ? '想了解这段内容的什么？' : '继续追问'} />
        <button type="submit" disabled={busy || !comment.trim() || (!creating && streaming)}>发送留言</button>
      </form>}
      {!creating && thread && <div className="annotation-actions">
        {streaming && <button onClick={() => void act(() => window.harness.inlineCancel(thread.id))}>取消回复</button>}
        {!streaming && thread.status !== 'resolved' && (last?.status === 'cancelled' || last?.status === 'failed') &&
          <button disabled={busy} onClick={() => void act(() => window.harness.inlineRetry(thread.id))}>重试</button>}
        {!streaming && thread.status === 'detached' && <button onClick={() => onRebind(thread.id)}>重新绑定</button>}
        {!streaming && thread.status !== 'resolved' && <button disabled={busy}
          onClick={() => void act(() => window.harness.inlineResolve(thread.id, 'resolved'))}>标记解决</button>}
        <button disabled={busy || streaming} onClick={() => void act(() => window.harness.inlineDelete(thread.id))}>删除</button>
      </div>}
    </>}
  </section>
}
import { MessageFooter } from './message-footer'
