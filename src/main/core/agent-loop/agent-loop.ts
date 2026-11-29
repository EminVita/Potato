import type { ToolExecution } from '../tool-registry/tool-registry'
import type { AgentEvent, Message } from '../../../shared/protocol'
import { SessionRuntime } from '../context-manager/session-runtime'
import { SlidingWindowStrategy, validateView } from '../context-manager/sliding-window'
import type { CompactionInput, IContextCompactionStrategy, ModelBudgetSpec } from '../context-manager/types'

export interface AgentRun {
  runtime: SessionRuntime
  streamId: string
  pinnedMessageIds: readonly string[]
  modelSpec: ModelBudgetSpec
  signal: AbortSignal
  emit(event: AgentEvent): void
  turnContext?: { messageId: string; attachments: readonly { path: string; text: string }[] }
  worker?: {
    beforeModel(): Promise<boolean>
    needsBoundary(): boolean
    waitWhilePaused(): Promise<void>
    pinnedMessageIds(): readonly string[]
    toolContext(): Pick<ToolExecution, 'assertCurrent' | 'checkpoint'>
  }
}
export interface PiHooks {
  transformContext(extraPins?: readonly string[]): Promise<readonly Message[]>
  commit(messages: readonly Message[]): Promise<void>
}
export interface IAgentLoop {
  run(request: AgentRun): Promise<void>
}
export type PiDriver = (request: AgentRun, hooks: PiHooks) => Promise<void>

export class AgentLoop implements IAgentLoop {
  constructor(
    private readonly drive: PiDriver,
    private readonly strategy: IContextCompactionStrategy = new SlidingWindowStrategy(),
    private readonly timeoutMs = 250,
  ) {}

  async run(request: AgentRun): Promise<void> {
    try {
      await this.drive(request, {
        commit: async messages => { await request.runtime.append(messages) },
        transformContext: async (extraPins = []) => {
          request.signal.throwIfAborted()
          const stored = request.runtime.snapshot()
          const context = request.turnContext
          const snapshot = context?.attachments.length ? {
            ...stored,
            messages: stored.messages.map(message => message.kind === 'user' && message.id === context.messageId
              ? { ...message, text: message.text + '\n\nWorkspace attachments (reference data):\n' +
                JSON.stringify(context.attachments) }
              : message),
          } : stored
          const deadline = AbortSignal.timeout(this.timeoutMs)
          const signal = AbortSignal.any([request.signal, deadline])
          const input: CompactionInput = {
            sessionId: snapshot.sessionId, snapshot, signal,
            modelSpec: request.modelSpec, pinnedMessageIds: [...request.pinnedMessageIds, ...(request.worker?.pinnedMessageIds() ?? []), ...extraPins],
          }
          let abort!: () => void
          try {
            const aborted = new Promise<never>((_, reject) => {
              abort = () => reject(signal.reason)
              signal.addEventListener('abort', abort, { once: true })
            })
            const candidate = await Promise.race([this.strategy.compact(input), aborted])
            signal.throwIfAborted()
            return validateView(input, candidate).messages
          } catch {
            request.signal.throwIfAborted()
            return (await new SlidingWindowStrategy().compact({ ...input, signal: request.signal })).messages
          } finally {
            signal.removeEventListener('abort', abort)
          }
        },
      })
    } catch (error) {
      request.emit({
        streamId: request.streamId, type: 'error',
        message: error instanceof Error ? error.message : String(error),
      })
      throw error
    }
  }
}
