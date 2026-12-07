import { useMemo, useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import type { AuthStatus, CommandApproval, InlineTarget, SendMode, WorkspaceInfo } from '../shared/protocol'
import { SubagentPanel, statusLabels } from './subagent-panel'
import { ComposerInput } from './composer-input'
import { MessageFooter } from './message-footer'
import { ChangeReviewPanel } from './change-review-panel'
import { commandUsage, parseSlashCommand, slashCommands } from '../shared/composer'
import { AnnotatableMessage, AnnotationPanel, useInlineThreads } from './inline-annotation'
import { useSessions } from './store'
import { TurnUsage, useTurnUsage, WorkerModelPicker } from './usage'
import { SideTabs, useSideTabs } from './side-tabs'
import './style.css'
import './workbench.css'

import { ReplyLinkContext, AnnotationMarkdown } from './annotation-markdown'
import { LinkReader } from './link-reader'
import type { ReplyLink } from '../shared/reply-link'

import { ReaderPositions, QuoteContext, type CodeQuote } from './source-view'
import { WorkspaceSearch, type SearchMode } from './workspace-search'

function App() {
  const [search, setSearch] = useState<SearchMode>()
  const [navigation, setNavigation] = useState<{scope: string; entries: ReplyLink[]; index: number}>({scope:'',entries:[],index:-1})
  const [quotes, setQuotes] = useState<Record<string, CodeQuote[]>>({})
  const [preview, setPreview] = useState<CodeQuote>()
  const sessions = useSessions()
  const [collapsed, setCollapsed] = useState(false)
  const side = useSideTabs()
  const { active: tab, open: setTab } = side
  const [navOpen, setNavOpen] = useState(false)
  useEffect(() => {
    if (!navOpen) return
    const close = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setNavOpen(false)
        document.querySelector<HTMLButtonElement>('.nav-toggle')?.focus()
      }
    }
    window.addEventListener('keydown', close)
    return () => window.removeEventListener('keydown', close)
  }, [navOpen])
  const [sideWidth, setSideWidth] = useState<number>()
  const [mode, setMode] = useState<SendMode>('direct')
  const [inputs, setInputs] = useState<Record<string, string>>({})
  const [pending, setPending] = useState<Record<string, { text: string; timestamp: number }>>({})
  const [error, setError] = useState('')
  const [notices, setNotices] = useState<Record<string, string>>({})
  const runningCommands = useRef(new Set<string>())
  const [workspace, setWorkspace] = useState<WorkspaceInfo>()
  const [workspaceBusy, setWorkspaceBusy] = useState(true)
  const [loading, setLoading] = useState(true)
  const [auth, setAuth] = useState<AuthStatus>()
  const [authPending, setAuthPending] = useState(true)
  const [approvals, setApprovals] = useState<CommandApproval[]>([])
  const [respondingTo, setRespondingTo] = useState<string>()
  const approval = approvals[0]
  const selected = sessions.sessions.find(session => session.sessionId === sessions.selected)
  const id = selected?.sessionId ?? ''
  const scope = JSON.stringify([id,workspace?.path])
  const positions = useMemo(() => new Map<string,{page:number;top:number;left:number}>(),[scope])
  const entries = navigation.scope === scope ? navigation.entries : []
  const linked = entries[navigation.index]
  const drafts = quotes[scope] ?? []
  function openTarget(target: ReplyLink) {
    setNavigation(prev => {
      const list = prev.scope === scope ? prev.entries.slice(0,prev.index+1) : []
      list.push(target)
      return {scope, entries:list, index:list.length-1}
    })
    setCollapsed(false)
    setTab('file')
  }
  function captureQuote(q: CodeQuote) {
    if (!id) return
    setQuotes(v=>({...v,[scope]:[...(v[scope]??[]),q]}))
    document.querySelector<HTMLTextAreaElement>('.composer-input textarea')?.focus()
  }
  useEffect(()=>{
    function handle(e:KeyboardEvent){
      if (!(e.ctrlKey||e.metaKey)) return
      if (e.key.toLowerCase()==='p' && !e.shiftKey || e.key.toLowerCase()==='f' && e.shiftKey) {
        e.preventDefault();setSearch(e.shiftKey?'text':'files')
      }
    }
    window.addEventListener('keydown',handle)
    return ()=>window.removeEventListener('keydown',handle)
  },[])
  useEffect(()=>{
    function quoteLog(e:KeyboardEvent) {
      if (!(e.ctrlKey||e.metaKey)||e.key.toLowerCase()!=='l') return
      const sel=window.getSelection()
      if(!sel?.rangeCount||sel.isCollapsed)return
      const range=sel.getRangeAt(0)
      const pre=range.startContainer.parentElement?.closest<HTMLElement>('pre[data-log]')
      if(!pre||!pre.contains(range.endContainer))return
      const prefix=range.cloneRange()
      prefix.selectNodeContents(pre)
      prefix.setEnd(range.startContainer,range.startOffset)
      const start=prefix.toString().split('\n').length
      const text=sel.toString()
      e.preventDefault()
      captureQuote({path:pre.dataset.log!,origin:'命令输出',start,end:start+text.split('\n').length-1,text})
    }
    window.addEventListener('keydown',quoteLog)
    return ()=>window.removeEventListener('keydown',quoteLog)
  })
  const [busyContexts, setBusyContexts] = useState<Record<string, boolean>>({})
  const [meter, setMeter] = useState<{ id: string; percent: number }>()
  const compressing = !!busyContexts[id]
  useEffect(() => window.harness.onContextBusy((sessionId, busy) => {
    setBusyContexts(values => ({ ...values, [sessionId]: busy }))
  }), [])
  useEffect(() => {
    let current = true
    if (id && auth?.selectedModelId) void window.harness.contextMeter(id).then(value => {
      if (current) setMeter({ id, percent: Math.round(value.retainedTokens * 100 / value.maxInputTokens) })
    }).catch(() => { if (current) setMeter(undefined) })
    return () => { current = false }
  }, [id, selected?.revision, auth?.selectedModelId, compressing])
  const percent = meter?.id === id ? meter.percent : undefined
  const usage = useTurnUsage(id, showError)
  const [quotaOpen, setQuotaOpen] = useState(false)
  const lastUsage = Array.from(usage.values()).flat().filter(row => row.source === auth?.source && row.observedAt)
    .reduce<import('../shared/protocol').ModelUsage | undefined>((latest, row) =>
      !latest || latest.observedAt! < row.observedAt! ? row : latest, undefined)
  // Anchor a round to its final visible reply, or to the question if it failed before replying.
  const usageAnchor = new Map<string, string>()
  let turnId = ''
  let anchor = ''
  for (const message of selected?.messages ?? []) {
    if (message.kind === 'user') { turnId = message.id; anchor = '' }
    if (turnId && (message.kind === 'user' || message.kind === 'assistant')) {
      usageAnchor.delete(anchor)
      anchor = message.id
      usageAnchor.set(anchor, turnId)
    }
  }
  const input = inputs[id] ?? ''
  const draft = sessions.drafts[id]
  const { threads, apply } = useInlineThreads(id, showError)
  const [annotationId, setAnnotationId] = useState<string>()
  const [target, setTarget] = useState<InlineTarget>()
  const [rebindId, setRebindId] = useState<string>()
  const [menu, setMenu] = useState<{ x: number; y: number; target: InlineTarget }>()

  useEffect(() => {
    if (!menu) return
    const close = () => setMenu(undefined)
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') close() }
    window.addEventListener('click', close)
    window.addEventListener('keydown', escape)
    return () => {
      window.removeEventListener('click', close)
      window.removeEventListener('keydown', escape)
    }
  }, [menu])

  function openAnnotation(threadId: string) {
    setTarget(undefined)
    setAnnotationId(threadId)
    setRebindId(undefined)
    setTab('notes')
    setCollapsed(false)
  }

  useEffect(() => {
    void updateWorkspace(window.harness.getWorkspace)
    const store = useSessions.getState()
    const unsubscribe = window.harness.onStream(store.apply)
    let current = true
    let receivedUpdate = false
    const unsubscribeApprovals = window.harness.onCommandApprovals(requests => {
      receivedUpdate = true
      setApprovals(requests)
    })
    void window.harness.listCommandApprovals().then(requests => {
      if (current && !receivedUpdate) setApprovals(requests)
    }).catch(reason => { if (current) showError(reason) })
    void window.harness.list().then(store.replace).catch(showError).finally(() => setLoading(false))
    void window.harness.authStatus().then(setAuth).catch(showError).finally(() => setAuthPending(false))
    return () => {
      current = false
      unsubscribe()
      unsubscribeApprovals()
    }
  }, [])

  async function respondToApproval(requestId: string, allowed: boolean) {
    setRespondingTo(requestId)
    try {
      await window.harness.respondToCommandApproval(requestId, allowed)
    } catch (reason) {
      showError(reason)
    } finally {
      setRespondingTo(undefined)
    }
  }

  function showError(reason: unknown) {
    const message = reason instanceof Error ? reason.message : String(reason)
    setError(message.replace(/^Error invoking remote method '[^']+': Error: /, ''))
  }

  async function updateWorkspace(action: () => Promise<WorkspaceInfo>) {
    setWorkspaceBusy(true)
    setError('')
    try {
      setWorkspace(await action())
      return true
    } catch (reason) {
      showError(reason)
      return false
    } finally {
      setWorkspaceBusy(false)
    }
  }

  async function updateAuth(action: () => Promise<AuthStatus>) {
    setAuthPending(true)
    setError('')
    try {
      setAuth(await action())
    } catch (reason) {
      showError(reason)
    } finally {
      setAuthPending(false)
    }
  }

  async function create() {
    try {
      setError('')
      const session = await window.harness.create()
      sessions.upsert(session)
      sessions.select(session.sessionId)
      return true
    } catch (reason) {
      showError(reason)
      return false
    }
  }

  function setInput(value: string) {
    setInputs(values => ({ ...values, [id]: value }))
  }

  async function submit(value: string) {
    if (compressing || !id || !value.trim() || runningCommands.current.has(id)) return
    const command = parseSlashCommand(value)
    if (!command) {
      if (/^\/[a-z]+(?:\s|$)/i.test(value)) setError('找不到此命令。输入 /help 查看用法。')
      else {
        setNotices(values => ({ ...values, [id]: '' }))
        await send(value, mode)
      }
      return
    }
    if (!command.valid) {
      setError('用法：' + command.usage)
      return
    }
    if (command.name === 'subagent' || command.name === 'direct') {
      await send(command.argument, command.name)
      return
    }

    const api = window.harness
    runningCommands.current.add(id)
    setError('')
    setNotices(values => ({ ...values, [id]: '' }))
    try {
      let notice = ''
      switch (command.name) {
        case 'help':
          notice = slashCommands.map(item => commandUsage(item) + ' · ' + item.description).join('\n')
          break
        case 'status': {
          const tasks = await api.listSubagents()
          notice = tasks.map(task => '@' + task.title + ' · ' + statusLabels[task.status] + ' · ' + task.goal).join('\n')
            || '暂无后台任务。'
          break
        }
        case 'compact': {
          if (pending[id]) throw new Error('请等待当前回复完成。')
          const result = await api.compactSession(id)
          setMeter({ id, percent: Math.round(result.retainedTokens * 100 / result.maxInputTokens) })
          notice = result.originalTokens === result.retainedTokens ? '当前没有可压缩且能节省空间的完整历史段。' : result.modelId + ' 的输入预算约为 ' + result.maxInputTokens + ' Token。\n' +
            '裁剪前约 ' + result.originalTokens + ' Token，保留约 ' + result.retainedTokens + ' Token。' +
            '保留 ' + result.retainedMessages + ' / ' + result.originalMessages + ' 条消息。'
          break
        }
        case 'workspace':
          if (workspaceBusy || !await updateWorkspace(api.selectWorkspace)) return
          break
        case 'new':
          if (!await create()) return
          break
        default: {
          const tasks = await api.listSubagents()
          const task = tasks.find(item => item.title.toLowerCase() === command.task?.toLowerCase())
          if (!task) throw new Error('找不到任务 @' + command.task + '。')
          if (command.name === 'steer') {
            const result = await api.steerSubagent(task.subagentId, command.instruction!)
            const status = { queued: '纠偏指令已排队', applied: '纠偏指令已生效', rejected: '纠偏指令未受理' }
            notice = '@' + task.title + ' · ' + status[result.status]
          } else {
            const action = { pause: api.pauseSubagent, resume: api.resumeSubagent, kill: api.killSubagent }[command.name]
            const result = await action(task.subagentId)
            notice = '@' + result.title + ' · ' + statusLabels[result.status]
          }
        }
      }
      setInputs(values => value === input && values[id] === input ? { ...values, [id]: '' } : values)
      setNotices(values => ({ ...values, [id]: notice }))
    } catch (reason) {
      showError(reason)
    } finally {
      runningCommands.current.delete(id)
    }
  }

  async function send(text: string, mode: SendMode) {
    if (!id || !text.trim() || pending[id]) return
    setNotices(values => ({ ...values, [id]: '' }))
    setError('')
    if (mode === 'subagent') {
      setCollapsed(false)
      setTab('subagent')
    }
    const outbound = drafts.length ? text + '\n\n引用选区：\n' + drafts.map(q=>JSON.stringify(q)).join('\n') : text
    setQuotes(v=>({...v,[scope]:[]}))
    setPreview(undefined)
    const timestamp = Date.now()
    setPending(values => ({ ...values, [id]: { text, timestamp } }))
    setInputs(values => ({ ...values, [id]: '' }))
    try {
      sessions.upsert(await window.harness.send(id, outbound, mode))
    } catch (reason) {
      showError(reason)
      try {
        const latest = (await window.harness.list()).find(session => session.sessionId === id)
        if (latest) {
          sessions.upsert(latest)
          if (latest.revision === selected?.revision) {
            setInputs(values => ({ ...values, [id]: values[id] || text }))
            setQuotes(v=>({...v,[scope]:[...drafts,...(v[scope]??[])]}))
          }
        }
      } catch { /* Keep the original send error visible. */ }
    } finally {
      sessions.clear(id)
      setPending(values => {
        const next = { ...values }
        delete next[id]
        return next
      })
    }
  }

  const firstMessage = selected?.messages.find(message => message.kind === 'user')
  const title = firstMessage?.kind === 'user' ? firstMessage.text : '新对话'
  return <ReaderPositions.Provider value={positions}><QuoteContext.Provider value={captureQuote}><div className={collapsed ? 'layout collapsed' : 'layout'}
    style={sideWidth === undefined ? undefined : { '--side-width': sideWidth + 'px' } as React.CSSProperties}>
    <button hidden={!navOpen} className="nav-shade" aria-label="关闭会话导航" onClick={() => setNavOpen(false)} />
    <aside inert={!navOpen} data-open={navOpen} aria-hidden={!navOpen} className="sessions" aria-label="会话列表">
      <div className="brand"><span aria-hidden="true">H</span> Agent Harness</div>
      <button className="new" disabled={loading} onClick={() => { setNavOpen(false); void create() }}>＋ 新建会话</button>
      <section className="workspace-settings" aria-label="工作区设置" aria-busy={workspaceBusy}>
        <strong>{workspace ? (workspace.isSandbox ? '沙箱' : '自定义工作区') : '工作区'}</strong>
        {workspace && <div className="workspace-path" title={workspace.path}>{workspace.path}</div>}
        <button disabled={workspaceBusy} onClick={() => void updateWorkspace(window.harness.selectWorkspace)}>切换目录</button>
        <button disabled={workspaceBusy || workspace?.isSandbox} onClick={() => void updateWorkspace(window.harness.resetWorkspace)}>恢复沙箱</button>
      </section>
          <div className="auth-controls" aria-label="GPT 账号状态" aria-busy={authPending}>
            {auth?.source === 'oauth' && <span className="auth-badge">GPT 已登录 (Pi OAuth)</span>}
            {auth?.source === 'api_key' && <span className="auth-badge">使用 API Key</span>}
            {auth && auth.source !== 'none' && <button aria-expanded={quotaOpen} onClick={() => setQuotaOpen(!quotaOpen)}>额度</button>}
            {auth?.models.length ? <select aria-label="GPT 模型" value={auth.selectedModelId ?? ''}
              disabled={authPending}
              onChange={event => {
                const modelId = event.target.value
                void updateAuth(() => window.harness.authSelectModel(modelId))
              }}>
              {auth.models.map(model => <option key={model.id} value={model.id}>{model.name}</option>)}
            </select> : null}
            {auth?.source !== 'oauth' && <button disabled={authPending}
              onClick={() => void updateAuth(() => window.harness.authLogin())}>
              {authPending ? (auth ? '等待浏览器授权…' : '正在处理…') : '登录 GPT 账号'}
            </button>}
          </div>
        {quotaOpen && auth && auth.source !== 'none' && <section className="quota-card" aria-label="账号额度">
          <strong>{auth.source === 'oauth' ? 'ChatGPT 订阅额度' : 'OpenAI API 限额'}</strong>
          {lastUsage?.limits?.length ? <p>本会话请求时的额度（{new Date(lastUsage.observedAt!).toLocaleString()}）<br />
            {lastUsage.limits.join('；')}</p> : <p>{auth.source === 'oauth' ? '当前登录未返回订阅额度窗口。' : '本会话暂无服务端返回的速率限额。'}</p>}
          {auth.source === 'api_key' && <p>普通 API Key 无法查询预付余额。</p>}
          <button onClick={() => void window.harness.manageUsage().catch(showError)}>查看官方用量</button>
        </section>}
      <nav>{sessions.sessions.map(session => {
        const firstUser = session.messages.find(message => message.kind === 'user')
        const title = firstUser && firstUser.kind === 'user' ? firstUser.text : '新会话'
        return <button key={session.sessionId} title={title} aria-current={id === session.sessionId}
          onClick={() => { setNavOpen(false); sessions.select(session.sessionId); setError(''); setMenu(undefined); setTarget(undefined); setRebindId(undefined) }}>{title}</button>
      })}</nav>
    </aside>
    {search && <WorkspaceSearch key={scope+search} mode={search} close={()=>setSearch(undefined)} open={openTarget}/>}
    <main>
      <header>
        <button className="nav-toggle" aria-expanded={navOpen} onClick={() => setNavOpen(!navOpen)}>会话</button>
        <div className="chat-heading"><h1 title={title}>{title}</h1>
          {workspace && <small title={workspace.path}>{workspace.path.split(/[\\/]/).filter(Boolean).at(-1)}</small>}</div>
        <div className="header-actions">
          <button title="快速打开 (Ctrl+P)" onClick={()=>setSearch('files')}>打开文件</button>
          <button title="搜索工作区 (Ctrl+Shift+F)" onClick={()=>setSearch('text')}>搜索</button>
          <button aria-expanded={!collapsed}
            onClick={() => setCollapsed(value => !value)}>{collapsed ? '展开侧栏' : '收起侧栏'}</button>
        </div>
      </header>
      <ReplyLinkContext.Provider value={openTarget}>
      <section className="history" aria-label="对话记录">
        {!selected?.messages.length && !pending[id] && <div className="empty">
          {loading ? '正在加载会话…' : selected ? '输入消息，开始对话。' : '新建会话，开始对话。'}
        </div>}
        {selected?.messages.map(message => {
          if (message.kind === 'tool_result' && ['apply_patch', 'run_project_command'].includes(message.name)) {
            return <details key={message.id} >
              <summary>{message.name === 'apply_patch' ? '文件修改' : '命令结果'}{message.isError ? '（失败）' : ''}</summary>
              <pre data-log={message.name+" · "+message.id} style={{ overflow: 'auto', maxHeight: '24rem' }}>{message.text}</pre>
              <MessageFooter timestamp={message.timestamp} text={message.text} />
            </details>
          }
          if (message.kind !== 'user' && message.kind !== 'assistant') return null
          return <article key={message.id} className={message.kind}>
            <strong>{message.kind === 'user' ? '你' : 'Harness'}</strong>
            <AnnotatableMessage messageId={message.id} sessionId={id} revision={selected.revision}
              text={message.text} threads={threads.filter(thread => thread.targetMessageId === message.id)}
              selectedThreadId={annotationId} open={openAnnotation} report={showError}
              capture={(target, point) => setMenu({ ...point, target })} />
            {usageAnchor.has(message.id) && <TurnUsage rows={usage.get(usageAnchor.get(message.id)!)} />}
            <MessageFooter timestamp={message.timestamp} text={message.text} />
          </article>
        })}
        {pending[id] && <article className="user"><strong>你</strong><p>{pending[id].text}</p>
          <MessageFooter timestamp={pending[id].timestamp} text={pending[id].text} />
        </article>}
        {sessions.commands[id] && <details open>
          <summary>命令实时输出</summary>
          <pre data-log="命令实时输出" style={{ overflow: 'auto', maxHeight: '24rem' }}>{sessions.commands[id].text}</pre>
        </details>}
        {draft && <article><strong>Harness</strong><AnnotationMarkdown text={draft} /></article>}
      </section>
      </ReplyLinkContext.Provider>
      <div className="composer-area">
      <WorkerModelPicker sessionId={id} report={showError} />
      {approval && <section className="command-approval" role="dialog"
        aria-labelledby="command-approval-title" aria-describedby="command-approval-description">
        <strong id="command-approval-title">允许执行 npm run {approval.script}？</strong>
        <div id="command-approval-description" className="command-approval-details">
          <span>工作目录：{approval.workspace}</span>
          <pre>{approval.command}</pre>
          <span>脚本以桌面应用账户的权限运行，可以写入文件和访问网络。</span>
        </div>
        <div className="command-approval-actions">
          {approvals.length > 1 && <span>另有 {approvals.length - 1} 项待审批</span>}
          <button type="button" disabled={respondingTo === approval.id}
            onClick={() => void respondToApproval(approval.id, false)}>拒绝</button>
          <button type="button" className="send" disabled={respondingTo === approval.id}
            onClick={() => void respondToApproval(approval.id, true)}>仅此次允许</button>
        </div>
      </section>}
      <form onSubmit={event => { event.preventDefault(); void submit(input) }}>
        {error && <p role="alert" className="error">{error}</p>}
        {notices[id] && <div className="composer-notice" role="status">
          <div className="composer-notice-body">{notices[id]}</div>
          <button type="button" className="composer-notice-close" aria-label="关闭提示"
            onClick={() => setNotices(values => ({ ...values, [id]: '' }))}>×</button>
        </div>}
        {drafts.length > 0 && <div className="quote-tray">{drafts.map((q,i)=><span key={i}>
          <button type="button" title={q.origin} onClick={()=>setPreview(preview===q?undefined:q)}>{q.path} · L{q.start}–{q.end}</button>
          <button type="button" aria-label="移除引用" onClick={()=>setQuotes(v=>({...v,[scope]:drafts.filter((_,n)=>n!==i)}))}>×</button></span>)}
          {preview && drafts.includes(preview) && <pre>{preview.text}</pre>}</div>}
        <ComposerInput key={id} disabled={!id || compressing} value={input} workspace={workspace?.path}
          change={setInput} submit={value => void submit(value)} />
        <div className="actions">
          <button type="button" className="context-ring" disabled={!id || compressing || !!pending[id] || percent === undefined}
            style={{ backgroundImage: 'conic-gradient(#39857c ' + Math.min(100, percent ?? 0) + '%, #b6c6c6 0)' }}
            title={'对话历史占用（估算）' + (percent ?? '—') + '% · 点击压缩'} aria-label="压缩对话历史"
            onClick={() => void submit('/compact')}><span>{compressing ? '…' : (percent ?? '—') + '%'}</span></button>
          <select aria-label="发送模式" value={mode} onChange={event => setMode(event.target.value as SendMode)}>
            <option value="direct">直接对话</option><option value="subagent">派发 Subagent</option>
          </select>
          <button className="send" disabled={compressing || !id || !input.trim() || (!!pending[id] && !input.startsWith('/'))} type="submit">
            {pending[id] ? '回复中…' : '发送'}
          </button>
        </div>
      </form>
      </div>
    </main>
    {!collapsed && <aside className="details" aria-label="会话详情">
      <div role="separator" tabIndex={0} aria-label="调整详情栏宽度" aria-orientation="vertical"
        aria-valuemin={258} aria-valuemax={Math.max(258, Math.floor(innerWidth * .62))}
        aria-valuenow={Math.round(Math.min(innerWidth * .62, Math.max(258, sideWidth ?? innerWidth * .5)))}
        className="pane-divider" onPointerDown={e => {
          e.currentTarget.setPointerCapture(e.pointerId)
          e.preventDefault()
        }} onPointerMove={e => {
          if (e.currentTarget.hasPointerCapture(e.pointerId)) setSideWidth(Math.min(innerWidth * .62, Math.max(258, innerWidth - e.clientX)))
        }} onKeyDown={e => {
          if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
          e.preventDefault()
          setSideWidth(Math.min(innerWidth * .62, Math.max(258, (e.currentTarget.parentElement!.clientWidth) + (e.key === 'ArrowLeft' ? 20 : -20))))
        }} />
      <SideTabs {...side} />
      {tab ? <div id="side-view" role="tabpanel" aria-labelledby={'tab-' + tab} className="side-view">
      {tab === 'file' ? linked ? <>
        <nav className="file-strip" aria-label="已打开文件">
          <button disabled={navigation.index===0} onClick={()=>setNavigation(v=>({...v,index:v.index-1}))}>后退</button>
          <button disabled={navigation.index>=entries.length-1} onClick={()=>setNavigation(v=>({...v,index:v.index+1}))}>前进</button>
          {Array.from(new Set(entries.map(e=>e.kind==='file'?e.path:e.url))).map(path=><button key={path} title={path}
            aria-current={path===(linked.kind==='file'?linked.path:linked.url)} onClick={()=>openTarget([...entries].reverse().find(e=>(e.kind==='file'?e.path:e.url)===path)!)}>
            {path.split('/').at(-1)||path}</button>)}
        </nav><LinkReader key={navigation.index+JSON.stringify(linked)} target={linked}/></> : <p>打开文件或点击消息中的链接。</p>
        : tab === 'review' ? <ChangeReviewPanel key={id + workspace?.path} sessionId={id}
        busy={Object.values(pending).some(Boolean) || Boolean(approval)} /> : tab === 'subagent' ? <SubagentPanel /> : <>
        {rebindId && <p>请划选新引用，然后右键重新绑定。 <button onClick={() => setRebindId(undefined)}>取消</button></p>}
        <AnnotationPanel key={id + (target?.anchor.startOffset ?? '') + (target?.targetMessageId ?? '')}
          sessionId={id} threads={threads} selected={annotationId} setSelected={openAnnotation}
          target={target} onCreated={thread => { apply(thread); openAnnotation(thread.id) }}
          onRebind={setRebindId} report={showError} />
      </>}
      </div> : <p className="side-empty">点 ＋ 打开变更、子代理或评论。</p>}
    </aside>}
    {menu && <button className="annotation-menu" style={{ left: Math.max(0, Math.min(menu.x, innerWidth - 200)),
      top: Math.max(0, Math.min(menu.y, innerHeight - 44)) }}
      onClick={() => {
        setMenu(undefined)
        if (rebindId) {
          void window.harness.inlineRebind(rebindId, menu.target).then(thread => {
            apply(thread)
            openAnnotation(thread.id)
          }).catch(showError)
          return
        }
        setAnnotationId(undefined)
        setTarget(menu.target)
        setTab('notes')
        setCollapsed(false)
      }}>{rebindId ? '将评论绑定到此处' : '评论此处'}</button>}
  </div></QuoteContext.Provider></ReaderPositions.Provider>
}

createRoot(document.getElementById('root')!).render(<App />)
