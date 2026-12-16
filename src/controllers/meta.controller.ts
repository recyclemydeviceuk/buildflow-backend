import { NextFunction, Request, Response } from 'express'
import { metaConfig } from '../config/meta'
import { MetaConversionEvent } from '../models/MetaConversionEvent'
import { MetaLeadIntake } from '../models/MetaLeadIntake'
import { readMetaState } from '../models/MetaSyncState'
import { getMetaAdsReport, listAdAccounts } from '../services/metaAds.service'
import { syncMetaConversions } from '../services/metaConversions.service'
import { graphGet, toMetaError } from '../services/metaGraph.service'
import {
  clearMetaCaches,
  getBackfillStatus,
  listLeadForms,
  startMetaBackfill,
  syncMetaLeadsNow,
} from '../services/metaLead.service'
import { countIntake, ensureMetaWebhook } from '../services/metaWebhook.service'

const DAY = 24 * 60 * 60_000
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/
const indiaDay = (date: Date): string => new Date(date.getTime() + 5.5 * 60 * 60_000).toISOString().slice(0, 10)

/** Cheap, database-only summary. Safe to load with the page. */
export const getMetaStatus = async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const since = new Date(Date.now() - 7 * DAY)
    const [state, intake, waiting, conversions, lastSent, recent] = await Promise.all([
      readMetaState(),
      countIntake(since),
      MetaLeadIntake.countDocuments({ state: 'pending' }),
      MetaConversionEvent.aggregate<{ _id: { stage: string; state: string }; n: number }>([
        { $match: { createdAt: { $gte: since } } },
        { $group: { _id: { stage: '$eventName', state: '$state' }, n: { $sum: 1 } } },
      ]),
      MetaConversionEvent.findOne({ state: 'sent' }).sort({ sentAt: -1 }).select('sentAt').lean(),
      MetaLeadIntake.find()
        .sort({ metaCreatedAt: -1, createdAt: -1 })
        .limit(15)
        .select('leadgenId via state result lead metaCreatedAt createdAt lastError')
        .populate('lead', 'name disposition campaign metaAdsetName metaAdName')
        .lean(),
    ])

    const stages: Record<string, { sent: number; waiting: number; failed: number }> = {}
    for (const row of conversions) {
      const stage = (stages[row._id.stage] = stages[row._id.stage] || { sent: 0, waiting: 0, failed: 0 })
      if (row._id.state === 'sent') stage.sent += row.n
      else if (row._id.state === 'pending') stage.waiting += row.n
      else stage.failed += row.n
    }

    return res.status(200).json({
      success: true,
      data: {
        leads: {
          enabled: metaConfig.leadsEnabled,
          ready: metaConfig.leadsReady,
          lastPollAt: state.lastPollAt || null,
          lastPollError: state.lastPollError || null,
          lastWebhookAt: state.lastWebhookAt || null,
          instant: Boolean(state.webhookReadyAt) && !state.webhookError,
          instantError: state.webhookError || null,
          adDetailsError: state.adDetailsError || null,
          activeForms: state.activeForms ?? null,
          waiting,
          last7Days: intake,
        },
        conversions: {
          enabled: metaConfig.conversionsEnabled,
          ready: metaConfig.conversionsReady,
          testMode: Boolean(metaConfig.testEventCode),
          lastSentAt: lastSent?.sentAt || null,
          lastError: state.lastConversionError || null,
          last7Days: stages,
        },
        recent,
        backfill: getBackfillStatus(),
      },
    })
  } catch (err) {
    next(err)
  }
}

interface Check {
  name: string
  ok: boolean
  detail: string
}

const NEEDED_PERMISSIONS = [
  'leads_retrieval',
  'pages_show_list',
  'pages_read_engagement',
  'pages_manage_metadata',
  'pages_manage_ads',
  'ads_management',
  'ads_read',
]

