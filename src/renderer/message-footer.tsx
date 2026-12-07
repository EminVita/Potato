import { useEffect, useState } from 'react'

const clock = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })

export function MessageFooter({ timestamp, text }: { timestamp: number; text: string }) {
  const [feedback, setFeedback] = useState('')
  useEffect(() => {
    if (!feedback) return
    const timer = window.setTimeout(() => setFeedback(''), 2200)
    return () => window.clearTimeout(timer)
  }, [feedback])
  const date = new Date(timestamp)
  async function copy() {
    try {
      await window.harness.copyMessage(text)
      setFeedback('已复制')
    } catch {
      setFeedback('复制失败，请重试')
    }
  }
  return <footer className="message-footer">
    <span role="status">{feedback}</span>
    <time dateTime={date.toISOString()} title={date.toLocaleString('zh-CN')}>{clock.format(date)}</time>
    <button type="button" aria-label="复制此条消息" title="复制此条消息" onClick={() => void copy()}>
      <span aria-hidden="true" className="copy-icon" />
    </button>
  </footer>
}
