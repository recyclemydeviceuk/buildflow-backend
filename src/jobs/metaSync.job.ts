import { metaConfig } from '../config/meta'
import { readMetaState } from '../models/MetaSyncState'
import { syncMetaConversions } from '../services/metaConversions.service'
import { toMetaError } from '../services/metaGraph.service'
import { drainMetaLeads, pollMetaLeads } from '../services/metaLead.service'
import { ensureMetaWebhook } from '../services/metaWebhook.service'
import { logger } from '../utils/logger'

const EVERY_MS = 60_000
const WEBHOOK_CHECK_EVERY_MS = 60 * 60_000
// During a deploy Meta's verification call could still reach the old server.
const WEBHOOK_FIRST_CHECK_MS = 2 * 60_000

let timer: NodeJS.Timeout | null = null
let busy = false
let nextWebhookCheck = 0

const guarded = async (label: string, work: () => Promise<unknown>) => {
  try {
    await work()
  } catch (err) {
    logger.error(`Meta ${label} failed`, { error: toMetaError(err).message })
  }
}

const tick = async () => {
  if (busy) return
  busy = true
  try {
    if (metaConfig.leadsReady) {
      await guarded('lead poll', pollMetaLeads)
      await guarded('lead processing', drainMetaLeads)
      if (Date.now() >= nextWebhookCheck) {
        nextWebhookCheck = Date.now() + WEBHOOK_CHECK_EVERY_MS
        await guarded('webhook check', async () => {
          const before = (await readMetaState()).webhookError || null
          const { error } = await ensureMetaWebhook()
          if (error && error !== before) logger.warn('Meta instant delivery is off, polling every minute instead', { error })
        })
      }
    }
    if (metaConfig.conversionsReady) await guarded('conversions sync', syncMetaConversions)
  } finally {
    busy = false
  }
}

export const startMetaSync = (): void => {
  if (timer) return
  nextWebhookCheck = Date.now() + WEBHOOK_FIRST_CHECK_MS
  timer = setInterval(() => void tick(), EVERY_MS)
  timer.unref?.()
  void tick()
  logger.info('Meta sync started', { leads: metaConfig.leadsReady, conversions: metaConfig.conversionsReady })
}

export const stopMetaSync = (): void => {
  if (timer) clearInterval(timer)
  timer = null
}
