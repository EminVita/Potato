import Ajv from 'ajv'
import type { Change } from '../change-review/restore'
import type { Tool } from '@mariozechner/pi-ai'
import type { ChangeJournal } from '../change-review/change-journal'

export interface WorkspaceWriteLock {
  withWriteLock<T>(workspace: string, signal: AbortSignal, action: () => Promise<T>): Promise<T>
}

export interface ToolExecution {
  sessionId?: string
  workspace: string
  signal: AbortSignal
  chooseWorkerModel?(goal: string): Promise<string | null>
  reportOutput?(text: string): void
  assertCurrent?(): void
  journal?: ChangeJournal
  reviewTurnId?: string
  checkpoint?: {
    recordCommand?(changes: Change[]): void
    checkWrite(path: string): Promise<void>
    recordWrite(path: string, content: Buffer | undefined): void
    recordDirectory?(path: string, exists: boolean): void
  }
}

export interface RegisteredTool extends Tool {
  mutatesWorkspace?: boolean | ((args: unknown) => boolean)
  execute(args: unknown, context: ToolExecution): Promise<string>
}

export interface IToolRegistry {
  definitions(): Tool[]
  execute(name: string, args: unknown, context: ToolExecution): Promise<string>
}

export class ToolRegistry implements IToolRegistry {
  private readonly validator = new Ajv()
  private readonly tools = new Map<string, { tool: RegisteredTool; validate: (args: unknown) => boolean }>()

  constructor(private readonly lock?: WorkspaceWriteLock) {}

  register(tool: RegisteredTool): void {
    if (this.tools.has(tool.name)) throw new Error('Duplicate tool: ' + tool.name)
    this.tools.set(tool.name, { tool, validate: this.validator.compile(tool.parameters) })
  }

  definitions(): Tool[] {
    return [...this.tools.values()].map(({ tool: { name, description, parameters } }) => ({
      name, description, parameters,
    }))
  }

  async execute(name: string, args: unknown, context: ToolExecution): Promise<string> {
    context.signal.throwIfAborted()
    const entry = this.tools.get(name)
    if (!entry) throw new Error('Unknown tool: ' + name)
    const { tool, validate } = entry
    if (!validate(args)) throw new Error('Invalid tool arguments')
    const mutates = typeof tool.mutatesWorkspace === 'function' ? tool.mutatesWorkspace(args) : tool.mutatesWorkspace
    const run = () => {
      context.signal.throwIfAborted()
      context.assertCurrent?.()
      if (mutates && context.journal) {
        return context.journal.track(name, context, tracked => tool.execute(args, tracked))
      }
      return tool.execute(args, context)
    }
    if (!mutates) return run()
    if (!this.lock) throw new Error('Workspace write lock unavailable')
    return this.lock.withWriteLock(context.workspace, context.signal, run)
  }
}
