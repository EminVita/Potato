import Ajv from 'ajv'
import type { Tool } from '@mariozechner/pi-ai'

export interface WorkspaceWriteLock {
  withWriteLock<T>(workspace: string, signal: AbortSignal, action: () => Promise<T>): Promise<T>
}

export interface ToolExecution {
  workspace: string
  signal: AbortSignal
  reportOutput?(text: string): void
  assertCurrent?(): void
  checkpoint?: {
    checkWrite(path: string): Promise<void>
    recordWrite(path: string, content: Buffer | undefined): void
    recordDirectory?(path: string, exists: boolean): void
  }
}

export interface RegisteredTool extends Tool {
  mutatesWorkspace?: boolean
  requiresApproval?: boolean
  execute(args: unknown, context: ToolExecution): Promise<string>
}

export interface IToolRegistry {
  definitions(): Tool[]
  execute(name: string, args: unknown, context: ToolExecution): Promise<string>
}

export class ToolRegistry implements IToolRegistry {
  private readonly validator = new Ajv()
  private readonly tools = new Map<string, { tool: RegisteredTool; validate: (args: unknown) => boolean }>()

  constructor(
    private readonly lock?: WorkspaceWriteLock,
    private readonly approve?: (tool: RegisteredTool, args: unknown, context: ToolExecution) => Promise<boolean>,
  ) {}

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
    if (tool.requiresApproval && !(await this.approve?.(tool, args, context))) {
      throw new Error('Tool approval required')
    }
    const run = () => {
      context.signal.throwIfAborted()
      context.assertCurrent?.()
      return tool.execute(args, context)
    }
    if (!tool.mutatesWorkspace) return run()
    if (!this.lock) throw new Error('Workspace write lock unavailable')
    return this.lock.withWriteLock(context.workspace, context.signal, run)
  }
}
