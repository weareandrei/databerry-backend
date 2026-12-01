import { normalizeSource } from './source-normalization'

describe('normalizeSource — AI assistants', () => {
  it.each([
    ['chatgpt.com', 'chatgpt'],
    ['perplexity.ai', 'perplexity'],
    ['www.perplexity.ai', 'perplexity'],
    ['claude.ai', 'claude'],
    ['gemini.google.com', 'gemini'],
    ['copilot.microsoft.com', 'copilot'],
    ['chat.deepseek.com', 'deepseek'],
    ['grok.com', 'grok'],
  ])('%s → %s', (raw, key) => {
    expect(normalizeSource(raw).key).toBe(key)
  })

  it('no longer files *t.com hosts under X', () => {
    expect(normalizeSource('reddit.com').key).toBe('reddit')
    expect(normalizeSource('www.producthunt.com').key).toBe('producthunt')
    expect(normalizeSource('microsoft.com').key).toBe('other')
  })

  it('keeps the existing buckets', () => {
    expect(normalizeSource('google.com').key).toBe('google')
    expect(normalizeSource('t.co').key).toBe('x')
    expect(normalizeSource('x.com').key).toBe('x')
    expect(normalizeSource('mobile.twitter.com').key).toBe('x')
    expect(normalizeSource('').key).toBe('direct')
  })
})
