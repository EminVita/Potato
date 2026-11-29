import { useEffect, useRef, useState } from 'react'
import type { SubagentSnapshot } from '../shared/protocol'
import { commandUsage, fileMention, matchesQuery, mentionAt, slashCommands } from '../shared/composer'
import { statusLabels } from './subagent-panel'

interface Option {
  label: string
  detail: string
  group: string
  insert: string
  execute?: boolean
}

export function ComposerInput({ value, disabled, workspace, change, submit }: {
  value: string
  disabled: boolean
  workspace?: string
  change(value: string): void
  submit(value: string): void
}) {
  const textarea = useRef<HTMLTextAreaElement>(null)
  const popup = useRef<HTMLDivElement>(null)
  const nextCaret = useRef<number>(undefined)
  const [caret, setCaret] = useState(0)
  const [focused, setFocused] = useState(false)
  const [dismissed, setDismissed] = useState(false)
  const [composing, setComposing] = useState(false)
  const [selected, setSelected] = useState(0)
  const [tasks, setTasks] = useState<Record<string, SubagentSnapshot>>({})
  const [fileResult, setFileResult] = useState<{ query: string; workspace: string; paths: string[] }>()
  const slash = /^\/([a-z]*)$/i.exec(value)
  const mention = mentionAt(value, caret)
  const open = focused && !disabled && !dismissed && !composing
  const query = open && !slash ? mention?.query : undefined
  const taskOnly = /^\/(?:steer|pause|resume|kill)\s+@[^ \t\r\n]*$/i.test(value)

  useEffect(() => {
    let current = true
    const merge = (task: SubagentSnapshot) => {
      if (!current) return
      setTasks(previous => (previous[task.subagentId]?.stateVersion ?? -1) >= task.stateVersion ? previous
        : { ...previous, [task.subagentId]: task })
    }
    const unsubscribe = window.harness.onSubagentState(merge)
    void window.harness.listSubagents().then(items => items.forEach(merge)).catch(() => {})
    return () => { current = false; unsubscribe() }
  }, [])

  useEffect(() => {
    if (query === undefined || !workspace || taskOnly) return
    let current = true
    const timer = setTimeout(() => {
      void window.harness.workspaceFiles(query).then(paths => {
        if (current) setFileResult({ query, workspace, paths })
      }).catch(() => {
        if (current) setFileResult({ query, workspace, paths: [] })
      })
    }, 120)
    return () => { current = false; clearTimeout(timer) }
  }, [query, workspace, taskOnly])

  useEffect(() => {
    if (nextCaret.current === undefined) return
    textarea.current?.setSelectionRange(nextCaret.current, nextCaret.current)
    nextCaret.current = undefined
  }, [value])

  const options: Option[] = []
  if (open && slash) {
    for (const command of slashCommands) {
      if (matchesQuery(command.name, slash[1])) options.push({
        label: commandUsage(command), detail: command.description, group: '斜杠命令',
        insert: '/' + command.name + ('args' in command ? ' ' : ''), execute: !('args' in command),
      })
    }
    const exact = options.findIndex(option => option.insert.trim().toLowerCase() === value.toLowerCase())
    if (exact > 0) options.unshift(...options.splice(exact, 1))
  } else if (query !== undefined) {
    for (const task of Object.values(tasks).sort((a, b) => a.title.localeCompare(b.title, undefined, { numeric: true }))) {
      if (matchesQuery(task.title, query) || (query && task.goal.toLowerCase().includes(query.toLowerCase()))) {
        options.push({
          label: '@' + task.title, detail: statusLabels[task.status] + ' · ' + task.goal,
          group: '后台任务', insert: '@' + task.title + ' ',
        })
      }
    }
    if (!taskOnly && fileResult && fileResult.query === query && fileResult.workspace === workspace) {
      for (const path of fileResult.paths) options.push({
        label: path, detail: '', group: '工作区文件', insert: fileMention(path) + ' ',
      })
    }
  }

  const active = Math.min(selected, options.length - 1)
  useEffect(() => {
    if (active >= 0) popup.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' })
  }, [active, options.length])

  function select(option: Option, execute: boolean) {
    if (option.execute && execute) {
      setDismissed(true)
      submit(option.insert)
      return
    }
    const start = slash ? 0 : mention!.start
    const end = slash ? value.length : mention!.end
    const suffix = value.slice(end)
    const insert = suffix && /^\s/.test(suffix) ? option.insert.trimEnd() : option.insert
    const next = value.slice(0, start) + insert + suffix
    const position = start + insert.length + (suffix.startsWith(' ') ? 1 : 0)
    if (next === value) textarea.current?.setSelectionRange(position, position)
    else nextCaret.current = position
    setCaret(position)
    setDismissed(true)
    change(next)
  }

  return <div className="composer-input">
    {options.length > 0 && <div className="composer-options" ref={popup} id="composer-options" role="listbox" aria-label="输入补全">
      {options.map((option, index) => <div key={option.group + option.label}>
        {option.group !== options[index - 1]?.group && <div className="composer-group">{option.group}</div>}
        <div id={'composer-option-' + index} role="option" aria-selected={index === active}
          onMouseDown={event => event.preventDefault()} onMouseEnter={() => setSelected(index)}
          onClick={() => select(option, true)}>
          <span>{option.label}</span>{option.detail && <small title={option.detail}>{option.detail}</small>}
        </div>
      </div>)}
    </div>}
    <textarea ref={textarea} aria-label="消息" placeholder="输入消息，/ 查看命令，@ 提及任务或文件"
      aria-autocomplete="list" aria-controls={options.length ? 'composer-options' : undefined}
      aria-activedescendant={active >= 0 ? 'composer-option-' + active : undefined}
      disabled={disabled} value={value}
      onFocus={event => { setFocused(true); setCaret(event.currentTarget.selectionStart) }}
      onBlur={() => setFocused(false)}
      onCompositionStart={() => setComposing(true)}
      onCompositionEnd={() => setComposing(false)}
      onSelect={event => {
        const position = event.currentTarget.selectionStart
        if (position !== caret) {
          setCaret(position)
          setSelected(0)
          setDismissed(false)
        }
      }}
      onChange={event => {
        setCaret(event.currentTarget.selectionStart)
        setDismissed(false)
        setSelected(0)
        change(event.currentTarget.value)
      }}
      onKeyDown={event => {
        if (composing || event.nativeEvent.isComposing || event.keyCode === 229) return
        if (event.key === 'Escape' && open && (slash || mention)) {
          event.preventDefault()
          setDismissed(true)
        } else if (options.length && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
          event.preventDefault()
          const delta = event.key === 'ArrowDown' ? 1 : -1
          setSelected((active + delta + options.length) % options.length)
        } else if (options.length && (event.key === 'Tab' || event.key === 'Enter') && !event.shiftKey) {
          event.preventDefault()
          select(options[active], event.key === 'Enter')
        } else if (event.key === 'Enter' && !event.shiftKey && /^\/[a-z]+(?:\s|$)/i.test(value)) {
          event.preventDefault()
          submit(value)
        }
      }} />
  </div>
}
