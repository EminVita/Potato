import { execFileSync } from 'node:child_process'
import { ProxyAgent, fetch as undiciFetch, setGlobalDispatcher } from 'undici'

function normalizeProxyUrl(raw: string): string | undefined {
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  // Windows ProxyServer can be "http=127.0.0.1:7897;https=127.0.0.1:7897"
  if (trimmed.includes('=')) {
    const entries = trimmed.split(';').map(part => part.trim())
    const httpsEntry = entries.find(part => part.toLowerCase().startsWith('https='))
    const httpEntry = entries.find(part => part.toLowerCase().startsWith('http='))
    const picked = (httpsEntry ?? httpEntry)?.split('=')[1]?.trim()
    if (!picked) return undefined
    return picked.includes('://') ? picked : `http://${picked}`
  }
  return trimmed.includes('://') ? trimmed : `http://${trimmed}`
}

function readWindowsSystemProxy(): string | undefined {
  if (process.platform !== 'win32') return undefined
  try {
    const regKey = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'
    const enableOut = execFileSync('reg', ['query', regKey, '/v', 'ProxyEnable'], { encoding: 'utf8' })
    if (!/ProxyEnable\s+REG_DWORD\s+0x1/i.test(enableOut)) return undefined
    const serverOut = execFileSync('reg', ['query', regKey, '/v', 'ProxyServer'], { encoding: 'utf8' })
    const match = serverOut.match(/ProxyServer\s+REG_SZ\s+(.+)/i)
    return match?.[1] ? normalizeProxyUrl(match[1]) : undefined
  } catch {
    return undefined
  }
}

export function resolveProxyUrl(): string | undefined {
  const fromEnv = process.env.HTTPS_PROXY
    ?? process.env.https_proxy
    ?? process.env.HTTP_PROXY
    ?? process.env.http_proxy
    ?? process.env.ALL_PROXY
    ?? process.env.all_proxy
  if (fromEnv) return normalizeProxyUrl(fromEnv)
  return readWindowsSystemProxy()
}

function isRetryableSocketError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const err = error as { code?: string; message?: string; cause?: unknown }
  const code = err.code ?? (err.cause as { code?: string } | undefined)?.code ?? ''
  const msg = `${err.message ?? ''} ${(err.cause as { message?: string } | undefined)?.message ?? ''}`
  return code === 'UND_ERR_SOCKET' || code === 'ECONNRESET' || /other side closed/i.test(msg)
}

export function configureGlobalProxy(): string | undefined {
  const proxyUrl = resolveProxyUrl()
  if (!proxyUrl) return undefined
  // Disable HTTP/2 and pipelining over proxy tunnel so local proxy nodes do not reset idle sockets.
  const dispatcher = new ProxyAgent({
    uri: proxyUrl,
    allowH2: false,
    pipelining: 0,
    keepAliveTimeout: 1,
    keepAliveMaxTimeout: 1,
    connectTimeout: 30_000,
    connect: { timeout: 30_000 },
    requestTls: { timeout: 30_000 },
  })
  setGlobalDispatcher(dispatcher)
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const maxAttempts = 3
    let lastError: unknown
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      init?.signal?.throwIfAborted?.()
      try {
        return await undiciFetch(
          input as Parameters<typeof undiciFetch>[0],
          { ...(init as Record<string, unknown> | undefined), dispatcher } as Parameters<typeof undiciFetch>[1],
        )
      } catch (error) {
        lastError = error
        if (attempt >= maxAttempts || init?.signal?.aborted || !isRetryableSocketError(error)) {
          throw error
        }
        await new Promise(resolve => setTimeout(resolve, 400 * attempt))
      }
    }
    throw lastError
  }) as unknown as typeof fetch
  return proxyUrl
}
