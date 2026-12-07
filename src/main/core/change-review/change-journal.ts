import { randomUUID } from 'node:crypto'
import { relative } from 'node:path'
import { createTwoFilesPatch } from 'diff'
import type { ChangeReview, ChangeReviewAction } from '../../../shared/protocol'
import type { ToolExecution } from '../tool-registry/tool-registry'
import { fileContents } from '../tool-registry/workspace-files'

import { WorkspaceRestore, same, type Change, type State } from './restore'
type Step = { id: string; turnId: string; label: string; changes: Change[] }
type StoredState = { bytes: string } | 'directory' | null
export interface StoredChangeReview {
  workspace: string
  turnId: string
  version: number
  steps: { id: string; turnId: string; label: string; changes: { path: string; before: StoredState; after: StoredState }[] }[]
}

const diffLimit = 24_000

export function displayDiff({ path, before, after }: Change): string {
  if (!Buffer.isBuffer(before) && !Buffer.isBuffer(after)) {
    const kind = (state: State) => state === 'directory' ? '目录' : state === undefined ? '不存在' : '文件'
    return kind(before) + ' → ' + kind(after)
  }
  const decode = (value: State) => {
    if (!Buffer.isBuffer(value)) return ''
    if (value.length > 512 * 1024 || value.includes(0)) throw new Error()
    return new TextDecoder('utf-8', { fatal: true }).decode(value)
  }
  let oldText: string, newText: string
  try {
    oldText = decode(before)
    newText = decode(after)
  } catch {
    return '此文件为二进制、非 UTF-8 或过大，无法预览文本 diff。仍可撤销。'
  }
  const patch = createTwoFilesPatch(
    Buffer.isBuffer(before) ? 'a/' + path : '/dev/null',
    Buffer.isBuffer(after) ? 'b/' + path : '/dev/null',
    oldText, newText, undefined, undefined, { context: 3, timeout: 50 },
  )
  if (patch === undefined) return '改动过多，无法在预览时间内生成 diff。仍可撤销。'
  const diff = patch.slice(patch.indexOf('\n--- ') + 1).trimEnd()
  const prefix = before === 'directory' ? '目录 → 文件\n' : after === 'directory' ? '文件 → 目录\n' : ''
  return prefix + (diff.length > diffLimit ? diff.slice(0, diffLimit) + '\n[diff 预览已截断]' : diff)
}

export class ChangeJournal {
  private steps: Step[] = []
  private version = 0
  private readonly latest = new Map<string, { state: State; turnId: string }>()

  constructor(readonly workspace: string, private turnId: string,
    private readonly onChange: (journal: ChangeJournal) => void | Promise<void> = () => {}) {}

  static fromStored(data: StoredChangeReview, onChange: ChangeJournal['onChange']) {
    const journal = new ChangeJournal(data.workspace, data.turnId, onChange)
    const decode = (value: StoredState): State => value === null ? undefined :
      value === 'directory' ? value : Buffer.from(value.bytes, 'base64')
    journal.steps = data.steps.map(step => ({
      ...step, changes: step.changes.map(change => ({ ...change, before: decode(change.before), after: decode(change.after) })),
    }))
    journal.version = data.version
    journal.rebuildLatest()
    return journal
  }

  stored(): StoredChangeReview {
    const encode = (value: State): StoredState => Buffer.isBuffer(value) ? { bytes: value.toString('base64') } : value ?? null
    return {
      workspace: this.workspace, turnId: this.turnId, version: this.version,
      steps: this.steps.map(step => ({
        ...step, changes: step.changes.map(change => ({ ...change, before: encode(change.before), after: encode(change.after) })),
      })),
    }
  }

  private key(path: string) {
    return process.platform === 'win32' ? path.toLowerCase() : path
  }

  async beginTurn(turnId: string) {
    this.turnId = turnId
    this.version++
    if (this.steps.length) await this.onChange(this)
  }

  async track<T>(label: string, context: ToolExecution, action: (context: ToolExecution) => Promise<T>): Promise<T> {
    const turnId = context.reviewTurnId ?? this.turnId
    const changes = new Map<string, Change>()
    const pending = new Map<string, State>()
    const original = context.checkpoint
    const name = (path: string) => relative(this.workspace, path).replaceAll('\\', '/')
    const record = (path: string, before: State, after: State) => {
      const key = this.key(path)
      const prior = changes.get(key)
      changes.set(key, { path, before: prior ? prior.before : before, after })
    }
    try {
      return await action({
        ...context,
        checkpoint: {
          checkWrite: async path => {
            await original?.checkWrite(path)
            const before = await fileContents(path)
            const key = this.key(name(path))
            const local = changes.get(key)
            const prior = this.latest.get(key)
            if ((local && !same(before, local.after)) ||
                (!local && prior?.turnId === turnId && !same(before, prior.state))) {
              throw new Error('文件已被其他操作修改：' + name(path))
            }
            pending.set(path, before)
          },
          recordWrite(path, after) {
            record(name(path), pending.get(path), after)
            original?.recordWrite(path, after)
          },
          recordDirectory(path, exists) {
            record(name(path), exists ? undefined : 'directory', exists ? 'directory' : undefined)
            original?.recordDirectory?.(path, exists)
          },
        },
      })
    } finally {
      await this.push(turnId, label, [...changes.values()])
    }
  }

