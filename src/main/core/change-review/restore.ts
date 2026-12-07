import { lstat, mkdir, readdir, rmdir, unlink } from 'node:fs/promises'
import { resolve, join } from 'node:path'
import { fileContents, isMissing, replaceFile, workspacePath } from '../tool-registry/workspace-files'

export type State = Buffer | 'directory' | undefined
export type Change = { path: string; before: State; after: State }
export const same = (a: State, b: State) => Buffer.isBuffer(a) && Buffer.isBuffer(b) ? a.equals(b) : a === b

export class WorkspaceRestore {
  constructor(private readonly workspace: string) {}

  private async inspect(path: string): Promise<{ target: string; state: State }> {
    const target = await workspacePath(this.workspace, path)
    const stat = await lstat(target).catch(error => {
      if (!isMissing(error)) throw error
    })
    return { target, state: stat?.isDirectory() ? 'directory' : stat ? await fileContents(target) : undefined }
  }

  private async apply(path: string, expected: State, desired: State) {
    const verify = async () => {
      const current = await this.inspect(path)
      if (!same(current.state, expected)) throw new Error('文件已被其他操作修改，无法撤销：' + path)
      return current.target
    }
    const target = await verify()
    if (Buffer.isBuffer(desired)) {
      await replaceFile(target, desired, () => {}, async () => { await verify() })
    } else if (desired === 'directory') {
      await mkdir(target)
    } else if (expected === 'directory') await rmdir(target)
    else await unlink(target)
  }

  async restore(changes: Change[]) {
    const key = (path: string) => process.platform === 'win32' ? path.toLowerCase() : path
    const removed = new Set(changes.filter(c => c.before === undefined).map(c => key(resolve(this.workspace, c.path))))
    for (const { path, before, after } of changes) {
      if (after === 'directory' && before !== 'directory') {
        const target = await workspacePath(this.workspace, path)
        for (const name of await readdir(target)) {
          if (!removed.has(key(join(target, name)))) throw new Error('目录中有其他改动：' + join(path, name))
        }
      }
      let current: State
      try { current = (await this.inspect(path)).state }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOTDIR' || after !== undefined) throw error
      }
      if (!same(current, after)) throw new Error('工作区文件有其他改动，未执行撤销：' + path)
    }
    const remove: Change[] = [], write: Change[] = []
    for (const c of changes) {
      if (c.before === undefined) remove.push(c)
      else if (c.after !== undefined && (c.after === 'directory') !== (c.before === 'directory')) {
        remove.push({ ...c, before: undefined })
        write.push({ ...c, after: undefined })
      } else write.push(c)
    }
    remove.sort((a, b) => b.path.length - a.path.length)
    write.sort((a, b) => a.path.length - b.path.length)
    const applied: Change[] = []
    try {
      for (const change of [...remove, ...write]) {
        await this.apply(change.path, change.after, change.before)
        applied.push(change)
      }
    } catch (error) {
      const failed: string[] = []
      for (const change of applied.reverse()) {
        try { await this.apply(change.path, change.before, change.after) }
        catch { failed.push(change.path) }
      }
      if (failed.length) throw new Error('撤销未完成，部分文件无法恢复，请检查：' + failed.join('、'), { cause: error })
      throw error
    }
  }
}
