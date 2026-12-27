import { GoogleGenAI } from '@google/genai'
import { Injectable, Logger, NotFoundException } from '@nestjs/common'
import { OwnershipService } from '../common/ownership.service'
import { ProjectOverviewService } from '../project-overview/project-overview.service'
import { ProjectSettingsService } from '../project-settings/project-settings.service'
import { DecisionsRepository } from './decisions.repository'
import type { CreateDecisionBody, UpdateDecisionBody } from './decisions.schemas'
import {
  IMPACT_SYSTEM_PROMPT,
  MIN_DAYS_AFTER,
  buildImpactPrompt,
  impactWindows,
  metricChanges,
  sourceShifts,
  todayIn,
  type DecisionAnalysis,
  type WindowNumbers,
} from './decision-impact'

/** Same model as the Ask-AI chat: cheap, and good at short numeric write-ups. */
const MODEL = 'gemini-2.5-flash'

export interface Decision {
  id: string
  projectId: string
  happenedOn: string
  title: string
  note: string | null
  analysis: DecisionAnalysis | null
  createdAt: string
  updatedAt: string
}

/**
 * Decisions a founder pins to a project's graph, and the before/after
 * read of each one. The numbers come from the same place the overview
 * graph does (`ProjectOverviewService`), so what the analysis says matches
 * what the founder sees.
 */
@Injectable()
export class DecisionsService {
  private readonly logger = new Logger(DecisionsService.name)
  private readonly genai: GoogleGenAI | null

  constructor(
    private readonly repo: DecisionsRepository,
    private readonly ownership: OwnershipService,
    private readonly overview: ProjectOverviewService,
    private readonly projectSettings: ProjectSettingsService,
  ) {
    const apiKey = process.env.GEMINI_API_KEY
    this.genai = apiKey ? new GoogleGenAI({ apiKey }) : null
  }

  async list(userId: string, projectId: string): Promise<Decision[]> {
    await this.ownership.assertProject(projectId, userId)
    const { data, error } = await this.repo.listByProject(userId, projectId)
    if (error) throw new Error(error.message)
    return (data ?? []).map(toDecision)
  }

  /** The user's latest decisions across projects (for the AI chat). */
  async listForUser(userId: string, limit = 50): Promise<Decision[]> {
    const { data, error } = await this.repo.listByUser(userId, limit)
    if (error) throw new Error(error.message)
    return (data ?? []).map(toDecision)
  }

  async create(userId: string, body: CreateDecisionBody): Promise<Decision> {
    await this.ownership.assertProject(body.projectId, userId)
    const { data, error } = await this.repo.insert({
      project_id: body.projectId,
      user_id: userId,
      happened_on: body.happenedOn,
      title: body.title,
      note: body.note || null,
    })
    if (error) throw new Error(error.message)
    return toDecision(data)
  }

  async update(userId: string, id: string, body: UpdateDecisionBody): Promise<Decision> {
    const current = await this.get(userId, id)
    const patch: Record<string, unknown> = { updated_at: new Date().toISOString() }
    if (body.title !== undefined) patch.title = body.title
    if (body.note !== undefined) patch.note = body.note || null
    if (body.happenedOn !== undefined && body.happenedOn !== current.happenedOn) {
      patch.happened_on = body.happenedOn
      // The old comparison was for another date.
      patch.analysis = null
      patch.analyzed_at = null
    }
    const { data, error } = await this.repo.update(userId, id, patch)
    if (error) throw new Error(error.message)
    if (!data) throw new NotFoundException('Decision not found')
    return toDecision(data)
  }

  async remove(userId: string, id: string): Promise<{ ok: true }> {
    const { data, error } = await this.repo.delete(userId, id)
    if (error) throw new Error(error.message)
    if (!data) throw new NotFoundException('Decision not found')
    return { ok: true }
  }

