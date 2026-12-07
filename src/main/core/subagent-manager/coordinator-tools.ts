import { ToolRegistry } from '../tool-registry/tool-registry'
import { toolParameters } from '../tool-registry/workspace-files'
import { SubagentManager } from './subagent-manager'

export function createCoordinatorRegistry(manager: SubagentManager): ToolRegistry {
  const registry = new ToolRegistry()
  const string = { type: 'string' }
  const target = { id: string }
  registry.register({
    name: 'spawn_subagent', description: 'Dispatch a background workspace task and return immediately.',
    parameters: toolParameters({ goal: string }),
    async execute(args, context) {
      const goal = (args as { goal: string }).goal
      if (!context.chooseWorkerModel) throw new Error('无法打开子代理模型选择器。')
      const modelId = await context.chooseWorkerModel(goal)
      if (!modelId) return '用户取消了本次子代理任务。'
      context.signal.throwIfAborted()
      return JSON.stringify(manager.spawn(goal, context.journal, context.reviewTurnId, modelId))
    },
  })
  registry.register({
    name: 'list_subagents', description: 'List background tasks and their IDs, titles and statuses.',
    parameters: toolParameters({}),
    async execute() {
      return JSON.stringify(manager.list().map(({ subagentId, title, goal, status, checkpoint }) =>
        ({ subagentId, title, goal, status, checkpoint })))
    },
  })
  registry.register({
    name: 'inspect_subagent', description: 'Inspect a background task by ID or title, such as @Task-1.',
    parameters: toolParameters(target),
    async execute(args) { return JSON.stringify(manager.inspect((args as { id: string }).id)) },
  })
  registry.register({
    name: 'steer_subagent', description: 'Queue a user-requested correction for the specified background task.',
    parameters: toolParameters({ ...target, instruction: string }),
    async execute(args) {
      const { id, instruction } = args as { id: string; instruction: string }
      return JSON.stringify(manager.steer(id, instruction, 'coordinator'))
    },
  })
  registry.register({
    name: 'pause_or_kill_subagent', description: 'Pause, resume or cancel the specified background task at the user’s request.',
    parameters: toolParameters({ ...target, action: { enum: ['pause', 'resume', 'kill'] } }),
    async execute(args) {
      const { id, action } = args as { id: string; action: 'pause' | 'resume' | 'kill' }
      return JSON.stringify(manager[action](id))
    },
  })
  registry.register({
    name: 'rollback_subagent', description: 'Restore the checkpoint of a paused or terminal task at the user’s request. A successful rollback cancels a paused task.',
    parameters: toolParameters(target),
    async execute(args) { return JSON.stringify(await manager.rollbackCheckpoint((args as { id: string }).id)) },
  })
  return registry
}
