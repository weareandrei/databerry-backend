import type { Logger } from '@nestjs/common'
import type { PosthogApiClient } from '../../posthog-api.client'
import { dateRangeValues, HOGQL_MAX_GROUP_ROWS, tzDateRangeCondition } from './hogql-utils'

/**
 * What a landing URL / person says about the campaign behind a visit.
 *   - `utm`      — `utm_campaign` (a name, or a Google Ads campaign id when
 *                  the ad's final URL suffix uses `{campaignid}`)
 *   - `gadId`    — `gad_campaignid`, the campaign id Google Ads' auto-tagging
 *                  puts on the URL by itself (not on every click)
 *   - `paid`     — it was an ad: the URL carries a Google click id, or its
 *                  `utm_medium` says so (`cpc`, `paid_social`…)
 *
 * A `utm_campaign` alone does NOT make an ad: directories, newsletters and
 * partners tag their links too.
 */
export interface CampaignSignal {
  utm: string
  gadId: string
  paid: boolean
}

export interface CampaignVisitorsRow extends CampaignSignal {
  visitors: number
}

/** `utm_medium` values that mean somebody paid for the click. */
const PAID_MEDIUM = '^(cpc|ppc|cpm|cpv|cpa|cpp|paid.*|ads?|display|banner|retargeting|remarketing)$'

export const isPaidMedium = (medium: string) => new RegExp(PAID_MEDIUM).test(medium.toLowerCase())

const paidMediumSql = (medium: string) => `match(lower(ifNull(${medium}, '')), '${PAID_MEDIUM}')`

/** Emails per person lookup — keeps one request's size bounded. */
const EMAILS_PER_QUERY = 500

/**
 * `extractURLParameter` returns the raw, still-encoded value, while
 * PostHog's own `utm_campaign` property is decoded. Decode here so the same
 * campaign read from either place compares equal.
 */
export function decodeUrlValue(raw: string | null | undefined): string {
  const spaced = (raw ?? '').replace(/\+/g, ' ').trim()
  try {
    return decodeURIComponent(spaced).trim()
  } catch {
    return spaced // malformed %-escape: keep it as is
  }
}

const urlParam = (url: string, name: string) =>
  `ifNull(extractURLParameter(ifNull(${url}, ''), '${name}'), '')`

/** True when the URL has any Google Ads click id (gbraid / wbraid = iOS clicks). */
const isAdClick = (url: string) =>
  `(${['gclid', 'gbraid', 'wbraid', 'gad_campaignid'].map(p => `${urlParam(url, p)} != ''`).join(' OR ')})`

/**
 * People who ARRIVED from each campaign in the range: pageviews whose own
 * URL carries the campaign tag. Deliberately not the person's first-touch
 * campaign — next to this range's ad spend, someone who clicked an ad months
 * ago and came back today by themselves must not count as today's ad visitor.
 */
export async function fetchPosthogCampaignVisitors(
  client: PosthogApiClient,
  dateFrom: string,
  dateTo: string,
  logger: Logger,
  tz: string = 'UTC',
): Promise<CampaignVisitorsRow[]> {
  const url = 'properties.$current_url'
  const tagged = ['utm_campaign=', 'gad_campaignid=', 'gclid=', 'gbraid=', 'wbraid=']
    .map(p => `${url} LIKE '%${p}%'`)
    .join(' OR ')
  const utm = urlParam(url, 'utm_campaign')
  const gadId = urlParam(url, 'gad_campaignid')
  const hogql =
    `SELECT ${utm} AS utm, ` +
    `${gadId} AS gad_id, ` +
    // Aggregated, not grouped by: one campaign's visitors shouldn't be split
    // (and counted twice) over having a click id or not.
    `max(if(${isAdClick(url)} OR ${paidMediumSql(urlParam(url, 'utm_medium'))}, 1, 0)) AS paid, ` +
    `count(DISTINCT person_id) AS visitors ` +
    `FROM events WHERE event = '$pageview' AND ${tzDateRangeCondition(tz)} AND (${tagged}) ` +
    `GROUP BY utm, gad_id ORDER BY visitors DESC LIMIT ${HOGQL_MAX_GROUP_ROWS}`

  try {
    const json = await client.queryHogql(hogql, dateRangeValues(dateFrom, dateTo))
    return (json.results ?? []).map(([utm, gadId, paid, visitors]) => ({
      utm: decodeUrlValue(utm as string | null),
      gadId: decodeUrlValue(gadId as string | null),
      paid: Number(paid) === 1,
      visitors: Number(visitors) || 0,
    }))
  } catch (err) {
    logger.error(`PostHog campaign visitors query failed: ${String(err)}`)
    throw err
  }
}

