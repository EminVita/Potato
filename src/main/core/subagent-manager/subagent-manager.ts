import { randomUUID } from 'node:crypto'
import type { AgentEvent, Message, SteeringCommand, SteeringSource, SubagentSnapshot, SubagentStatus } from '../../../shared/protocol'
import type { AgentRun } from '../agent-loop/agent-loop'
import { SessionRuntime } from '../context-manager/session-runtime'
import type { WorkspaceWriteLock } from '../tool-registry/tool-registry'
import { Checkpoint } from './checkpoint'

type WorkerHooks = NonNullable<AgentRun['worker']>
export type RunWorker = (request: Omit<AgentRun, 'modelSpec'> & { workspace: string; modelId?: string }) => Promise<void>

interface Task {
  readonly workspace: string
  snapshot: SubagentSnapshot
  readonly controller: AbortController
  readonly runtime: SessionRuntime
  readonly journal?: AgentRun['journal']
  readonly reviewTurnId?: string
  checkpoint?: Checkpoint
  wake?: () => void
  seq: number
}

export function isTerminal(status: SubagentStatus): boolean {
  return status === 'completed' || status === 'failed' || status === 'cancelled'
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export class SubagentManager {
  private readonly tasks = new Map<string, Task>()

  constructor(
    private readonly workspace: string | (() => string),
    private readonly lock: WorkspaceWriteLock,
    private readonly runWorker: RunWorker,
    private readonly publish: (state: SubagentSnapshot) => void = () => {},
  ) {}

  spawn(goal: string, journal?: AgentRun['journal'], reviewTurnId?: string, modelId?: string): SubagentSnapshot {
    if (typeof goal !== 'string' || !goal.trim()) throw new Error('请输入任务目标。')
    const subagentId = randomUUID()
    const title = 'Task-' + (this.tasks.size + 1)
    const runtime = new SessionRuntime({ sessionId: subagentId, revision: 0, messages: [] }, async () => {})
    const task: Task = {
      workspace: typeof this.workspace === 'function' ? this.workspace() : this.workspace,
      controller: new AbortController(), runtime, journal, reviewTurnId, seq: 0,
      snapshot: Object.freeze({
        subagentId, title, modelId, goal: goal.trim(), generation: 1, stateVersion: 0,
        status: 'queued', currentTool: null, streamingText: '', checkpoint: 'pending',
        logs: Object.freeze([]), modifiedFiles: Object.freeze([]), commands: Object.freeze([]),
      }),
    }
    this.tasks.set(subagentId, task)
    const snapshot = this.update(task, {}, '已加入队列')
    setImmediate(() => { void this.run(task) })
    return snapshot
  }

  list(): SubagentSnapshot[] {
    return [...this.tasks.values()].map(task => task.snapshot)
  }

  inspect(id: string): SubagentSnapshot {
    return this.task(id).snapshot
  }

  steer(id: string, instruction: string, source: SteeringSource): SteeringCommand {
    const task = this.task(id)
    if (typeof instruction !== 'string' || !instruction.trim()) throw new Error('请输入纠偏指令。')
    const command: SteeringCommand = Object.freeze({
      commandId: randomUUID(), runId: task.snapshot.subagentId, seq: ++task.seq, source,
      instruction: instruction.trim(), status: isTerminal(task.snapshot.status) ? 'rejected' : 'queued',
    })
    this.update(task, { commands: Object.freeze([...task.snapshot.commands, command]) },
      command.status === 'queued' ? '纠偏已排队' : '任务已结束，纠偏未受理')
    return command
  }

  pause(id: string): SubagentSnapshot {
    const task = this.task(id)
    if (task.snapshot.status === 'queued') return this.update(task, { status: 'paused' }, '已暂停')
    if (task.snapshot.status === 'running') return this.update(task, { status: 'pausing' }, '正在暂停，等待当前轮结算')
    return task.snapshot
  }

  resume(id: string): SubagentSnapshot {
    const task = this.task(id)
    if (task.snapshot.checkpoint === 'rolling_back') throw new Error('正在回滚快照。')
    if (task.snapshot.status === 'paused' || task.snapshot.status === 'pausing') {
      this.update(task, { status: task.checkpoint ? 'running' : 'queued' }, '已恢复')
      task.wake?.()
    }
    return task.snapshot
  }

  kill(id: string): SubagentSnapshot {
    const task = this.task(id)
    if (!isTerminal(task.snapshot.status)) {
      this.finish(task, 'cancelled', '已终止')
      task.controller.abort()
      task.wake?.()
    }
    return task.snapshot
  }

  previewCheckpoint(id: string) {
    const task = this.task(id)
    if (!task.checkpoint) throw new Error('快照尚未就绪。')
    return { version: task.checkpoint.revision, files: task.checkpoint.preview() }
  }

  async rollbackCheckpoint(id: string, version?: number): Promise<SubagentSnapshot> {
    const task = this.task(id)
    if (!isTerminal(task.snapshot.status) && task.snapshot.status !== 'paused') {
      throw new Error('请先暂停或终止任务，再回滚快照。')
    }
    if (!task.checkpoint || task.snapshot.checkpoint === 'rolling_back') throw new Error('快照当前不可回滚。')
    if (task.snapshot.checkpoint === 'rolled_back') return task.snapshot
    const checkpoint = task.checkpoint
    this.update(task, { checkpoint: 'rolling_back', generation: task.snapshot.generation + 1 }, '正在回滚快照')
    try {
      const signal = new AbortController().signal
      await this.lock.withWriteLock(task.workspace, signal, async () => {
        if (version !== undefined && version !== checkpoint.revision) throw new Error('快照已更新，请重新查看差异。')
        if (checkpoint.needsReview && version === undefined) throw new Error('命令期间的改动可能包含手动编辑，请在任务面板查看差异并确认回退。')
        const changes = await checkpoint.restore()
        if (task.journal && task.reviewTurnId) await task.journal.push(task.reviewTurnId, '回滚子任务', changes)
      })
      if (task.snapshot.status === 'paused') this.kill(id)
      checkpoint.discardUnmodified()
      return this.update(task, { checkpoint: 'rolled_back' }, '快照已回滚')
    } catch (error) {
      this.update(task, { checkpoint: 'failed' }, '回滚失败：' + errorMessage(error))
      throw error
    }
  }

  private task(id: string): Task {
    if (typeof id !== 'string') throw new Error('任务编号无效。')
    const reference = id.trim().replace(/^@/, '')
    const task = this.tasks.get(reference) ??
      [...this.tasks.values()].find(item => item.snapshot.title.toLowerCase() === reference.toLowerCase())
    if (!task) throw new Error('找不到 Subagent：' + id)
    return task
  }

  private update(task: Task, patch: Partial<SubagentSnapshot>, log?: string): SubagentSnapshot {
    const current = task.snapshot
    const logs = log ? Object.freeze([...current.logs.slice(-79), Object.freeze({ seq: ++task.seq, text: log })]) : current.logs
    task.snapshot = Object.freeze({
      ...current, ...patch, logs, stateVersion: current.stateVersion + 1,
      modifiedFiles: Object.freeze(task.checkpoint?.modifiedFiles() ?? []),
    })
    this.publish(task.snapshot)
    return task.snapshot
  }

  private finish(task: Task, status: 'completed' | 'failed' | 'cancelled', text: string): void {
    const commands = task.snapshot.commands.map(command => command.status === 'queued'
      ? Object.freeze({ ...command, status: 'rejected' as const }) : command)
    this.update(task, { status, currentTool: null, commands: Object.freeze(commands),
      generation: task.snapshot.generation + 1,
      checkpoint: task.snapshot.checkpoint === 'pending' ? 'failed' : task.snapshot.checkpoint }, text)
  }

  private async waitWhilePaused(task: Task): Promise<void> {
    if (task.snapshot.status === 'pausing') this.update(task, { status: 'paused' }, '已暂停')
    while (task.snapshot.status === 'paused') {
      await new Promise<void>(resolve => { task.wake = resolve })
      task.wake = undefined
    }
    task.controller.signal.throwIfAborted()
  }

  private async beforeModel(task: Task): Promise<boolean> {
    await this.waitWhilePaused(task)
    const queued = task.snapshot.commands.filter(command => command.status === 'queued')
    if (!queued.length) return false
    await task.runtime.append(queued.map(command => ({
      kind: 'user', id: command.commandId, text: command.instruction, timestamp: Date.now(),
    } satisfies Message)))
    task.controller.signal.throwIfAborted()
    const ids = new Set(queued.map(command => command.commandId))
    const commands = task.snapshot.commands.map(command => ids.has(command.commandId)
      ? Object.freeze({ ...command, status: 'applied' as const }) : command)
    this.update(task, { commands: Object.freeze(commands), generation: task.snapshot.generation + 1 },
      '纠偏已生效：' + queued.map(command => command.instruction).join('；'))
    return true
  }

  private event(task: Task, event: AgentEvent): void {
    if (isTerminal(task.snapshot.status)) return
    switch (event.type) {
      case 'turn_start': this.update(task, {}, '开始新一轮'); break
      case 'tool_start': this.update(task, { currentTool: event.name }, '执行 ' + event.name); break
      case 'tool_end': this.update(task, { currentTool: null }, event.message ?? ('结束 ' + event.name)); break
      case 'command_output': {
        const outputs = [...(task.snapshot.commandOutputs ?? [])]
        const index = outputs.findIndex(item => item.callId === event.callId)
        const item = { callId: event.callId, text: ((outputs[index]?.text ?? '') + event.text).slice(-24000) }
        if (index < 0) outputs.push(item)
        else outputs[index] = item
        this.update(task, { commandOutputs: outputs.slice(-8) })
        break
      }
      case 'text_delta':
        this.update(task, { streamingText: (task.snapshot.streamingText + event.text).slice(-4000) })
        break
      case 'turn_end':
        this.update(task, { streamingText: '' }, task.snapshot.streamingText || '本轮已结算')
        break
      case 'error': this.update(task, {}, event.message); break
    }
  }

  private async run(task: Task): Promise<void> {
    const { signal } = task.controller
    const id = task.snapshot.subagentId
    try {
      task.checkpoint = await this.lock.withWriteLock(task.workspace, signal,
        () => Checkpoint.capture(task.workspace, signal, () => this.update(task, {})))
      signal.throwIfAborted()
      this.update(task, { checkpoint: 'ready', status: task.snapshot.status === 'queued' ? 'running' : 'paused' },
        '工作区快照已就绪')
      await this.waitWhilePaused(task)
      await task.runtime.append([{ kind: 'user', id, text: task.snapshot.goal, timestamp: Date.now() }])
      const worker: WorkerHooks = {
        beforeModel: () => this.beforeModel(task),
        waitWhilePaused: () => this.waitWhilePaused(task),
        needsBoundary: () => task.snapshot.status === 'pausing' || task.snapshot.status === 'paused' ||
          task.snapshot.commands.some(command => command.status === 'queued'),
        pinnedMessageIds: () => task.snapshot.commands.filter(command => command.status === 'applied').map(command => command.commandId),
        toolContext: () => {
          const generation = task.snapshot.generation
          return {
            checkpoint: task.checkpoint,
            assertCurrent: () => {
              if (task.snapshot.generation !== generation || signal.aborted) throw new Error('任务计划已过期。')
            },
          }
        },
      }
      await this.runWorker({ runtime: task.runtime, streamId: id, pinnedMessageIds: [id], signal,
        workspace: task.workspace, modelId: task.snapshot.modelId, agentLabel: task.snapshot.title, worker, journal: task.journal, reviewTurnId: task.reviewTurnId,
        emit: event => this.event(task, event) })
      if (!signal.aborted) {
        await this.waitWhilePaused(task)
        this.finish(task, 'completed', '任务已完成')
      }
    } catch (error) {
      if (!signal.aborted) this.finish(task, 'failed', '任务失败：' + errorMessage(error))
    } finally {
      task.checkpoint?.discardUnmodified()
    }
  }
}
