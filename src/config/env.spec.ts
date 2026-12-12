import { checkEnv } from './env'

const valid = {
  SUPABASE_URL: 'https://abc.supabase.co',
  SUPABASE_SERVICE_ROLE_KEY: 'x'.repeat(40),
  ENCRYPTION_KEY: 'a'.repeat(64),
}

describe('checkEnv', () => {
  it('accepts a minimal valid environment and lists the features that are off', () => {
    const { errors, warnings } = checkEnv(valid)
    expect(errors).toEqual([])
    expect(warnings.some(w => w.startsWith('Calendly connections'))).toBe(true)
  })

  it('reports every missing or malformed core variable at once', () => {
    const { errors } = checkEnv({
      SUPABASE_URL: 'not a url',
      ENCRYPTION_KEY: 'short',
      SUPABASE_SERVICE_ROLE_KEY: '',
      DATABASE_URL: 'mysql://nope',
      FRONTEND_URL: 'https://a.app, nope',
    })
    expect(errors).toEqual(
      expect.arrayContaining([
        expect.stringContaining('SUPABASE_URL'),
        expect.stringContaining('ENCRYPTION_KEY'),
        'SUPABASE_SERVICE_ROLE_KEY is not set',
        expect.stringContaining('DATABASE_URL'),
        expect.stringContaining('FRONTEND_URL'),
      ]),
    )
  })

  it('accepts a comma-separated FRONTEND_URL', () => {
    expect(
      checkEnv({ ...valid, FRONTEND_URL: 'https://databerry.app, https://www.databerry.app' })
        .errors,
    ).toEqual([])
  })
})
