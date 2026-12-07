import { useEffect, useState } from 'react'
import type { ReplyLink } from '../shared/reply-link'
export type SearchMode = 'files' | 'text'
export function WorkspaceSearch({ mode, open, close }: { mode: SearchMode; open(target: ReplyLink): void; close(): void }) {
  const [query,setQuery]=useState('')
  const [items,setItems]=useState<{path:string;line?:number;text?:string}[]>([])
  const [index,setIndex]=useState(0)
  const [status,setStatus]=useState('')
  useEffect(()=>{
    let current=true
    setItems([]);setIndex(0)
    if(mode==='text'&&!query.trim()){setStatus('输入要搜索的文本');return}
    setStatus('搜索中…')
    const timer=setTimeout(async()=>{
      try{
        const found=mode==='files'?(await window.harness.workspaceFiles(query)).map(path=>({path})):await window.harness.searchWorkspace(query)
        if(current){setItems(found);setStatus(found.length?'':'无匹配结果')}
      }catch(e){if(current)setStatus(String(e))}
    },140)
    return ()=>{current=false;clearTimeout(timer)}
  },[query,mode])
  function select(i:number){const r=items[i];if(r){open({kind:'file',path:r.path,start:r.line,end:r.line});close()}}
  return <div className="search-overlay" onMouseDown={e=>{if(e.target===e.currentTarget)close()}}>
    <section role="dialog" aria-label={mode==='files'?'快速打开':'搜索工作区'} className="workspace-search"
      onKeyDown={e=>{if(e.key==='Escape'){e.preventDefault();close()}else if(e.key==='ArrowDown'||e.key==='ArrowUp'){
        e.preventDefault();const n=Math.max(0,Math.min(items.length-1,index+(e.key==='ArrowDown'?1:-1)));setIndex(n);e.currentTarget.querySelector('[data-index="'+n+'"]')?.scrollIntoView({block:'nearest'})
      }else if(e.key==='Enter' && e.target instanceof HTMLInputElement){e.preventDefault();select(index)}}}>
      <input autoFocus aria-label="搜索词" placeholder={mode==='files'?'按文件名快速打开':'在工作区搜索文本'} value={query} onChange={e=>setQuery(e.target.value)}/>
      {status && <p role="status">{status}</p>}<div>{items.map((r,i)=><button key={r.path+':'+i} data-index={i} aria-current={i===index} onClick={()=>select(i)}>
        <strong>{r.path}{r.line && ':'+r.line}</strong>{r.text && <small>{r.text}</small>}</button>)}</div>
    </section></div>
}
