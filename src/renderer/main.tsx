import { useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import type { AuthStatus, CommandApproval, InlineTarget, SendMode, WorkspaceInfo } from '../shared/protocol'
import { SubagentPanel, statusLabels } from './subagent-panel'
import { ComposerInput } from './composer-input'
import { commandUsage, parseSlashCommand, slashCommands } from '../shared/composer'
import { AnnotatableMessage, AnnotationPanel, useInlineThreads } from './inline-annotation'
import { useSessions } from './store'
import './style.css'

function App() {
  const sessions = useSessions()
  const [collapsed, setCollapsed] = useState(false)
  const [tab, setTab] = useState<'subagent' | 'notes'>('subagent')
  const [mode, setMode] = useState<SendMode>('direct')
  const [inputs, setInputs] = useState<Record<string, string>>({})
  const [pending, setPending] = useState<Record<string, string>>({})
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
    if (!id || !value.trim() || runningCommands.current.has(id)) return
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
          const result = await api.compactSession(id)
          notice = result.modelId + ' 的输入预算约为 ' + result.maxInputTokens + ' Token。\n' +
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
      setInputs(values => values[id] === input ? { ...values, [id]: '' } : values)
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
    setPending(values => ({ ...values, [id]: text }))
    setInputs(values => ({ ...values, [id]: '' }))
    try {
      sessions.upsert(await window.harness.send(id, text, mode))
    } catch (reason) {
      showError(reason)
      try {
        const latest = (await window.harness.list()).find(session => session.sessionId === id)
        if (latest) sessions.upsert(latest)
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

  return <div className={collapsed ? 'layout collapsed' : 'layout'}>
    <aside className="sessions" aria-label="会话列表">
      <div className="brand"><span aria-hidden="true">H</span> Agent Harness</div>
      <button className="new" disabled={loading} onClick={() => void create()}>＋ 新建会话</button>
      <section className="workspace-settings" aria-label="工作区设置" aria-busy={workspaceBusy}>
        <strong>{workspace ? (workspace.isSandbox ? '沙箱' : '自定义工作区') : '工作区'}</strong>
        {workspace && <div className="workspace-path" title={workspace.path}>{workspace.path}</div>}
        <button disabled={workspaceBusy} onClick={() => void updateWorkspace(window.harness.selectWorkspace)}>切换目录</button>
        <button disabled={workspaceBusy || workspace?.isSandbox} onClick={() => void updateWorkspace(window.harness.resetWorkspace)}>恢复沙箱</button>
      </section>
      <nav>{sessions.sessions.map(session => {
        const firstUser = session.messages.find(message => message.kind === 'user')
        const title = firstUser && firstUser.kind === 'user' ? firstUser.text : '新会话'
        return <button key={session.sessionId} title={title} aria-current={id === session.sessionId}
          onClick={() => { sessions.select(session.sessionId); setError(''); setMenu(undefined); setTarget(undefined); setRebindId(undefined) }}>{title}</button>
      })}</nav>
    </aside>
    <main>
      <header>
        <h1>主对话</h1>
        <div className="header-actions">
          <button aria-expanded={!collapsed}
            onClick={() => setCollapsed(value => !value)}>{collapsed ? '展开侧栏' : '收起侧栏'}</button>
          <div className="auth-controls" aria-label="GPT 账号状态" aria-busy={authPending}>
            {auth?.source === 'oauth' && <span className="auth-badge">GPT 已登录 (Pi OAuth)</span>}
            {auth?.source === 'api_key' && <span className="auth-badge">使用 API Key</span>}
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
        </div>
      </header>
      <section className="history" aria-label="对话记录">
        {!selected?.messages.length && !pending[id] && <div className="empty">
          {loading ? '正在加载会话…' : selected ? '输入消息，开始对话。' : '新建会话，开始对话。'}
        </div>}
        {selected?.messages.map(message => {
          if (message.kind === 'tool_result' && ['apply_patch', 'run_project_command'].includes(message.name)) {
            return <details key={message.id} open={message.name === 'apply_patch'}>
              <summary>{message.name === 'apply_patch' ? '文件修改' : '命令结果'}{message.isError ? '（失败）' : ''}</summary>
              <pre style={{ overflow: 'auto', maxHeight: '24rem' }}>{message.text}</pre>
            </details>
          }
          if (message.kind !== 'user' && message.kind !== 'assistant') return null
          return <article key={message.id} className={message.kind}>
            <strong>{message.kind === 'user' ? '你' : 'Coordinator'}</strong>
            <AnnotatableMessage messageId={message.id} sessionId={id} revision={selected.revision}
              text={message.text} threads={threads.filter(thread => thread.targetMessageId === message.id)}
              selectedThreadId={annotationId} open={openAnnotation} report={showError}
              capture={(target, point) => setMenu({ ...point, target })} />
          </article>
        })}
        {pending[id] && <article className="user"><strong>你</strong><p>{pending[id]}</p></article>}
        {sessions.commands[id] && <details open>
          <summary>命令实时输出</summary>
          <pre style={{ overflow: 'auto', maxHeight: '24rem' }}>{sessions.commands[id].text}</pre>
        </details>}
        {draft && <article><strong>Coordinator</strong><p>{draft}</p></article>}
      </section>
      <div className="composer-area">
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
        <ComposerInput key={id} disabled={!id} value={input} workspace={workspace?.path}
          change={setInput} submit={value => void submit(value)} />
        <div className="actions">
          <select aria-label="发送模式" value={mode} onChange={event => setMode(event.target.value as SendMode)}>
            <option value="direct">直接对话</option><option value="subagent">派发 Subagent</option>
          </select>
          <button className="send" disabled={!id || !input.trim() || (!!pending[id] && !input.startsWith('/'))} type="submit">
            {pending[id] ? '回复中…' : '发送'}
          </button>
        </div>
      </form>
      </div>
    </main>
    {!collapsed && <aside className="details" aria-label="会话详情">
      <div className="tabs" aria-label="详情视图">
        <button aria-pressed={tab === 'subagent'} onClick={() => setTab('subagent')}>Subagent 实时监控</button>
        <button aria-pressed={tab === 'notes'} onClick={() => setTab('notes')}>批注列表</button>
      </div>
      {tab === 'subagent' ? <SubagentPanel /> : <>
        {rebindId && <p>请划选新引用，然后右键重新绑定。 <button onClick={() => setRebindId(undefined)}>取消</button></p>}
        <AnnotationPanel key={id + (target?.anchor.startOffset ?? '') + (target?.targetMessageId ?? '')}
          sessionId={id} threads={threads} selected={annotationId} setSelected={openAnnotation}
          target={target} onCreated={thread => { apply(thread); openAnnotation(thread.id) }}
          onRebind={setRebindId} report={showError} />
      </>}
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
      }}>{rebindId ? '将批注绑定到此处' : '针对此内容留言 / 解释'}</button>}
  </div>
}

createRoot(document.getElementById('root')!).render(<App />)
