import { z } from 'zod'

/** `POST /people/sync` */
export const SyncPeopleBody = z.object({
  projectId: z.uuid(),
})
export type SyncPeopleBody = z.infer<typeof SyncPeopleBody>