/**
 * The campaign that brought each of these people, by (lower-case) email.
 * First touch wins — the same rule as traffic sources; someone who first
 * came some other way but has a later campaign gets that one.
 *
 * Emails PostHog doesn't know are absent from the map ("not linked to a
 * visitor"); known people who never came from a campaign are present with an
 * empty signal. The site must put `email` on the person
 * (`posthog.identify(id, { email })`) for this to find anyone.
 */
export async function fetchPosthogCampaignByEmail(
  client: PosthogApiClient,
  emails: string[],
  logger: Logger,
): Promise<Map<string, CampaignSignal>> {
  const out = new Map<string, CampaignSignal>()
  const initialUrl = 'properties.$initial_current_url'
  // Everything is read from ONE touch — the first if it had a campaign, else
  // the latest — so an ad clicked later can't turn an earlier link into an ad.
  const first =
    `(ifNull(properties.$initial_utm_campaign, '') != '' OR ` +
    `ifNull(properties.$initial_gclid, '') != '' OR ${isAdClick(initialUrl)})`
  const firstPaid =
    `(ifNull(properties.$initial_gclid, '') != '' OR ${isAdClick(initialUrl)} OR ` +
    `${paidMediumSql('properties.$initial_utm_medium')})`
  const latestPaid = `(ifNull(properties.gclid, '') != '' OR ${paidMediumSql('properties.utm_medium')})`
  const hogql =
    `SELECT lower(properties.email) AS email, ` +
    `if(${first}, ifNull(properties.$initial_utm_campaign, ''), ifNull(properties.utm_campaign, '')) AS utm, ` +
    `${urlParam(initialUrl, 'gad_campaignid')} AS gad_id, ` +
    `if(if(${first}, ${firstPaid}, ${latestPaid}), 1, 0) AS paid ` +
    `FROM persons WHERE has({emails}, lower(properties.email)) ` +
    `ORDER BY created_at ASC LIMIT ${HOGQL_MAX_GROUP_ROWS}`

  for (let i = 0; i < emails.length; i += EMAILS_PER_QUERY) {
    try {
      const json = await client.queryHogql(hogql, { emails: emails.slice(i, i + EMAILS_PER_QUERY) })
      for (const [email, utm, gadId, paid] of json.results ?? []) {
        const key = String(email ?? '')
        const signal: CampaignSignal = {
          utm: String(utm ?? '').trim(),
          gadId: decodeUrlValue(gadId as string | null),
          paid: Number(paid) === 1,
        }
        // Same email on several PostHog persons (never merged): the oldest
        // one that knows a campaign decides.
        const known = out.get(key)
        if (!known || !hasCampaign(known)) {
          if (!known || hasCampaign(signal)) out.set(key, signal)
        }
      }
    } catch (err) {
      logger.error(`PostHog campaign-by-email query failed: ${String(err)}`)
      throw err
    }
  }
  return out
}

/** Whether a signal says anything about a campaign at all. */
export function hasCampaign(s: CampaignSignal): boolean {
  return s.utm !== '' || s.gadId !== '' || s.paid
}
