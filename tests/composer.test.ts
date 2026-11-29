import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { link, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileMention, mentionAt, parseSlashCommand } from '../src/shared/composer'
import { listWorkspaceFiles, maxAttachmentBytes, resolveFileMentions } from '../src/main/core/workspace/composer-context'

describe('composer commands', () => {
  it('parses message modes, task controls, and standalone commands', () => {
    expect(parseSlashCommand('/SuBaGeNt review\nthis')).toMatchObject({ name: 'subagent', argument: 'review\nthis', valid: true })
    expect(parseSlashCommand('/direct hello')).toMatchObject({ name: 'direct', argument: 'hello', valid: true })
    expect(parseSlashCommand('/steer @Task-12 revise')).toMatchObject({ task: 'Task-12', instruction: 'revise', valid: true })
    for (const name of ['pause', 'resume', 'kill']) {
      expect(parseSlashCommand('/' + name + ' @Task-2 ')).toMatchObject({ name, valid: true })
    }
    for (const name of ['status', 'compact', 'workspace', 'new', 'help']) {
      expect(parseSlashCommand('/' + name)).toMatchObject({ name, valid: true })
    }
  })

  it('rejects missing or unexpected arguments and leaves ordinary text alone', () => {
    for (const input of ['/direct', '/steer @Task-1', '/kill @file.txt', '/pause @Task-1 now', '/status surprise']) {
      expect(parseSlashCommand(input)?.valid).toBe(false)
    }
    expect(parseSlashCommand('show /status')).toBeUndefined()
    expect(parseSlashCommand('/unknown')).toBeUndefined()
  })

  it('finds the whole mention at the caret and quotes paths with spaces', () => {
    expect(mentionAt('see @src/old.ts later', 9)).toEqual({ start: 4, end: 15, query: 'src/' })
    expect(mentionAt('email a@b', 9)).toBeUndefined()
    expect(fileMention('src/my file.ts')).toBe('@"src/my file.ts"')
  })
})

describe('workspace composer files', () => {
  let base: string
  let workspace: string

  beforeEach(async () => {
    base = await mkdtemp(join(tmpdir(), 'harness-composer-'))
    workspace = join(base, 'workspace')
    await mkdir(workspace)
  })

  afterEach(async () => {
    await rm(base, { recursive: true, force: true })
  })

  it('filters excluded directories and limits results after searching', async () => {
    for (const directory of ['.git', 'node_modules', '.pnpm-store', 'src']) {
      await mkdir(join(workspace, directory))
      await writeFile(join(workspace, directory, 'entry.ts'), '')
    }
    await Promise.all(Array.from({ length: 105 }, (_, index) => writeFile(join(workspace, index + '.txt'), '')))
    expect(await listWorkspaceFiles(workspace)).toHaveLength(100)
    expect(await listWorkspaceFiles(workspace, 'entry')).toEqual(['src/entry.ts'])
  })

  it('loads unique UTF-8 files and skips unsafe or unsupported references', async () => {
    const outside = join(base, 'outside.txt')
    await writeFile(outside, 'private')
    await writeFile(join(workspace, 'notes.txt'), 'hello')
    await writeFile(join(workspace, 'my file.txt'), '你好')
    await writeFile(join(workspace, 'binary.txt'), Buffer.from([0, 255]))
    await writeFile(join(workspace, 'huge.txt'), Buffer.alloc(maxAttachmentBytes + 1, 'x'))
    await link(outside, join(workspace, 'hard.txt'))
    await symlink(base, join(workspace, 'escape'), 'junction')
    const input = [
      '@notes.txt', '@notes.txt', '@"my file.txt"', '@Task-1', '@missing.txt', '@binary.txt',
      '@huge.txt', '@../outside.txt', '@..\\outside.txt', '@hard.txt', '@escape/outside.txt',
      '@"' + outside + '"', '@notes.txt:stream',
    ].join(' ')
    expect(await resolveFileMentions(workspace, input)).toEqual([
      { path: 'notes.txt', text: 'hello' }, { path: 'my file.txt', text: '你好' },
    ])
    expect(await listWorkspaceFiles(workspace, 'outside')).toEqual([])
  })
})
