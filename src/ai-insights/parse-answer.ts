import type { AiInsight } from './ai-insights.types'

/** The AI's answer, checked: anything off is fixed or dropped. */
type Answer = { stable: boolean; insights: Omit<AiInsight, 'projectId' | 'project'>[] }

export function parseAnswer(text: string): Answer | null {
  try {
    const raw = JSON.parse(text) as Partial<Answer>
    const insights = (Array.isArray(raw.insights) ? raw.insights : [])
      .filter(i => i && typeof i.title === 'string' && typeof i.detail === 'string' && i.title.trim() && i.detail.trim())
      .slice(0, 3)
      .map(i => ({
        title: i.title.trim(),
        detail: i.detail.trim(),
        metric: String(i.metric ?? ''),
        direction: (['up', 'down', 'flat'] as const).includes(i.direction) ? i.direction : 'flat',
        tone: (['good', 'bad', 'neutral'] as const).includes(i.tone) ? i.tone : 'neutral',
        importance: ([1, 2, 3] as const).includes(i.importance) ? i.importance : 1,
      }))
    return { stable: raw.stable === true || insights.length === 0, insights }
  } catch {
    return null
  }
}