  /**
   * Compare the days after the decision with the same number of days
   * before it, write it up with AI, and keep the result on the decision.
   */
  async analyze(userId: string, id: string, tz = 'UTC'): Promise<Decision> {
    const decision = await this.get(userId, id)
    const windows = impactWindows(decision.happenedOn, todayIn(tz))
    const generatedAt = new Date().toISOString()

    if (windows.days < MIN_DAYS_AFTER) {
      // Not stored: in a day or two there will be something to say.
      return {
        ...decision,
        analysis: {
          status: 'too_early',
          days: windows.days,
          before: null,
          after: null,
          changes: [],
          sourceShifts: [],
          overlapping: [],
          summary: null,
          generatedAt,
        },
      }
    }

    const settings = await this.projectSettings.get(decision.projectId, userId)
    const withConversions = !!settings.conversionEvent
    const [before, after, others] = await Promise.all([
      this.windowNumbers(userId, decision.projectId, windows.before, withConversions),
      this.windowNumbers(userId, decision.projectId, windows.after, withConversions),
      this.list(userId, decision.projectId),
    ])
    const overlapping = others
      .filter(
        o =>
          o.id !== decision.id &&
          o.happenedOn >= windows.before.from &&
          o.happenedOn <= windows.after.to,
      )
      .map(o => ({ title: o.title, happenedOn: o.happenedOn }))

    const numbers = {
      days: windows.days,
      before,
      after,
      changes: metricChanges(before, after),
      sourceShifts: sourceShifts(before, after),
      overlapping,
    }
    const summary = await this.writeSummary(decision, numbers)
    const analysis: DecisionAnalysis = { status: 'ready', ...numbers, summary, generatedAt }

    const { data, error } = await this.repo.update(userId, id, {
      analysis,
      analyzed_at: generatedAt,
    })
    if (error) throw new Error(error.message)
    return data ? toDecision(data) : { ...decision, analysis }
  }

  private async get(userId: string, id: string): Promise<Decision> {
    const { data, error } = await this.repo.findById(userId, id)
    if (error) throw new Error(error.message)
    if (!data) throw new NotFoundException('Decision not found')
    return toDecision(data)
  }

  /** One window's totals, read exactly as the overview graph reads them. */
  private async windowNumbers(
    userId: string,
    projectId: string,
    range: { from: string; to: string },
    withConversions: boolean,
  ): Promise<WindowNumbers> {
    // Daily buckets on UTC days — the same grid the graph uses for
    // week / month views.
    const [chart, sources, conversions] = await Promise.all([
      this.overview.fetchChart(
        userId,
        projectId,
        range.from,
        range.to,
        'monthly',
        'visitors',
        'revenue',
      ),
      this.overview.fetchSources(userId, projectId, range.from, range.to, 15).catch(err => {
        this.logger.warn(`sources for decision window failed: ${String(err)}`)
        return null
      }),
      withConversions
        ? this.overview
            .fetchChart(userId, projectId, range.from, range.to, 'monthly', 'conversions', null)
            .catch(() => null)
        : Promise.resolve(null),
    ])
    return {
      from: range.from,
      to: range.to,
      visitors: chart.primaryUnavailable ? null : chart.totalPrimary,
      revenue: chart.secondaryUnavailable ? null : (chart.totalSecondary ?? null),
      conversions: conversions && !conversions.primaryUnavailable ? conversions.totalPrimary : null,
      sources: (sources?.sources ?? []).map(s => ({
        source: s.source,
        label: s.label,
        visitors: s.visitors,
      })),
    }
  }

  /** The AI's read. Fails soft: the numbers are still worth showing. */
  private async writeSummary(
    decision: Decision,
    numbers: Parameters<typeof buildImpactPrompt>[1],
  ): Promise<string | null> {
    if (!this.genai) return null
    try {
      const res = await this.genai.models.generateContent({
        model: MODEL,
        contents: buildImpactPrompt(decision, numbers),
        config: {
          systemInstruction: IMPACT_SYSTEM_PROMPT,
          temperature: 0.3,
          maxOutputTokens: 700,
          // A short write-up from given numbers — no need to "think".
          thinkingConfig: { thinkingBudget: 0 },
        },
      })
      const text = res.text?.trim()
      return text || null
    } catch (err) {
      this.logger.warn(`decision summary failed (${decision.id}): ${String(err).slice(0, 300)}`)
      return null
    }
  }
}

function toDecision(row: Record<string, unknown>): Decision {
  return {
    id: row.id as string,
    projectId: row.project_id as string,
    happenedOn: String(row.happened_on).slice(0, 10),
    title: row.title as string,
    note: (row.note as string | null) ?? null,
    analysis: (row.analysis as DecisionAnalysis | null) ?? null,
    createdAt: row.created_at as string,
    updatedAt: row.updated_at as string,
  }
}
