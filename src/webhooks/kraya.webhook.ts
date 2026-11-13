import { krayaConfig, KRAYA_LEAD_SOURCE } from '../config/kraya'
import { emitToTeam } from '../config/socket'
import { DeletedLeadPhone } from '../models/DeletedLeadPhone'
import { Lead } from '../models/Lead'
import { notifyNewLeadCreated } from '../services/notification.service'
import { routeLead } from '../services/leadRouting.service'
import { logger } from '../utils/logger'

// Inbound half of the Kraya AI integration. Kraya POSTs here every time one of
// its leads is created or updated — including the leads BuildFlow itself just
// pushed, so this must be idempotent and must never push anything back.
//
// Policy (business fields belong to the reps, as with the website webhook):
//   • known lead  → only the kraya* link fields change; a stage change also adds
//                   a note to the lead's history. Status/owner/name are untouched.
//   • unknown lead, event "create" → new BuildFlow lead, source "Kraya", routed
//                   like any other incoming lead.
//   • unknown lead, event "update" → ignored, so a bulk edit inside Kraya cannot
//                   flood BuildFlow with old Kraya leads.

export interface KrayaWebhookPayload {
  lead_id?: number | string | null
  name?: string | null
  phone?: string | null
  email?: string | null
  notes?: string | null
  stage?: string | null
  pipeline?: string | null
  event_type?: string | null
  [customAttribute: string]: unknown
}

export type KrayaWebhookAction = 'updated' | 'created' | 'ignored'

const text = (value: unknown): string | null => {
  if (typeof value !== 'string' && typeof value !== 'number') return null
  const trimmed = String(value).trim()
  return trimmed || null
}

const toKrayaId = (value: unknown): number | null => {
  const parsed = Number(value)
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null
}

/** "+91-98765 43210" → "9876543210"; other countries keep their code as "+<digits>". */
export const toBuildFlowPhone = (raw?: string | null): string | null => {
  const digits = String(raw || '').replace(/\D/g, '').replace(/^0+/, '')
  if (digits.length === 10) return digits
  if (digits.length === 12 && digits.startsWith('91')) return digits.slice(2)
  if (digits.length > 10 && digits.length <= 15) return `+${digits}`
  return null
}

/**
 * Regex matching a stored phone that ends in these 10 digits, whatever
 * separators it was saved with ("+91 98765 43210" from website forms,
 * "9876543210" from Exotel).
 */
export const phoneSuffixPattern = (phoneKey: string): string => `${phoneKey.split('').join('\\D*')}\\D*$`

const DEFAULT_KRAYA_STAGES = ['new leads', 'new lead']

/**
 * Whether a stage change is worth a note on the lead. The first stage Kraya
 * reports for a lead we just pushed is its entry stage, which says nothing new.
 */
export const shouldNoteStageChange = (
  previousStage: string | null | undefined,
  nextStage: string | null | undefined,
  configuredEntryStage?: string | null
): boolean => {
  const next = String(nextStage || '').trim().toLowerCase()
  if (!next) return false
  const previous = String(previousStage || '').trim().toLowerCase()
  if (previous) return previous !== next
  if (DEFAULT_KRAYA_STAGES.includes(next)) return false
  if (configuredEntryStage && configuredEntryStage.trim().toLowerCase() === next) return false
  return true
}

// Guards against Kraya's create + quick follow-up events racing each other
// into two new leads for the same phone.
const creatingPhones = new Set<string>()

export const processKrayaLeadWebhook = async (
  payload: KrayaWebhookPayload
): Promise<{ action: KrayaWebhookAction; leadId?: string; reason?: string }> => {
  const krayaLeadId = toKrayaId(payload.lead_id)
  const phone = toBuildFlowPhone(text(payload.phone))
  const phoneKey = phone ? phone.replace(/\D/g, '').slice(-10) : null
  const stage = text(payload.stage)
  const pipeline = text(payload.pipeline)
  const eventType = String(payload.event_type || '').trim().toLowerCase()

  if (!krayaLeadId && !phoneKey) {
    return { action: 'ignored', reason: 'no lead_id or phone' }
  }

  let lead = krayaLeadId ? await Lead.findOne({ krayaLeadId }).exec() : null
  if (!lead && phoneKey) {
    const pattern = phoneSuffixPattern(phoneKey)
    lead = await Lead.findOne({
      $or: [{ phone: { $regex: pattern } }, { alternatePhone: { $regex: pattern } }],
    })
      .sort({ isDuplicate: 1, createdAt: 1 })
      .exec()
  }

  if (lead) {
    const set: Record<string, unknown> = { krayaSyncedAt: new Date() }
    if (krayaLeadId && !lead.krayaLeadId) set.krayaLeadId = krayaLeadId
    if (stage) set.krayaStage = stage
    if (pipeline) set.krayaPipeline = pipeline

    const update: Record<string, unknown> = { $set: set }
    const stageChanged = shouldNoteStageChange(lead.krayaStage, stage, krayaConfig.stage)
    if (stageChanged) {
      update.$push = {
        statusNotes: {
          status: lead.disposition,
          note: `Kraya AI moved this lead to "${stage}"${pipeline ? ` in ${pipeline}` : ''}.`,
          createdAt: new Date(),
          createdBy: null,
          createdByName: 'Kraya AI',
        },
      }
    }
    await Lead.updateOne({ _id: lead._id }, update)

    logger.info('Kraya webhook — lead updated', {
      leadId: String(lead._id),
      krayaLeadId,
      stage,
      stageChanged,
    })
    return { action: 'updated', leadId: String(lead._id) }
  }

  if (!phone || !phoneKey) return { action: 'ignored', reason: 'unknown lead without a usable phone' }
  if (eventType !== 'create') return { action: 'ignored', reason: 'update for a lead BuildFlow does not have' }

  const blocked = await DeletedLeadPhone.findOne({ phone: phoneKey }).lean()
  if (blocked) {
    logger.info('Kraya webhook — phone is on the deleted-lead blocklist, not recreating', { phone: phoneKey })
    return { action: 'ignored', reason: 'phone was deleted in BuildFlow' }
  }

  if (creatingPhones.has(phoneKey)) return { action: 'ignored', reason: 'already being created' }
  creatingPhones.add(phoneKey)
  try {
    const name = text(payload.name) || `Kraya ${phoneKey.slice(-4)}`
    const created = await Lead.create({
      name,
      phone,
      email: text(payload.email),
      city: text(payload.city) || 'Unknown',
      source: KRAYA_LEAD_SOURCE,
      disposition: 'New',
      notes: text(payload.notes),
      lastActivity: new Date(),
      lastActivityNote: `Received from Kraya AI${stage ? ` (stage: ${stage})` : ''}`,
      isInQueue: false,
      krayaLeadId,
      krayaStage: stage,
      krayaPipeline: pipeline,
      krayaSyncedAt: new Date(),
    })

    emitToTeam('all', 'lead:incoming', {
      lead: {
        id: created._id,
        name: created.name,
        phone: created.phone,
        city: created.city,
        source: KRAYA_LEAD_SOURCE,
        owner: created.owner || null,
      },
    })
    void notifyNewLeadCreated(created).catch(() => null)
    void routeLead(created._id).catch(() => null)

    logger.info('Kraya webhook — lead created', { leadId: String(created._id), krayaLeadId })
    return { action: 'created', leadId: String(created._id) }
  } finally {
    creatingPhones.delete(phoneKey)
  }
}
