import { useEffect, useState } from 'react'
import type { ModelPrompt, ModelUsage } from '../shared/protocol'

export function useTurnUsage(sessionId: string, report: (error: unknown) => void) {
  const [rows, setRows] = useState<ModelUsage[]>([])
  useEffect(() => {
    let active = true
    const seen = new Map<string, ModelUsage>()
    const merge = (records: ModelUsage[]) => {
      if (!active) return
      for (const row of records) seen.set(row.id, row)
      setRows([...seen.values()])
    }
    setRows([])
    const stop = window.harness.onUsage((id, row) => { if (sessionId === id) merge([row]) })
    if (sessionId) void window.harness.usageList(sessionId).then(rows => merge(rows.filter(row => !seen.has(row.id)))).catch(e => { if (active) report(e) })
    return () => { active = false; stop() }
  }, [sessionId])
  const grouped = new Map<string, ModelUsage[]>()
  for (const row of rows) {
    const group = grouped.get(row.turnId) ?? []
    group.push(row)
    grouped.set(row.turnId, group)
  }
  return grouped
}

export function TurnUsage({ rows = [] }: { rows?: ModelUsage[] }) {
  if (!rows.length) return <small>用量未记录</small>
  const reported = rows.filter(row => row.tokens)
  const total = reported.reduce((sum, row) => sum + row.tokens!.total, 0)
  return <details className="turn-usage"><summary>
    {reported.length ? '本轮已记录 ' + total.toLocaleString() + ' tokens' : '用量未返回'}
    {reported.length < rows.length && ' · 统计不完整'}
    {rows.some(row => row.unsaved) && ' · 本轮用量未完整保存'}
  </summary><ul>{rows.map(row => <li key={row.id}>{row.agent} · {row.model} · {row.tokens
    ? '输入 ' + row.tokens.input + ' / 输出 ' + row.tokens.output + ' / 合计 ' + row.tokens.total
    : '服务端未返回用量'}
    {!!row.limits?.length && <div>请求时的额度 · {row.observedAt && new Date(row.observedAt).toLocaleString()} · {row.limits.join('；')}</div>}
    </li>)}</ul></details>
}

export function WorkerModelPicker({ sessionId, report }: { sessionId: string; report(error: unknown): void }) {
  const [items, setItems] = useState<ModelPrompt[]>([])
  useEffect(() => {
    let current = true
    const stop = window.harness.onModelPrompts(prompts => { current = false; setItems(prompts) })
    void window.harness.modelPrompts().then(prompts => { if (current) setItems(prompts) }).catch(report)
    return () => { current = false; stop() }
  }, [])
  const prompt = items.find(item => item.sessionId === sessionId)
  return prompt && <PromptForm key={prompt.id} prompt={prompt} report={report} />
}

function PromptForm({ prompt, report }: { prompt: ModelPrompt; report(error: unknown): void }) {
  const [model, setModel] = useState(prompt.defaultModel)
  const [busy, setBusy] = useState(false)
  async function choose(value: string | null) {
    setBusy(true)
    try { await window.harness.chooseWorkerModel(prompt.id, value) }
    catch (error) { report(error); setBusy(false) }
  }
  return <section role="dialog" aria-label="启动子代理" className="command-approval">
    <strong>启动子代理</strong><p>{prompt.goal}</p>
    <label>子代理模型 <select value={model} disabled={busy} onChange={e => setModel(e.target.value)}>
      {prompt.models.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
    </select></label>
    <div className="command-approval-actions"><button disabled={busy} onClick={() => void choose(null)}>取消</button>
      <button disabled={busy} className="send" onClick={() => void choose(model)}>启动</button></div>
  </section>
}
