import { create } from 'zustand'
import type { AgentEvent, HarnessApi, ReadonlySessionSnapshot } from '../shared/protocol'

declare global {
  interface Window { harness: HarnessApi }
}

interface SessionState {
  sessions: ReadonlySessionSnapshot[]
  selected?: string
  drafts: Record<string, string>
  replace(sessions: ReadonlySessionSnapshot[]): void
  select(id: string): void
  upsert(session: ReadonlySessionSnapshot): void
  apply(events: AgentEvent[]): void
  clear(id: string): void
}

export const useSessions = create<SessionState>(set => ({
  sessions: [], drafts: {},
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
    for (const event of events) {
      if (event.type === 'text_delta') drafts[event.streamId] = (drafts[event.streamId] ?? '') + event.text
      if (event.type === 'turn_start' && drafts[event.streamId]) drafts[event.streamId] += '\n\n'
    }
    return { drafts }
  }),
  clear: id => set(state => {
    const drafts = { ...state.drafts }
    delete drafts[id]
    return { drafts }
  }),
}))
