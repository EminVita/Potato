export const slashCommands = [
  { name: 'subagent', args: '<需求>', description: '派发 Subagent' },
  { name: 'direct', args: '<消息>', description: '直接对话' },
  { name: 'status', description: '查看所有后台任务' },
  { name: 'steer', args: '@Task-x <指令>', description: '向任务发送纠偏指令' },
  { name: 'pause', args: '@Task-x', description: '暂停任务' },
  { name: 'resume', args: '@Task-x', description: '恢复任务' },
  { name: 'kill', args: '@Task-x', description: '终止任务' },
  { name: 'compact', description: '查看上下文裁剪结果和 Token 预算' },
  { name: 'workspace', description: '选择工作区目录' },
  { name: 'new', description: '新建会话' },
  { name: 'help', description: '查看命令用法' },
] as const

export type SlashCommand = typeof slashCommands[number]
const taskReference = /^Task-\d+$/i

export function commandUsage(command: SlashCommand): string {
  return '/' + command.name + ('args' in command ? ' ' + command.args : '')
}

export function matchesQuery(value: string, query: string): boolean {
  const haystack = value.toLowerCase()
  let offset = 0
  for (const char of query.toLowerCase()) {
    const index = haystack.indexOf(char, offset)
    if (index < 0) return false
    offset = index + 1
  }
  return true
}

export function parseSlashCommand(text: string) {
  const match = /^\/([a-z]+)(?:\s+([\s\S]*))?$/i.exec(text.trimEnd())
  const command = slashCommands.find(item => item.name === match?.[1]?.toLowerCase())
  if (!command) return undefined
  const argument = match?.[2]?.trim() ?? ''
  const target = /^@(\S+)(?:\s+([\s\S]+))?$/.exec(argument)
  const task = target && taskReference.test(target[1]) ? target[1] : undefined
  const instruction = target?.[2]
  const valid = !('args' in command) ? !argument :
    command.name === 'subagent' || command.name === 'direct' ? !!argument :
    !!task && (command.name === 'steer' ? !!instruction : !instruction)
  return { name: command.name, argument, task, instruction, valid, usage: commandUsage(command) }
}

export function mentionedFiles(text: string): string[] {
  return [...new Set(Array.from(
    text.matchAll(/(?:^|[\s(（])@(?:"([^"\r\n]+)"|([^\s"@(),;!?，。；！？（）]+))/g),
    match => match[1] ?? match[2],
  ).filter(path => !taskReference.test(path)))]
}

export function mentionAt(text: string, caret: number) {
  const match = /(?:^|[\s(（])@("([^"\r\n]*)|([^\s"@(),;!?，。；！？（）]*))$/.exec(text.slice(0, caret))
  if (!match) return undefined
  const quoted = match[2] !== undefined
  const remainder = text.slice(caret).match(quoted ? /^[^"\r\n]*"?/ : /^[^\s"@(),;!?，。；！？（）]*/)?.[0] ?? ''
  return { start: caret - match[1].length - 1, end: caret + remainder.length, query: match[2] ?? match[3] }
}

export function fileMention(path: string): string {
  return /[\s@(),;!?，。；！？（）]/.test(path) ? '@"' + path + '"' : '@' + path
}
