import { randomUUID } from 'node:crypto'
import { lstat, mkdir, rmdir, unlink, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative } from 'node:path'
import { ToolRegistry, type ToolExecution, type WorkspaceWriteLock } from './tool-registry'
import { registerCodeTools } from './code-tools'
import { registerProjectCommand, type ApproveProjectCommand } from './project-command'

export function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT'
}

export function isWorkspaceEntry(name: string): boolean {
  return !['.git', 'node_modules', '.pnpm-store'].includes(name.toLowerCase()) &&
    !name.toLowerCase().startsWith('.harness-write-')
}

export async function workspacePath(workspace: string, path: string, allowRoot = false): Promise<string> {
  if (!(await lstat(workspace)).isDirectory()) throw new Error('Invalid workspace root')
  const root = await realpath(workspace)
  if (path === '.' && allowRoot) return root
  if (isAbsolute(path)) throw new Error('Use a workspace-relative path')
  const parts = path.split(/[\\/]/)
  for (const part of parts) {
    if (!part || part === '.' || part === '..' || /[<>:"|?*\x00-\x1f]|[. ]$/.test(part) ||
        /^(?:con|conin\$|conout\$|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part) ||
        !isWorkspaceEntry(part)) throw new Error('Invalid workspace path: ' + path)
  }
  let current = root
  for (const part of parts) {
    current = join(current, part)
    try {
      const stat = await lstat(current)
      if (stat.isSymbolicLink() || !(stat.isDirectory() || (stat.isFile() && stat.nlink === 1))) {
        throw new Error('Unsupported workspace entry: ' + path)
      }
      const canonical = await realpath(current)
      const fromRoot = relative(root, canonical)
      if (isAbsolute(fromRoot) || fromRoot.split(/[\\/]/)[0] === '..' || !isWorkspaceEntry(basename(canonical))) {
        throw new Error('Invalid workspace path: ' + path)
      }
      current = canonical
    } catch (error) {
      if (!isMissing(error)) throw error
    }
  }
  return current
}

export async function fileContents(path: string): Promise<Buffer | undefined> {
  try {
    return await readFile(path)
  } catch (error) {
    if (!isMissing(error)) throw error
    return undefined
  }
}

export async function replaceFile(
  path: string, content: Buffer, guard: () => void, revalidate?: () => Promise<void>,
): Promise<void> {
  const temporary = join(dirname(path), '.harness-write-' + randomUUID())
  try {
    const mode = await lstat(path).then(stat => stat.mode & 0o777, error => {
      if (!isMissing(error)) throw error
      return undefined
    })
    await writeFile(temporary, content, { flag: 'wx', mode })
    await revalidate?.()
    guard()
    await rename(temporary, path)
  } finally {
    await rm(temporary, { force: true })
  }
}

const string = { type: 'string' }
export function toolParameters(properties: Record<string, object>, required = Object.keys(properties)) {
  return { type: 'object', properties, required, additionalProperties: false } as unknown as
    Parameters<ToolRegistry['register']>[0]['parameters']
}

export function createWorkspaceRegistry(lock: WorkspaceWriteLock, approveCommand?: ApproveProjectCommand): ToolRegistry {
  const registry = new ToolRegistry(lock)
  registerCodeTools(registry)
  registerProjectCommand(registry, lock, approveCommand)
  const read = async (context: ToolExecution, path: string) =>
    readFile(await workspacePath(context.workspace, path), 'utf8')
  const list = async (context: ToolExecution, path: string) =>
    (await readdir(await workspacePath(context.workspace, path, true))).filter(isWorkspaceEntry).join('\n')
  const guard = (context: ToolExecution) => {
    context.signal.throwIfAborted()
    context.assertCurrent?.()
  }
  const createDirectory = async (context: ToolExecution, path: string) => {
    await workspacePath(context.workspace, path)
    const parts = path.split(/[\\/]/)
    for (let index = 1; index <= parts.length; index++) {
      const directory = await workspacePath(context.workspace, parts.slice(0, index).join('/'))
      guard(context)
      try {
        await mkdir(directory)
        context.checkpoint?.recordDirectory?.(directory, true)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST' ||
            !(await lstat(directory)).isDirectory()) throw error
      }
    }
    return 'Created directory: ' + path
  }
  const remove = async (context: ToolExecution, path: string) => {
    const target = await workspacePath(context.workspace, path)
    const stat = await lstat(target)
    if (!stat.isDirectory()) await context.checkpoint?.checkWrite(target)
    if (await workspacePath(context.workspace, path) !== target) throw new Error('Workspace path changed: ' + path)
    guard(context)
    if (stat.isDirectory()) {
      await rmdir(target)
      context.checkpoint?.recordDirectory?.(target, false)
    } else {
      await unlink(target)
      context.checkpoint?.recordWrite(target, undefined)
    }
    return 'Removed: ' + path
  }
  const write = async (context: ToolExecution, path: string, text: string) => {
    await workspacePath(context.workspace, path)
    const parent = dirname(path.replaceAll('\\', '/'))
    if (parent !== '.') await createDirectory(context, parent)
    const destination = await workspacePath(context.workspace, path)
    const content = Buffer.from(text)
    await replaceFile(destination, content, () => {
      context.signal.throwIfAborted()
      context.assertCurrent?.()
    }, async () => {
      if (await workspacePath(context.workspace, path) !== destination) throw new Error('Workspace path changed: ' + path)
      await context.checkpoint?.checkWrite(destination)
    })
    context.checkpoint?.recordWrite(destination, content)
    return 'Written: ' + path
  }
  registry.register({
    name: 'read_file', description: 'Read a UTF-8 workspace file.',
    parameters: toolParameters({ path: string }),
    execute: (args, context) => read(context, (args as { path: string }).path),
  })
  registry.register({
    name: 'list_dir', description: 'List a workspace directory. Use . for the root.',
    parameters: toolParameters({ path: string }),
    execute: (args, context) => list(context, (args as { path: string }).path),
  })
  registry.register({
    name: 'create_dir', description: 'Create a workspace directory and any missing parents.',
    parameters: toolParameters({ path: string }), mutatesWorkspace: true,
    execute: (args, context) => createDirectory(context, (args as { path: string }).path),
  })
  registry.register({
    name: 'write_file', description: 'Write a UTF-8 file and create missing parent directories.',
    parameters: toolParameters({ path: string, text: string }), mutatesWorkspace: true,
    async execute(args, context) {
      const { path, text } = args as { path: string; text: string }
      return write(context, path, text)
    },
  })
  registry.register({
    name: 'run_shell', description: 'Restricted workspace shell builtins: pwd, ls, cat, write, mkdir, rm. Pass path and text as separate arguments.',
    parameters: toolParameters({ command: { enum: ['pwd', 'ls', 'cat', 'write', 'mkdir', 'rm'] }, path: string, text: string }, ['command']),
    mutatesWorkspace: args => ['write', 'mkdir', 'rm'].includes((args as { command: string }).command),
    async execute(args, context) {
      const { command, path, text } = args as { command: string; path?: string; text?: string }
      switch (command) {
        case 'pwd': return '.'
        case 'ls': return list(context, path ?? '.')
        case 'cat': if (path) return read(context, path); break
        case 'mkdir': if (path) return createDirectory(context, path); break
        case 'rm': if (path) return remove(context, path); break
        case 'write': if (path && text !== undefined) return write(context, path, text); break
      }
      throw new Error('Missing shell arguments')
    },
  })
  return registry
}
