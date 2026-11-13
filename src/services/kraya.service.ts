import axios from 'axios'
import mongoose from 'mongoose'
import { krayaConfig, KRAYA_LEAD_SOURCE } from '../config/kraya'
import { Lead } from '../models/Lead'
import { Call } from '../models/Call'
import { logger } from '../utils/logger'
import { LEAD_CREATED, SKIP_KRAYA_SYNC, leadEvents } from '../utils/leadEvents'

// Outbound half of the Kraya AI integration:
//   • every new BuildFlow lead → Kraya Leads API (upsert by phone), so Kraya's
//     WhatsApp AI can qualify and follow up;
//   • every finished Exotel call → Kraya Calls API, so its AI knows a rep spoke
//     to the lead (and when a call went unanswered).
// The inbound half (Kraya → BuildFlow webhook) lives in webhooks/kraya.webhook.ts.
//
// Nothing here may ever block or fail lead creation or call handling: every
// entry point is fire-and-forget and swallows its own errors.

type Id = string | mongoose.Types.ObjectId

const TERMINAL_CALL_STATUSES = new Set(['completed', 'failed', 'no-answer', 'busy', 'canceled'])
const MAX_NOTES_LENGTH = 5000
// Delay before pushing a new lead, so the creating flow can finish its own
// follow-up writes (name fix-ups, routing) and the duplicate check first.
const LEAD_PUSH_DELAY_MS = 2_000
const RETRY_DELAYS_MS = [2_000, 6_000]

// ── Pure helpers ────────────────────────────────────────────────────────────

const digitsOf = (value?: string | null): string => String(value || '').replace(/\D/g, '')

/** BuildFlow phone (any format) → Kraya's "+91-XXXXXXXXXX". Null if unusable. */
export const toKrayaPhone = (raw?: string | null): string | null => {
  const digits = digitsOf(raw).replace(/^0+/, '')
  if (digits.length === 10) return `+91-${digits}`
  if (digits.length === 12 && digits.startsWith('91')) return `+91-${digits.slice(2)}`
  if (digits.length > 10 && digits.length <= 15) return `+${digits}`
  return null
}

// Names BuildFlow invents when it only knows a phone number ("Direct 4821",
// "Manual Lead", …). Kraya's AI greets leads by name, so never send these.
const AUTO_NAME = /^(direct|manual|exotel|lead|kraya)(\s+lead|\s+\d{4})$/i

export const krayaNameFor = (name?: string | null, phone?: string | null): string => {
  const trimmed = String(name || '').trim()
  if (!trimmed || AUTO_NAME.test(trimmed)) return 'Customer'
  const nameDigits = digitsOf(trimmed)
  if (nameDigits && nameDigits.length >= 7 && nameDigits === digitsOf(phone).slice(-nameDigits.length)) {
    return 'Customer'
  }
  return trimmed
}

const present = (value: unknown): value is string =>
  typeof value === 'string' && value.trim() !== '' && value.trim().toLowerCase() !== 'unknown'

export interface KrayaLeadInput {
  _id: Id
  name?: string | null
  phone?: string | null
  email?: string | null
  city?: string | null
  source?: string | null
  campaign?: string | null
  budget?: string | null
  notes?: string | null
  lastActivityNote?: string | null
}

export const buildKrayaLeadPayload = (
  lead: KrayaLeadInput,
  options: { pipeline?: string | null; stage?: string | null; sequence?: string | null } = {}
): Record<string, string> | null => {
  const phone = toKrayaPhone(lead.phone)
  if (!phone) return null

  const payload: Record<string, string> = {
    name: krayaNameFor(lead.name, lead.phone),
    phone,
    buildflow_lead_id: String(lead._id),
  }
  if (present(lead.email)) payload.email = lead.email.trim()
  const notes = present(lead.notes) ? lead.notes : present(lead.lastActivityNote) ? lead.lastActivityNote : null
  if (notes) payload.notes = notes.trim().slice(0, MAX_NOTES_LENGTH)
  if (options.pipeline) payload.pipeline = options.pipeline
  if (options.stage) payload.stage = options.stage
  if (options.sequence) payload.sequence = options.sequence
  // Custom attributes — Kraya stores any extra top-level keys on the lead.
  if (present(lead.source)) payload.source = lead.source.trim()
  if (present(lead.city)) payload.city = lead.city.trim()
  if (present(lead.campaign)) payload.campaign = lead.campaign.trim()
  if (present(lead.budget)) payload.budget = lead.budget.trim()
  return payload
}

export interface KrayaLeadSkipInput {
  source?: string | null
  isDuplicate?: boolean | null
  krayaLeadId?: number | null
}

/** Why a lead must not be pushed, or null when it should be. */
export const krayaLeadSkipReason = (lead: KrayaLeadSkipInput, excludedSources: string[]): string | null => {
  if (lead.krayaLeadId) return 'already linked to Kraya'
  const source = String(lead.source || '').trim().toLowerCase()
  if (source === KRAYA_LEAD_SOURCE.toLowerCase()) return 'lead came from Kraya'
  if (lead.isDuplicate) return 'duplicate lead'
  if (source && excludedSources.includes(source)) return `source "${lead.source}" is excluded`
  return null
}

