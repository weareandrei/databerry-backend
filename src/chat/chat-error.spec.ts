import { HttpStatus } from '@nestjs/common'
import { chatErrorForUser } from './chat-errors'

describe('chatErrorForUser', () => {
  it('a busy model says so, without its own words', () => {
    const r = chatErrorForUser(
      new Error('This model is currently experiencing high demand. Spikes in demand are usually temporary.'),
    )
    expect(r).toEqual({ message: 'The AI is busy right now. Try again in a minute.', status: HttpStatus.SERVICE_UNAVAILABLE })
  })

  it('a 429 from the provider is busy too', () => {
    expect(chatErrorForUser(Object.assign(new Error('x'), { status: 429 })).status).toBe(HttpStatus.SERVICE_UNAVAILABLE)
  })

  it('a timeout suggests a shorter question', () => {
    expect(chatErrorForUser(new Error('Request timed out after 60000ms')).message).toMatch(/fewer days/)
  })

  it('anything else never shows the raw error', () => {
    const r = chatErrorForUser(new Error('TypeError: cannot read secret_key of undefined'))
    expect(r.message).not.toMatch(/secret|TypeError/)
    expect(r.status).toBe(HttpStatus.INTERNAL_SERVER_ERROR)
  })
})
