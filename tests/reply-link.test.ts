import { expect, it } from 'vitest'
import { parseReplyLink } from '../src/shared/reply-link'

it('resolves relative ranges and Windows file links with spaces', () => {
  expect(parseReplyLink('src/my%20file.ts#L20-L24')).toEqual({ kind: 'file', path: 'src/my file.ts', start: 20, end: 24 })
  expect(parseReplyLink('/D:/Projects/index.ts:12')).toEqual({ kind: 'file', path: 'D:/Projects/index.ts', start: 12, end: 12 })
})

it('recognizes web links and rejects unsupported schemes and reversed ranges', () => {
  expect(parseReplyLink('https://example.org/docs')).toEqual({ kind: 'web', url: 'https://example.org/docs' })
  for (const href of ['javascript:alert(1)', 'data:text/html,abc', '//example.org', 'src/main.ts#L4-L2']) {
    expect(parseReplyLink(href)).toBeUndefined()
  }
})
