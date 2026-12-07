import { useEffect, useState } from 'react'
import { RevertPreview } from './revert-preview'
import type { RevertPreview as Preview, SubagentSnapshot, SubagentStatus } from '../shared/protocol'

export const statusLabels: Record<SubagentStatus, string> = {
  queued: '排队中', running: '运行中', pausing: '正在暂停', paused: '已暂停',
  completed: '已完成', failed: '失败', cancelled: '已终止',
}
const checkpointLabels: Record<SubagentSnapshot['checkpoint'], string> = {
  pending: '正在创建', ready: '可用', rolling_back: '正在回滚', rolled_back: '已回滚', failed: '操作失败',
}
const commandLabels = { queued: '排队中', applied: '已生效', rejected: '未受理' }

export function SubagentPanel() {
  const [tasks, setTasks] = useState<Record<string, SubagentSnapshot>>({})
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    const unsubscribe = window.harness.onSubagentState(merge)
    void window.harness.listSubagents().then(tasks => tasks.forEach(merge))
      .catch(error => setError(String(error))).finally(() => setLoading(false))
    return unsubscribe
  }, [])

  function merge(task: SubagentSnapshot) {
    setTasks(previous => (previous[task.subagentId]?.stateVersion ?? -1) >= task.stateVersion ? previous
      : { ...previous, [task.subagentId]: task })
  }

  return <section className="subagent-panel" aria-label="Subagent 实时监控" aria-busy={loading}>
    {error && <p role="alert" className="error">{error}</p>}
    {!Object.keys(tasks).length && <p className="placeholder">{loading ? '正在加载任务…' : '暂无 Subagent 任务。'}</p>}
    {Object.values(tasks).sort((left, right) => right.title.localeCompare(left.title, undefined, { numeric: true }))
      .map(task => <TaskCard key={task.subagentId} task={task} merge={merge} />)}
  </section>
}

function TaskCard({ task, merge }: { task: SubagentSnapshot; merge(task: SubagentSnapshot): void }) {
  const [preview, setPreview] = useState<{ version: number; files: Preview }>()
  const [editing, setEditing] = useState(false)
  const [instruction, setInstruction] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const id = task.subagentId
  const api = window.harness
  const terminal = ['completed', 'failed', 'cancelled'].includes(task.status)

  async function act(action: () => Promise<void>) {
    setBusy(true)
    setError('')
    try { await action() } catch (error) {
      setError(String(error).replace(/^Error: Error invoking remote method '[^']+': Error: /, ''))
    } finally { setBusy(false) }
  }

  function control(action: (id: string) => Promise<SubagentSnapshot>) {
    void act(async () => merge(await action(id)))
  }

  return <article className="subagent-card">
    <div className="task-heading"><strong>@{task.title}</strong><span data-status={task.status}>{statusLabels[task.status]}</span></div>
    <p>{task.goal}</p>
    {task.modelId && <p className="task-info">模型：{task.modelId}</p>}
    <p className="task-info">当前工具：{task.currentTool ?? '无'}<br />快照：{checkpointLabels[task.checkpoint]}</p>
    {!!task.modifiedFiles.length && <details><summary>已修改 {task.modifiedFiles.length} 个文件</summary>
      <ul>{task.modifiedFiles.map(path => <li key={path}>{path}</li>)}</ul>
    </details>}
    <details open className="task-log"><summary>实时日志</summary>
      <ol aria-label={task.title + ' 日志'}>
        {task.streamingText && <li>{task.streamingText}</li>}
        {[...task.logs].reverse().map(log => <li key={log.seq}>{log.text}</li>)}
      </ol>
    </details>
    {task.commandOutputs?.map(item => <details open key={item.callId}><summary>命令输出 · {item.callId}</summary>
      <pre className="task-output">{item.text}</pre></details>)}
    {preview && <section aria-label="确认回滚快照"><RevertPreview files={preview.files} />
      <button disabled={busy} onClick={() => setPreview(undefined)}>取消</button>
      <button disabled={busy} onClick={() => void act(async () => {
        setPreview(undefined)
        merge(await api.rollbackSubagent(id, preview.version))
      })}>确认回退</button></section>}
    {!!task.commands.length && <details open><summary>纠偏记录</summary>
      <ul>{task.commands.map(command => <li key={command.commandId}>{commandLabels[command.status]} · {command.instruction}</li>)}</ul>
    </details>}
    {error && <p role="alert" className="error">{error}</p>}
    <div className="task-controls">
      {!terminal && <button disabled={busy} onClick={() => setEditing(value => !value)}>纠偏</button>}
      {(task.status === 'queued' || task.status === 'running') &&
        <button disabled={busy} onClick={() => control(api.pauseSubagent)}>暂停</button>}
      {(task.status === 'paused' || task.status === 'pausing') &&
        <button disabled={busy} onClick={() => control(api.resumeSubagent)}>恢复</button>}
      {!terminal && <button disabled={busy} onClick={() => control(api.killSubagent)}>终止</button>}
      {(terminal || task.status === 'paused') && (task.checkpoint === 'ready' ||
        (task.checkpoint === 'failed' && task.modifiedFiles.length > 0)) &&
        <button disabled={busy} onClick={() => void act(async () => setPreview(await api.previewCheckpoint(id)))}>回滚快照</button>}
    </div>
    {editing && !terminal && <form className="task-steering" onSubmit={event => {
      event.preventDefault()
      if (!instruction.trim() || busy) return
      void act(async () => {
        await api.steerSubagent(id, instruction.trim())
        setInstruction('')
        setEditing(false)
        merge(await api.inspectSubagent(id))
      })
    }}>
      <textarea aria-label={task.title + ' 纠偏指令'} placeholder="输入纠偏指令" value={instruction}
        onChange={event => setInstruction(event.target.value)} />
      <button disabled={busy || !instruction.trim()} type="submit">提交纠偏</button>
    </form>}
  </article>
}
