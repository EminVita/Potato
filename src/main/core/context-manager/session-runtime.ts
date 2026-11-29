import type { Message, ReadonlySessionSnapshot } from '../../../shared/protocol'

export type PersistCommit = (snapshot: ReadonlySessionSnapshot, appended: readonly Message[]) => Promise<void>

export class SessionRuntime {
  private current: ReadonlySessionSnapshot
  private tail = Promise.resolve()

  constructor(snapshot: ReadonlySessionSnapshot, private readonly persist: PersistCommit) {
    this.current = Object.freeze({
      ...snapshot,
      messages: Object.freeze(snapshot.messages.map(message => Object.freeze({ ...message }))),
    })
  }

  snapshot(): ReadonlySessionSnapshot {
    return this.current
  }

  append(messages: readonly Message[]): Promise<ReadonlySessionSnapshot> {
    const appended = messages.map(message => Object.freeze({ ...message }))
    const operation = this.tail.then(async () => {
      if (!appended.length) return this.current
      const all = [...this.current.messages, ...appended]
      if (new Set(all.map(message => message.id)).size !== all.length) {
        throw new Error('Duplicate message ID')
      }
      const next = Object.freeze({
        ...this.current,
        revision: this.current.revision + 1,
        messages: Object.freeze(all),
      })
      await this.persist(next, Object.freeze(appended))
      this.current = next
      return next
    })
    this.tail = operation.then(() => {}, () => {})
    return operation
  }
}
