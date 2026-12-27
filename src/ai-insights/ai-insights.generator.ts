import { Injectable, Logger } from '@nestjs/common'
import { GoogleGenAI } from '@google/genai'
import { todayInTz, validTzOrUtc } from '../common/tz'
import { ProjectOverviewService } from '../project-overview/project-overview.service'
import { projectLabel } from '../project-overview/insights/fetch-insights'
import { ProjectsRepository } from '../projects/projects.repository'
import { UserSettingsService } from '../user-settings/user-settings.service'
import type { AiInsight, AiInsightsReason } from './ai-insights.types'
import { buildInsightsPrompt, INSIGHTS_RESPONSE_SCHEMA, INSIGHTS_SYSTEM_PROMPT } from './insights-prompt'
import { fetchProjectNumbers } from './project-numbers'
import { parseAnswer } from './parse-answer'
import { isEmpty, type ProjectNumbers } from './signals'

const MODEL = 'gemini-2.5-flash'
/** Each project costs ~20 reads from its tools; the oldest projects come first. */
const MAX_PROJECTS = 8
/** Home shows these many, most important first. */
const MAX_ITEMS = 5

export interface GeneratedInsights {
  stable: boolean
  items: AiInsight[]
  /** Nothing to read at all: no projects, or none with any numbers. */
  reason: Extract<AiInsightsReason, 'no_projects' | 'no_data'> | null
  /** For the preview script: what was asked, per project. */
  prompts: { project: string; prompt: string }[]
}

/** Reads a user's numbers and asks the AI what matters. Writes nothing. */
@Injectable()
export class AiInsightsGenerator {
  private readonly logger = new Logger(AiInsightsGenerator.name)
  private readonly genai: GoogleGenAI | null

  constructor(
    private readonly overview: ProjectOverviewService,
    private readonly projects: ProjectsRepository,
    private readonly userSettings: UserSettingsService,
  ) {
    const apiKey = process.env.GEMINI_API_KEY
    this.genai = apiKey ? new GoogleGenAI({ apiKey }) : null
  }

  get available(): boolean {
    return this.genai !== null
  }

  /** `alreadyTold`: per project id, the titles of the last week's insights. */
  async generate(
    userId: string,
    now: Date = new Date(),
    alreadyTold: ReadonlyMap<string, string[]> = new Map(),
  ): Promise<GeneratedInsights> {
    if (!this.genai) throw new Error('GEMINI_API_KEY is not set')
    const settings = await this.userSettings.get(userId).catch(() => null)
    const tz = validTzOrUtc(settings?.timezone)
    const today = todayInTz(tz, now)

    const { data, error } = await this.projects.findByUserId(userId)
    if (error) throw new Error(error.message)
    const projects = (data ?? []).slice(0, MAX_PROJECTS).map(p => ({
      id: p.id as string,
      name: projectLabel(p.name as string, (p.website_url as string | null) ?? null),
    }))

    const items: AiInsight[] = []
    const prompts: GeneratedInsights['prompts'] = []
    const failures: unknown[] = []
    // A connection shared by projects gives them the same numbers: one read is enough.
    const seen = new Set<string>()
    // One project at a time: the tools' rate limits are per account, not per project.
    for (const project of projects) {
      const numbers = await fetchProjectNumbers(this.overview, userId, project, tz, now)
      const fingerprint = JSON.stringify(numbers.daily.metrics)
      if (isEmpty(numbers) || seen.has(fingerprint)) continue
      seen.add(fingerprint)
      const prompt = buildInsightsPrompt(numbers, today, alreadyTold.get(project.id) ?? [])
      prompts.push({ project: project.name, prompt })
      try {
        const found = await this.ask(prompt, project.name)
        items.push(...found.map(i => ({ ...i, projectId: project.id, project: project.name })))
      } catch (err) {
        failures.push(err)
        this.logger.warn(`AI insights for ${project.name} failed: ${String(err).slice(0, 200)}`)
      }
    }
    // Only when none could be read is the run a failure; otherwise the rest are worth showing.
    if (prompts.length > 0 && failures.length === prompts.length) throw failures[0]

    // Nothing was read: that isn't "all stable", it's nothing connected yet.
    if (prompts.length === 0) {
      return { stable: false, items: [], reason: projects.length === 0 ? 'no_projects' : 'no_data', prompts }
    }
    items.sort((a, b) => b.importance - a.importance)
    const kept = items.slice(0, MAX_ITEMS)
    return { stable: kept.length === 0, items: kept, reason: null, prompts }
  }

  /** One project's insights; none when nothing clears the bar. */
  private async ask(prompt: string, project: string): Promise<Omit<AiInsight, 'projectId' | 'project'>[]> {
    const res = await withRetries(() => this.genai!.models.generateContent({
      model: MODEL,
      contents: prompt,
      config: {
        systemInstruction: INSIGHTS_SYSTEM_PROMPT,
        temperature: 0.2,
        maxOutputTokens: 2000,
        responseMimeType: 'application/json',
        responseJsonSchema: INSIGHTS_RESPONSE_SCHEMA,
        // Judging which change matters is the whole job: a little thinking pays.
        thinkingConfig: { thinkingBudget: 1024 },
      },
    }))
    const parsed = parseAnswer(res.text ?? '')
    if (!parsed) {
      this.logger.warn(`AI insights: unreadable answer for ${project}: ${(res.text ?? '').slice(0, 200)}`)
      return []
    }
    return parsed.stable ? [] : parsed.insights
  }
}

/** Busy or rate-limited: wait and try again, up to 3 times. */
async function withRetries<T>(fn: () => Promise<T>, waits = [5_000, 20_000, 45_000]): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn()
    } catch (err) {
      const status = (err as { status?: number }).status
      const busy = status === 429 || status === 500 || status === 503
      if (!busy || attempt >= waits.length) throw err
      await new Promise(r => setTimeout(r, waits[attempt]))
    }
  }
}

export type { ProjectNumbers }
