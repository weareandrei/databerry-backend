import {
  type ArgumentMetadata,
  BadRequestException,
  Injectable,
  type PipeTransform,
} from '@nestjs/common'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const DATE = /^\d{4}-\d{2}-\d{2}$/

type Check = (value: string) => string | null

const isUuid: Check = v => (UUID.test(v) ? null : 'must be a UUID')

const isDate: Check = v => {
  if (!DATE.test(v)) return 'must be a date (YYYY-MM-DD)'
  const d = new Date(`${v}T00:00:00Z`)
  return Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== v
    ? 'is not a real date'
    : null
}

const isTimezone: Check = v => {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: v })
    return null
  } catch {
    return 'must be an IANA timezone (e.g. Europe/London)'
  }
}

const isLimit: Check = v => {
  const n = Number(v)
  return Number.isInteger(n) && n >= 1 && n <= 1000 ? null : 'must be a whole number from 1 to 1000'
}

/**
 * Query parameters that mean the same thing on every route. Checked once
 * here instead of in each controller, so a malformed id or date is a 400
 * rather than a Postgres "invalid input syntax" 500 or a silently wrong
 * range.
 */
const CHECKS: Record<string, Check> = {
  projectId: isUuid,
  connectionId: isUuid,
  viewId: isUuid,
  personId: isUuid,
  dateFrom: isDate,
  dateTo: isDate,
  tz: isTimezone,
  limit: isLimit,
}

/**
 * Global pipe: validates the shared query parameters above by name. Values
 * pass through unchanged (still strings); an empty value counts as absent.
 */
@Injectable()
export class QueryParamsPipe implements PipeTransform {
  transform(value: unknown, metadata: ArgumentMetadata): unknown {
    if (metadata.type !== 'query' || !metadata.data) return value
    const check = CHECKS[metadata.data]
    if (!check || value === undefined || value === null) return value
    if (typeof value !== 'string') {
      throw new BadRequestException(`${metadata.data}: must be given once`)
    }
    if (value === '') return undefined
    const problem = check(value)
    if (problem) throw new BadRequestException(`${metadata.data}: ${problem}`)
    return value
  }
}
