import { z } from 'zod'

const Ymd = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'must be a date (YYYY-MM-DD)')
  .refine(s => !Number.isNaN(Date.parse(`${s}T00:00:00Z`)), 'must be a real date')

const Title = z.string().trim().min(1, 'Give it a short title').max(120)
const Note = z.string().trim().max(1000)

/** `POST /decisions`. */
export const CreateDecisionBody = z.object({
  projectId: z.uuid(),
  happenedOn: Ymd,
  title: Title,
  note: Note.nullable().optional(),
})
export type CreateDecisionBody = z.infer<typeof CreateDecisionBody>

/** `PATCH /decisions/:id`. Omitted keys are left alone; `note: null` clears it. */
export const UpdateDecisionBody = z.object({
  happenedOn: Ymd.optional(),
  title: Title.optional(),
  note: Note.nullable().optional(),
})
export type UpdateDecisionBody = z.infer<typeof UpdateDecisionBody>

/** `POST /decisions/:id/analysis`. `tz` decides what "today" is. */
export const AnalyzeDecisionBody = z.object({
  tz: z
    .string()
    .max(100)
    .regex(/^[A-Za-z0-9_/+-]+$/)
    .optional(),
})
export type AnalyzeDecisionBody = z.infer<typeof AnalyzeDecisionBody>
