import { execFile } from 'node:child_process'
import { lstat, readdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { fileContents, isMissing, isWorkspaceEntry, workspacePath } from '../tool-registry/workspace-files'
import { same, type Change, type State } from './restore'

const exec = promisify(execFile)
type Snapshot = { files: Map<string, Buffer>; directories: Set<string>; ignoredFiles: Set<string> }

async function inRepository(root: string) {
  for (let path = root; ; path = dirname(path)) {
    try { await lstat(join(path, '.git')); return true }
    catch (error) { if (!isMissing(error)) throw error }
    if (dirname(path) === path) return false
  }
}

export async function captureProject(root: string, signal?: AbortSignal): Promise<Snapshot> {
  const git = await inRepository(root)
  const list = async (args: string[]) => {
    const { stdout } = await exec('git', ['-C', root, 'ls-files', '-z', ...args, '--', '.',
      ':(exclude,glob)**/node_modules/**', ':(exclude,glob)**/.pnpm-store/**'],
      { encoding: 'utf8', windowsHide: true, signal, maxBuffer: 32 * 1024 * 1024 })
    return new Set(stdout.split('\0').filter(Boolean))
  }
  const files = new Map<string, Buffer>()
  const directories = new Set<string>()
  const [included, ignored, ignoredFiles = new Set<string>()] = git ? await Promise.all([
    list(['--cached', '--others', '--exclude-standard']),
    list(['--others', '--ignored', '--exclude-standard', '--directory']),
    list(['--others', '--ignored', '--exclude-standard']),
  ]) : [undefined, undefined]
  for (const file of ignoredFiles) {
    for (let dir = dirname(file); dir !== '.'; dir = dirname(dir)) directories.add(dir.replaceAll('\\', '/'))
  }
  const neededDirs = new Set<string>()
  for (const file of included ?? []) {
    for (let dir = dirname(file); dir !== '.'; dir = dirname(dir)) neededDirs.add(dir.replaceAll('\\', '/'))
  }

  let bytes = 0
  async function visit(parent: string) {
    const entries = await readdir(parent ? await workspacePath(root, parent) : root, { withFileTypes: true })
    for (const entry of entries) {
      signal?.throwIfAborted()
      if (!isWorkspaceEntry(entry.name) || entry.isSymbolicLink()) continue
      const name = parent ? parent + '/' + entry.name : entry.name
      if (entry.isDirectory()) {
        directories.add(name)
        if (ignored?.has(name + '/') && !neededDirs.has(name)) continue
        if (!git && ['dist', 'out', 'build', 'coverage'].includes(entry.name)) continue
        await visit(name)
      } else if (entry.isFile() && (!included || included.has(name))) {
        const target = await workspacePath(root, name)
        const size = (await lstat(target)).size
        if (size + bytes > 64 * 1024 * 1024) throw new Error('命令改动快照超过 64 MiB：' + name)
        const content = await fileContents(target)
        if (content) { files.set(name, content); bytes += content.length }
      }
    }
  }
  await visit('')
  return { files, directories, ignoredFiles }
}

export async function projectChanges(root: string, before: Snapshot, after: Snapshot): Promise<Change[]> {
  const changes: Change[] = []
  const parents = new Set<string>()
  const state = (snap: Snapshot, name: string): State => snap.files.get(name) ?? (snap.directories.has(name) ? 'directory' : undefined)
  for (const name of new Set([...before.files.keys(), ...after.files.keys()])) {
    // Becoming visible after an ignore-rule change does not make an existing file new.
    if (before.ignoredFiles.has(name) && !before.files.has(name)) continue
    const previous = state(before, name)
    let next = state(after, name)
    // An existing file may become ignored during the command. Verify it on disk.
    if (next === undefined && Buffer.isBuffer(previous)) {
      try { next = await fileContents(await workspacePath(root, name)) }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOTDIR') throw error }
    }
    if (same(previous, next)) continue
    changes.push({ path: name, before: previous, after: next })
    for (let dir = dirname(name); dir !== '.'; dir = dirname(dir)) parents.add(dir.replaceAll('\\', '/'))
  }
  for (const path of parents) {
    if (before.files.has(path) || after.files.has(path)) continue
    const previous = state(before, path), next = state(after, path)
    if (!same(previous, next)) changes.push({ path, before: previous, after: next })
  }
  return changes
}
