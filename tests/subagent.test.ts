import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createAssistantMessageEventStream, type AssistantMessage } from '@mariozechner/pi-ai'
import { streamKey } from '../src/main/core/agent-loop/provider-usage'
import { AgentLoop } from '../src/main/core/agent-loop/agent-loop'
import { createPiDriver, modelBudget } from '../src/main/core/agent-loop/pi-driver'
import { apiKeyModel } from '../src/main/core/auth/pi-auth'
import { SubagentManager } from '../src/main/core/subagent-manager/subagent-manager'
import type { RunWorker } from '../src/main/core/subagent-manager/subagent-manager'
import { SharedWorkspaceWriteLock } from '../src/main/core/tool-registry/workspace-write-lock'
import { createWorkspaceRegistry } from '../src/main/core/tool-registry/workspace-files'

vi.mock('../src/main/core/agent-loop/provider-usage', async importOriginal => ({
  ...await importOriginal<typeof import('../src/main/core/agent-loop/provider-usage')>(),
  streamKey: vi.fn(),
}))

function gate() {
  let open!: () => void
  const ready = new Promise<void>(resolve => { open = resolve })
  return { ready, open }
}

describe('Subagent Phase 2', () => {
  let workspace: string
  let lock: SharedWorkspaceWriteLock
  let registry: ReturnType<typeof createWorkspaceRegistry>
  let manager: SubagentManager

  beforeEach(async () => {
    workspace = await mkdtemp(join(tmpdir(), 'harness-subagent-'))
    lock = new SharedWorkspaceWriteLock()
    registry = createWorkspaceRegistry(lock)
  })

  afterEach(async () => {
    for (const task of manager?.list() ?? []) manager.kill(task.subagentId)
    await lock.withWriteLock(workspace, new AbortController().signal,
      () => rm(workspace, { recursive: true, force: true }))
  })

  function start(worker: RunWorker) {
    manager = new SubagentManager(workspace, lock, worker)
    return manager.spawn('Edit files')
  }

  it('keeps output by command and requires a fresh preview before reverting command edits', async () => {
    const task = start(async request => {
      for (const [callId, text] of [['test', 'first'], ['build', 'other'], ['test', ' second']]) {
        request.emit({ type: 'command_output', streamId: request.streamId, callId, text })
      }
      await writeFile(join(workspace, 'generated'), 'changed')
      request.worker!.toolContext().checkpoint!.recordCommand!([
        {path: 'generated', before: undefined, after: Buffer.from('changed')},
      ])
    })
    await vi.waitFor(() => expect(manager.inspect(task.subagentId).status).toBe('completed'))
    expect(manager.inspect(task.subagentId).commandOutputs).toEqual([
      { callId: 'test', text: 'first second' }, { callId: 'build', text: 'other' },
    ])
    const preview = manager.previewCheckpoint(task.subagentId)
    expect(preview.files[0].diff).toContain('-changed')
    await expect(manager.rollbackCheckpoint(task.subagentId)).rejects.toThrow('确认回退')
    await expect(manager.rollbackCheckpoint(task.subagentId, preview.version - 1)).rejects.toThrow('重新查看')
    await manager.rollbackCheckpoint(task.subagentId, preview.version)
    await expect(readFile(join(workspace, 'generated'))).rejects.toMatchObject({code: 'ENOENT'})
  })

  it('returns from spawn and inspect while the worker is waiting', async () => {
    const entered = gate()
    const model = gate()
    const worker = vi.fn(async ({ emit, streamId }: Parameters<RunWorker>[0]) => {
      emit({ type: 'tool_start', streamId, callId: 'call', name: 'read_file' })
      entered.open()
      await model.ready
      emit({ type: 'tool_end', streamId, callId: 'call', name: 'read_file' })
    })
    const queued = start(worker)
    expect(queued).toMatchObject({ status: 'queued', title: 'Task-1', checkpoint: 'pending' })
    expect(worker).not.toHaveBeenCalled()
    await entered.ready
    const running = manager.inspect('@Task-1')
    expect(running).toMatchObject({ status: 'running', currentTool: 'read_file', checkpoint: 'ready' })
    expect(manager.inspect(queued.subagentId)).toBe(running)
    expect(Object.isFrozen(running.logs.at(-1))).toBe(true)
    model.open()
    await vi.waitFor(() => expect(manager.inspect('@Task-1').status).toBe('completed'))
    expect(running.currentTool).toBe('read_file')
    expect(manager.inspect('@Task-1').stateVersion).toBeGreaterThan(running.stateVersion)
  })

  it('applies queued steering after the batch and rejects stale tool contexts and terminal steering', async () => {
    const entered = gate()
    const batch = gate()
    const staleWrite = vi.fn()
    const task = start(async request => {
      const { worker, signal, runtime } = request
      expect(await worker!.beforeModel()).toBe(false)
      const stale = worker!.toolContext()
      entered.open()
      await batch.ready
      expect(await worker!.beforeModel()).toBe(true)
      expect(runtime.snapshot().messages.at(-1)).toMatchObject({ kind: 'user', text: 'Change direction' })
      await expect(registry.execute('write_file', { path: 'stale.txt', text: 'old' },
        { workspace, signal, ...stale })).rejects.toThrow('过期')
      staleWrite()
    })
    await entered.ready
    const command = manager.steer(task.subagentId, 'Change direction', 'coordinator')
    expect(command.status).toBe('queued')
    expect(manager.inspect(task.subagentId).generation).toBe(task.generation)
    batch.open()
    await vi.waitFor(() => expect(manager.inspect(task.subagentId).status).toBe('completed'))
    expect(staleWrite).toHaveBeenCalledOnce()
    expect(command.status).toBe('queued')
    expect(manager.inspect(task.subagentId).commands[0]).toEqual({ ...command, status: 'applied' })
    expect(manager.steer(task.subagentId, 'Too late', 'user').status).toBe('rejected')
    await expect(readFile(join(workspace, 'stale.txt'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('passes steering to the real Pi driver after the previous tool batch settles', async () => {
    const modelEntered = gate()
    const answer = createAssistantMessageEventStream()
    const model = vi.mocked(streamKey).mockReset().mockImplementationOnce(() => {
      modelEntered.open()
      return answer
    })
    function reply(content: AssistantMessage['content'], stopReason: 'toolUse' | 'stop'): AssistantMessage {
      return {
        role: 'assistant', content, stopReason, timestamp: Date.now(),
        api: apiKeyModel.api, provider: apiKeyModel.provider, model: apiKeyModel.id,
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      }
    }
    model.mockImplementationOnce((_model, context) => {
      expect(context.messages.at(-1)).toMatchObject({ role: 'user', content: 'Use the new direction' })
      expect(context.messages.at(-2)).toMatchObject({ role: 'toolResult', toolName: 'write_file', isError: false })
      const result = createAssistantMessageEventStream()
      const final = reply([{ type: 'text', text: 'Done' }], 'stop')
      result.push({ type: 'done', reason: 'stop', message: final })
      result.end(final)
      return result
    })
    const driver = createPiDriver(registry, workspace, { source: 'api_key', model: apiKeyModel, apiKey: 'test' })
    const loop = new AgentLoop(driver)
    const task = start(request => loop.run({ ...request, modelSpec: modelBudget(registry, apiKeyModel) }))
    await modelEntered.ready
    const command = manager.steer(task.subagentId, 'Use the new direction', 'user')
    const tool = reply([{ type: 'toolCall', id: 'call_1', name: 'write_file',
      arguments: { path: 'batch.txt', text: 'first batch' } }], 'toolUse')
    answer.push({ type: 'done', reason: 'toolUse', message: tool })
    answer.end(tool)
    await vi.waitFor(() => expect(manager.inspect(task.subagentId).status).toBe('completed'))
    expect(manager.inspect(task.subagentId).commands[0]).toEqual({ ...command, status: 'applied' })
    expect(model).toHaveBeenCalledTimes(2)
  })

  it('pauses at a boundary and resumes without replaying the prior batch', async () => {
    const entered = gate()
    const batch = gate()
    const next = vi.fn()
    const task = start(async ({ worker }) => {
      await worker!.beforeModel()
      entered.open()
      await batch.ready
      await worker!.beforeModel()
      next()
    })
    await entered.ready
    expect(manager.pause(task.subagentId).status).toBe('pausing')
    batch.open()
    await vi.waitFor(() => expect(manager.inspect(task.subagentId).status).toBe('paused'))
    expect(next).not.toHaveBeenCalled()
    expect(manager.resume(task.subagentId).status).toBe('running')
    await vi.waitFor(() => expect(manager.inspect(task.subagentId).status).toBe('completed'))
    expect(next).toHaveBeenCalledOnce()
  })

  it('serializes writers and skips an aborted waiter', async () => {
    const first = gate()
    const release = gate()
    const signal = new AbortController().signal
    const order: string[] = []
    const write = lock.withWriteLock(workspace, signal, async () => {
      order.push('first')
      first.open()
      await release.ready
      order.push('first settled')
    })
    await first.ready
    const cancelled = new AbortController()
    const skipped = lock.withWriteLock(workspace, cancelled.signal, async () => { order.push('cancelled') })
    const skippedResult = expect(skipped).rejects.toMatchObject({ name: 'AbortError' })
    const next = lock.withWriteLock(join(workspace, '.'), signal, async () => { order.push('second') })
    cancelled.abort()
    try { expect(order).toEqual(['first']) } finally { release.open() }
    await Promise.all([write, next, skippedResult])
    expect(order).toEqual(['first', 'first settled', 'second'])
  })

  it('rolls back file edits and creations, including writes through run_shell', async () => {
    await writeFile(join(workspace, 'existing.txt'), 'original')
    const task = start(async ({ worker, signal }) => {
      await worker!.beforeModel()
      const context = { workspace, signal, ...worker!.toolContext() }
      await registry.execute('write_file', { path: 'existing.txt', text: 'edited' }, context)
      await registry.execute('run_shell', { command: 'write', path: 'new.txt', text: 'new' }, context)
    })
    await vi.waitFor(() => expect(manager.inspect(task.subagentId).status).toBe('completed'))
    expect(manager.inspect(task.subagentId).modifiedFiles).toEqual(['existing.txt', 'new.txt'])
    expect(await manager.rollbackCheckpoint(task.subagentId)).toMatchObject({ checkpoint: 'rolled_back', modifiedFiles: [] })
    expect(await readFile(join(workspace, 'existing.txt'), 'utf8')).toBe('original')
    await expect(readFile(join(workspace, 'new.txt'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('refuses to overwrite a newer change in either write or rollback', async () => {
    const path = join(workspace, 'example.txt')
    await writeFile(path, 'original')
    const wrote = gate()
    const external = gate()
    const task = start(async ({ worker, signal }) => {
      await worker!.beforeModel()
      const context = { workspace, signal, ...worker!.toolContext() }
      await registry.execute('write_file', { path: 'example.txt', text: 'edited' }, context)
      wrote.open()
      await external.ready
      await expect(registry.execute('write_file', { path: 'example.txt', text: 'again' }, context))
        .rejects.toThrow('有其他改动')
    })
    await wrote.ready
    await writeFile(path, 'external')
    external.open()
    await vi.waitFor(() => expect(manager.inspect(task.subagentId).status).toBe('completed'))
    await expect(manager.rollbackCheckpoint(task.subagentId)).rejects.toThrow('有其他改动')
    expect(await readFile(path, 'utf8')).toBe('external')
  })

  it('rejects workspace escapes and arbitrary shell syntax', async () => {
    const context = { workspace, signal: new AbortController().signal }
    for (const path of ['../escape.txt', 'C:escape.txt', '.git/config', 'file.txt:stream']) {
      await expect(registry.execute('write_file', { path, text: 'blocked' }, context))
        .rejects.toThrow('workspace path')
    }
    await expect(registry.execute('run_shell', { command: 'ls && cd ..' }, context))
      .rejects.toThrow('Invalid tool arguments')
  })
})
