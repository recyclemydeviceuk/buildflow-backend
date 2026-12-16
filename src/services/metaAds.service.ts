import { metaConfig } from '../config/meta'
import { Lead } from '../models/Lead'
import { metaId } from '../utils/metaLeadFields'
import { AdSpend, buildAdsReport } from '../utils/metaAdsReport'
import { graphGetAll, toMetaError } from './metaGraph.service'

const SPEND_TTL_MS = 15 * 60_000
const spendCache = new Map<string, { expires: number; value: SpendResult }>()

interface SpendResult {
  rows: AdSpend[]
  currency: string | null
  error: string | null
}

export const listAdAccounts = async (): Promise<string[]> => {
  if (metaConfig.adAccountIds.length) return metaConfig.adAccountIds
  const rows = await graphGetAll<any>('me/adaccounts', { params: { fields: 'account_id', limit: 100 } })
  return rows.map((row) => String(row.account_id)).filter(Boolean)
}

const amount = (value: unknown): number => {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : 0
}

/** Spend per ad. The report still works without it, so failures are reported, not thrown. */
const fetchSpend = async (from: string, to: string): Promise<SpendResult> => {
  if (!metaConfig.accessToken) return { rows: [], currency: null, error: 'META_ACCESS_TOKEN is not set' }
  const key = `${from}:${to}`
  const cached = spendCache.get(key)
  if (cached && cached.expires > Date.now()) return cached.value

  const result: SpendResult = { rows: [], currency: null, error: null }
  try {
    for (const account of await listAdAccounts()) {
      try {
        const rows = await graphGetAll<any>(`act_${account}/insights`, {
          params: {
            level: 'ad',
            fields:
              'account_currency,campaign_id,campaign_name,adset_id,adset_name,ad_id,ad_name,spend,impressions,clicks',
            time_range: JSON.stringify({ since: from, until: to }),
            limit: 200,
          },
        })
        for (const row of rows) {
          result.currency = result.currency || row.account_currency || null
          result.rows.push({
            campaignId: metaId(row.campaign_id),
            campaignName: row.campaign_name || null,
            adsetId: metaId(row.adset_id),
            adsetName: row.adset_name || null,
            adId: metaId(row.ad_id),
            adName: row.ad_name || null,
            spend: amount(row.spend),
            impressions: amount(row.impressions),
            clicks: amount(row.clicks),
          })
        }
      } catch (err) {
        result.error = `Ad account ${account}: ${toMetaError(err).message}`
      }
    }
  } catch (err) {
    result.error = toMetaError(err).message
  }
  if (!result.error) {
    if (spendCache.size > 100) spendCache.clear()
    spendCache.set(key, { value: result, expires: Date.now() + SPEND_TTL_MS })
  }
  return result
}

/** `from` / `to` are India calendar days, 'YYYY-MM-DD', both included. */
export const getMetaAdsReport = async (from: string, to: string) => {
  const range = { $gte: new Date(`${from}T00:00:00+05:30`), $lte: new Date(`${to}T23:59:59.999+05:30`) }
  const [leads, spend] = await Promise.all([
    Lead.find({
      $and: [
        { $or: [{ source: /^\s*meta\s*$/i }, { metaLeadId: { $gt: '' } }] },
        { $or: [{ metaCreatedAt: range }, { metaCreatedAt: null, createdAt: range }] },
      ],
    })
      .select(
        'disposition campaign campaignId metaAdsetId metaAdsetName metaAdId metaAdName dispositionHistory.to dispositionHistory.kind statusNotes.status'
      )
      .lean(),
    fetchSpend(from, to),
  ])
  return { from, to, currency: spend.currency || 'INR', spendError: spend.error, ...buildAdsReport(leads as any[], spend.rows) }
}
