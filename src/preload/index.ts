import { contextBridge, ipcRenderer } from 'electron'
import type { IpcRendererEvent } from 'electron'
import { channels, type AgentEvent, type CommandApproval, type InlineEvent, type HarnessApi, type SubagentSnapshot } from '../shared/protocol'

const api: HarnessApi = {
  usageList: id => ipcRenderer.invoke(channels.usageList, id),
  onUsage(listener) {
    const receive = (_: IpcRendererEvent, ...args: Parameters<typeof listener>) => listener(...args)
    ipcRenderer.on(channels.usageChanged, receive)
    return () => ipcRenderer.removeListener(channels.usageChanged, receive)
  },
  manageUsage: () => ipcRenderer.invoke(channels.manageUsage),
  modelPrompts: () => ipcRenderer.invoke(channels.modelPrompts),
  chooseWorkerModel: (...args) => ipcRenderer.invoke(channels.modelRespond, ...args),
  onModelPrompts(listener) {
    const receive = (_: IpcRendererEvent, items: Parameters<typeof listener>[0]) => listener(items)
    ipcRenderer.on(channels.modelChanged, receive)
    return () => ipcRenderer.removeListener(channels.modelChanged, receive)
  },
  copyMessage: text => ipcRenderer.invoke(channels.copyMessage, text),
  reviewSource: (...args) => ipcRenderer.invoke(channels.reviewSource, ...args),
  getChangeReview: sessionId => ipcRenderer.invoke(channels.reviewGet, sessionId),
  previewChanges: (...args) => ipcRenderer.invoke(channels.reviewPreview, ...args),
  revertChanges: (...args) => ipcRenderer.invoke(channels.reviewRevert, ...args),
  onChangeReview(listener) {
    const receive = (_event: IpcRendererEvent, sessionId: string) => listener(sessionId)
    ipcRenderer.on(channels.reviewChanged, receive)
    return () => ipcRenderer.removeListener(channels.reviewChanged, receive)
  },
  listCommandApprovals: () => ipcRenderer.invoke(channels.approvalsList),
  respondToCommandApproval: (id, allowed) => ipcRenderer.invoke(channels.approvalRespond, id, allowed),
  onCommandApprovals(listener) {
    const receive = (_event: IpcRendererEvent, requests: CommandApproval[]) => listener(requests)
    ipcRenderer.on(channels.approvalsChanged, receive)
    return () => ipcRenderer.removeListener(channels.approvalsChanged, receive)
  },
  inlineList: (...args) => ipcRenderer.invoke(channels.inlineList, ...args),
  inlineCreate: (...args) => ipcRenderer.invoke(channels.inlineCreate, ...args),
  inlineReply: (...args) => ipcRenderer.invoke(channels.inlineReply, ...args),
  inlineCancel: (...args) => ipcRenderer.invoke(channels.inlineCancel, ...args),
  inlineRetry: (...args) => ipcRenderer.invoke(channels.inlineRetry, ...args),
  inlineResolve: (...args) => ipcRenderer.invoke(channels.inlineResolve, ...args),
  inlineRebind: (...args) => ipcRenderer.invoke(channels.inlineRebind, ...args),
  inlineDelete: (...args) => ipcRenderer.invoke(channels.inlineDelete, ...args),
  onInlineStream(listener) {
    const receive = (_event: IpcRendererEvent, events: InlineEvent[]) => listener(events)
    ipcRenderer.on(channels.inlineStream, receive)
    return () => ipcRenderer.removeListener(channels.inlineStream, receive)
  },
  readLinkedFile: path => ipcRenderer.invoke(channels.readLinkedFile, path),
  openWebLink: href => ipcRenderer.invoke(channels.openWebLink, href),
  searchWorkspace: query => ipcRenderer.invoke(channels.searchWorkspace, query),
  workspaceFiles: query => ipcRenderer.invoke(channels.workspaceFiles, query),
  onContextBusy(listener) {
    const receive = (_event: IpcRendererEvent, id: string, busy: boolean) => listener(id, busy)
    ipcRenderer.on(channels.contextBusy, receive)
    return () => ipcRenderer.removeListener(channels.contextBusy, receive)
  },
  contextMeter: id => ipcRenderer.invoke(channels.sessionMeter, id),
  compactSession: id => ipcRenderer.invoke(channels.sessionCompact, id),
  getWorkspace: () => ipcRenderer.invoke(channels.workspaceGet),
  selectWorkspace: () => ipcRenderer.invoke(channels.workspaceSelect),
  resetWorkspace: () => ipcRenderer.invoke(channels.workspaceReset),
  authStatus: () => ipcRenderer.invoke(channels.authStatus),
  authLogin: () => ipcRenderer.invoke(channels.authLogin),
  authSelectModel: modelId => ipcRenderer.invoke(channels.authSelectModel, modelId),
  list: () => ipcRenderer.invoke(channels.list),
  create: () => ipcRenderer.invoke(channels.create),
  send: (sessionId, text, mode) => ipcRenderer.invoke(channels.send, sessionId, text, mode),
  listSubagents: () => ipcRenderer.invoke(channels.subagentList),
  inspectSubagent: id => ipcRenderer.invoke(channels.subagentInspect, id),
  steerSubagent: (id, instruction) => ipcRenderer.invoke(channels.subagentSteer, id, instruction),
  pauseSubagent: id => ipcRenderer.invoke(channels.subagentPause, id),
  resumeSubagent: id => ipcRenderer.invoke(channels.subagentResume, id),
  killSubagent: id => ipcRenderer.invoke(channels.subagentKill, id),
  previewCheckpoint: id => ipcRenderer.invoke(channels.checkpointPreview, id),
  rollbackSubagent: (...args) => ipcRenderer.invoke(channels.subagentRollback, ...args),
  onSubagentState(listener) {
    const receive = (_event: IpcRendererEvent, snapshot: SubagentSnapshot) => listener(snapshot)
    ipcRenderer.on(channels.subagentState, receive)
    return () => ipcRenderer.removeListener(channels.subagentState, receive)
  },
  onStream(listener) {
    const receive = (_event: IpcRendererEvent, events: AgentEvent[]) => listener(events)
    ipcRenderer.on(channels.stream, receive)
    return () => ipcRenderer.removeListener(channels.stream, receive)
  },
}
contextBridge.exposeInMainWorld('harness', api)
