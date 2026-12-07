import { SourceView } from './source-view'
import { useEffect, useMemo, useState } from 'react'
import { RevertPreview } from './revert-preview'
import type { ChangeReview, ChangeReviewAction, RevertPreview as Preview } from '../shared/protocol'

const toolLabels: Record<string, string> = {
  apply_patch: '应用补丁', write_file: '写入文件', create_dir: '创建目录', run_shell: '文件操作',
}
const statuses = { added: '新增', modified: '修改', deleted: '删除' } as const

export function ChangeReviewPanel({ sessionId, busy }: { sessionId: string; busy: boolean }) {
  const [review, setReview] = useState<ChangeReview | null>(null)
  const [path, setPath] = useState<string>()
  const [confirmation, setConfirmation] = useState<{
    files: Preview; action: ChangeReviewAction; version: number; turnId: string; message: string
  }>()
  const [error, setError] = useState('')
  const [applying, setApplying] = useState(false)
  const file = review?.files.find(file => file.path === path) ?? review?.files[0]
  const addedLines = useMemo(() => {
    const lines = new Set<number>()
    let next = 0
    for (const row of (file?.diff ?? '').split('\n')) {
      const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(row)
      if (hunk) next = Number(hunk[1])
      else if (next && row.startsWith('+')) lines.add(next++)
      else if (next && row.startsWith(' ')) next++
    }
    return lines
  }, [file?.diff])
  const [mode, setMode] = useState<'source' | 'diff'>('source')
  const [source, setSource] = useState<string | null>()
  const turn = review?.turnId
  const version = review?.version
  const filePath = file?.path
  useEffect(() => {
    let current = true
    setSource(undefined)
    if (filePath && turn && mode === 'source') {
      window.harness.reviewSource(sessionId, turn, filePath).then(text => {
        if (current) setSource(text)
      }).catch(reason => { if (current) { setError(String(reason)); setSource(null) } })
    }
    return () => { current = false }
  }, [sessionId, turn, version, filePath, mode])

  useEffect(() => {
    if (!sessionId) return
    let request = 0
    let current = true
    const load = async () => {
      const sequence = ++request
      try {
        const result = await window.harness.getChangeReview(sessionId)
        if (current && sequence === request) setReview(result)
      } catch (reason) {
        if (current && sequence === request) setError(String(reason))
      }
    }
    const unsubscribe = window.harness.onChangeReview(changed => {
      if (changed === sessionId) void load()
    })
    void load()
    return () => { current = false; unsubscribe() }
  }, [sessionId])


  function confirm(action: ChangeReviewAction, message: string) {
    if (!review) return
    void window.harness.previewChanges(sessionId, review.turnId, review.version, action)
      .then(files => setConfirmation({ action, message, files, turnId: review.turnId, version: review.version }))
      .catch(e => setError(String(e)))
  }

  async function revert() {
    if (!confirmation || applying || busy) return
    setApplying(true)
    setError('')
    try {
      const result = await window.harness.revertChanges(
        sessionId, confirmation.turnId, confirmation.version, confirmation.action,
      )
      setReview(result)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message.replace(/^Error invoking remote method '[^']+': Error: /, '') : String(reason))
    } finally {
      setApplying(false)
      setConfirmation(undefined)
    }
  }

  return <section className="change-review" aria-label="修改审查">
    
    {error && <p role="alert" className="error">{error}</p>}
    {confirmation && <div className="review-confirm" role="group" aria-label="确认回退">
      <p>{confirmation.message}</p>
      <RevertPreview files={confirmation.files} />
      <button type="button" disabled={applying} onClick={() => setConfirmation(undefined)}>取消</button>
      <button type="button" className="send" disabled={busy || applying}
        onClick={() => void revert()}>{applying ? '处理中…' : '确认'}</button>
    </div>}
    {!review?.steps.length ? <p className="placeholder">当前没有可审查的改动。</p> : <>
      {file && <>
        <nav className="file-strip" aria-label="本轮文件">
          {review.files.map(item => <button key={item.path} title={item.path}
            aria-current={file.path === item.path} onClick={() => setPath(item.path)}>
            <small>{statuses[item.status]}</small> {item.path.split('/').at(-1)}</button>)}
        </nav>
        <div className="file-controls"><strong title={file.path}>{file.path}</strong>
          <button aria-pressed={mode === 'source'} onClick={() => setMode('source')}>{file.status === 'deleted' ? '删除前原文' : '原文'}</button>
          <button aria-pressed={mode === 'diff'} onClick={() => setMode('diff')}>差异</button>
          <button disabled={busy || applying} onClick={() => confirm({kind: 'file', path: file.path}, `撤销 ${file.path} 的本轮改动？`)}>撤销</button>
        </div>
        {mode === 'source' && source == null ? <p>{source === null ? '此文件无法预览为文本。' : '正在读取…'}</p> :
          <SourceView key={file.path+mode} path={file.path} text={mode==='diff'?file.diff:source ?? ''} diff={mode==='diff'}
            origin={mode==='diff'?'本轮差异':'本轮文件快照'} added={mode==='source'?addedLines:undefined}/>}
      </>}
      <details className="review-history"><summary>会话改动历史（{review.steps.length}）</summary>
      <ol className="review-list review-steps">
        {review.steps.map((step, index) => <li key={step.id}>
          <div>{index + 1}. {toolLabels[step.label] ?? step.label}
            <small title={step.paths.join('\n')}>{step.paths.join('、')}</small>
          </div>
          <button type="button" disabled={busy || applying} onClick={() => confirm(
            { kind: 'before', stepId: step.id },
            `回退到第 ${index + 1} 次改动之前？这将撤销该次及之后的 ${review.steps.length - index} 次改动。`,
          )}>回退到之前</button>
        </li>)}
      </ol></details>
    </>}

  </section>
}
