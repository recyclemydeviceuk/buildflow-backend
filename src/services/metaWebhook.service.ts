import crypto from 'crypto'
import { metaConfig } from '../config/meta'
import { MetaLeadIntake } from '../models/MetaLeadIntake'
import { patchMetaState } from '../models/MetaSyncState'
import { logger } from '../utils/logger'
import { metaId, metaTime } from '../utils/metaLeadFields'
import { graphGet, graphPost, toMetaError } from './metaGraph.service'
import { drainMetaLeads, enqueueMetaLead, getPageToken, IntakeHint } from './metaLead.service'

const hash = (value: string) => crypto.createHash('sha256').update(value).digest()
export const safeEqual = (a: string, b: string): boolean => crypto.timingSafeEqual(hash(a), hash(b))

/** Meta signs each webhook with the app secret over the exact bytes it sent. */
export const isSignedByMeta = (rawBody: Buffer | undefined, header: string | undefined, secret: string): boolean => {
  if (!rawBody || !header?.startsWith('sha256=')) return false
  const expected = crypto.createHmac('sha256', secret).update(rawBody).digest('hex')
  return safeEqual(header.slice('sha256='.length), expected)
}

/** Lead ids in a webhook body. Meta may batch several into one call. */
export const leadHintsFrom = (body: any): IntakeHint[] => {
  if (body?.object !== 'page' || !Array.isArray(body.entry)) return []
  const hints: IntakeHint[] = []
  for (const entry of body.entry) {
    for (const change of Array.isArray(entry?.changes) ? entry.changes : []) {
      if (change?.field !== 'leadgen') continue
      const leadgenId = metaId(change.value?.leadgen_id)
      if (!leadgenId) continue
      hints.push({
        leadgenId,
        pageId: metaId(change.value?.page_id) || metaId(entry?.id),
        formId: metaId(change.value?.form_id),
        adId: metaId(change.value?.ad_id),
        createdAt: metaTime(change.value?.created_time),
        via: 'webhook',
      })
    }
  }
  return hints
}

/** Save the ids, then let the caller answer Meta; details are fetched after. */
export const receiveMetaWebhook = async (body: unknown): Promise<number> => {
  // Only our own Pages: the app could be installed on others.
  const hints = leadHintsFrom(body).filter(
    (hint) => !metaConfig.pageIds.length || !hint.pageId || metaConfig.pageIds.includes(hint.pageId)
  )
  if (!hints.length) return 0
  for (const hint of hints) await enqueueMetaLead(hint)
  await patchMetaState({ lastWebhookAt: new Date() })
  void drainMetaLeads().catch((err) => logger.warn('Meta lead processing crashed', { error: toMetaError(err).message }))
  return hints.length
}

/**
 * Point the Meta app's lead webhook at this server and subscribe the Pages.
 * Safe to repeat. An app has one webhook address for Pages, so if another tool
 * already uses it, this reports that instead of cutting the tool off.
 */
export const ensureMetaWebhook = async (): Promise<{ ready: boolean; error: string | null }> => {
  const finish = async (error: string | null) => {
    await patchMetaState(error ? { webhookError: error, webhookReadyAt: null } : { webhookError: null, webhookReadyAt: new Date() })
    return { ready: !error, error }
  }
  const { appId, appSecret, verifyToken, webhookUrl } = metaConfig
  if (!appId || !appSecret || !verifyToken || !webhookUrl) {
    return finish('META_APP_ID, META_APP_SECRET, META_VERIFY_TOKEN and APP_BASE_URL are all needed for instant delivery')
  }

  try {
    const appToken = `${appId}|${appSecret}`
    const current = await graphGet<{ data?: any[] }>(`${appId}/subscriptions`, { token: appToken }).catch((err) => {
      // Meta calls this an "access token" error, which points at the wrong setting.
      if (toMetaError(err).isAuth) throw new Error('META_APP_SECRET is not the secret of the app in META_APP_ID')
      throw err
    })
    const page = (current.data || []).find((item) => item.object === 'page')
    if (page?.active && page.callback_url && page.callback_url !== webhookUrl) {
      return finish(`This Meta app already sends Page updates to another address (${new URL(page.callback_url).host})`)
    }
    const fields: string[] = (page?.fields || []).map((field: any) => (typeof field === 'string' ? field : field?.name))
    if (!page?.active || !fields.includes('leadgen')) {
      await graphPost(
        `${appId}/subscriptions`,
        {
          object: 'page',
          callback_url: webhookUrl,
          verify_token: verifyToken,
          fields: Array.from(new Set([...fields.filter(Boolean), 'leadgen'])).join(','),
        },
        { token: appToken }
      )
    }
    for (const pageId of metaConfig.pageIds) {
      const token = await getPageToken(pageId)
      if (!token) return finish(`The access token has no access to Page ${pageId}`)
      await graphPost(`${pageId}/subscribed_apps`, { subscribed_fields: 'leadgen' }, { token })
    }
    return finish(null)
  } catch (err) {
    return finish(toMetaError(err).message)
  }
}

export const countIntake = async (since: Date): Promise<Record<string, number>> => {
  const rows = await MetaLeadIntake.aggregate<{ _id: string; n: number }>([
    { $match: { createdAt: { $gte: since } } },
    { $group: { _id: { $ifNull: ['$result', '$state'] }, n: { $sum: 1 } } },
  ])
  return Object.fromEntries(rows.map((row) => [row._id, row.n]))
}
