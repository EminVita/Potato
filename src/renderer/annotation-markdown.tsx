import { Fragment, createContext, useContext, useMemo, type ReactNode } from 'react'
import { marked, type Token, type Tokens } from 'marked'

import { parseReplyLink, type ReplyLink } from '../shared/reply-link'

export const ReplyLinkContext = createContext<((target: ReplyLink) => void) | undefined>(undefined)

function ReplyAnchor({ token }: { token: Tokens.Link }) {
  const open = useContext(ReplyLinkContext)
  const target = parseReplyLink(token.href)
  const label = render(token.tokens)
  if (!target || !open) return <>{label}</>
  return <a href={token.href} title={token.title || token.href} className="reply-link"
    onAuxClick={e => e.preventDefault()} onClick={e => {
      e.preventDefault()
      e.stopPropagation()
      if (window.getSelection()?.isCollapsed !== false) open(target)
    }}>{label}</a>
}

function render(tokens: Token[]): ReactNode {
  return tokens.map((token, i) => <Fragment key={i}>{renderToken(token)}</Fragment>)
}

function renderToken(token: Token): ReactNode {
  switch (token.type) {
    case 'space': return null
    case 'paragraph': return <p>{render((token as Tokens.Paragraph).tokens)}</p>
    case 'heading': {
      const heading = token as Tokens.Heading
      const Tag = `h${heading.depth}` as 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6'
      return <Tag>{render(heading.tokens)}</Tag>
    }
    case 'strong': return <strong>{render((token as Tokens.Strong).tokens)}</strong>
    case 'em': return <em>{render((token as Tokens.Em).tokens)}</em>
    case 'del': return <del>{render((token as Tokens.Del).tokens)}</del>
    case 'codespan': return <code>{(token as Tokens.Codespan).text}</code>
    case 'code': return <pre><code>{(token as Tokens.Code).text.split('\n').map((line, i) =>
      <Fragment key={i}>{i !== 0 && '\n'}<span>{line}</span></Fragment>)}</code></pre>
    case 'br': return <br />
    case 'hr': return <hr />
    case 'blockquote': return <blockquote>{render((token as Tokens.Blockquote).tokens)}</blockquote>
    case 'list': {
      const list = token as Tokens.List
      const items = list.items.map((item, i) => <li key={i}>{render(item.tokens)}</li>)
      return list.ordered ? <ol start={Number(list.start)}>{items}</ol> : <ul>{items}</ul>
    }
    case 'table': {
      const table = token as Tokens.Table
      return <table><thead><tr>{table.header.map((cell, i) => <th key={i}>{render(cell.tokens)}</th>)}</tr></thead>
        <tbody>{table.rows.map((row, i) => <tr key={i}>
          {row.map((cell, j) => <td key={j}>{render(cell.tokens)}</td>)}
        </tr>)}</tbody></table>
    }
    case 'link': return <ReplyAnchor token={token as Tokens.Link} />
    case 'image': return (token as Tokens.Image).text
    case 'text': {
      const text = token as Tokens.Text
      return text.tokens ? render(text.tokens) : text.text
    }
    case 'escape': return (token as Tokens.Escape).text
    default: return token.raw
  }
}

export function AnnotationMarkdown({ text }: { text: string }) {
  return useMemo(() => render(marked.lexer(text)), [text])
}
