import { useRef, useState } from 'react'

const labels = { review: '变更', file: '引用', subagent: '子代理', notes: '评论' } as const
type Tab = keyof typeof labels
const choices = Object.keys(labels) as Tab[]

export function useSideTabs() {
  const [state, set] = useState<{ tabs: Tab[]; active?: Tab }>({ tabs: ['review'], active: 'review' })
  const open = (key: Tab) => set(s => ({
    tabs: s.tabs.includes(key) ? s.tabs : [...s.tabs, key], active: key,
  }))
  const close = (key: Tab) => set(s => {
    const tabs = s.tabs.filter(tab => tab !== key)
    return { tabs, active: s.active === key ? tabs[Math.min(s.tabs.indexOf(key), tabs.length - 1)] : s.active }
  })
  return { ...state, open, close }
}

export function SideTabs({ tabs, active, open, close }: ReturnType<typeof useSideTabs>) {
  const add = useRef<HTMLSelectElement>(null)
  const remaining = choices.filter(key => !tabs.includes(key))
  function remove(key: Tab) {
    const index = tabs.indexOf(key)
    const next = active === key ? tabs[index + 1] ?? tabs[index - 1] : active
    close(key)
    requestAnimationFrame(() => next ? document.getElementById('tab-' + next)?.focus() : add.current?.focus())
  }
  return <div className="side-toolbar">
    <div className="tabs" role="tablist" aria-label="侧面工作区">
      {tabs.map((key, i) => <div key={key} className="side-tab" data-active={key === active}>
        <button id={'tab-' + key} role="tab" aria-selected={key === active} aria-controls="side-view"
          tabIndex={active === key ? 0 : -1} onClick={() => open(key)} onKeyDown={e => {
            if (e.key === 'Delete') { e.preventDefault(); remove(key); return }
            const index = { ArrowRight: (i + 1) % tabs.length, ArrowLeft: (i + tabs.length - 1) % tabs.length,
              Home: 0, End: tabs.length - 1 }[e.key]
            if (index === undefined) return
            e.preventDefault()
            open(tabs[index])
            document.getElementById('tab-' + tabs[index])?.focus()
          }}>{labels[key]}</button>
        <button className="tab-close" title={'关闭' + labels[key]} aria-label={'关闭' + labels[key]}
          onClick={() => remove(key)}>×</button>
      </div>)}
    </div>
    <label className="tab-add" title={remaining.length ? '添加页签' : '所有页签都已打开'}>
      <span aria-hidden="true">＋</span>
      <select ref={add} aria-label="添加页签" disabled={!remaining.length} value=""
        onChange={e => open(e.target.value as Tab)}>
        <option disabled value="">添加页签</option>
        {remaining.map(key => <option key={key} value={key}>{labels[key]}</option>)}
      </select>
    </label>
  </div>
}
