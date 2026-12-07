export type ReplyLink = { kind: 'web'; url: string } | { kind: 'file'; path: string; start?: number; end?: number }

export function parseReplyLink(href: string): ReplyLink | undefined {
  if (/^https?:\/\//i.test(href)) {
    try { return { kind: 'web', url: new URL(href).href } } catch { return }
  }
  if (!href || href.startsWith('#') || /^[\\/]{2}/.test(href) ||
      (/^[a-z][\w+.-]*:/i.test(href) && !/^\/?[a-z]:[\\/]/i.test(href))) return
  const range = /(?:#L(\d+)(?:-L?(\d+))?|:(\d+)(?:-(\d+))?)$/i.exec(href)
  let path: string
  try { path = decodeURIComponent(range ? href.slice(0, range.index) : href) } catch { return }
  path = path.replace(/^\/(?=[a-z]:[\\/])/i, '').replace(/^\.\//, '')
  if (!path || /[\x00-\x1f]/.test(path)) return
  if (!range) return { kind: 'file', path }
  const start = Number(range[1] ?? range[3])
  const end = Number(range[2] ?? range[4] ?? start)
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start) return
  return { kind: 'file', path, start, end }
}
