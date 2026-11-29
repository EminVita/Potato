import { lstat, mkdir, rmdir, readdir, rm } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { fileContents, isWorkspaceEntry, replaceFile, workspacePath } from '../tool-registry/workspace-files'

function sameContent(left: Buffer | undefined, right: Buffer | undefined): boolean {
  return left === undefined ? right === undefined : right !== undefined && left.equals(right)
}

export class Checkpoint {
  private readonly baseline = new Map<string, Buffer>()
  private readonly writes = new Map<string, { path: string; content: Buffer | undefined }>()
  private readonly directories = new Map<string, { path: string; exists: boolean }>()
  private constructor(private readonly root: string, private readonly onChange: () => void) {}

  static async capture(workspace: string, signal: AbortSignal, onChange: () => void): Promise<Checkpoint> {
    const root = await workspacePath(workspace, '.', true)
    const checkpoint = new Checkpoint(root, onChange)
    const limit = 64 * 1024 * 1024
    let capturedBytes = 0
    async function visit(directory: string) {
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        signal.throwIfAborted()
        if (!isWorkspaceEntry(entry.name)) continue
        const path = join(directory, entry.name)
        if (entry.isDirectory()) await visit(path)
        if (entry.isFile()) {
          const stat = await lstat(path)
          if (!stat.isFile() || stat.nlink !== 1) continue
          if (capturedBytes + stat.size > limit) throw new Error('工作区快照超过 64 MiB。')
          const content = await fileContents(path)
          if (!content) continue
          capturedBytes += content.length
          if (capturedBytes > limit) throw new Error('工作区快照超过 64 MiB。')
          checkpoint.baseline.set(checkpoint.key(path), content)
        }
      }
    }
    await visit(root)
    signal.throwIfAborted()
    return checkpoint
  }

  private key(path: string): string {
    const name = relative(this.root, path)
    return process.platform === 'win32' ? name.toLowerCase() : name
  }

  modifiedFiles(): string[] {
    return [...this.writes.values()].map(({ path }) => relative(this.root, path))
  }

  async checkWrite(path: string): Promise<void> {
    const key = this.key(path)
    const write = this.writes.get(key)
    const expected = write ? write.content : this.baseline.get(key)
    if (!sameContent(await fileContents(path), expected)) {
      throw new Error('工作区文件有其他改动：' + relative(this.root, path))
    }
  }

  recordWrite(path: string, content: Buffer | undefined): void {
    const key = this.key(path)
    if (sameContent(content, this.baseline.get(key))) this.writes.delete(key)
    else this.writes.set(key, { path, content })
    this.onChange()
  }

  recordDirectory(path: string, exists: boolean): void {
    const key = this.key(path)
    const change = this.directories.get(key)
    if (change && change.exists !== exists) this.directories.delete(key)
    else this.directories.set(key, { path, exists })
  }

  discardUnmodified(): void {
    for (const key of this.baseline.keys()) {
      if (!this.writes.has(key)) this.baseline.delete(key)
    }
  }

  async restore(): Promise<void> {
    if (await workspacePath(this.root, '.', true) !== this.root) throw new Error('Workspace root changed')
    for (const { path } of this.writes.values()) {
      await workspacePath(this.root, relative(this.root, path))
      await this.checkWrite(path)
    }
    const directories = [...this.directories.entries()]
      .sort(([, left], [, right]) => left.path.length - right.path.length)
    for (const [key, { path, exists }] of directories) {
      if (exists) continue
      await mkdir(await workspacePath(this.root, relative(this.root, path)))
      this.directories.delete(key)
    }
    for (const [key, { path }] of this.writes) {
      const original = this.baseline.get(key)
      if (original === undefined) {
        await this.checkWrite(path)
        await rm(path)
      } else {
        await replaceFile(path, original, () => {}, async () => {
          await workspacePath(this.root, relative(this.root, path))
          await this.checkWrite(path)
        })
      }
      this.writes.delete(key)
      this.onChange()
    }
    for (const [key, { path, exists }] of directories.reverse()) {
      if (!exists) continue
      await rmdir(await workspacePath(this.root, relative(this.root, path)))
      this.directories.delete(key)
    }
  }
}
