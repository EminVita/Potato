import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { app, BrowserWindow, dialog, ipcMain, shell } from 'electron'
import { channels } from '../shared/protocol'
import type { CommandApproval, ReadonlySessionSnapshot, SendMode, SubagentSnapshot } from '../shared/protocol'
import type { WebContents } from 'electron'
import { AgentLoop } from './core/agent-loop/agent-loop'
import { createPiDriver, modelBudget } from './core/agent-loop/pi-driver'
import { PiAuth } from './core/auth/pi-auth'
import { configureGlobalProxy } from './core/network/proxy'
import { SlidingWindowStrategy } from './core/context-manager/sliding-window'
import { listWorkspaceFiles, resolveFileMentions } from './core/workspace/composer-context'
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
  const auth = new PiAuth()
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
    const selection = await auth.chat(request.signal)
    const loop = new AgentLoop(createPiDriver(workerTools, request.workspace, selection))
    try {
      await loop.run({ ...request, modelSpec: modelBudget(workerTools, selection.model) })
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
    if (active.size || manager.list().some(task => !isTerminal(task.status) || task.checkpoint === 'rolling_back')) {
      throw new Error('请先结束当前回复和进行中的任务，再切换工作区。')
    }
  }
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
  ipcMain.handle(channels.subagentRollback, (_event, id: string) => manager.rollbackCheckpoint(id))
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
      throw new Error('批注选区无效。')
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
    if (status !== 'resolved' && status !== 'detached') throw new Error('批注状态无效。')
    return inline.resolve(id, status)
  })
  ipcMain.handle(channels.inlineRebind, (_event, id: string, target: InlineTarget) => inline.rebind(id, validateTarget(target)))
  ipcMain.handle(channels.inlineDelete, (_event, id: string) => inline.delete(id))

  ipcMain.handle(channels.list, () => [...sessions.values()].reverse().map(session => session.snapshot()))
  ipcMain.handle(channels.create, async () => register(await storage.request('create', randomUUID())))
  ipcMain.handle(channels.sessionCompact, async (_event, sessionId: string) => {
    const runtime = sessions.get(sessionId)
    if (!runtime) throw new Error('找不到此会话。')
    const signal = shutdown.signal
    const { model } = await auth.chat(signal)
    const snapshot = runtime.snapshot()
    const modelSpec = modelBudget(registry, model)
    const view = await new SlidingWindowStrategy().compact({
      sessionId, snapshot, signal, modelSpec, pinnedMessageIds: [],
    })
    return {
      modelId: model.id, maxInputTokens: modelSpec.maxInputTokens,
      originalTokens: modelSpec.countTokens(snapshot.messages),
      retainedTokens: modelSpec.countTokens(view.messages),
      originalMessages: snapshot.messages.length, retainedMessages: view.messages.length,
    }
  })
  ipcMain.handle(channels.send, async (event, sessionId: string, text: string, mode: SendMode) => {
    if (typeof sessionId !== 'string' || typeof text !== 'string' || !text.trim() ||
        (mode !== 'direct' && mode !== 'subagent')) throw new Error('消息格式无效。')
    const runtime = sessions.get(sessionId)
    if (!runtime) throw new Error('找不到此会话。')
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
      await runtime.append([{ id, kind: 'user', text, timestamp: Date.now() }])
      await loop.run({
        runtime, streamId: sessionId, pinnedMessageIds: [id], modelSpec: modelBudget(registry, selection.model),
        turnContext: { messageId: id, attachments },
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
