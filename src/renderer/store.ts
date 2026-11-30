import { create } from 'zustand'
import type { AgentEvent, HarnessApi, ReadonlySessionSnapshot } from '../shared/protocol'

declare global {
  interface Window { harness: HarnessApi }
}

interface SessionState {
  sessions: ReadonlySessionSnapshot[]
  selected?: string
  drafts: Record<string, string>
  commands: Record<string, { callId: string; text: string }>
  replace(sessions: ReadonlySessionSnapshot[]): void
  select(id: string): void
  upsert(session: ReadonlySessionSnapshot): void
  apply(events: AgentEvent[]): void
  clear(id: string): void
}

export const useSessions = create<SessionState>(set => ({
  sessions: [], drafts: {}, commands: {},
  replace: sessions => set(state => ({
    sessions, selected: sessions.some(session => session.sessionId === state.selected)
      ? state.selected : sessions[0]?.sessionId,
  })),
  select: selected => set({ selected }),
  upsert: session => set(state => ({
    sessions: state.sessions.some(item => item.sessionId === session.sessionId)
      ? state.sessions.map(item => item.sessionId === session.sessionId ? session : item)
      : [session, ...state.sessions],
  })),
  apply: events => set(state => {
    const drafts = { ...state.drafts }
    const commands = { ...state.commands }
    for (const event of events) {
      if (event.type === 'text_delta') drafts[event.streamId] = (drafts[event.streamId] ?? '') + event.text
      if (event.type === 'turn_start' && drafts[event.streamId]) drafts[event.streamId] += '\n\n'
      if (event.type === 'command_output') {
        const previous = commands[event.streamId]
        commands[event.streamId] = {
          callId: event.callId,
          text: ((previous?.callId === event.callId ? previous.text : '') + event.text).slice(-24_000),
        }
      }
    }
    return { drafts, commands }
  }),
  clear: id => set(state => {
    const drafts = { ...state.drafts }
    const commands = { ...state.commands }
    delete drafts[id]
    delete commands[id]
    return { drafts, commands }
  }),
}))
