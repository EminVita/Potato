import { randomUUID } from 'node:crypto'
import { agentLoop, type AgentMessage, type AgentTool } from '@mariozechner/pi-agent-core'
import {
  createAssistantMessageEventStream, streamSimple,
  type AssistantMessage, type Message as LlmMessage,
} from '@mariozechner/pi-ai'
import type { Message, SendMode } from '../../../shared/protocol'
import type { IToolRegistry } from '../tool-registry/tool-registry'
import type { PiDriver } from './agent-loop'
import { readLimits, readTokens, streamKey } from './provider-usage'
import type { SimpleStreamOptions } from '@earendil-works/pi-ai'

import { apiKeyModel, type ChatSelection } from '../auth/pi-auth'
const systemPrompt = 'You are the coordinator. Reply in the user’s language. A background task reference such as @Task-1 refers to its short title. When referencing workspace code, use Markdown links with workspace-relative paths and verified line anchors, such as [implementation](src/main.ts#L10-L15). Use task control tools when the user asks for status or changes.'
const maxOutputTokens = 4096
const historicalToolResultExcerptLength = 600

function assistant(content: AssistantMessage['content'], timestamp: number): AssistantMessage {
  return {
    role: 'assistant', content, timestamp, api: apiKeyModel.api, provider: apiKeyModel.provider, model: apiKeyModel.id,
    stopReason: 'stop',
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  }
}

export function historicalToolResult(message: Extract<Message, { kind: 'tool_result' }>): string {
  const limit = historicalToolResultExcerptLength
  const heading = `Historical tool result (${message.isError ? 'error' : 'success'}, message ${message.id}):`
  if (message.text.length <= 2 * limit) return `${heading}\n${message.text}`

  const omitted = message.text.length - 2 * limit
  return `${heading}\n${message.text.slice(0, limit)}\n[${omitted} characters omitted]\n${message.text.slice(-limit)}`
}

function project(history: readonly Message[], freshToolResultIds: readonly string[] = []): LlmMessage[] {
  const freshResults = new Set(freshToolResultIds)
  const messages: LlmMessage[] = []
  const groups = new Map<string, AssistantMessage>()
  for (const message of history) {
    const { timestamp } = message
    switch (message.kind) {
      case 'user':
        messages.push({ role: 'user', content: message.text, timestamp })
        break
      case 'assistant': {
        const reply = assistant([{ type: 'text', text: message.text }], timestamp)
        groups.set(message.id, reply)
        messages.push(reply)
        break
      }
      case 'tool_call': {
        let reply = groups.get(message.groupId)
        if (!reply) {
          reply = assistant([], timestamp)
          groups.set(message.groupId, reply)
          messages.push(reply)
        }
        reply.stopReason = 'toolUse'
        reply.content.push({ type: 'toolCall', id: message.callId, name: message.name,
          arguments: JSON.parse(message.argumentsJson) })
        break
      }
      case 'tool_result':
        messages.push({ role: 'toolResult', toolCallId: message.callId, toolName: message.name,
          content: [{ type: 'text', text: freshResults.has(message.id) ? message.text : historicalToolResult(message) }],
          isError: message.isError, timestamp })
    }
  }
  return messages
}

export function modelBudget(registry: IToolRegistry, model: ChatSelection['model']) {
  // For this byte-level tokenizer, count UTF-8 bytes plus provider framing headroom.
  const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value))
  const tools = registry.definitions()
  const overhead = 1024 + bytes(systemPrompt) + bytes(tools) + 128 * tools.length
  return {
    maxInputTokens: model.contextWindow - maxOutputTokens - overhead,
    countTokens: (messages: readonly Message[], freshToolResultIds?: readonly string[]) =>
      bytes(project(messages, freshToolResultIds)) + 64 * messages.length,
  }
}

function failureStream(error: unknown) {
  const stream = createAssistantMessageEventStream()
  const reply = assistant([], Date.now())
  reply.stopReason = 'error'
  reply.errorMessage = error instanceof Error ? error.message : String(error)
  stream.push({ type: 'error', reason: 'error', error: reply })
  stream.end(reply)
  return stream
}

const subagentModeHint = ' The user chose "Dispatch Subagent" mode for this turn. You MUST call spawn_subagent to dispatch the user’s request as a background task, and then briefly confirm the spawned task title (such as @Task-1) without waiting for it to finish.'

