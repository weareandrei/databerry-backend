/** One thing the AI thinks the founder should know. */
export interface AiInsight {
  projectId: string
  /** How the app names the project: its website, else its name. */
  project: string
  title: string
  detail: string
  metric: string
  direction: 'up' | 'down' | 'flat'
  tone: 'good' | 'bad' | 'neutral'
  /** 3 = act today, 2 = this week, 1 = interesting. */
  importance: 1 | 2 | 3
}

/**
 * Why there's nothing to show, so Home can say what to do instead of
 * "all stable":
 *   - `disabled`: AI insights aren't switched on for this user.
 *   - `not_configured`: the server is missing its AI key or table.
 *   - `failed`: the last read failed; it's tried again in a few hours.
 *   - `no_projects`: the user has no projects yet.
 *   - `no_data`: projects, but no connected tool has any numbers yet.
 */
export type AiInsightsReason = 'disabled' | 'not_configured' | 'failed' | 'no_projects' | 'no_data'

export interface AiInsightsResponse {
  /**
   * `off`: not for this user (yet). `none`: nothing read yet.
   * `running`: being read now. `ready`: here it is.
   */
  status: 'off' | 'none' | 'running' | 'ready'
  /** Set when there are no insights for a reason other than "all is fine". */
  reason: AiInsightsReason | null
  generatedAt: string | null
  stable: boolean
  items: AiInsight[]
}