  async recordCommand(turnId: string | undefined, script: string, changes: Change[]) {
    await this.push(turnId ?? this.turnId, '命令运行期间的工作区改动 · ' + script, changes)
  }

  async push(turnId: string, label: string, changes: Change[]) {
    const effective = changes.filter(change => !same(change.before, change.after))
    if (!effective.length) return
    this.steps.push({ id: randomUUID(), turnId, label, changes: effective })
    for (const change of effective) this.latest.set(this.key(change.path), { state: change.after, turnId })
    this.version++
    await this.onChange(this)
  }

  private net(steps: Step[], verifyHistory = false) {
    const files = new Map<string, Change>()
    for (const step of steps) {
      for (const change of step.changes) {
        const key = this.key(change.path)
        const prior = files.get(key)
        if (verifyHistory && prior && !same(prior.after, change.before)) {
          throw new Error('两次改动之间有其他修改，无法安全回退：' + change.path)
        }
        files.set(key, prior ? { ...change, before: prior.before } : change)
      }
    }
    return [...files.values()].filter(change => !same(change.before, change.after))
  }

  private currentSteps() {
    return this.steps.filter(step => step.turnId === this.turnId)
  }

  source(turnId: string, path: string): string | null {
    if (turnId !== this.turnId) return null
    const change = this.net(this.currentSteps()).find(c => c.path === path)
    const data = change?.after ?? change?.before
    if (!Buffer.isBuffer(data) || data.includes(0) || data.length > 512 * 1024) return null
    try { return new TextDecoder('utf-8', { fatal: true }).decode(data) } catch { return null }
  }

  view(): ChangeReview {
    return {
      turnId: this.turnId, version: this.version,
      files: this.net(this.currentSteps()).filter(change => Buffer.isBuffer(change.before) || Buffer.isBuffer(change.after))
        .map(change => ({
          path: change.path,
          status: !Buffer.isBuffer(change.before) ? 'added' : !Buffer.isBuffer(change.after) ? 'deleted' : 'modified',
          diff: displayDiff(change),
        })),
      steps: this.steps.map(({ id, label, changes }) => ({ id, label, paths: changes.map(change => change.path) })),
    }
  }

  preview(turnId: string, version: number, action: ChangeReviewAction) {
    return this.plan(turnId, version, action).map(c => ({ path: c.path, diff: displayDiff({ path: c.path, before: c.after, after: c.before }) }))
  }

  private plan(turnId: string, version: number, action: ChangeReviewAction) {
    if (turnId !== this.turnId || version !== this.version) throw new Error('改动列表已更新，请确认最新 diff 后重试。')
    if (action.kind === 'file') {
      const net = this.net(this.currentSteps(), true)
      const change = net.find(change => change.path === action.path &&
        (Buffer.isBuffer(change.before) || Buffer.isBuffer(change.after)))
      if (!change) throw new Error('找不到要撤销的文件。')
      const parents = Buffer.isBuffer(change.before) ? net.filter(parent => parent.before === 'directory' &&
        parent.after === undefined && this.key(change.path).startsWith(this.key(parent.path) + '/')) : []
      const changes = [...parents, change]
      return changes
    }
    const index = this.steps.findIndex(step => step.id === action.stepId)
    if (index < 0) throw new Error('找不到要回退的改动。')
    return this.net(this.steps.slice(index), true)
  }

  async revert(turnId: string, version: number, action: ChangeReviewAction) {
    const changes = this.plan(turnId, version, action)
    await new WorkspaceRestore(this.workspace).restore(changes)
    if (action.kind === 'file') {
      await this.push(this.turnId, '撤销文件', changes.map(c => ({ ...c, before: c.after, after: c.before })))
      return
    }
    const index = this.steps.findIndex(step => step.id === action.stepId)
    this.steps = this.steps.slice(0, index)
    this.rebuildLatest()
    this.version++
    await this.onChange(this)
  }

  private rebuildLatest() {
    this.latest.clear()
    for (const step of this.steps) {
      for (const change of step.changes) this.latest.set(this.key(change.path), { state: change.after, turnId: step.turnId })
    }
  }

}
