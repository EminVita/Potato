import { lstat, readFile, readdir } from 'node:fs/promises'
import { isWorkspaceEntry, replaceFile, toolParameters, workspacePath } from './workspace-files'
import type { ToolExecution, ToolRegistry } from './tool-registry'

const text = { type: 'string', minLength: 1 }
const line = { type: 'integer', minimum: 1 }
const skip = new Set(['dist', 'out', 'build', 'coverage', '.next'])
const maxBytes = 512 * 1024

async function readText(target: string, signal: AbortSignal) {
  const stat = await lstat(target)
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > maxBytes) throw new Error('Unsupported text file')
  const bytes = await readFile(target, { signal })
  if (bytes.length > maxBytes || bytes.includes(0)) throw new Error('Unsupported text file')
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
}

function lines(value: string) {
  const result = value.split(/\r?\n/)
  if (result.at(-1) === '') result.pop()
  return result
}

export async function searchWorkspaceText(context: ToolExecution, query: string, scope: string) {
  const queue = [scope]
  const matches: {path: string; line: number; column: number; text: string}[] = []
  let visited = 0
  for (let index = 0; index < queue.length && visited < 5000; index++) {
    context.signal.throwIfAborted()
    const path = queue[index]
    try {
      const target = await workspacePath(context.workspace, path, true)
      visited++
      if ((await lstat(target)).isDirectory()) {
        const entries = await readdir(target, { withFileTypes: true })
        entries.sort((a, b) => a.name.localeCompare(b.name))
        for (const entry of entries) {
          if (queue.length >= 5000) break
          if (!isWorkspaceEntry(entry.name) || (entry.isDirectory() && skip.has(entry.name))) continue
          if (entry.isDirectory() || entry.isFile()) queue.push(path === '.' ? entry.name : path + '/' + entry.name)
        }
        continue
      }
      const content = lines(await readText(target, context.signal))
      for (const [index, value] of content.entries()) {
        const column = value.indexOf(query)
        if (column < 0) continue
        const start = Math.max(0, column - 80)
        matches.push({path, line: index + 1, column: column + 1, text: value.slice(start, start + 300)})
        if (matches.length === 100) return {matches, limited: '[100 match limit reached]'}
      }
    } catch (error) {
      context.signal.throwIfAborted()
      if (index === 0) throw error
    }
  }
  return {matches, limited: queue.length === 5000 ? '[Search limited to 5000 entries]' : ''}
}

export function registerCodeTools(registry: ToolRegistry) {
  registry.register({
    name: 'search_text', description: 'Search for literal, case-sensitive text in workspace files. Returns path:line:column.',
    parameters: toolParameters({ query: { ...text, maxLength: 200 }, path: text }, ['query']),
    async execute(args, context) {
      const { query, path = '.' } = args as { query: string; path?: string }
      const {matches, limited} = await searchWorkspaceText(context, query, path)
      const output = matches.map(m => `${m.path}:${m.line}:${m.column}: ${m.text}`).join('\n')
      return (output || 'No matches') + (limited ? '\n' + limited : '')
    },
  })
  registry.register({
    name: 'read_lines', description: 'Read a 1-based inclusive line range from a workspace file.',
    parameters: toolParameters({ path: text, start: line, end: line }),
    async execute(args, context) {
      const { path, start, end } = args as { path: string; start: number; end: number }
      if (end < start || end - start >= 200) throw new Error('Choose an inclusive range of at most 200 lines')
      const content = lines(await readText(await workspacePath(context.workspace, path), context.signal))
      if (start > content.length) throw new Error(`File has ${content.length} lines`)
      return content.slice(start - 1, end).map((value, index) => `${start + index}: ${value}`).join('\n').slice(0, 24_000)
    },
  })
  registry.register({
    name: 'apply_patch',
    description: 'Replace a contiguous line range in an existing file. Supply its exact old lines and replacement lines as arrays without newline characters. Returns a unified diff.',
    parameters: toolParameters({
      path: text, start: line,
      oldLines: { type: 'array', minItems: 1, maxItems: 200, items: { type: 'string', pattern: '^[^\\r\\n]*$' } },
      newLines: { type: 'array', maxItems: 200, items: { type: 'string', pattern: '^[^\\r\\n]*$' } },
    }),
    mutatesWorkspace: true,
    async execute(args, context) {
      const { path, start, oldLines, newLines } = args as
        { path: string; start: number; oldLines: string[]; newLines: string[] }
      const target = await workspacePath(context.workspace, path)
      const before = await readText(target, context.signal)
      const content = lines(before)
      const offset = start - 1
      if (oldLines.some((value, index) => value !== content[offset + index])) {
        throw new Error(`Patch conflict at ${path}:${start}. Read the current lines and retry.`)
      }
      if (oldLines.length === newLines.length && oldLines.every((value, index) => value === newLines[index])) {
        return 'No changes'
      }
      const records = before.match(/[^\n]*\n|[^\n]+$/g) ?? []
      const oldRecords = records.slice(offset, offset + oldLines.length)
      const suffix = records.slice(offset + oldLines.length)
      const eol = oldRecords[0].endsWith('\r\n') || (!oldRecords[0].endsWith('\n') && before.includes('\r\n'))
        ? '\r\n' : '\n'
      const replacement = newLines.map((value, index) =>
        value + (index < newLines.length - 1 || suffix.length || before.endsWith('\n') ? eol : ''))
      const after = Buffer.from([...records.slice(0, offset), ...replacement, ...suffix].join(''))
      if (after.length > maxBytes) throw new Error('Patched file exceeds the size limit')
      await replaceFile(target, after, () => {
        context.signal.throwIfAborted()
        context.assertCurrent?.()
      }, async () => {
        if (await workspacePath(context.workspace, path) !== target ||
            await readText(target, context.signal) !== before) throw new Error('File changed during patch: ' + path)
        await context.checkpoint?.checkWrite(target)
      })
      context.checkpoint?.recordWrite(target, after)
      const displayPath = path.replaceAll('\\', '/')
      const oldTail = !suffix.length && !before.endsWith('\n')
      const newTail = !suffix.length && !after.toString().endsWith('\n')
      const diffLines = (prefix: string, values: string[], noNewline: boolean) =>
        values.flatMap((value, index) => noNewline && index === values.length - 1
          ? [prefix + value, '\\ No newline at end of file'] : [prefix + value])
      return [
        '--- a/' + displayPath, '+++ b/' + displayPath,
        `@@ -${start},${oldLines.length} +${newLines.length ? start : offset},${newLines.length} @@`,
        ...diffLines('-', oldLines, oldTail), ...diffLines('+', newLines, newTail),
      ].join('\n')
    },
  })
}
