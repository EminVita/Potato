import { WorkspaceRestore, same, type Change, type State } from '../change-review/restore'
import { displayDiff } from '../change-review/change-journal'
import { lstat, readdir } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { fileContents, isWorkspaceEntry, workspacePath } from '../tool-registry/workspace-files'

export class Checkpoint {
  private readonly baseline = new Map<string, Buffer>()
  private readonly edits = new Map<string, Change>()
  private version = 0
  get revision() { return this.version }
  private commandEdited = false
  get needsReview() { return this.commandEdited }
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
    return [...this.edits.values()].map(change => change.path)
  }

  async checkWrite(path: string): Promise<void> {
    const key = this.key(path)
    const edit = this.edits.get(key)
    if (!same(await fileContents(path), edit ? edit.after : this.baseline.get(key))) {
      throw new Error('工作区文件有其他改动：' + relative(this.root, path))
    }
  }

  private record(path: string, before: State, after: State) {
    this.version++
    const key = this.key(path)
    const previous = this.edits.get(key)
    const original = previous && same(previous.after, before) ? previous.before : before
    if (same(original, after)) this.edits.delete(key)
    else this.edits.set(key, { path: relative(this.root, path), before: original, after })
  }

  recordWrite(path: string, content: Buffer | undefined) {
    const key = this.key(path)
    const previous = this.edits.get(key)
    this.record(path, previous ? previous.after : this.baseline.get(key), content)
    this.onChange()
  }

  recordDirectory(path: string, exists: boolean) {
    this.record(path, exists ? undefined : 'directory', exists ? 'directory' : undefined)
    this.onChange()
  }

  recordCommand(changes: Change[]) {
    for (const c of changes) {
      const path = join(this.root, c.path)
      this.record(path, c.before, c.after)
      if (!this.edits.has(this.key(path))) {
        if (Buffer.isBuffer(c.after)) this.baseline.set(this.key(path), c.after)
        else this.baseline.delete(this.key(path))
      }
    }
    if (changes.length) { this.commandEdited = true; this.onChange() }
  }

  discardUnmodified() {
    this.baseline.clear()
  }

  preview() {
    return [...this.edits.values()].map(c => ({ path: c.path, diff: displayDiff({ path: c.path, before: c.after, after: c.before }) }))
  }

  async restore() {
    const changes = [...this.edits.values()]
    await new WorkspaceRestore(this.root).restore(changes)
    this.version++
    this.edits.clear()
    this.onChange()
    return changes.map(c => ({ ...c, path: c.path.replaceAll('\\', '/'), before: c.after, after: c.before }))
  }
}
