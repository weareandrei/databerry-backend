import { z } from 'zod'

/** `POST /suggestions` — the controller enforces the (trimmed) minimum length. */
export const SuggestionBody = z.object({
  suggestion: z.string().trim().max(5_000),
})
export type SuggestionBody = z.infer<typeof SuggestionBody>
