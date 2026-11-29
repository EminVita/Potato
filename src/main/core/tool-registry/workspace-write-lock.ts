import { realpath } from 'node:fs/promises'
import { resolve } from 'node:path'
import type { WorkspaceWriteLock } from './tool-registry'

export class SharedWorkspaceWriteLock implements WorkspaceWriteLock {
  private readonly tails = new Map<string, Promise<void>>()

  async withWriteLock<T>(workspace: string, signal: AbortSignal, action: () => Promise<T>): Promise<T> {
    signal.throwIfAborted()
    const root = resolve(await realpath(workspace))
    const key = process.platform === 'win32' ? root.toLowerCase() : root
    const previous = this.tails.get(key) ?? Promise.resolve()
    let release!: () => void
    const tail = previous.then(() => new Promise<void>(resolve => { release = resolve }))
    this.tails.set(key, tail)
    await previous
    try {
      signal.throwIfAborted()
      return await action()
    } finally {
      release()
      if (this.tails.get(key) === tail) this.tails.delete(key)
    }
  }
}
