import crypto from 'crypto'
import { dispositionLabel } from '../config/constants'
import { metaId, phoneKeyOf } from './metaLeadFields'

// Pure rules for what BuildFlow tells Meta about a lead.

const MINUTE = 60_000
const DAY = 24 * 60 * MINUTE

/** Meta refuses events older than 7 days; stay an hour inside that. */
export const MAX_EVENT_AGE_MS = 7 * DAY - 60 * MINUTE

/**
 * Wait this long after a status change before reporting it, so a mis-click
 * that is undone straight away never reaches Meta.
 */
export const SETTLE_MS = 2 * MINUTE

// What marketing sees in Events Manager. Keep these stable: Meta treats a
// renamed stage as a brand-new one and starts learning again.
const EVENT_NAMES: Record<string, string> = {
  New: 'New Lead',
  'Contacted/Open': 'Contacted',
  Future: 'Future Lead',
}

export const eventNameFor = (stage: string): string => EVENT_NAMES[stage] || dispositionLabel(stage)

export interface ConversionLead {
  _id: unknown
  disposition: string
  createdAt: Date
  updatedAt?: Date | null
  metaCreatedAt?: Date | null
  dispositionHistory?: Array<{ to: string; kind?: string; changedAt: Date }> | null
  statusNotes?: Array<{ status: string; createdAt: Date }> | null
}

export interface StageEvent {
  eventId: string
  stage: string
  eventName: string
  eventTime: Date
}

/**
 * Every stage this lead has reached, with when it first got there. Most
 * changes are in dispositionHistory, but a few paths (call feedback, the
 * automatic New → Contacted) only set `disposition`, so the current status is
 * always included too.
 */
export const stagesReached = (lead: ConversionLead): StageEvent[] => {
  const reached = new Map<string, Date>()
  const note = (stage: string, at: Date | string | null | undefined) => {
    const time = at ? new Date(at) : null
    if (!stage || !time || Number.isNaN(time.getTime())) return
    const existing = reached.get(stage)
    if (!existing || time < existing) reached.set(stage, time)
  }

  note('New', lead.createdAt)
  for (const change of lead.dispositionHistory || []) {
    if (change.kind !== 'undo') note(change.to, change.changedAt)
  }
  if (!reached.has(lead.disposition)) {
    const latestNote = (lead.statusNotes || []).filter((item) => item.status === lead.disposition).pop()
    note(lead.disposition, latestNote?.createdAt || lead.updatedAt || lead.createdAt)
  }

  // Meta drops events dated before the form was submitted.
  const earliest = lead.metaCreatedAt ? new Date(lead.metaCreatedAt).getTime() + 1_000 : 0
  return Array.from(reached, ([stage, at]) => ({
    eventId: `${String(lead._id)}:${stage}`,
    stage,
    eventName: eventNameFor(stage),
    eventTime: new Date(Math.max(at.getTime(), earliest)),
  }))
}

/** Stages that should go to Meta now: recent enough, and settled. */
export const stagesToReport = (lead: ConversionLead, now: Date): StageEvent[] =>
  stagesReached(lead).filter((event) => {
    const age = now.getTime() - event.eventTime.getTime()
    if (age > MAX_EVENT_AGE_MS) return false
    return age >= (event.stage === 'New' ? 0 : SETTLE_MS) // never send a future time
  })

const sha256 = (value: string): string => crypto.createHash('sha256').update(value).digest('hex')

export interface MatchData {
  leadId: string | null
  emailHash: string | null
  phoneHashes: string[]
}

/** Who the event is about. Email and phone only ever leave as SHA-256 hashes. */
export const matchDataFor = (lead: {
  metaLeadId?: string | null
  email?: string | null
  phone?: string | null
  alternatePhone?: string | null
}): MatchData => {
  const email = String(lead.email || '').trim().toLowerCase()
  const phones = new Set<string>()
  for (const raw of [lead.phone, lead.alternatePhone]) {
    const digits = String(raw || '').replace(/\D/g, '').replace(/^0+/, '')
    if (!phoneKeyOf(digits) || digits.length > 15) continue
    phones.add(digits.length === 10 ? `91${digits}` : digits)
  }
  return {
    leadId: metaId(lead.metaLeadId),
    emailHash: /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? sha256(email) : null,
    phoneHashes: Array.from(phones, sha256),
  }
}

export const matchedBy = (match: MatchData): string[] => [
  ...(match.leadId ? ['lead_id'] : []),
  ...(match.phoneHashes.length ? ['phone'] : []),
  ...(match.emailHash ? ['email'] : []),
]

export interface OutgoingEvent {
  eventId: string
  eventName: string
  eventTime: Date
  match: MatchData
}

/**
 * Request body as a JSON string. Meta wants lead_id as a number, and ids can
 * have 17 digits, more than a JavaScript number holds exactly, so the digits
 * are written straight into the JSON.
 */
export const buildEventsBody = (events: OutgoingEvent[], testEventCode?: string | null): string => {
  const data = events.map((event) => ({
    event_name: event.eventName,
    event_time: Math.floor(event.eventTime.getTime() / 1000),
    event_id: event.eventId,
    action_source: 'system_generated',
    user_data: {
      ...(event.match.leadId ? { lead_id: `@@${event.match.leadId}@@` } : {}),
      ...(event.match.emailHash ? { em: [event.match.emailHash] } : {}),
      ...(event.match.phoneHashes.length ? { ph: event.match.phoneHashes } : {}),
    },
    custom_data: { event_source: 'crm', lead_event_source: 'BuildFlow' },
  }))
  return JSON.stringify({ data, ...(testEventCode ? { test_event_code: testEventCode } : {}) }).replace(
    /"@@(\d+)@@"/g,
    '$1'
  )
}
