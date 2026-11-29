import type { Logger } from '@nestjs/common'

/**
 * Helpers for code that depends on a hand-applied SQL script in
 * `backend/scripts/` (there is no migration runner). When the script
 * hasn't been applied yet, the request must keep working — callers use
 * these to recognise "the table / column / function isn't there" and
 * fall back to the pre-script behaviour instead of crashing.
 *
 * Postgres codes: 42P01 undefined_table, 42703 undefined_column,
 * 42883 undefined_function. PostgREST codes: PGRST205 table not in the
 * schema cache, PGRST204 column not in the schema cache, PGRST202
 * function not in the schema cache.
 */

type MaybePgError = { code?: string; message?: string } | null | undefined

export function isMissingTableError(error: MaybePgError): boolean {
  return !!error && (error.code === '42P01' || error.code === 'PGRST205')
}

export function isMissingColumnError(error: MaybePgError): boolean {
  return !!error && (error.code === '42703' || error.code === 'PGRST204')
}

export function isMissingFunctionError(error: MaybePgError): boolean {
  return !!error && (error.code === '42883' || error.code === 'PGRST202')
}

/** Any of the above — "the script that adds this hasn't been applied". */
export function isMissingSchemaError(error: MaybePgError): boolean {
  return isMissingTableError(error) || isMissingColumnError(error) || isMissingFunctionError(error)
}

const warned = new Set<string>()

/**
 * Log a "script not applied" warning once per process per `key`, so a
 * missing table doesn't spam the logs on every request.
 */
export function warnOnce(logger: Logger, key: string, message: string): void {
  if (warned.has(key)) return
  warned.add(key)
  logger.warn(message)
}
