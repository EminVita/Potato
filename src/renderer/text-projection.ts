import type { InlineAnchor } from '../shared/protocol'

export const projectionVersion = 'dom-v1'

// DOM offsets and projection offsets both count UTF-16 code units.
export function projectText(root: Node) {
  let text = ''
  const boundaries = new Map<Node, number[]>()
  const spans: { node: Node; start: number; end: number }[] = []
  function visit(node: Node) {
    if (node.nodeType === 3) {
      const value = node.nodeValue ?? ''
      const start = text.length
      text += value
      spans.push({ node, start, end: text.length })
      return
    }
    const element = node.nodeType === 1 ? node as Element : undefined
    if (element?.matches('[data-inline-decoration], [hidden], button, script, style')) return
    if (element?.tagName === 'BR') text += '\n'
    const offsets = [text.length]
    Array.from(node.childNodes).forEach((child, i, children) => {
      visit(child)
      const tag = (child as Element).tagName
      if (i < children.length - 1 && /^(TD|TH)$/.test(tag)) text += '\t'
      offsets.push(text.length)
    })
    boundaries.set(node, offsets)
    if (node !== root && element?.matches('p, pre, tr, li, blockquote, h1, h2, h3, h4, h5, h6') &&
        !text.endsWith('\n')) text += '\n'
  }
  visit(root)
  function offset(node: Node, index: number) {
    const span = spans.find(span => span.node === node)
    return span ? span.start + index : boundaries.get(node)?.[index]
  }
  function capture(range: Pick<Range, 'startContainer' | 'startOffset' | 'endContainer' | 'endOffset'>, revision: number): InlineAnchor | undefined {
    const start = offset(range.startContainer, range.startOffset)
    const end = offset(range.endContainer, range.endOffset)
    if (start === undefined || end === undefined || end <= start) return
    // Element-boundary selections may include synthetic separators at either edge.
    const first = spans.find(span => span.end > start && span.start < end && span.end > span.start)
    const last = [...spans].reverse().find(span => span.end > start && span.start < end && span.end > span.start)
    if (!first || !last) return
    const startOffset = Math.max(start, first.start)
    const endOffset = Math.min(end, last.end)
    const exact = text.slice(startOffset, endOffset)
    if (!exact.trim()) return
    return { revision, textProjectionVersion: projectionVersion, startOffset, endOffset, exact,
      prefix: text.slice(Math.max(0, startOffset - 120), startOffset),
      suffix: text.slice(endOffset, endOffset + 120) }
  }
  function rangeAt(start: number, end: number) {
    const first = spans.find(span => span.start <= start && start < span.end)
    const last = spans.find(span => span.start < end && end <= span.end)
    if (!first || !last) return
    const range = first.node.ownerDocument!.createRange()
    range.setStart(first.node, start - first.start)
    range.setEnd(last.node, end - last.start)
    return range
  }
  return { text, capture, rangeAt }
}

export function locateAnchor(text: string, anchor: InlineAnchor, revision: number) {
  const { exact, prefix, suffix, startOffset, endOffset } = anchor
  if (!exact) return
  const contextMatches = (start: number) =>
    text.slice(0, start).endsWith(prefix) && text.startsWith(suffix, start + exact.length)
  if (anchor.revision === revision && anchor.textProjectionVersion === projectionVersion &&
      text.slice(startOffset, endOffset) === exact && contextMatches(startOffset)) return startOffset
  const matches: number[] = []
  for (let start = text.indexOf(exact); start >= 0; start = text.indexOf(exact, start + 1)) matches.push(start)
  if (matches.length === 1) return matches[0]
  const contextual = matches.filter(contextMatches)
  if (contextual.length === 1) return contextual[0]
}
