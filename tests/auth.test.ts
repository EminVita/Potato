import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ModelRuntime } from '@earendil-works/pi-coding-agent'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPiDriver, modelBudget } from '../src/main/core/agent-loop/pi-driver'
import { ToolRegistry } from '../src/main/core/tool-registry/tool-registry'
import { SessionRuntime } from '../src/main/core/context-manager/session-runtime'
import { PiAuth } from '../src/main/core/auth/pi-auth'

describe('PiAuth', () => {
  let directory: string
  let authPath: string

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'harness-auth-'))
    authPath = join(directory, 'auth.json')
    await writeFile(authPath, '{}')
  })
  afterEach(async () => {
    vi.unstubAllGlobals()
    await rm(directory, { recursive: true, force: true })
  })

  function createAuth(apiKey?: string) {
    return new PiAuth(
      () => ModelRuntime.create({ authPath, modelsPath: null, refreshOnCreate: false }),
      () => apiKey,
    )
  }

  it('prompts for login when neither credential is present', async () => {
    const auth = createAuth(' ')
    expect(await auth.status()).toEqual({
      source: 'none', hasPiOAuth: false, models: [], selectedModelId: null,
    })
    await expect(auth.chat(new AbortController().signal)).rejects.toThrow(
      '请先点击右上角登录 GPT 账号（或设置 OPENAI_API_KEY）。',
    )
  })

  it('uses the API key fallback without exposing it through status', async () => {
    const auth = createAuth('test-api-key')
    expect(await auth.status()).toMatchObject({
      source: 'api_key', hasPiOAuth: false, selectedModelId: 'gpt-4o-mini',
    })
    expect(JSON.stringify(await auth.status())).not.toContain('test-api-key')
    await expect(auth.chat(new AbortController().signal)).resolves.toMatchObject({
      source: 'api_key', model: { id: 'gpt-4o-mini' }, apiKey: 'test-api-key',
    })
  })

  it('reuses Pi OAuth ahead of an API key and applies a valid model selection', async () => {
    const auth = createAuth('test-api-key')
    expect((await auth.status()).source).toBe('api_key')
    await writeFile(authPath, JSON.stringify({
      openai: { type: 'oauth', access: 'test-access', refresh: 'test-refresh', expires: Date.now() + 3_600_000 },
    }))

    const status = await auth.status()
    expect(status).toMatchObject({ source: 'oauth', hasPiOAuth: true, selectedModelId: 'gpt-6.2-sol' })
    const alternative = status.models.find(model => model.id !== status.selectedModelId)
    expect(alternative).toBeDefined()
    const modelId = alternative!.id
    const signal = new AbortController().signal
    expect((await auth.chat(signal, modelId)).model.id).toBe(modelId)
    expect((await auth.status()).selectedModelId).toBe(status.selectedModelId)
    await expect(auth.chat(signal, 'unknown-worker-model')).rejects.toThrow('所选子代理模型当前不可用。')
    expect((await auth.status(modelId)).selectedModelId).toBe(modelId)
    await expect(auth.status('unknown-model')).rejects.toThrow('此模型当前不可用。')
    await expect(auth.chat(new AbortController().signal)).resolves.toMatchObject({
      source: 'oauth', model: { id: modelId },
    })
  })
  it('records API key window headers and flags a response without token counters', async () => {
    const signal = new AbortController().signal
    const selection = await createAuth('sk-test').chat(signal)
    const registry = new ToolRegistry()
    const runtime = new SessionRuntime({ sessionId: 'session', revision: 0, messages: [] }, async () => {})
    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      'data: ' + JSON.stringify({ type: 'response.completed', response: { id: 'r', status: 'completed' } }) + '\n\n',
      { headers: { 'content-type': 'text/event-stream', 'x-ratelimit-remaining-tokens': '543' } },
    )))
    const recordUsage = vi.fn(async () => {})
    await createPiDriver(registry, directory, selection)({
      runtime, streamId: 'worker', reviewTurnId: 'parent', agentLabel: 'Task-1', signal,
      pinnedMessageIds: [], emit: () => {}, recordUsage, modelSpec: modelBudget(registry, selection.model),
    }, { transformContext: async () => [{ kind: 'user', id: 'parent', text: 'Hi', timestamp: 1 }], commit: async () => {} })
    expect(recordUsage).toHaveBeenCalledOnce()
    expect(recordUsage).toHaveBeenCalledWith(expect.objectContaining({
      turnId: 'parent', agent: 'Task-1', tokens: null, limits: ['剩余 543 tokens'],
    }))
  })

  it('streams OAuth replies through the agent loop using the selected model', async () => {
    await writeFile(authPath, JSON.stringify({
      openai: { type: 'oauth', access: 'test-access', refresh: 'test-refresh', expires: Date.now() + 3_600_000 },
    }))
    const output = { id: 'msg_test', type: 'message', role: 'assistant' }
    const events = [
      { type: 'response.output_item.added', item: { ...output, content: [] } },
      { type: 'response.output_text.delta', delta: 'Hello' },
      { type: 'response.output_item.done', item: { ...output, content: [{ type: 'output_text', text: 'Hello' }] } },
      { type: 'response.completed', response: { id: 'resp_test', status: 'completed',
        usage: { input_tokens: 17, output_tokens: 25, total_tokens: 42 } } },
    ]
    const fetch = vi.fn(async (_url: string, init: RequestInit) => {
      expect(new Headers(init.headers).get('authorization')).toBe('Bearer test-access')
      expect(JSON.parse(String(init.body)).model).toBe('gpt-6.2-sol')
      return new Response(events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join(''), {
        headers: { 'content-type': 'text/event-stream' },
      })
    })
    vi.stubGlobal('fetch', fetch)
    const signal = new AbortController().signal
    const selection = await createAuth('test-api-key').chat(signal)
    const registry = new ToolRegistry()
    const runtime = new SessionRuntime({ sessionId: 'test', revision: 0, messages: [] }, async () => {})
    const emit = vi.fn()
    const recordUsage = vi.fn(async () => {})
    const commit = vi.fn(async () => {})
    await createPiDriver(registry, directory, selection)({
      runtime, streamId: 'test', signal, pinnedMessageIds: ['user'], emit, reviewTurnId: 'user', recordUsage,
      modelSpec: modelBudget(registry, selection.model),
    }, {
      transformContext: async () => [{ kind: 'user', id: 'user', text: 'Hello', timestamp: 1 }],
      commit,
    })
    expect(fetch).toHaveBeenCalledOnce()
    expect(recordUsage).toHaveBeenCalledOnce()
    expect(recordUsage).toHaveBeenCalledWith(expect.objectContaining({
      turnId: 'user', tokens: { input: 17, output: 25, total: 42 }, limits: [],
    }))
    expect(emit).toHaveBeenCalledWith({ streamId: 'test', type: 'text_delta', text: 'Hello' })
    expect(commit).toHaveBeenCalledWith([expect.objectContaining({ kind: 'assistant', text: 'Hello' })])
  })
})
