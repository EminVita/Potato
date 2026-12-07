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
  journal?: ToolExecution['journal']
  reviewTurnId?: string
  recordUsage?(row: import('../../../shared/protocol').ModelUsage): Promise<void>
  chooseWorkerModel?: ToolExecution['chooseWorkerModel']
  agentLabel?: string
  prepareHistory?(messages: readonly Message[], fresh: readonly string[]): Promise<readonly Message[]>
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
export type PiDriver = (request: AgentRun, hooks: PiHooks) => Promise<void>

export class AgentLoop {
  private readonly slidingWindow = new SlidingWindowStrategy()

  constructor(
    private readonly drive: PiDriver,
    private readonly strategy?: IContextCompactionStrategy,
    private readonly timeoutMs = 250,
  ) {}

  async run(request: AgentRun): Promise<void> {
    try {
      await this.drive(request, {
        commit: async messages => { await request.runtime.append(messages) },
        transformContext: async (extraPins = []) => {
          request.signal.throwIfAborted()
          const raw = request.runtime.snapshot()
          const stored = request.prepareHistory ? { ...raw, messages: await request.prepareHistory(raw.messages, extraPins) } : raw
          const context = request.turnContext
          const snapshot = context?.attachments.length ? {
            ...stored,
            messages: stored.messages.map(message => message.kind === 'user' && message.id === context.messageId
              ? { ...message, text: message.text + '\n\nWorkspace attachments (reference data):\n' +
                JSON.stringify(context.attachments) }
              : message),
          } : stored
          const input: CompactionInput = {
            sessionId: snapshot.sessionId, snapshot, signal: request.signal,
            modelSpec: {
              ...request.modelSpec,
              countTokens: messages => request.modelSpec.countTokens(messages, extraPins),
            },
            pinnedMessageIds: [...request.pinnedMessageIds, ...(request.worker?.pinnedMessageIds() ?? []), ...extraPins],
          }
          if (request.prepareHistory) {
            if (input.modelSpec.countTokens(snapshot.messages) > input.modelSpec.maxInputTokens) throw new Error('当前输入超过模型窗口，请缩短消息或附件。')
            return snapshot.messages
          }
          if (!this.strategy) return (await this.slidingWindow.compact(input)).messages
          const signal = AbortSignal.any([request.signal, AbortSignal.timeout(this.timeoutMs)])
          let abort!: () => void
          try {
            const aborted = new Promise<never>((_, reject) => {
              abort = () => reject(signal.reason)
              signal.addEventListener('abort', abort, { once: true })
            })
            const candidate = await Promise.race([this.strategy.compact({ ...input, signal }), aborted])
            signal.throwIfAborted()
            return validateView(input, candidate).messages
          } catch {
            request.signal.throwIfAborted()
            return (await this.slidingWindow.compact(input)).messages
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
