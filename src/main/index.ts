import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { readFileSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, relative } from 'node:path'
import { app, BrowserWindow, clipboard, dialog, ipcMain, shell } from 'electron'
import { channels } from '../shared/protocol'
import type { ChangeReviewAction, CommandApproval, ReadonlySessionSnapshot, SendMode, SubagentSnapshot } from '../shared/protocol'
import type { WebContents } from 'electron'
import { searchWorkspaceText } from './core/tool-registry/code-tools'
import { AgentLoop } from './core/agent-loop/agent-loop'
import { createPiDriver, modelBudget } from './core/agent-loop/pi-driver'
import { PiAuth } from './core/auth/pi-auth'
import { configureGlobalProxy } from './core/network/proxy'
import { activeHistory, compressHistory, emptyMemory, summarize } from './core/context-manager/history-memory'
import type { ChatSelection } from './core/auth/pi-auth'
import type { Message } from '../shared/protocol'
import { registerHistoryTools } from './core/context-manager/history-tools'
import { listWorkspaceFiles, readWorkspaceText, resolveFileMentions } from './core/workspace/composer-context'
import { SessionRuntime } from './core/context-manager/session-runtime'
import { SharedWorkspaceWriteLock } from './core/tool-registry/workspace-write-lock'
import { createWorkspaceRegistry } from './core/tool-registry/workspace-files'
import type { IToolRegistry } from './core/tool-registry/tool-registry'
import { WorkspaceService } from './core/workspace/workspace-service'
import { SubagentManager, isTerminal } from './core/subagent-manager/subagent-manager'
import { createCoordinatorRegistry } from './core/subagent-manager/coordinator-tools'
import { StreamBatcher } from './ipc/stream-batcher'
import { InlineThreadService } from './core/inline-thread/inline-thread-service'
import { createPiExplainer } from './core/inline-thread/pi-explainer'
import type { InlineTarget } from '../shared/protocol'
import { StorageClient } from './storage/storage-client'
import { UsageRecorder } from './storage/usage-recorder'
import { ChangeJournal } from './core/change-review/change-journal'

const smoke = process.argv.includes('--sqlite-smoke')
const exportJsonl = process.argv.includes('--export-jsonl')