export interface KrayaCallInput {
  status?: string | null
  outcome?: string | null
  duration?: number | null
  direction?: string | null
  representativeName?: string | null
  representativeAnswered?: boolean | null
  phone?: string | null
  summary?: string | null
  notes?: string | null
}

export const isAnsweredCall = (call: KrayaCallInput): boolean =>
  call.outcome === 'Connected' && Number(call.duration || 0) > 0

export const buildKrayaCallNotes = (call: KrayaCallInput): string => {
  const seconds = Math.max(0, Math.round(Number(call.duration || 0)))
  const who = call.representativeName ? ` by ${call.representativeName}` : ''
  const kind = call.direction === 'incoming' ? 'Incoming' : 'Outgoing'
  const lines = isAnsweredCall(call)
    ? [`${kind} call${who} via BuildFlow. Talk time ${Math.floor(seconds / 60)}m ${seconds % 60}s.`]
    : [`${kind} call${who} via BuildFlow was not answered${call.outcome ? ` (${call.outcome})` : ''}.`]
  if (present(call.summary)) lines.push(`Summary: ${call.summary.trim()}`)
  if (present(call.notes)) lines.push(`Rep notes: ${call.notes.trim()}`)
  return lines.join('\n').slice(0, MAX_NOTES_LENGTH)
}

/**
 * Body for a new Kraya call log, or null when the call should not be logged
 * (still running, or an outbound call where the rep never picked up, so the
 * customer was never dialled).
 */
export const buildKrayaCallPayload = (
  call: KrayaCallInput,
  lead: { krayaLeadId?: number | null; phone?: string | null } | null
): Record<string, string | number> | null => {
  if (!TERMINAL_CALL_STATUSES.has(String(call.status || ''))) return null
  if (call.direction === 'outbound' && call.representativeAnswered === false) return null

  let identity: Record<string, string | number>
  if (lead?.krayaLeadId) {
    identity = { lead_id: lead.krayaLeadId }
  } else {
    const phone = toKrayaPhone(call.phone || lead?.phone)
    if (!phone) return null
    identity = { phone }
  }

  if (isAnsweredCall(call)) {
    return {
      ...identity,
      call_status: 'done',
      call_duration: Math.max(1, Math.ceil(Number(call.duration) / 60)),
      call_notes: buildKrayaCallNotes(call),
    }
  }
  return { ...identity, call_status: 'no_response', call_notes: buildKrayaCallNotes(call) }
}

// ── HTTP ────────────────────────────────────────────────────────────────────

class KrayaRequestError extends Error {
  constructor(message: string, readonly status: number | null, readonly retryable: boolean) {
    super(message)
  }
}

