import { execFileSync } from 'node:child_process'
import { vi } from 'vitest'
import { WorkspaceRestore } from '../src/main/core/change-review/restore'
import { mkdtemp, mkdir, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { Checkpoint } from '../src/main/core/subagent-manager/checkpoint'
import { createWorkspaceRegistry } from '../src/main/core/tool-registry/workspace-files'
import { SharedWorkspaceWriteLock } from '../src/main/core/tool-registry/workspace-write-lock'
import { WorkspaceService } from '../src/main/core/workspace/workspace-service'
import { ChangeJournal } from '../src/main/core/change-review/change-journal'

let temporary: string
let workspace: string
beforeEach(async () => {
  temporary = await realpath(await mkdtemp(join(tmpdir(), 'harness-workspace-')))
  workspace = join(temporary, 'workspace')
  await mkdir(workspace)
})
afterEach(() => rm(temporary, { recursive: true, force: true }))

it('reviews net changes and rolls back to before B across overlapping and distinct files', async () => {
  await writeFile(join(workspace, 'a.txt'), 'user edit\n')
  await writeFile(join(workspace, 'keep.txt'), 'pre-existing change\n')
  const lock = new SharedWorkspaceWriteLock()
  const registry = createWorkspaceRegistry(lock)
  const journal = new ChangeJournal(workspace, 'turn')
  const signal = new AbortController().signal
  const write = (path: string, text: string) => registry.execute('write_file', { path, text }, { workspace, signal, journal })
  await write('a.txt', 'A\n')
  await write('new/b.txt', 'B\n')
  await write('a.txt', 'C\n')
  const restored = ChangeJournal.fromStored(JSON.parse(JSON.stringify(journal.stored())), () => {})
  const view = restored.view()
  expect(view).toEqual(journal.view())
  expect(view.files.map(file => [file.path, file.status])).toEqual([['a.txt', 'modified'], ['new/b.txt', 'added']])
  expect(view.files[0].diff).toContain('-user edit\n+C')
  expect(view.steps.map(step => step.paths)).toEqual([['a.txt'], ['new', 'new/b.txt'], ['a.txt']])
  await lock.withWriteLock(workspace, signal, () => restored.revert(view.turnId, view.version,
    { kind: 'before', stepId: view.steps[1].id }))
  expect(await readFile(join(workspace, 'a.txt'), 'utf8')).toBe('A\n')
  expect(await readFile(join(workspace, 'keep.txt'), 'utf8')).toBe('pre-existing change\n')
  expect(await readdir(workspace)).toEqual(['a.txt', 'keep.txt'])
  expect(restored.view().steps).toEqual([view.steps[0]])

  const current = restored.view()
  await restored.revert(current.turnId, current.version, { kind: 'file', path: 'a.txt' })
  expect(await readFile(join(workspace, 'a.txt'), 'utf8')).toBe('user edit\n')
  expect(restored.view().files).toEqual([])
  expect(restored.view().steps.at(-1)?.label).toBe('撤销文件')
})

it('rejects stale or conflicting rollback before modifying any file', async () => {
  const registry = createWorkspaceRegistry(new SharedWorkspaceWriteLock())
  const journal = new ChangeJournal(workspace, 'turn')
  const context = { workspace, journal, signal: new AbortController().signal }
  for (const path of ['a.txt', 'b.txt']) {
    await registry.execute('write_file', { path, text: 'agent\n' }, context)
  }
  const view = journal.view()
  const action = { kind: 'before', stepId: view.steps[0].id } as const
  await expect(journal.revert(view.turnId, view.version - 1, action)).rejects.toThrow('改动列表已更新')
  await writeFile(join(workspace, 'b.txt'), 'external edit\n')
  await expect(journal.revert(view.turnId, view.version, action)).rejects.toThrow('b.txt')
  expect(await readFile(join(workspace, 'a.txt'), 'utf8')).toBe('agent\n')
  expect(await readFile(join(workspace, 'b.txt'), 'utf8')).toBe('external edit\n')
  expect(journal.view()).toEqual(view)
})

it('shows only current-turn files and keeps earlier steps available to roll back', async () => {
  const registry = createWorkspaceRegistry(new SharedWorkspaceWriteLock())
  const journal = new ChangeJournal(workspace, 'turn-a')
  const context = { workspace, journal, signal: new AbortController().signal }
  const write = (path: string, text: string) => registry.execute('write_file', { path, text }, context)
  await write('a.txt', 'A')
  await journal.beginTurn('turn-b')
  await write('a.txt', 'B')
  await journal.beginTurn('turn-c')
  await write('c.txt', 'C')
  const view = journal.view()
  expect(view.files.map(file => file.path)).toEqual(['c.txt'])
  expect(view.steps).toHaveLength(3)
  await journal.revert(view.turnId, view.version, { kind: 'before', stepId: view.steps[1].id })
  expect(await readFile(join(workspace, 'a.txt'), 'utf8')).toBe('A')
  expect(await readdir(workspace)).toEqual(['a.txt'])
  expect(journal.view().steps).toEqual([view.steps[0]])
})

it('does not roll back through a manual edit between two turns', async () => {
  const registry = createWorkspaceRegistry(new SharedWorkspaceWriteLock())
  const journal = new ChangeJournal(workspace, 'turn-a')
  const context = { workspace, journal, signal: new AbortController().signal }
  const path = 'a.txt'
  await registry.execute('write_file', { path, text: 'A' }, context)
  await writeFile(join(workspace, path), 'manual')
  await journal.beginTurn('turn-b')
  await registry.execute('write_file', { path, text: 'B' }, context)
  const view = journal.view()
  await expect(journal.revert(view.turnId, view.version, { kind: 'before', stepId: view.steps[0].id }))
    .rejects.toThrow('两次改动之间有其他修改')
  await journal.revert(view.turnId, view.version, { kind: 'file', path })
  expect(await readFile(join(workspace, path), 'utf8')).toBe('manual')
})

it('locates and patches a bug between approved failing and passing test runs', async () => {
  await writeFile(join(workspace, 'package.json'), JSON.stringify({
    type: 'module', scripts: { test: 'node --test', build: 'node --check add.js' },
  }))
  const original = 'export const add = (a, b) => a - b\r\n'
  await writeFile(join(workspace, 'add.js'), original)
  await writeFile(join(workspace, 'add.test.js'),
    "import assert from 'node:assert/strict'\nimport { add } from './add.js'\nassert.equal(add(17, 25), 42)\n")
  const approvals: string[] = []
  const registry = createWorkspaceRegistry(new SharedWorkspaceWriteLock(), async command => {
    approvals.push(command.script)
    expect(command.workspace).toBe(workspace)
    return approvals.length > 1
  })
  const context = { workspace, signal: new AbortController().signal }
  const test = () => registry.execute('run_project_command', { script: 'test' }, context)
  await expect(test()).rejects.toThrow('approval declined')
  const failure = await test()
  expect(failure).toMatch(/^Exit code 1 /)
  expect(failure).toContain('AssertionError')
  expect(await registry.execute('search_text', { query: 'a - b' }, context)).toContain('add.js:1:')
  expect(await registry.execute('read_lines', { path: 'add.js', start: 1, end: 1 }, context))
    .toBe('1: ' + original.trimEnd())
  const patch = { path: 'add.js', start: 1, oldLines: [original.trimEnd()], newLines: ['export const add = (a, b) => a + b'] }
  const diff = await registry.execute('apply_patch', patch, context)
  expect(diff).toContain('-export const add = (a, b) => a - b\n+export const add = (a, b) => a + b')
  expect(await readFile(join(workspace, 'add.js'), 'utf8')).toBe(patch.newLines[0] + '\r\n')
  await expect(registry.execute('apply_patch', patch, context)).rejects.toThrow('Patch conflict')
  expect(await test()).toMatch(/^Exit code 0 /)
  expect(await registry.execute('run_project_command', { script: 'build' }, context)).toMatch(/^Exit code 0 /)
  expect(approvals).toEqual(['test', 'test', 'test', 'build'])
  console.log(diff)
}, 30_000)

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

it('preflights user additions to a worker-created directory and retains a retryable checkpoint', async () => {
  const signal = new AbortController().signal
  const checkpoint = await Checkpoint.capture(workspace, signal, () => {})
  const registry = createWorkspaceRegistry(new SharedWorkspaceWriteLock())
  const context = { workspace, signal, checkpoint }
  await registry.execute('write_file', { path: 'a.txt', text: 'agent' }, context)
  await registry.execute('write_file', { path: 'scratch/trace', text: 'trace' }, context)
  await writeFile(join(workspace, 'scratch/my-notes'), 'mine')
  await expect(checkpoint.restore()).rejects.toThrow('my-notes')
  expect(await readFile(join(workspace, 'a.txt'), 'utf8')).toBe('agent')
  expect(await readFile(join(workspace, 'scratch/trace'), 'utf8')).toBe('trace')
  await rm(join(workspace, 'scratch/my-notes'))
  await checkpoint.restore()
  expect(await readdir(workspace)).toEqual([])
})

it('compensates earlier writes after a failure during restore', async () => {
  const restore = new WorkspaceRestore(workspace)
  await writeFile(join(workspace, 'a'), 'after')
  await writeFile(join(workspace, 'bb'), 'after')
  const internal = restore as unknown as { apply(path: string, expected: Buffer, desired: Buffer): Promise<void> }
  const apply = internal.apply.bind(internal)
  vi.spyOn(internal, 'apply').mockImplementation(async (path, expected, desired) => {
    if (path === 'bb') throw new Error('sharing violation')
    await apply(path, expected, desired)
  })
  const changes = ['a', 'bb'].map(path => ({ path, before: Buffer.from('before'), after: Buffer.from('after') }))
  await expect(restore.restore(changes)).rejects.toThrow('sharing violation')
  expect(await readFile(join(workspace, 'a'), 'utf8')).toBe('after')
})

it('reviews a failed build, including tracked ignored paths but excluding ignored artifacts', async () => {
  const git = (...args: string[]) => execFileSync('git', ['-C', workspace, ...args], { windowsHide: true })
  git('init', '--quiet')
  await mkdir(join(workspace, 'dist'))
  await writeFile(join(workspace, '.gitignore'), 'dist/\n')
  await writeFile(join(workspace, 'dist/tracked'), 'user edit')
  git('add', '-f', 'dist/tracked')
  await writeFile(join(workspace, 'build.cjs'), "const fs=require('node:fs');fs.writeFileSync('dist/tracked','generated');fs.writeFileSync('dist/bundle','ignored');fs.writeFileSync('report','new');process.exitCode=1")
  await writeFile(join(workspace, 'package.json'), JSON.stringify({scripts:{build:'node build.cjs'}}))
  const journal = new ChangeJournal(workspace, 'turn')
  const registry = createWorkspaceRegistry(new SharedWorkspaceWriteLock(), async () => true)
  const context = { workspace, signal: new AbortController().signal, journal }
  expect(await registry.execute('run_project_command', { script: 'build' }, context)).toMatch(/^Exit code 1/)
  const view = journal.view()
  expect(view.files.map(f => f.path).sort()).toEqual(['dist/tracked', 'report'])
  expect(view.steps[0].label).toContain('命令运行期间')
  const action = { kind: 'before', stepId: view.steps[0].id } as const
  expect(journal.preview('turn', view.version, action).find(f => f.path === 'dist/tracked')?.diff).toContain('+user edit')
  await journal.revert('turn', view.version, action)
  expect(await readFile(join(workspace, 'dist/tracked'), 'utf8')).toBe('user edit')
  expect(await readFile(join(workspace, 'dist/bundle'), 'utf8')).toBe('ignored')
  expect(await readdir(workspace)).not.toContain('report')
}, 30000)

it('allows writes during approval, revalidates the script, and lets shell reads bypass a held write lock', async () => {
  let allow!: (v: boolean) => void
  let entered!: () => void
  const asked = new Promise<void>(r => { entered = r })
  const lock = new SharedWorkspaceWriteLock()
  const registry = createWorkspaceRegistry(lock, async () => { entered(); return new Promise(r => { allow = r }) })
  const context = { workspace, signal: new AbortController().signal }
  await writeFile(join(workspace, 'package.json'), JSON.stringify({scripts:{test:'node -v'}}))
  const running = registry.execute('run_project_command', { script: 'test' }, context)
  await asked
  const replacement = JSON.stringify({scripts:{test:'node --version'}})
  await registry.execute('write_file', { path: 'package.json', text: replacement }, context)
  await lock.withWriteLock(workspace, context.signal, async () => {
    expect(await registry.execute('run_shell', {command:'cat', path:'package.json'}, context)).toBe(replacement)
  })
  allow(true)
  await expect(running).rejects.toThrow('changed after approval')
})
