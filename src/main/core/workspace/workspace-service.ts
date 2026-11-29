import { lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { isAbsolute, join } from 'node:path'
import type { WorkspaceInfo } from '../../../shared/protocol'

function directory(path: string): string {
  if (!isAbsolute(path) || !lstatSync(path).isDirectory()) throw new Error('请选择一个实际存在的目录。')
  return realpathSync(path)
}

export class WorkspaceService {
  private readonly config: string
  private readonly sandbox: string
  private current: WorkspaceInfo

  constructor(userData: string, configuredPath = process.env.HARNESS_WORKSPACE) {
    mkdirSync(userData, { recursive: true })
    this.config = join(userData, 'workspace.json')
    this.sandbox = join(userData, 'sandbox-workspace')
    const sandbox = this.ensureSandbox()
    this.current = { path: sandbox, isSandbox: true }
    let saved: unknown
    try {
      saved = JSON.parse(readFileSync(this.config, 'utf8')).path
    } catch { /* Missing or invalid settings fall back to the environment and sandbox. */ }
    for (const candidate of [saved, configuredPath]) {
      if (typeof candidate !== 'string') continue
      try {
        const path = directory(candidate)
        this.current = { path, isSandbox: path === sandbox }
        break
      } catch { /* A previously selected directory may have been removed. */ }
    }
  }

  get(): WorkspaceInfo {
    return { ...this.current }
  }

  select(path: string): WorkspaceInfo {
    const selected = directory(path)
    const next = { path: selected, isSandbox: selected === this.ensureSandbox() }
    const temporary = this.config + '.' + randomUUID()
    try {
      writeFileSync(temporary, JSON.stringify(next), { flag: 'wx' })
      renameSync(temporary, this.config)
    } finally {
      rmSync(temporary, { force: true })
    }
    this.current = next
    return this.get()
  }

  resetSandbox(): WorkspaceInfo {
    return this.select(this.ensureSandbox())
  }

  private ensureSandbox(): string {
    try {
      mkdirSync(this.sandbox)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
    return directory(this.sandbox)
  }
}