async function start() {
  configureGlobalProxy()
  const storage = new StorageClient(smoke ? ':memory:' : join(app.getPath('userData'), 'harness.sqlite'))
  if (smoke || exportJsonl) {
    try {
      if (smoke) {
        if (await storage.request('smoke') !== 1) throw new Error('Unexpected SQLite smoke result')
        console.log('better-sqlite3 worker smoke passed')
      } else {
        const destination = join(app.getPath('userData'), 'events.jsonl')
        await storage.exportJsonl(destination)
        console.log(destination)
      }
      await storage.close()
      app.exit(0)
    } catch (error) {
      console.error(error)
      await storage.close()
      app.exit(1)
    }
    return
  }

  const sessions = new Map<string, SessionRuntime>()
  const active = new Map<string, AbortController>()
  ipcMain.handle(channels.copyMessage, (_event, text: unknown) => {
    if (typeof text !== 'string') throw new Error('消息内容无效。')
    clipboard.writeText(text)
  })
  const reviews = new Map<string, ChangeJournal>()
  let reviewMutating = false
  const reviewKey = (sessionId: string, path: string) => JSON.stringify([sessionId, path])
  const persistReview = (sessionId: string) => async (journal: ChangeJournal) => {
    try {
      await storage.request('reviewSave', sessionId, journal.stored())
    } catch (error) {
      console.error('Failed to save change review', error)
    }
    for (const window of BrowserWindow.getAllWindows()) {
      if (!window.webContents.isDestroyed() && !window.webContents.isCrashed()) {
        window.webContents.send(channels.reviewChanged, sessionId)
      }
    }
  }
  const auth = new PiAuth()
  ipcMain.handle(channels.manageUsage, async () => {
    const { source } = await auth.status()
    await shell.openExternal(source === 'api_key' ? 'https://platform.openai.com/usage' : 'https://chatgpt.com/settings/usage')
  })
  const usage = new UsageRecorder(row => storage.request('usageSave', row), (sessionId, row) => {
    for (const window of BrowserWindow.getAllWindows()) {
      const owner = window.webContents
      if (!owner.isDestroyed() && !owner.isCrashed()) owner.send(channels.usageChanged, sessionId, row)
    }
  }, join(app.getPath('userData'), 'pending-usage'))
  await usage.resume()
  ipcMain.handle(channels.usageList, async (_event, id: string) => {
    const saved = await storage.request('usageList', id)
    const rows = new Map(saved.map(row => [row.id, row]))
    for (const row of usage.unsaved(id)) rows.set(row.id, row)
    return [...rows.values()]
  })
  const recordUsage = (row: import('../shared/protocol').ModelUsage) => usage.record(row, () => {
    for (const [id, runtime] of sessions) {
      if (runtime.snapshot().messages.some(message => message.id === row.turnId)) return id
    }
  })
  type Prompt = import('../shared/protocol').ModelPrompt
  const prompts = new Map<string, { owner: WebContents; prompt: Prompt; finish(model: string | null): void }>()
  const promptsFor = (owner: WebContents) => Array.from(prompts.values()).filter(p => p.owner === owner).map(p => p.prompt)
  ipcMain.handle(channels.modelPrompts, e => promptsFor(e.sender))
  ipcMain.handle(channels.modelRespond, (e, id: string, model: string | null) => {
    const entry = prompts.get(id)
    if (!entry || entry.owner !== e.sender) return
    if (model !== null && !entry.prompt.models.some(m => m.id === model)) throw new Error('所选模型不可用。')
    entry.finish(model)
  })
  async function chooseWorkerModel(owner: WebContents, sessionId: string, goal: string, signal: AbortSignal) {
    const { models, selectedModelId } = await auth.status()
    signal.throwIfAborted()
    if (!selectedModelId || owner.isDestroyed() || owner.isCrashed()) return null
    const prompt = { id: randomUUID(), goal, sessionId, models, defaultModel: selectedModelId }
    return new Promise<string | null>(resolve => {
      const publish = () => {
        if (!owner.isDestroyed() && !owner.isCrashed()) owner.send(channels.modelChanged, promptsFor(owner))
      }
      const cancel = () => finish(null)
      const finish = (model: string | null) => {
        if (!prompts.delete(prompt.id)) return
        signal.removeEventListener('abort', cancel)
        owner.removeListener('destroyed', cancel)
        owner.removeListener('render-process-gone', cancel)
        resolve(model)
        publish()
      }
      prompts.set(prompt.id, { owner, prompt, finish })
      owner.once('destroyed', cancel)
      owner.once('render-process-gone', cancel)
      signal.addEventListener('abort', cancel, { once: true })
      publish()
    })
  }
  const workspace = new WorkspaceService(app.getPath('userData'))
  const lock = new SharedWorkspaceWriteLock()
  const approvals = new Map<string, {
    request: CommandApproval
    owner: WebContents
    settle(allowed: boolean): void
  }>()
  const approvalsFor = (owner: WebContents) =>
    [...approvals.values()].filter(entry => entry.owner === owner).map(entry => entry.request)
  const publishApprovals = (owner: WebContents) => {
    if (!owner.isDestroyed() && !owner.isCrashed()) owner.send(channels.approvalsChanged, approvalsFor(owner))
  }
  ipcMain.handle(channels.approvalsList, event => approvalsFor(event.sender))
  ipcMain.handle(channels.approvalRespond, (event, id: string, allowed: boolean) => {
    if (typeof id !== 'string' || typeof allowed !== 'boolean') throw new Error('无效的审批决定。')
    const entry = approvals.get(id)
    if (entry?.owner === event.sender) entry.settle(allowed)
  })
  const workerTools = createWorkspaceRegistry(lock, async (command, signal) => {
    const window = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0]
    if (!window || window.isDestroyed() || signal.aborted) return false
    const owner = window.webContents
    if (owner.isDestroyed() || owner.isCrashed()) return false
    const request = { id: randomUUID(), ...command }
    return new Promise<boolean>(resolve => {
      const decline = () => settle(false)
      const settle = (allowed: boolean) => {
        if (!approvals.delete(request.id)) return
        signal.removeEventListener('abort', decline)
        owner.removeListener('destroyed', decline)
        owner.removeListener('render-process-gone', decline)
        resolve(allowed && !signal.aborted)
        publishApprovals(owner)
      }
      approvals.set(request.id, { request, owner, settle })
      signal.addEventListener('abort', decline, { once: true })
      owner.once('destroyed', decline)
      owner.once('render-process-gone', decline)
      publishApprovals(owner)
    })
  })
  const changedTasks = new Map<string, SubagentSnapshot>()
  let stateTimer: ReturnType<typeof setTimeout> | undefined
  const manager = new SubagentManager(() => workspace.get().path, lock, async request => {
    const selection = await auth.chat(request.signal, request.modelId)
    const loop = new AgentLoop(createPiDriver(workerTools, request.workspace, selection))
    try {
      await loop.run({ ...request, recordUsage, modelSpec: modelBudget(workerTools, selection.model) })
    } finally {
      await auth.settleCredentialWrites().catch(() => {})
    }
  }, snapshot => {
    changedTasks.set(snapshot.subagentId, snapshot)
    stateTimer ??= setTimeout(() => {
      stateTimer = undefined
      const states = [...changedTasks.values()]
      changedTasks.clear()
      for (const window of BrowserWindow.getAllWindows()) {
        for (const state of states) {
          if (!window.webContents.isDestroyed()) window.webContents.send(channels.subagentState, state)
        }
      }
    }, 25)
  })
  const assertWorkspaceIdle = () => {
    if (reviewMutating || active.size || manager.list().some(task => !isTerminal(task.status) || task.checkpoint === 'rolling_back')) {
      throw new Error('请先结束当前回复和进行中的任务，再切换工作区。')
    }
  }
  ipcMain.handle(channels.reviewSource, (_event, id: string, turn: string, path: string) =>
    reviews.get(reviewKey(id, workspace.get().path))?.source(turn, path) ?? null)
  ipcMain.handle(channels.reviewGet, (_event, sessionId: string) => {
    const journal = reviews.get(reviewKey(sessionId, workspace.get().path))
    return journal?.view() ?? null
  })
  ipcMain.handle(channels.reviewPreview, (_event, sessionId: string, turnId: string, version: number, action: ChangeReviewAction) => {
    const journal = reviews.get(reviewKey(sessionId, workspace.get().path))
    if (!journal) throw new Error('找不到改动日志。')
    return journal.preview(turnId, version, action)
  })
  ipcMain.handle(channels.reviewRevert, async (_event, sessionId: string, turnId: string, version: number,
    action: ChangeReviewAction) => {
    if (!action || !((action.kind === 'file' && typeof action.path === 'string') ||
      (action.kind === 'before' && typeof action.stepId === 'string'))) throw new Error('无效的撤销操作。')
    assertWorkspaceIdle()
    const journal = reviews.get(reviewKey(sessionId, workspace.get().path))
    if (!journal) throw new Error('当前工作区没有这轮改动。')
    reviewMutating = true
    try {
      await lock.withWriteLock(journal.workspace, new AbortController().signal,
        () => journal.revert(turnId, version, action))
      return journal.view()
    } finally {
      reviewMutating = false
    }
  })
  ipcMain.handle(channels.readLinkedFile, async (_event, path: string) => {
    const root = workspace.get().path
    const text = await readWorkspaceText(root, isAbsolute(path) ? relative(root, path) : path, 512 * 1024)
    if (text === undefined) throw new Error('仅支持预览不超过 512 KiB 的 UTF-8 文本文件。')
    return text
  })
  ipcMain.handle(channels.openWebLink, async (_event, href: string) => {
    const url = new URL(href)
    if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error('不支持的链接。')
    await shell.openExternal(url.href)
  })
  let activeSearch: AbortController | undefined
  ipcMain.handle(channels.searchWorkspace, async (_event, query: string) => {
    activeSearch?.abort()
    if (typeof query !== 'string' || !query.trim() || query.length > 200) return []
    activeSearch = new AbortController()
    return (await searchWorkspaceText({workspace: workspace.get().path, signal: activeSearch.signal}, query, '.')).matches
  })
  ipcMain.handle(channels.workspaceFiles, (_event, query: unknown) =>
    listWorkspaceFiles(workspace.get().path, typeof query === 'string' ? query.slice(0, 512) : ''))
  ipcMain.handle(channels.workspaceGet, () => workspace.get())
  ipcMain.handle(channels.workspaceSelect, async () => {
    assertWorkspaceIdle()
    const result = await dialog.showOpenDialog({
      defaultPath: workspace.get().path,
      properties: ['openDirectory', 'createDirectory'],
    })
    const [path] = result.filePaths
    if (result.canceled || !path) return workspace.get()
    assertWorkspaceIdle()
    return workspace.select(path)
  })
  ipcMain.handle(channels.workspaceReset, () => {
    assertWorkspaceIdle()
    return workspace.resetSandbox()
  })
  const coordinatorTools = createCoordinatorRegistry(manager)
  const memoryOf = async (id: string) => await storage.request('memoryGet', id) ?? emptyMemory()
  registerHistoryTools(coordinatorTools, async id => ({
    segments: (await memoryOf(id)).segments, messages: sessions.get(id)!.snapshot().messages,
  }))
  const workspaceToolNames = new Set(workerTools.definitions().map(tool => tool.name))
  const registry: IToolRegistry = {
    definitions: () => [...workerTools.definitions(), ...coordinatorTools.definitions()],
    execute: (name, args, context) => (workspaceToolNames.has(name) ? workerTools : coordinatorTools)
      .execute(name, args, context),
  }
  ipcMain.handle(channels.subagentList, () => manager.list())
  ipcMain.handle(channels.subagentInspect, (_event, id: string) => manager.inspect(id))
  ipcMain.handle(channels.subagentSteer, (_event, id: string, instruction: string) => manager.steer(id, instruction, 'user'))
  ipcMain.handle(channels.subagentPause, (_event, id: string) => manager.pause(id))
  ipcMain.handle(channels.subagentResume, (_event, id: string) => manager.resume(id))
  ipcMain.handle(channels.subagentKill, (_event, id: string) => manager.kill(id))
  ipcMain.handle(channels.checkpointPreview, (_event, id: string) => manager.previewCheckpoint(id))
  ipcMain.handle(channels.subagentRollback, (_event, id: string, version?: number) => {
    if (reviewMutating) throw new Error('正在撤销工作区改动。')
    return manager.rollbackCheckpoint(id, version)
  })
  const shutdown = new AbortController()
  const getDeviceId = () => {
    const path = join(app.getPath('userData'), 'openai-device-id')
    try {
      return readFileSync(path, 'utf8').trim()
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      const id = randomUUID()
      writeFileSync(path, id, { flag: 'wx' })
      return id
    }
  }
  ipcMain.handle(channels.authStatus, () => auth.status())
  ipcMain.handle(channels.authLogin, () => auth.login(url => shell.openExternal(url), getDeviceId, shutdown.signal))
  ipcMain.handle(channels.authSelectModel, (_event, modelId: unknown) => {
    if (typeof modelId !== 'string') throw new Error('模型格式无效。')
    return auth.status(modelId)
  })
  const register = (snapshot: ReadonlySessionSnapshot) => {
    const runtime = new SessionRuntime(snapshot, async (next, messages) => {
      await storage.request('commit', next.sessionId, next.revision, messages)
    })
    sessions.set(snapshot.sessionId, runtime)
    return runtime.snapshot()
  }
  for (const session of (await storage.request('list')).reverse()) register(session)
  for (const { sessionId, review } of await storage.request('reviewList')) {
    reviews.set(reviewKey(sessionId, review.workspace), ChangeJournal.fromStored(review, persistReview(sessionId)))
  }

  const inline = new InlineThreadService(storage, createPiExplainer(auth), events => {
    for (const window of BrowserWindow.getAllWindows()) {
      if (!window.webContents.isDestroyed()) window.webContents.send(channels.inlineStream, events)
    }
  })
  await Promise.all([...sessions.keys()].map(id => inline.restore(id)))

  const validateTarget = (target: InlineTarget) => {
    const snapshot = sessions.get(target?.sessionId)?.snapshot()
    const message = snapshot?.messages.find(message => message.id === target.targetMessageId)
    const anchor = target?.anchor
    if (!snapshot || (message?.kind !== 'user' && message?.kind !== 'assistant') || !anchor ||
        !Number.isSafeInteger(anchor.revision) || anchor.revision < 0 || anchor.revision > snapshot.revision ||
        !Number.isSafeInteger(anchor.startOffset) || !Number.isSafeInteger(anchor.endOffset) || anchor.startOffset < 0 ||
        typeof anchor.exact !== 'string' || !anchor.exact.trim() || anchor.exact.length > 12000 ||
        anchor.endOffset - anchor.startOffset !== anchor.exact.length ||
        typeof anchor.prefix !== 'string' || anchor.prefix.length > 160 ||
        typeof anchor.suffix !== 'string' || anchor.suffix.length > 160 ||
        typeof anchor.textProjectionVersion !== 'string' || anchor.textProjectionVersion.length > 32 ||
        (anchor.blockHint !== undefined && (typeof anchor.blockHint !== 'string' || anchor.blockHint.length > 160))) {
      throw new Error('评论选区无效。')
    }
    return target
  }
  ipcMain.handle(channels.inlineList, (_event, id: string) => inline.list(id))
  ipcMain.handle(channels.inlineCreate, (_event, target: InlineTarget, comment: string) =>
    inline.createAndReply(validateTarget(target), comment))
  ipcMain.handle(channels.inlineReply, (_event, id: string, comment: string) => inline.reply(id, comment))
  ipcMain.handle(channels.inlineCancel, (_event, id: string) => inline.cancel(id))
  ipcMain.handle(channels.inlineRetry, (_event, id: string) => inline.retry(id))
  ipcMain.handle(channels.inlineResolve, (_event, id: string, status: unknown) => {
    if (status !== 'resolved' && status !== 'detached') throw new Error('评论状态无效。')
    return inline.resolve(id, status)
  })
  ipcMain.handle(channels.inlineRebind, (_event, id: string, target: InlineTarget) => inline.rebind(id, validateTarget(target)))
  ipcMain.handle(channels.inlineDelete, (_event, id: string) => inline.delete(id))

  ipcMain.handle(channels.list, () => [...sessions.values()].reverse().map(session => session.snapshot()))
  ipcMain.handle(channels.create, async () => register(await storage.request('create', randomUUID())))
  async function prepare(sessionId: string, selection: ChatSelection, messages: readonly Message[], boundary: number, manual: boolean, signal: AbortSignal, fresh: readonly string[] = []) {
    const memory = await memoryOf(sessionId)
    const spec = modelBudget(registry, selection.model)
    let busy = false
    const notify = (state: boolean) => { for (const win of BrowserWindow.getAllWindows()) win.webContents.send(channels.contextBusy, sessionId, state) }
    try {
      const next = await compressHistory(memory, messages, spec, boundary, manual, input => {
        if (!busy) { busy = true; notify(true) }
        return summarize(selection, input, signal)
      },
        async state => { await storage.request('memorySave', sessionId, state) }, fresh)
      return activeHistory(next, messages)
    } finally { if (busy) notify(false) }
  }
  function recentBoundary(messages: readonly Message[]) {
    // Keep the latest request and reply where possible. Long single-turn runs can
    // still compact completed tool groups while retaining their final response.
    const lastUser = messages.map(message => message.kind).lastIndexOf('user')
    if (lastUser > 0) return lastUser
    let end = messages.length - 1
    while (end > 0 && ['tool_call', 'tool_result'].includes(messages[end].kind)) end--
    return Math.max(0, end)
  }
  async function meter(sessionId: string, manual: boolean) {
    const runtime = sessions.get(sessionId)
    if (!runtime) throw new Error('找不到此会话。')
    const signal = shutdown.signal
    const selection = await auth.chat(signal)
    const { model } = selection
    const snapshot = runtime.snapshot()
    const modelSpec = modelBudget(registry, model)
    const before = activeHistory(await memoryOf(sessionId), snapshot.messages)
    const boundary = recentBoundary(snapshot.messages)
    const after = manual ? await prepare(sessionId, selection, snapshot.messages, boundary, true, signal) : before
    return {
      modelId: model.id, maxInputTokens: modelSpec.maxInputTokens,
      originalTokens: modelSpec.countTokens(before),
      retainedTokens: modelSpec.countTokens(after),
      originalMessages: before.length, retainedMessages: after.length,
    }
  }
  ipcMain.handle(channels.sessionMeter, (_event, id: string) => meter(id, false))
  ipcMain.handle(channels.sessionCompact, async (_event, id: string) => {
    if (active.has(id)) throw new Error('请等待当前操作完成。')
    active.set(id, new AbortController())
    try { return await meter(id, true) } finally { active.delete(id) }
  })
  ipcMain.handle(channels.send, async (event, sessionId: string, text: string, mode: SendMode) => {
    if (typeof sessionId !== 'string' || typeof text !== 'string' || !text.trim() ||
        (mode !== 'direct' && mode !== 'subagent')) throw new Error('消息格式无效。')
    const runtime = sessions.get(sessionId)
    if (!runtime) throw new Error('找不到此会话。')
    if (reviewMutating) throw new Error('正在撤销工作区改动。')
    if (active.has(sessionId)) throw new Error('这条会话还有回复正在生成。')
    const controller = new AbortController()
    active.set(sessionId, controller)
    const sender = event.sender
    const batcher = new StreamBatcher(events => {
      if (!sender.isDestroyed()) sender.send(channels.stream, events)
    })
    const id = randomUUID()
    try {
      const selection = await auth.chat(controller.signal)
      const path = workspace.get().path
      const attachments = await resolveFileMentions(path, text)
      controller.signal.throwIfAborted()
      const loop = new AgentLoop(createPiDriver(registry, path, selection, mode))
      const previous = runtime.snapshot().messages
      const boundary = previous.length
      const prepared = await prepare(sessionId, selection, previous, recentBoundary(previous), false, controller.signal)
      const incoming = { id, kind: 'user' as const, text, timestamp: Date.now() }
      const spec = modelBudget(registry, selection.model)
      const inputText = attachments.length ? text + '\n\nWorkspace attachments (reference data):\n' + JSON.stringify(attachments) : text
      if (spec.countTokens([...prepared, { ...incoming, text: inputText }]) > spec.maxInputTokens) throw new Error('当前输入超过模型窗口，请压缩历史或缩短附件。')
      await runtime.append([incoming])
      const key = reviewKey(sessionId, path)
      const previousReview = reviews.get(key)
      const journal = previousReview ?? new ChangeJournal(path, id, persistReview(sessionId))
      if (previousReview) await journal.beginTurn(id)
      else reviews.set(key, journal)
      await loop.run({
        runtime, streamId: sessionId, pinnedMessageIds: [id], modelSpec: modelBudget(registry, selection.model),
        prepareHistory: (messages, fresh) => prepare(sessionId, selection, messages, boundary, false, controller.signal, fresh),
        turnContext: { messageId: id, attachments },
        journal,
        reviewTurnId: id, recordUsage,
        chooseWorkerModel: goal => chooseWorkerModel(sender, sessionId, goal, controller.signal),
        signal: controller.signal, emit: message => batcher.enqueue(message),
      })
      return runtime.snapshot()
    } finally {
      batcher.flush()
      active.delete(sessionId)
      await auth.settleCredentialWrites().catch(() => {})
    }
  })

  let readyToQuit = false
  app.on('before-quit', event => {
    if (readyToQuit) return
    event.preventDefault()
    if (shutdown.signal.aborted) return
    shutdown.abort()
    inline.cancelAll()
    active.forEach(controller => controller.abort())
    for (const task of manager.list()) manager.kill(task.subagentId)
    void Promise.allSettled([storage.close(), auth.settleCredentialWrites()]).then(() => {
      readyToQuit = true
      app.quit()
    })
  })
  const window = new BrowserWindow({
    width: 1320, height: 860, minWidth: 760, minHeight: 550,
    backgroundColor: '#f8f9fc',
    webPreferences: { preload: fileURLToPath(new URL('../preload/index.cjs', import.meta.url)),
      contextIsolation: true, sandbox: true, nodeIntegration: false },
  })
  const url = process.env.ELECTRON_RENDERER_URL
  if (url && !app.isPackaged) await window.loadURL(url)
  else await window.loadFile(fileURLToPath(new URL('../renderer/index.html', import.meta.url)))
}

if (smoke || exportJsonl || app.requestSingleInstanceLock()) {
  app.on('window-all-closed', () => app.quit())
  void app.whenReady().then(start).catch(error => {
    console.error(error)
    app.exit(1)
  })
} else {
  app.quit()
}
