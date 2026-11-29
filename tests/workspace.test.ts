import { mkdtemp, mkdir, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { Checkpoint } from '../src/main/core/subagent-manager/checkpoint'
import { createWorkspaceRegistry } from '../src/main/core/tool-registry/workspace-files'
import { SharedWorkspaceWriteLock } from '../src/main/core/tool-registry/workspace-write-lock'
import { WorkspaceService } from '../src/main/core/workspace/workspace-service'

let temporary: string
let workspace: string
beforeEach(async () => {
  temporary = await realpath(await mkdtemp(join(tmpdir(), 'harness-workspace-')))
  workspace = join(temporary, 'workspace')
  await mkdir(workspace)
})
afterEach(() => rm(temporary, { recursive: true, force: true }))

it('creates directories recursively and rejects invalid paths and links', async () => {
  const registry = createWorkspaceRegistry(new SharedWorkspaceWriteLock())
  const context = { workspace, signal: new AbortController().signal }
  await registry.execute('create_dir', { path: 'sandbox-test/nested' }, context)
  expect(await readdir(join(workspace, 'sandbox-test'))).toEqual(['nested'])
  await symlink(temporary, join(workspace, 'outside'), 'junction')
  for (const path of ['../escape', temporary, 'bad/illegal?', 'outside/escape']) {
    await expect(registry.execute('create_dir', { path }, context)).rejects.toThrow()
  }
  expect(await readdir(workspace)).toEqual(['outside', 'sandbox-test'])
})

it('rolls back implicit and explicit directories, writes, and deletions', async () => {
  const registry = createWorkspaceRegistry(new SharedWorkspaceWriteLock())
  const signal = new AbortController().signal
  await mkdir(join(workspace, 'original'))
  await writeFile(join(workspace, 'original', 'file.txt'), 'original')
  const checkpoint = await Checkpoint.capture(workspace, signal, () => {})
  const context = { workspace, signal, checkpoint }
  await registry.execute('write_file', { path: 'new/nested/file.txt', text: 'new' }, context)
  await registry.execute('run_shell', { command: 'write', path: 'new/shell/other.txt', text: 'shell' }, context)
  await registry.execute('run_shell', { command: 'mkdir', path: 'new/empty' }, context)
  await registry.execute('run_shell', { command: 'rm', path: 'original/file.txt' }, context)
  await registry.execute('run_shell', { command: 'rm', path: 'original' }, context)
  expect(await readFile(join(workspace, 'new/nested/file.txt'), 'utf8')).toBe('new')
  await checkpoint.restore()
  expect(await readdir(workspace)).toEqual(['original'])
  expect(await readFile(join(workspace, 'original/file.txt'), 'utf8')).toBe('original')
})

it('initializes the sandbox, validates selections, and persists selection and reset', async () => {
  const userData = join(temporary, 'user-data')
  const service = new WorkspaceService(userData, '')
  const sandbox = join(userData, 'sandbox-workspace')
  expect(service.get()).toEqual({ path: sandbox, isSandbox: true })
  expect(await readdir(sandbox)).toEqual([])
  expect(() => service.select(join(temporary, 'missing'))).toThrow()
  const file = join(temporary, 'file')
  await writeFile(file, '')
  expect(() => service.select(file)).toThrow()
  expect(new WorkspaceService(userData, workspace).get()).toEqual({ path: workspace, isSandbox: false })
  expect(service.select(workspace)).toEqual({ path: workspace, isSandbox: false })
  expect(new WorkspaceService(userData, '').get()).toEqual(service.get())
  expect(service.resetSandbox()).toEqual({ path: sandbox, isSandbox: true })
  expect(new WorkspaceService(userData, workspace).get()).toEqual(service.get())
})
