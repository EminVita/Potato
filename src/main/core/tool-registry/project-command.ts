import { spawn, execFile } from 'node:child_process'
import { readFile, stat } from 'node:fs/promises'
import { delimiter, dirname, isAbsolute, join } from 'node:path'
import type { ToolRegistry, ToolExecution, WorkspaceWriteLock } from './tool-registry'
import { captureProject, projectChanges } from '../change-review/project-snapshot'
import { toolParameters, workspacePath } from './workspace-files'
import type { CommandApproval } from '../../../shared/protocol'

type ProjectCommand = Omit<CommandApproval, 'id'>

export type ApproveProjectCommand = (command: ProjectCommand, signal: AbortSignal) => Promise<boolean>

async function npmOnWindows() {
  for (const directory of (process.env.PATH ?? '').split(delimiter)) {
    if (!isAbsolute(directory)) continue
    const node = join(directory, 'node.exe')
    const npm = join(directory, 'node_modules', 'npm', 'bin', 'npm-cli.js')
    if (await stat(node).then(s => s.isFile(), () => false) &&
        await stat(npm).then(s => s.isFile(), () => false)) return { executable: node, args: [npm] }
  }
  throw new Error('Cannot find Node.js with npm on the desktop app PATH.')
}

async function run(command: ProjectCommand, context: ToolExecution) {
  const { executable, args } = process.platform === 'win32'
    ? await npmOnWindows() : { executable: 'npm', args: [] }
  context.signal.throwIfAborted()
  context.assertCurrent?.()
  const started = Date.now()
  const signal = AbortSignal.any([context.signal, AbortSignal.timeout(120_000)])
  const env = { ...process.env }
  if (process.platform === 'win32') {
    const path = Object.entries(env).find(([name]) => name.toLowerCase() === 'path')?.[1] ?? ''
    for (const name of Object.keys(env)) if (name.toLowerCase() === 'path') delete env[name]
    env.PATH = dirname(executable) + delimiter + path
  }
  return new Promise<string>((resolve, reject) => {
    const child = spawn(executable, [...args, '--ignore-scripts', 'run', command.script], {
      cwd: command.workspace, windowsHide: true, detached: process.platform !== 'win32',
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let output = ''
    let truncated = false
    const collect = (chunk: string) => {
      if (output.length + chunk.length > 24_000) truncated = true
      output = (output + chunk).slice(-24_000)
      context.reportOutput?.(chunk.slice(-24_000))
    }
    child.stdout.setEncoding('utf8').on('data', collect)
    child.stderr.setEncoding('utf8').on('data', collect)
    const stop = () => {
      if (!child.pid) return
      if (process.platform === 'win32') {
        const taskkill = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe')
        execFile(taskkill, ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, error => {
          if (error) child.kill()
        })
      } else {
        try { process.kill(-child.pid, 'SIGKILL') } catch { child.kill() }
      }
    }
    signal.addEventListener('abort', stop, { once: true })
    child.once('error', reject)
    child.once('close', (code, exitSignal) => {
      signal.removeEventListener('abort', stop)
      if (signal.aborted) return reject(signal.reason)
      const status = code === null ? `Signal ${exitSignal}` : `Exit code ${code}`
      resolve(`${status} (${Date.now() - started} ms)\n${truncated ? '[Earlier output truncated]\n' : ''}${output}`)
    })
  })
}

export function registerProjectCommand(registry: ToolRegistry, lock: WorkspaceWriteLock, approve?: ApproveProjectCommand) {
  registry.register({
    name: 'run_project_command',
    description: 'With desktop approval, run the workspace package.json test or build script. Returns its exit code and output.',
    parameters: toolParameters({ script: { enum: ['test', 'build'] } }),
    async execute(args, context) {
      const { script } = args as { script: ProjectCommand['script'] }
      const workspace = await workspacePath(context.workspace, '.', true)
      const manifest = await workspacePath(workspace, 'package.json')
      if (!(await stat(manifest)).isFile()) throw new Error('Expected a workspace package.json file')
      const source = await readFile(manifest, { encoding: 'utf8', signal: context.signal })
      const command: unknown = JSON.parse(source.replace(/^\uFEFF/, '')).scripts?.[script]
      if (typeof command !== 'string' || !command.trim()) throw new Error(`Missing package.json scripts.${script}`)
      if (!(await approve?.({ workspace, script, command }, context.signal))) throw new Error('Command approval declined')
      return lock.withWriteLock(workspace, context.signal, async () => {
        context.assertCurrent?.()
        const observed = context.journal || context.checkpoint
        const before = observed ? await captureProject(workspace, context.signal) : undefined
        if (await workspacePath(workspace, 'package.json') !== manifest ||
            await readFile(manifest, { encoding: 'utf8', signal: context.signal }) !== source) {
          throw new Error('package.json changed after approval. Request approval again.')
        }
        try {
          return await run({ workspace, script, command }, context)
        } finally {
          if (before) {
            const after = await captureProject(workspace)
            const changes = await projectChanges(workspace, before, after)
            context.checkpoint?.recordCommand?.(changes)
            await context.journal?.recordCommand(context.reviewTurnId, script, changes)
          }
        }
      })
    },
  })
}
