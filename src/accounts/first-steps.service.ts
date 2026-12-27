import { Injectable, Logger } from '@nestjs/common'
import { isMissingTableError, warnOnce } from '../common/schema-compat'
import { DecisionsRepository } from '../decisions/decisions.repository'
import { ViewsRepository } from '../views/views.repository'

/** Every new project gets these by itself, so they say nothing about the user. */
const AUTOMATIC_VIEW_TYPES = ['project_overview', 'project_overview_sources']

export interface FirstSteps {
  /** The user added a view of their own. */
  createdView: boolean
  /** The user marked a decision on a graph. */
  markedDecision: boolean
}

@Injectable()
export class FirstStepsService {
  private readonly logger = new Logger(FirstStepsService.name)

  constructor(
    private readonly views: ViewsRepository,
    private readonly decisions: DecisionsRepository,
  ) {}

  async get(userId: string): Promise<FirstSteps> {
    const [createdView, markedDecision] = await Promise.all([
      this.createdView(userId),
      this.markedDecision(userId),
    ])
    return { createdView, markedDecision }
  }

  private async createdView(userId: string): Promise<boolean> {
    const { count, error } = await this.views.countByUserExceptTypes(userId, AUTOMATIC_VIEW_TYPES)
    if (error) throw new Error(error.message)
    return (count ?? 0) > 0
  }

  private async markedDecision(userId: string): Promise<boolean> {
    const { count, error, status } = await this.decisions.countByUser(userId)
    // A count has no response body, so a missing table may be only a 404.
    if (error && (isMissingTableError(error) || status === 404)) {
      warnOnce(
        this.logger,
        'project_decisions',
        'project_decisions is missing: run scripts/2026-12-project-decisions.sql',
      )
      return false
    }
    if (error) throw new Error(error.message)
    return (count ?? 0) > 0
  }
}
