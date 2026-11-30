import { contextBridge, ipcRenderer } from 'electron'
import type { IpcRendererEvent } from 'electron'
import { channels, type AgentEvent, type CommandApproval, type InlineEvent, type HarnessApi, type SubagentSnapshot } from '../shared/protocol'

const api: HarnessApi = {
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
  workspaceFiles: query => ipcRenderer.invoke(channels.workspaceFiles, query),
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
  rollbackSubagent: id => ipcRenderer.invoke(channels.subagentRollback, id),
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
