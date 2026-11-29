import { constants } from 'node:fs'
import { lstat, open, readdir } from 'node:fs/promises'
import { matchesQuery, mentionedFiles } from '../../../shared/composer'
import { isWorkspaceEntry, workspacePath } from '../tool-registry/workspace-files'

export const maxAttachmentBytes = 16 * 1024
const maxAttachments = 8

export async function listWorkspaceFiles(workspace: string, query = ''): Promise<string[]> {
  const root = await workspacePath(workspace, '.', true)
  const results: string[] = []
  const directories = ['']
  for (let index = 0; index < directories.length && results.length < 100; index++) {
    const directory = directories[index]
    let entries
    try {
      const path = directory ? await workspacePath(root, directory) : root
      entries = await readdir(path, { withFileTypes: true })
    } catch {
      continue
    }
    entries.sort((left, right) => left.name.localeCompare(right.name))
    for (const entry of entries) {
      if (!isWorkspaceEntry(entry.name)) continue
      const relative = directory ? directory + '/' + entry.name : entry.name
      if (entry.isDirectory()) directories.push(relative)
      if (entry.isFile() && matchesQuery(relative, query)) {
        try {
          await workspacePath(root, relative)
          results.push(relative)
        } catch {
          continue
        }
        if (results.length === 100) break
      }
    }
  }
  return results
}

async function readAttachment(workspace: string, path: string): Promise<string | undefined> {
  const target = await workspacePath(workspace, path)
  const before = await lstat(target)
  if (!before.isFile() || before.nlink !== 1 || before.size > maxAttachmentBytes) return
  const file = await open(target, constants.O_RDONLY |
    (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const stat = await file.stat()
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > maxAttachmentBytes ||
        stat.dev !== before.dev || stat.ino !== before.ino ||
        await workspacePath(workspace, path) !== target) return
    const current = await lstat(target)
    if (!current.isFile() || current.nlink !== 1 || current.dev !== stat.dev || current.ino !== stat.ino) return
    const buffer = Buffer.alloc(maxAttachmentBytes + 1)
    let length = 0
    while (length < buffer.length) {
      const { bytesRead } = await file.read(buffer, length, buffer.length - length, length)
      if (!bytesRead) break
      length += bytesRead
    }
    if (length > maxAttachmentBytes) return
    const text = new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, length))
    if (!/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(text)) return text
  } finally {
    await file.close()
  }
}

export async function resolveFileMentions(workspace: string, text: string) {
  const files: { path: string; text: string }[] = []
  for (const path of mentionedFiles(text)) {
    try {
      const content = await readAttachment(workspace, path)
      if (content === undefined) continue
      files.push({ path, text: content })
      if (files.length === maxAttachments) break
    } catch {
      // Missing, unsupported, and out-of-workspace paths are ignored.
    }
  }
  return files
}
