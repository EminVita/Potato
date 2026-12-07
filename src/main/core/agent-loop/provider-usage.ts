import { getBuiltinModel } from '@earendil-works/pi-ai/providers/all'
import { streamSimple } from '@earendil-works/pi-ai/api/openai-responses'
import type { SimpleStreamOptions } from '@earendil-works/pi-ai'
import type { streamSimple as legacyStream } from '@mariozechner/pi-ai'
import type { ChatSelection } from '../auth/pi-auth'
import type { ModelUsage } from '../../../shared/protocol'

export function readTokens(event: unknown): ModelUsage['tokens'] {
  const e = event as { type?: string; response?: { usage?: Record<string, number> } } | null
  if (!['response.done', 'response.completed', 'response.incomplete', 'response.failed'].includes(e?.type ?? '')) return null
  const usage = e?.response?.usage
  if (!usage) return null
  const { input_tokens: input, output_tokens: output, total_tokens: total } = usage
  return [input, output, total].every(n => Number.isSafeInteger(n) && n >= 0) ? { input, output, total } : null
}

export function readLimits(headers: Record<string, string>, source: ChatSelection['source']): string[] {
  const h = new Headers(headers)
  const limits: string[] = []
  if (source === 'api_key') {
    for (const [key, label] of [['requests', '请求'], ['tokens', 'tokens']]) {
      const remaining = h.get('x-ratelimit-remaining-' + key)
      const reset = h.get('x-ratelimit-reset-' + key)
      if (remaining && /^\d+$/.test(remaining)) limits.push('剩余 ' + remaining + ' ' + label + (reset ? ' · ' + reset + ' 后重置' : ''))
    }
  } else {
    for (const [key, label] of [['primary', '主窗口'], ['secondary', '次窗口']]) {
      const raw = h.get('x-codex-' + key + '-used-percent')
      const used = Number(raw)
      if (!raw?.trim() || !Number.isFinite(used) || used < 0 || used > 100) continue
      const reset = Number(h.get('x-codex-' + key + '-reset-at'))
      const when = new Date(reset * 1000)
      limits.push(label + '剩余 ' + (100 - used) + '%' + (reset > 0 && Number.isFinite(when.getTime()) ? ' · ' + when.toLocaleString() + ' 重置' : ''))
    }
  }
  return limits
}

export function streamKey(selection: Extract<ChatSelection, {source: 'api_key'}>, context: Parameters<typeof legacyStream>[1], options: SimpleStreamOptions) {
  const model = getBuiltinModel('openai', 'gpt-4o-mini')
  return streamSimple(model, context as Parameters<typeof streamSimple>[1], { ...options, apiKey: selection.apiKey }) as unknown as ReturnType<typeof legacyStream>
}
