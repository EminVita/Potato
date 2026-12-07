import { useEffect, useState } from 'react'
import { SourceView } from './source-view'
import type { ReplyLink } from '../shared/reply-link'

export function LinkReader({ target }: { target: ReplyLink }) {
  const [source, setSource] = useState<string>()
  const [error, setError] = useState('')
  const start = target.kind === 'file' ? target.start ?? 1 : 1
  useEffect(() => {
    let current = true
    if (target.kind === 'file') window.harness.readLinkedFile(target.path).then(text => {
      if (!current) return
      const rows = text.split(/\r?\n/)
      setSource(text)
      if (start > rows.length || (target.end ?? start) > rows.length) {
        setError('引用的行号超出当前文件范围，文件内容可能已变化。')
      }
    }).catch(e => { if (current) setError(String(e.message ?? e)) })
    return () => { current = false }
  }, [target, start])
  if (target.kind === 'web') return <section className="link-reader"><header className="file-controls"><strong>{target.url}</strong>
    <button onClick={() => void window.harness.openWebLink(target.url).catch(e => setError(String(e)))}>浏览器打开</button></header>
    {error && <p role="alert">{error}</p>}<iframe title={target.url} sandbox="" referrerPolicy="no-referrer" src={target.url} /></section>
  return <section className="link-reader"><header className="file-controls"><strong title={target.path}>{target.path}</strong>
    {target.start && <small>L{start}{target.end !== start && '–' + target.end}</small>}
    </header>{error && <p role="alert">{error}</p>}
    {source !== undefined && <SourceView path={target.path} text={source} origin="工作区原文" start={target.start} end={target.end} />}
  </section>
}
