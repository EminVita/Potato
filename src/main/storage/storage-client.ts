import { randomUUID } from 'node:crypto'
import { open, rename, rm } from 'node:fs/promises'
import { Worker } from 'node:worker_threads'
import type { Operation, StorageOperations, WorkerReply } from './protocol'

export class StorageClient {
  private nextId = 0
  private failure?: Error
  private readonly pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>()
  private readonly worker: Worker

  constructor(databasePath: string) {
    this.worker = new Worker(new URL('./sqlite-worker.js', import.meta.url), { workerData: databasePath })
    this.worker.on('message', (reply: WorkerReply) => {
      const pending = this.pending.get(reply.id)
      if (!pending) return
      this.pending.delete(reply.id)
      if (reply.ok) pending.resolve(reply.result)
      else pending.reject(new Error(reply.error))
    })
    this.worker.on('error', error => this.fail(error))
    this.worker.on('exit', code => this.fail(new Error('SQLite worker exited with code ' + code)))
  }

  request<K extends Operation>(operation: K, ...args: StorageOperations[K]['args']): Promise<StorageOperations[K]['result']> {
    if (this.failure) return Promise.reject(this.failure)
    const id = ++this.nextId
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve: value => resolve(value as StorageOperations[K]['result']), reject })
      try {
        this.worker.postMessage({ id, operation, args })
      } catch (error) {
        this.pending.delete(id)
        reject(error)
      }
    })
  }

  async exportJsonl(destination: string): Promise<void> {
    const throughSeq = await this.request('lastSequence')
    const temporary = destination + '.' + randomUUID() + '.tmp'
    try {
      const file = await open(temporary, 'wx')
      try {
        let cursor = 0
        while (cursor < throughSeq) {
          const events = await this.request('events', cursor, throughSeq)
          if (!events.length) break
          await file.writeFile(events.map(event => JSON.stringify(event) + '\n').join(''))
          cursor = events[events.length - 1].seq
        }
      } finally {
        await file.close()
      }
      await rename(temporary, destination)
    } finally {
      await rm(temporary, { force: true })
    }
  }

  async close(): Promise<void> {
    this.fail(new Error('SQLite worker closed'))
    await this.worker.terminate()
  }

  private fail(error: Error): void {
    this.failure ??= error
    for (const pending of this.pending.values()) pending.reject(this.failure)
    this.pending.clear()
  }
}
