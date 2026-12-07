import { ModelRuntime } from '@earendil-works/pi-coding-agent'
import { getModel } from '@mariozechner/pi-ai'
import type { AuthStatus } from '../../../shared/protocol'

const provider = 'openai'
export const apiKeyModel = getModel(provider, 'gpt-4o-mini')
const loginRequired = '请先点击右上角登录 GPT 账号（或设置 OPENAI_API_KEY）。'

type Runtime = Pick<ModelRuntime, 'listCredentials' | 'getAvailableOfType' | 'login' | 'streamSimple' | 'settleCredentialWrites'>
type ChatModel = Awaited<ReturnType<Runtime['getAvailableOfType']>>[number] & Parameters<Runtime['streamSimple']>[0]

export type ChatSelection =
  | { source: 'oauth'; model: ChatModel; runtime: Runtime }
  | { source: 'api_key'; model: typeof apiKeyModel; apiKey: string }

export class PiAuth {
  private runtime?: Promise<Runtime>
  private selectedModelId?: string
  private loginPending?: Promise<AuthStatus>

  constructor(
    private readonly createRuntime: () => Promise<Runtime> = () => ModelRuntime.create(),
    private readonly getApiKey = () => process.env.OPENAI_API_KEY,
  ) {}

  private getRuntime() {
    return this.runtime ??= this.createRuntime().catch(error => {
      this.runtime = undefined
      throw error
    })
  }

  private async inspect(signal?: AbortSignal) {
    const runtime = await this.getRuntime()
    const credentials = await runtime.listCredentials({ signal })
    const oauth = credentials.some(entry => entry.providerId === provider && entry.type === 'oauth')
    const apiKey = this.getApiKey()?.trim()
    const models = oauth ? await runtime.getAvailableOfType('chat', provider, { signal }) : []
    return { runtime, oauth, apiKey, models }
  }

  private choose<T extends { id: string }>(models: readonly T[]) {
    return models.find(model => model.id === this.selectedModelId)
      ?? models.find(model => model.id === 'gpt-6.2-sol')
      ?? models[0]
  }

  async status(modelId?: string): Promise<AuthStatus> {
    const { oauth, apiKey, models } = await this.inspect()
    const available = models.length ? models : apiKey ? [apiKeyModel] : []
    if (modelId !== undefined) {
      if (!available.some(model => model.id === modelId)) throw new Error('此模型当前不可用。')
      this.selectedModelId = modelId
    }
    return {
      source: models.length ? 'oauth' : apiKey ? 'api_key' : 'none',
      hasPiOAuth: oauth,
      models: available.map(({ id, name }) => ({ id, name })),
      selectedModelId: this.choose(available)?.id ?? null,
    }
  }

  async chat(signal: AbortSignal, modelId?: string): Promise<ChatSelection> {
    const { runtime, oauth, apiKey, models } = await this.inspect(signal)
    const model = modelId === undefined ? this.choose(models) : models.find(item => item.id === modelId)
    if (modelId !== undefined && !model && (models.length || !apiKey || modelId !== apiKeyModel.id)) {
      throw new Error('所选子代理模型当前不可用。')
    }
    if (model) return { source: 'oauth', model, runtime }
    if (apiKey) return { source: 'api_key', model: apiKeyModel, apiKey }
    if (oauth) throw new Error('Pi OAuth 暂无可用的 OpenAI 模型，请重新登录 GPT 账号。')
    throw new Error(loginRequired)
  }

  login(openBrowser: (url: string) => Promise<void>, getDeviceId: () => string, shutdown: AbortSignal) {
    return this.loginPending ??= this.performLogin(openBrowser, getDeviceId, shutdown).finally(() => {
      this.loginPending = undefined
    })
  }

  private async performLogin(openBrowser: (url: string) => Promise<void>, getDeviceId: () => string, shutdown: AbortSignal) {
    const runtime = await this.getRuntime()
    const browserFailure = new AbortController()
    const timeout = AbortSignal.timeout(5 * 60_000)
    const signal = AbortSignal.any([shutdown, timeout, browserFailure.signal])
    try {
      await runtime.login(provider, 'oauth', {
        signal,
        notify(event) {
          if (event.type === 'auth_url') {
            void openBrowser(event.url).catch(() => browserFailure.abort())
          }
        },
        // Pi's loopback callback supplies the code. Keep the optional manual prompt pending.
        prompt: ({ signal: promptSignal }) => new Promise((_, reject) => {
          const pending = promptSignal ?? signal
          if (pending.aborted) reject(pending.reason)
          else pending.addEventListener('abort', () => reject(pending.reason), { once: true })
        }),
      }, { getDeviceId, agentName: 'Agent Harness' })
    } catch {
      if (browserFailure.signal.aborted) throw new Error('无法打开浏览器，请重试。')
      if (timeout.aborted) throw new Error('登录超时，请重试。')
      throw new Error('GPT 登录失败。请关闭其他 Pi 登录窗口后重试。')
    } finally {
      await runtime.settleCredentialWrites()
    }
    return this.status()
  }

  async settleCredentialWrites() {
    await (await this.runtime)?.settleCredentialWrites()
  }
}
