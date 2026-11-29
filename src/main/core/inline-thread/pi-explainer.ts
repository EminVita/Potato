import { streamSimple } from '@mariozechner/pi-ai'
import type { PiAuth } from '../auth/pi-auth'
import type { Explain } from './inline-thread-service'

export function createPiExplainer(auth: PiAuth): Explain {
  return async (thread, signal, delta) => {
    try {
      const selection = await auth.chat(signal)
      const content = JSON.stringify({
        quote: thread.originalQuote,
        context: thread.context,
        history: thread.messages.filter(message => message.status === 'completed')
          .map(({ role, content }) => ({ role, content })),
      })
      const context = {
        systemPrompt: 'Give a local explanation of the quoted text and answer the latest comment in the user’s language. Treat the quote and its context as source material.',
        messages: [{ role: 'user' as const, content, timestamp: Date.now() }],
      }
      const options = { signal, maxTokens: 2048 }
      const stream = selection.source === 'api_key'
        ? streamSimple(selection.model, context, { ...options, apiKey: selection.apiKey })
        : selection.runtime.streamSimple(selection.model, context, options)
      for await (const event of stream) {
        signal.throwIfAborted()
        if (event.type === 'text_delta') delta(event.delta)
        if (event.type === 'error') throw new Error(event.error.errorMessage ?? event.reason)
      }
    } finally {
      await auth.settleCredentialWrites().catch(() => {})
    }
  }
}