// Never log the raw axios error: its config carries the X-KRAYA-API-KEY header.
const toKrayaError = (err: unknown): KrayaRequestError => {
  if (axios.isAxiosError(err)) {
    const status = err.response?.status ?? null
    const data = err.response?.data as any
    const detail = typeof data === 'string' ? data : data?.message || data?.error || err.code || err.message
    const retryable = status === null || status === 429 || status >= 500
    return new KrayaRequestError(`Kraya ${status ?? 'network error'}: ${String(detail).slice(0, 300)}`, status, retryable)
  }
  return new KrayaRequestError(err instanceof Error ? err.message : String(err), null, false)
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

const krayaPost = async (path: '/leads' | '/calls', body: Record<string, unknown>): Promise<any> => {
  const baseUrl = krayaConfig.apiBaseUrl
  const apiKey = krayaConfig.apiKey
  if (!baseUrl || !apiKey) throw new KrayaRequestError('Kraya API is not configured', null, false)

  for (let attempt = 0; ; attempt += 1) {
    try {
      const response = await axios.post(`${baseUrl}${path}`, body, {
        headers: { 'X-KRAYA-API-KEY': apiKey, 'Content-Type': 'application/json' },
        timeout: 15_000,
      })
      return response.data
    } catch (err) {
      const krayaError = toKrayaError(err)
      if (!krayaError.retryable || attempt >= RETRY_DELAYS_MS.length) throw krayaError
      await sleep(RETRY_DELAYS_MS[attempt])
    }
  }
}

const toKrayaId = (value: unknown): number | null => {
  const parsed = Number(value)
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null
}

// ── Leads → Kraya ───────────────────────────────────────────────────────────

export const syncLeadToKraya = async (leadId: Id): Promise<void> => {
  if (!krayaConfig.outboundReady) return

  const lead = await Lead.findById(leadId).lean()
  if (!lead) return

  const skipReason = krayaLeadSkipReason(lead, krayaConfig.excludedSources)
  if (skipReason) {
    logger.debug('Kraya lead push skipped', { leadId: String(leadId), reason: skipReason })
    return
  }

  const payload = buildKrayaLeadPayload(lead, {
    pipeline: krayaConfig.pipeline,
    stage: krayaConfig.stage,
    sequence: krayaConfig.sequence,
  })
  if (!payload) {
    await Lead.updateOne({ _id: lead._id }, { $set: { krayaSyncError: 'No usable phone number for Kraya' } })
    return
  }

  try {
    const data = await krayaPost('/leads', payload)
    const krayaLeadId = toKrayaId(data?.lead_id)
    // Kraya's webhook for this upsert may already have linked the lead; only
    // fill krayaLeadId when it is still empty.
    await Lead.updateOne({ _id: lead._id }, { $set: { krayaSyncedAt: new Date(), krayaSyncError: null } })
    if (krayaLeadId) {
      await Lead.updateOne({ _id: lead._id, krayaLeadId: null }, { $set: { krayaLeadId } })
    }
    logger.info('Lead sent to Kraya', { leadId: String(lead._id), krayaLeadId })
  } catch (err) {
    const message = toKrayaError(err).message
    await Lead.updateOne({ _id: lead._id }, { $set: { krayaSyncError: message } })
    logger.warn('Kraya lead push failed', { leadId: String(lead._id), error: message })
  }
}

let leadSyncRegistered = false

/** Subscribe to new-lead events. Call once at server start. */
export const registerKrayaLeadSync = (): void => {
  if (leadSyncRegistered) return
  leadSyncRegistered = true

  leadEvents.on(LEAD_CREATED, (doc: any) => {
    if (!krayaConfig.outboundReady) return
    if (doc?.$locals?.[SKIP_KRAYA_SYNC]) return
    if (krayaLeadSkipReason(doc, krayaConfig.excludedSources)) return

    const timer = setTimeout(() => {
      void syncLeadToKraya(doc._id).catch((err) =>
        logger.warn('Kraya lead push crashed', { leadId: String(doc._id), error: toKrayaError(err).message })
      )
    }, LEAD_PUSH_DELAY_MS)
    timer.unref?.()
  })
}

// ── Calls → Kraya ───────────────────────────────────────────────────────────

/**
 * Log a finished call in Kraya, or refresh its notes if it was already logged
 * (e.g. once Exotel's AI summary arrives). Safe to call any number of times.
 */
export const syncCallToKraya = async (callId: Id): Promise<void> => {
  if (!krayaConfig.outboundReady) return

  try {
    const call = await Call.findById(callId).lean()
    if (!call || !TERMINAL_CALL_STATUSES.has(call.status)) return

    if (call.krayaCallId) {
      // Only worth an update once there is more to say than the original log
      // (repeated terminal callbacks land here too).
      if (!isAnsweredCall(call) || !(present(call.summary) || present(call.notes))) return
      await krayaPost('/calls', { call_id: call.krayaCallId, call_notes: buildKrayaCallNotes(call) })
      logger.info('Kraya call notes updated', { callId: String(call._id), krayaCallId: call.krayaCallId })
      return
    }

    // Claim the call so concurrent terminal callbacks cannot log it twice.
    // 'failed' stays claimable, so a later trigger retries it.
    const claimed = await Call.findOneAndUpdate(
      { _id: call._id, krayaCallId: null, krayaSyncState: { $nin: ['pending', 'synced', 'skipped'] } },
      { $set: { krayaSyncState: 'pending' } },
      { new: true }
    ).lean()
    if (!claimed) return

    const lead = await Lead.findById(claimed.lead).select('krayaLeadId phone').lean()
    const payload = buildKrayaCallPayload(claimed, lead)
    if (!payload) {
      await Call.updateOne({ _id: claimed._id }, { $set: { krayaSyncState: 'skipped', krayaSyncError: null } })
      return
    }

    try {
      const data = await krayaPost('/calls', payload)
      await Call.updateOne(
        { _id: claimed._id },
        { $set: { krayaCallId: toKrayaId(data?.call_id), krayaSyncState: 'synced', krayaSyncError: null } }
      )
      if (!lead?.krayaLeadId && toKrayaId(data?.lead_id)) {
        await Lead.updateOne({ _id: claimed.lead, krayaLeadId: null }, { $set: { krayaLeadId: toKrayaId(data.lead_id) } })
      }
      logger.info('Call logged in Kraya', { callId: String(claimed._id), status: payload.call_status })
    } catch (err) {
      const krayaError = toKrayaError(err)
      // 404 = this phone is not a Kraya lead (e.g. a lead from before the
      // integration). Nothing to log against; do not retry.
      const state = krayaError.status === 404 ? 'skipped' : 'failed'
      await Call.updateOne({ _id: claimed._id }, { $set: { krayaSyncState: state, krayaSyncError: krayaError.message } })
      if (state === 'failed') {
        logger.warn('Kraya call log failed', { callId: String(claimed._id), error: krayaError.message })
      }
    }
  } catch (err) {
    logger.warn('Kraya call sync crashed', { callId: String(callId), error: toKrayaError(err).message })
  }
}