/** Live check of everything Meta has to allow, so setup problems name themselves. */
export const checkMetaConnection = async (_req: Request, res: Response, next: NextFunction) => {
  try {
    clearMetaCaches()
    const checks: Check[] = []
    const check = async (name: string, work: () => Promise<string>) => {
      try {
        checks.push({ name, ok: true, detail: await work() })
      } catch (err) {
        checks.push({ name, ok: false, detail: toMetaError(err).message })
      }
    }

    await check('Access token', async () => {
      const me = await graphGet<{ name?: string; id: string }>('me', { params: { fields: 'id,name' } })
      return `Works as "${me.name || me.id}"`
    })
    if (checks[0].ok) {
      await check('Permissions', async () => {
        const granted = await graphGet<{ data: Array<{ permission: string; status: string }> }>('me/permissions')
        const have = new Set(granted.data.filter((row) => row.status === 'granted').map((row) => row.permission))
        const missing = NEEDED_PERMISSIONS.filter((permission) => !have.has(permission))
        if (missing.length) throw new Error(`Missing: ${missing.join(', ')}`)
        return 'All needed permissions granted'
      })
      for (const pageId of metaConfig.pageIds) {
        await check('Facebook Page', async () => {
          const page = await graphGet<{ name?: string }>(pageId, { params: { fields: 'name' } })
          return page.name || pageId
        })
      }
      await check('Lead forms', async () => {
        const forms = await listLeadForms()
        if (!forms.length) throw new Error('No active lead forms found')
        return `${forms.length} active: ${forms.map((form) => form.name || form.id).slice(0, 5).join(', ')}${forms.length > 5 ? '…' : ''}`
      })
      await check('Ad accounts', async () => {
        const accounts = await listAdAccounts()
        if (!accounts.length) throw new Error('The token has no ad account assigned')
        const names = await Promise.all(
          accounts.map(async (id) => (await graphGet<{ name?: string }>(`act_${id}`, { params: { fields: 'name' } })).name || id)
        )
        return names.join(', ')
      })
    }
    await check('Dataset for statuses', async () => {
      if (!metaConfig.datasetId) throw new Error('META_DATASET_ID is not set')
      const dataset = await graphGet<{ name?: string }>(metaConfig.datasetId, {
        token: metaConfig.conversionsToken,
        params: { fields: 'name' },
      })
      return dataset.name || metaConfig.datasetId
    })
    if (metaConfig.leadsReady) {
      await check('Instant delivery', async () => {
        const { error } = await ensureMetaWebhook()
        if (error) throw new Error(`${error.replace(/\.$/, '')}. New leads still arrive within seconds, because the CRM checks Meta every 5 seconds.`)
        return 'Meta sends new leads the moment they are submitted'
      })
    }
    return res.status(200).json({ success: true, data: checks })
  } catch (err) {
    next(err)
  }
}

export const syncMetaNow = async (_req: Request, res: Response, next: NextFunction) => {
  try {
    if (!metaConfig.leadsReady && !metaConfig.conversionsReady) {
      return res.status(409).json({ success: false, message: 'Meta is not configured yet' })
    }
    const leads = metaConfig.leadsReady ? await syncMetaLeadsNow() : null
    const conversions = metaConfig.conversionsReady ? await syncMetaConversions() : null
    return res.status(200).json({ success: true, data: { leads, conversions } })
  } catch (err) {
    next(err)
  }
}

export const backfillMetaAdDetails = async (req: Request, res: Response, next: NextFunction) => {
  try {
    if (!metaConfig.leadsReady) {
      return res.status(409).json({ success: false, message: 'The Meta lead feed is not configured yet' })
    }
    const days = Math.min(Math.max(Math.round(Number(req.body?.days) || 90), 1), 90)
    return res.status(202).json({ success: true, data: startMetaBackfill(days) })
  } catch (err) {
    next(err)
  }
}

export const getMetaAds = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const to = ISO_DAY.test(String(req.query.to)) ? String(req.query.to) : indiaDay(new Date())
    const from = ISO_DAY.test(String(req.query.from)) ? String(req.query.from) : indiaDay(new Date(Date.now() - 29 * DAY))
    if (from > to) return res.status(400).json({ success: false, message: '"from" must not be after "to"' })
    return res.status(200).json({ success: true, data: await getMetaAdsReport(from, to) })
  } catch (err) {
    next(err)
  }
}