export function createPiDriver(registry: IToolRegistry, workspace: string, selection: ChatSelection, mode: SendMode = 'direct'): PiDriver {
  return async (request, hooks) => {
    let toolContext: ReturnType<NonNullable<typeof request.worker>['toolContext']> = {}
    const tools: AgentTool[] = registry.definitions().map(tool => ({
      ...tool, label: tool.name,
      execute: async (callId, args, signal) => ({
        content: [{ type: 'text', text: await registry.execute(tool.name, args, {
          sessionId: request.streamId, workspace, signal: signal ?? request.signal, journal: request.journal, reviewTurnId: request.reviewTurnId,
          ...toolContext, chooseWorkerModel: request.chooseWorkerModel,
          reportOutput: text => request.emit({ streamId: request.streamId, type: 'command_output', callId, text }),
        }) }],
        details: null,
      }),
    }))
    const send = request.emit
    const streamId = request.streamId
    // pi can start its next transform before the consumer has committed turn_end.
    let barrier: Promise<void> = Promise.resolve()
    let release = () => {}
    let failure: Error | undefined
    let latestToolIds: string[] = []
    let rounds = 0
    let observation: { tokens: ReturnType<typeof readTokens>; limits: string[]; observedAt?: number } | undefined

    const events = agentLoop([], { systemPrompt: request.worker
      ? 'You are a background workspace worker. Follow the task and any subsequent user steering instructions. Report results in the user’s language.'
      : mode === 'subagent' ? systemPrompt + subagentModeHint : systemPrompt, messages: [], tools }, {
      model: apiKeyModel, maxTokens: maxOutputTokens,
      async transformContext() {
        await barrier
        barrier = new Promise<void>(resolve => { release = resolve })
        try {
          if (failure) return []
          if (++rounds > 8) throw new Error('已达到本次对话的模型调用上限。')
          await request.worker?.beforeModel()
          return project(await hooks.transformContext(latestToolIds), latestToolIds)
        } catch (error) {
          failure = error instanceof Error ? error : new Error(String(error))
          return []
        }
      },
      async getFollowUpMessages() {
        await barrier
        if (failure || request.signal.aborted) return []
        try { await request.worker?.waitWhilePaused() } catch { return [] }
        if (request.worker?.needsBoundary()) {
          // The transform reads the authoritative history. This message only schedules another turn.
          return [{ role: 'user', content: '', timestamp: Date.now() }]
        }
        return []
      },
      convertToLlm: (messages: AgentMessage[]) => messages.filter(
        (message): message is LlmMessage => message.role === 'user' || message.role === 'assistant' || message.role === 'toolResult',
      ),
    }, request.signal, async (_model, context, options) => {
      if (failure) return failureStream(failure)
      try {
        while (request.worker?.needsBoundary()) {
          if (await request.worker.beforeModel()) {
            context.messages = project(await hooks.transformContext(latestToolIds), latestToolIds)
          }
        }
        request.signal.throwIfAborted()
        toolContext = request.worker?.toolContext() ?? {}
        const { signal, maxTokens } = options ?? {}
        const current: NonNullable<typeof observation> = { tokens: null, limits: [] }
        observation = current
        const opts: SimpleStreamOptions = { signal, maxTokens,
          onResponse(response) {
            current.observedAt = Date.now()
            current.limits = readLimits(response.headers, selection.source)
          },
          onProviderStreamEvent(event) {
            const tokens = readTokens(event)
            if (tokens) current.tokens = tokens
          },
        }
        if (selection.source === 'api_key') return streamKey(selection, context, opts)
        // The two Pi versions share the message/event wire format used by agentLoop.
        // ModelRuntime owns the OAuth request, including token refresh and provider headers.
        type OAuthContext = Parameters<typeof selection.runtime.streamSimple>[1]
        return selection.runtime.streamSimple(selection.model, context as OAuthContext, opts) as unknown as ReturnType<typeof streamSimple>
      } catch (error) {
        return failureStream(error)
      }
    })

    for await (const event of events) {
      switch (event.type) {
        case 'turn_start': send({ streamId, type: 'turn_start' }); break
        case 'message_end': {
          const reply = event.message
          if (reply.role === 'assistant' && observation && request.reviewTurnId && request.recordUsage) {
            await request.recordUsage({ id: randomUUID(), turnId: request.reviewTurnId, model: selection.model.id,
              agent: request.agentLabel ?? 'Coordinator', source: selection.source, ...observation })
          }
          observation = undefined
          break
        }
        case 'message_update':
          if (event.assistantMessageEvent.type === 'text_delta') {
            send({ streamId, type: 'text_delta', text: event.assistantMessageEvent.delta })
          }
          break
        case 'tool_execution_start':
        case 'tool_execution_end':
          send({ streamId, type: event.type === 'tool_execution_start' ? 'tool_start' : 'tool_end',
            callId: event.toolCallId, name: event.toolName,
            message: event.type === 'tool_execution_end' && event.isError
              ? event.result.content.flatMap((block: AssistantMessage['content'][number]) => block.type === 'text' ? [block.text] : []).join('') : undefined })
          break
        case 'turn_end': {
          try {
            const reply = event.message
            if (reply.role !== 'assistant') throw new Error('Unexpected pi turn result')
            if (reply.stopReason === 'error' || reply.stopReason === 'aborted') {
              throw new Error(reply.errorMessage ?? reply.stopReason)
            }
            const groupId = randomUUID()
            const texts = reply.content.flatMap(block => block.type === 'text' ? [block.text] : [])
            const appended: Message[] = texts.length ? [{
              kind: 'assistant', id: groupId, text: texts.join(''), timestamp: reply.timestamp,
            }] : []
            const callIds = new Map<string, string>()
            for (const call of reply.content) {
              if (call.type !== 'toolCall') continue
              const callId = 'call_' + randomUUID().replaceAll('-', '')
              callIds.set(call.id, callId)
              appended.push({ kind: 'tool_call', id: randomUUID(), groupId, callId, name: call.name,
                argumentsJson: JSON.stringify(call.arguments), timestamp: reply.timestamp })
            }
            for (const result of event.toolResults) {
              const callId = callIds.get(result.toolCallId)
              if (!callId) throw new Error('Unexpected tool result')
              appended.push({ kind: 'tool_result', id: randomUUID(), callId, name: result.toolName,
                isError: result.isError, timestamp: result.timestamp,
                text: result.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('') })
            }
            request.signal.throwIfAborted()
            await hooks.commit(appended)
            latestToolIds = appended.filter(message => message.kind === 'tool_result').map(message => message.id)
            send({ streamId, type: 'turn_end' })
          } catch (error) {
            failure ??= error instanceof Error ? error : new Error(String(error))
          } finally {
            release()
          }
          break
        }
      }
    }
    if (failure) throw failure
  }
}
