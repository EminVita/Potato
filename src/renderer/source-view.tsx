import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'

export interface CodeQuote { path: string; start: number; end: number; text: string; origin: string }
export const ReaderPositions = createContext<Map<string, {page:number; top:number; left:number}> | undefined>(undefined)
export const QuoteContext = createContext<(quote: CodeQuote) => void>(() => {})

function syntax(line: string, path: string) {
  if (!/\.(?:[cm]?[jt]sx?|json|py|css|cs|rs|go|java)$/i.test(path)) return line
  return line.split(/(\/\/.*$|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\b(?:const|let|var|import|from|export|async|await|function|return|class|interface|type|if|else|def|fn|true|false|null|\d+)\b)/g)
    .map((part, i) => i % 2 ? <b key={i} className={part.startsWith('//') ? 'tok-comment' : /^["']/.test(part) ? 'tok-string' : 'tok-key'}>{part}</b> : part)
}

export function SourceView({ path, text, origin, start = 0, end = start, added, diff = false }: {
  path: string; text: string; origin: string; start?: number; end?: number; added?: Set<number>; diff?: boolean
}) {
  const positions = useContext(ReaderPositions)
  const positionKey = JSON.stringify([origin,path,start,end])
  const saved = useRef(positions?.get(positionKey))
  const rows = useMemo(() => text.split(/\r?\n/), [text])
  const [page, setPage] = useState(saved.current?.page ?? Math.max(0, Math.floor((start - 1) / 200)))
  const last = Math.floor((rows.length - 1) / 200)
  const shown = Math.min(last, page)
  const [find, setFind] = useState('')
  const [line, setLine] = useState(start)
  const [miss, setMiss] = useState(false)
  const box = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLInputElement>(null)
  const quote = useContext(QuoteContext)
  function capture() {
    const selection = window.getSelection()
    if (!selection?.rangeCount || selection.isCollapsed) return
    const range = selection.getRangeAt(0)
    const row = (n: Node) => (n instanceof Element ? n : n.parentElement)?.closest<HTMLElement>('[data-row]')
    const first = row(range.startContainer), final = row(range.endContainer)
    if (!first || !final || !box.current?.contains(first) || !box.current.contains(final)) return
    const text = selection.toString()
    if (text.trim()) quote({path, origin, start: Number(first.dataset.row), end: Number(final.dataset.row), text})
  }
  useEffect(() => {
    function keys(e: KeyboardEvent) {
      if (!e.ctrlKey && !e.metaKey) return
      if (e.key.toLowerCase() === 'l' && box.current?.contains(window.getSelection()?.anchorNode ?? null)) {
        e.preventDefault(); capture()
      } else if (e.key.toLowerCase() === 'f' && !e.shiftKey && box.current?.contains(document.activeElement)) {
        e.preventDefault(); input.current?.focus()
      }
    }
    window.addEventListener('keydown', keys)
    return () => window.removeEventListener('keydown', keys)
  })
  useLayoutEffect(() => { box.current?.querySelector('[data-row="'+line+'"]')?.scrollIntoView({block:'center'}) }, [line, shown])
  useLayoutEffect(() => {
    if (saved.current && box.current) box.current.scrollTo(saved.current.left,saved.current.top)
  }, [])
  function next() {
    if (!find) return
    for (let i=0;i<rows.length;i++) {
      const n = (line+i)%rows.length
      if (rows[n].toLowerCase().includes(find.toLowerCase())) {
        setMiss(false); setLine(n+1); setPage(Math.floor(n/200)); return
      }
    }
    setMiss(true)
  }
  return <><div className="source-tools"><small>{origin}</small><input ref={input} aria-label="文件内查找" placeholder="文件内查找" value={find}
    onChange={e=>{setFind(e.target.value);setMiss(false)}} onKeyDown={e=>{if(e.key==='Enter') next()}}/>
    <button disabled={!find} onClick={next}>下一处</button>{miss && <small>无匹配</small>}
    <button title="引用所选文本（Ctrl+L）" onMouseDown={e=>e.preventDefault()} onClick={capture}>引用选区</button>
    {last>0 && <><button disabled={!shown} onClick={()=>setPage(shown-1)}>上一页</button><button disabled={shown===last} onClick={()=>setPage(shown+1)}>下一页</button></>}</div>
    <div className="file-reader" ref={box} tabIndex={0} onScroll={e=>positions?.set(positionKey,{page:shown,top:e.currentTarget.scrollTop,left:e.currentTarget.scrollLeft})}><pre>{rows.slice(shown*200,shown*200+200).map((value,i)=>{
      const n=shown*200+i+1
      const active=(start>0 && n>=start && n<=end)|| (find && line===n)
      const color=active?'linked-selection':added?.has(n)||diff&&/^\+(?!\+\+)/.test(value)?'diff-added':diff&&/^-(?!--)/.test(value)?'diff-removed':''
      return <span key={n} data-row={n} data-number={diff?'':n} className={color}>{syntax(value || ' ',path)}</span>
    })}</pre></div></>
}
