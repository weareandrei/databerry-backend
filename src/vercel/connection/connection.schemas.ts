import { z } from 'zod'

/** `POST /vercel/connection/projects` — token may also come in `x-vercel-token`. */
export const ListVercelProjectsBody = z.object({
  token: z.string().max(500).optional(),
})
export type ListVercelProjectsBody = z.infer<typeof ListVercelProjectsBody>
