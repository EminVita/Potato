import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { ModelUsage } from '../../shared/protocol'

export class UsageRecorder {
  private readonly pending = new Map<string, { sessionId: string; row: ModelUsage }>()

  constructor(private readonly save: (row: ModelUsage) => Promise<string>,
    private readonly publish: (sessionId: string, row: ModelUsage) => void,
    private readonly directory?: string) {}

  async resume() {
    if (!this.directory) return
    const dir = this.directory
    const names = await readdir(dir).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') console.error('无法读取待保存的用量目录', error)
      return []
    })
    for (const name of names.filter(name => /^[0-9a-f-]{36}\.json$/i.test(name))) {
      try {
        const item = JSON.parse(await readFile(join(dir, name), 'utf8')) as { sessionId: string; row: ModelUsage }
        if (name !== item.row.id + '.json' || typeof item.sessionId !== 'string') continue
        this.pending.set(item.row.id, { sessionId: item.sessionId, row: { ...item.row, unsaved: true } })
        await this.record(item.row, () => item.sessionId)
      } catch (error) { console.error('无法恢复待保存的用量记录', error) }
    }
  }

  unsaved(sessionId: string) {
    return [...this.pending.values()].filter(item => item.sessionId === sessionId).map(item => item.row)
  }

  async record(row: ModelUsage, owner: () => string | undefined) {
    const attempt = async (index: number) => {
      let sessionId: string
      try { sessionId = await this.save(row) }
      catch {
        const id = owner()
        if (!id) return
        const missing = { ...row, unsaved: true }
        if (index === 0 && this.directory) {
          try {
            await mkdir(this.directory, { recursive: true })
            const path = join(this.directory, row.id + '.json')
            await writeFile(path + '.tmp', JSON.stringify({ sessionId: id, row }), { mode: 0o600 })
            await rename(path + '.tmp', path)
          } catch (error) { console.error('无法暂存用量，将在内存中重试', error) }
        }
        this.pending.set(row.id, { sessionId: id, row: missing })
        this.publish(id, missing)
        const delay = [250, 1000, 4000][index]
        if (delay) setTimeout(() => { void attempt(index + 1) }, delay).unref()
        return
      }
      if (this.directory && (index > 0 || this.pending.has(row.id))) {
        await rm(join(this.directory, row.id + '.json'), { force: true })
          .catch(error => console.error('无法清理已保存的用量记录', error))
      }
      this.pending.delete(row.id)
      this.publish(sessionId, row)
    }
    await attempt(0)
  }
}
