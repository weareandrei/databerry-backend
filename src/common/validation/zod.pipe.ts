import { BadRequestException, Body, type PipeTransform } from '@nestjs/common'
import type { z } from 'zod'

/**
 * Validates (and strips unknown keys from) a request part with a zod
 * schema. A bad request gets a 400 naming the first problem, instead of
 * a TypeError → 500 deep in a service, or junk reaching the database.
 */
export class ZodPipe<S extends z.ZodType> implements PipeTransform<unknown, z.infer<S>> {
  constructor(private readonly schema: S) {}

  transform(value: unknown): z.infer<S> {
    const result = this.schema.safeParse(value ?? {})
    if (result.success) return result.data
    const issues = result.error.issues.map(i => ({
      path: i.path.join('.'),
      message: i.message,
    }))
    const first = issues[0]
    throw new BadRequestException({
      statusCode: 400,
      error: 'Bad Request',
      message: first?.path
        ? `${first.path}: ${first.message}`
        : (first?.message ?? 'Invalid request'),
      issues,
    })
  }
}

/** `@ValidBody(schema) body: z.infer<typeof schema>` — a validated request body. */
export const ValidBody = <S extends z.ZodType>(schema: S) => Body(new ZodPipe(schema))
