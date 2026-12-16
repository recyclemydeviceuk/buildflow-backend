import mongoose from 'mongoose'
import { metaConfig, META_LEAD_SOURCE } from '../config/meta'
import { emitToTeam } from '../config/socket'
import { DeletedLeadExternalId } from '../models/DeletedLeadExternalId'
import { DeletedLeadPhone } from '../models/DeletedLeadPhone'
import { Lead } from '../models/Lead'
import { IMetaLeadIntake, MetaIntakeResult, MetaLeadIntake } from '../models/MetaLeadIntake'
import { patchMetaState, readMetaState } from '../models/MetaSyncState'
import { logger } from '../utils/logger'
import {
  answersNote,
  metaId,
  metaTime,
  parseMetaAnswers,
  phoneKeyOf,
  pickLinkCandidate,
  RawMetaLead,
  resolveMetaCity,
} from '../utils/metaLeadFields'
import { phoneSuffixPattern } from '../webhooks/kraya.webhook'
import { routeLead } from './leadRouting.service'
import { graphGet, graphGetAll, MetaApiError, toMetaError } from './metaGraph.service'
import { notifyNewLeadCreated } from './notification.service'

// Meta → BuildFlow lead feed, with no third party in between.
//
//   webhook     ─┐
//   quick poll  ─┼─► MetaLeadIntake (unique lead id) ─► fetch details ─► CRM lead
//   full poll   ─┘
//
// The webhook is immediate but needs the app secret and a published app. The
// quick poll gets close without either: every few seconds it reads only the
// forms that are bringing leads. The full poll reads every form each minute and
// resumes from the last good run, so a restart costs minutes, never leads.

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const POLL_OVERLAP_MS = 2 * HOUR
const POLL_CONCURRENCY = 8
const QUICK_WINDOW_MS = 15 * MINUTE
const BUSY_FORM_MS = 14 * 24 * HOUR
const MAX_CATCH_UP_MS = 30 * 24 * HOUR
const LOCK_MS = 2 * MINUTE
const MAX_ATTEMPTS = 40

// ── Small caches ────────────────────────────────────────────────────────────

interface Cached<T> {
  value: T
  expires: number
}

const cacheFor = <T>(ttlMs: number) => {
  const entries = new Map<string, Cached<T>>()
  return {
    get(key: string): T | undefined {
      const hit = entries.get(key)
      return hit && hit.expires > Date.now() ? hit.value : undefined
    },
    set(key: string, value: T): T {
      if (entries.size > 2_000) entries.clear()
      entries.set(key, { value, expires: Date.now() + ttlMs })
      return value
    },
    clear: () => entries.clear(),
  }
}

export interface MetaForm {
  id: string
  name: string | null
  status: string | null
  pageId: string | null
  createdAt: Date | null
}

interface AdDetails {
  adName: string | null
  adsetId: string | null
  adsetName: string | null
  campaignId: string | null
  campaignName: string | null
}

const pageTokens = cacheFor<string | null>(HOUR)
const formLists = cacheFor<MetaForm[]>(10 * MINUTE)
const formNames = cacheFor<string | null>(6 * HOUR)
const adDetails = cacheFor<AdDetails>(6 * HOUR)
const busyForms = cacheFor<MetaForm[]>(MINUTE)

export const clearMetaCaches = (): void => {
  pageTokens.clear()
  formLists.clear()
  formNames.clear()
  adDetails.clear()
  busyForms.clear()
  quickPausedUntil = 0
  readStrategy = 0
}

/** Page token for a Page the system user manages; null when Meta won't give one. */
export const getPageToken = async (pageId: string): Promise<string | null> => {
  const cached = pageTokens.get(pageId)
  if (cached !== undefined) return cached
  try {
    const page = await graphGet<{ access_token?: string }>(pageId, { params: { fields: 'access_token' } })
    return pageTokens.set(pageId, page.access_token || null)
  } catch (err) {
    const error = toMetaError(err)
    if (error.isPermission || error.isInvalidRequest) return pageTokens.set(pageId, null)
    throw error
  }
}

// ── Reading from Meta ───────────────────────────────────────────────────────

const FULL_FIELDS =
  'id,created_time,ad_id,ad_name,adset_id,adset_name,campaign_id,campaign_name,form_id,platform,is_organic,field_data'
const BASIC_FIELDS = 'id,created_time,ad_id,form_id,field_data'

// Which token and field list Meta accepts depends on what the system user was
// given, so try the best first and remember what worked.
const STRATEGIES = [
  { fields: FULL_FIELDS, usePageToken: false },
  { fields: FULL_FIELDS, usePageToken: true },
  { fields: BASIC_FIELDS, usePageToken: false },
  { fields: BASIC_FIELDS, usePageToken: true },
]
let readStrategy = 0
let quickPausedUntil = 0

const readWithBestAccess = async <T>(
  pageId: string | null,
  read: (fields: string, token: string | undefined) => Promise<T>
): Promise<T> => {
  let lastError: MetaApiError | null = null
  for (let index = readStrategy; index < STRATEGIES.length; index += 1) {
    const strategy = STRATEGIES[index]
    let token: string | undefined
    if (strategy.usePageToken) {
      const pageToken = pageId ? await getPageToken(pageId) : null
      if (!pageToken) continue
      token = pageToken
    }
    try {
      const value = await read(strategy.fields, token)
      readStrategy = index
      return value
    } catch (err) {
      const error = toMetaError(err)
      if (!error.isPermission && !error.isInvalidRequest) throw error
      lastError = error
    }
  }
  readStrategy = 0
  throw lastError || new MetaApiError('Meta did not allow this lead to be read', null, 200, null)
}

const defaultPageId = (): string | null => metaConfig.pageIds[0] || null

const fetchLead = (leadgenId: string, pageId: string | null): Promise<RawMetaLead> =>
  readWithBestAccess(pageId || defaultPageId(), (fields, token) =>
    graphGet<RawMetaLead>(leadgenId, { token, params: { fields } })
  )

const fetchFormLeads = (form: MetaForm, since: Date): Promise<RawMetaLead[]> =>
  readWithBestAccess(form.pageId || defaultPageId(), (fields, token) =>
    graphGetAll<RawMetaLead>(`${form.id}/leads`, {
      token,
      params: {
        fields,
        limit: 100,
        filtering: JSON.stringify([
          { field: 'time_created', operator: 'GREATER_THAN', value: Math.floor(since.getTime() / 1000) },
        ]),
      },
    })
  )

/** Forms to poll: the configured ones, else every active form on the Pages. */
export const listLeadForms = async (includeInactive = false): Promise<MetaForm[]> => {
  if (metaConfig.formIds.length) {
    return metaConfig.formIds.map((id) => ({ id, name: null, status: null, pageId: defaultPageId(), createdAt: null }))
  }
  const forms: MetaForm[] = []
  for (const pageId of metaConfig.pageIds) {
    let pageForms = formLists.get(pageId)
    if (!pageForms) {
      const token = (await getPageToken(pageId)) || undefined
      const rows = await graphGetAll<any>(`${pageId}/leadgen_forms`, {
        token,
        params: { fields: 'id,name,status,created_time', limit: 100 },
      })
      pageForms = formLists.set(
        pageId,
        rows.map((row) => ({
          id: String(row.id),
          name: row.name || null,
          status: row.status ? String(row.status).toUpperCase() : null,
          pageId,
          createdAt: metaTime(row.created_time),
        }))
      )
    }
    forms.push(...pageForms)
  }
  return includeInactive ? forms : forms.filter((form) => !form.status || form.status === 'ACTIVE')
}

const getFormName = async (formId: string | null, pageId: string | null): Promise<string | null> => {
  if (!formId) return null
  const cached = formNames.get(formId)
  if (cached !== undefined) return cached
  try {
    const listed = (await listLeadForms(true)).find((form) => form.id === formId && form.name)
    if (listed) return formNames.set(formId, listed.name)
    const token = pageId ? (await getPageToken(pageId)) || undefined : undefined
    const form = await graphGet<{ name?: string }>(formId, { token, params: { fields: 'name' } })
    return formNames.set(formId, form.name || null)
  } catch {
    return null // a missing form name must never hold up a lead
  }
}

/** Campaign → ad set → ad names for leads that arrive with only an ad id. */
const getAdDetails = async (adId: string): Promise<AdDetails | null> => {
  const cached = adDetails.get(adId)
  if (cached) return cached
  try {
    const ad = await graphGet<any>(adId, { params: { fields: 'name,adset{id,name},campaign{id,name}' } })
    await patchMetaState({ adDetailsError: null })
    return adDetails.set(adId, {
      adName: ad.name || null,
      adsetId: metaId(ad.adset?.id),
      adsetName: ad.adset?.name || null,
      campaignId: metaId(ad.campaign?.id),
      campaignName: ad.campaign?.name || null,
    })
  } catch (err) {
    const error = toMetaError(err)
    if (error.isAuth || error.retryable) throw error
    // No access to this ad account. Keep the lead, and say so on the Meta page.
    await patchMetaState({ adDetailsError: error.message })
    return null
  }
}

// ── Raw lead → CRM lead ─────────────────────────────────────────────────────

interface IngestOutcome {
  result: MetaIntakeResult
  leadId: mongoose.Types.ObjectId | null
}

const ingestRawLead = async (
  raw: RawMetaLead,
  context: { pageId: string | null; fallbackAdId?: string | null; linkOnly?: boolean }
): Promise<IngestOutcome | null> => {
  const leadgenId = metaId(raw.id)
  if (!leadgenId) return { result: 'ignored', leadId: null }

  const known = await Lead.findOne({ $or: [{ metaLeadId: leadgenId }, { externalId: leadgenId }] })
    .select('_id metaAdId')
    .lean()
  const submittedAt = metaTime(raw.created_time) || new Date()
  const parsed = parseMetaAnswers(raw.field_data)

  const adId = metaId(raw.ad_id) || metaId(context.fallbackAdId)
  const formId = metaId(raw.form_id)
  const details: AdDetails = {
    adName: raw.ad_name || null,
    adsetId: metaId(raw.adset_id),
    adsetName: raw.adset_name || null,
    campaignId: metaId(raw.campaign_id),
    campaignName: raw.campaign_name || null,
  }
  if (adId && (!details.adName || !details.adsetName || !details.campaignName)) {
    const looked = await getAdDetails(adId)
    if (looked) {
      details.adName = details.adName || looked.adName
      details.adsetId = details.adsetId || looked.adsetId
      details.adsetName = details.adsetName || looked.adsetName
      details.campaignId = details.campaignId || looked.campaignId
      details.campaignName = details.campaignName || looked.campaignName
    }
  }
  const formName = await getFormName(formId, context.pageId)

  const attribution = {
    metaAdId: adId,
    metaAdName: details.adName,
    metaAdsetId: details.adsetId,
    metaAdsetName: details.adsetName,
    metaFormId: formId,
    metaFormName: formName,
    metaPlatform: raw.platform || null,
    metaOrganic: typeof raw.is_organic === 'boolean' ? raw.is_organic : null,
    metaCreatedAt: submittedAt,
  }
  const answers = Object.keys(parsed.answers).length ? parsed.answers : null

  /** Fill in what Meta knows on an existing lead. Never replaces a value. */
  const enrich = async (id: unknown) => {
    const lead = await Lead.findById(id).select('campaign campaignId externalId email websiteFormData').lean()
    if (!lead) return
    const set: Record<string, unknown> = { metaLeadId: leadgenId }
    for (const [key, value] of Object.entries(attribution)) if (value !== null) set[key] = value
    if (!lead.externalId) set.externalId = leadgenId
    if (!lead.campaign && details.campaignName) set.campaign = details.campaignName
    if (!lead.campaignId && details.campaignId) set.campaignId = details.campaignId
    if (!lead.websiteFormData && answers) set.websiteFormData = answers
    if (!lead.email && parsed.email) set.email = parsed.email
    await Lead.updateOne({ _id: id }, { $set: set }, { timestamps: false })
  }

  if (known) {
    if (!known.metaAdId) await enrich(known._id)
    return { result: 'linked', leadId: known._id as mongoose.Types.ObjectId }
  }

  const phoneKey = phoneKeyOf(parsed.phone)
  if (!parsed.phone || !phoneKey) return { result: 'ignored', leadId: null }

  const pattern = phoneSuffixPattern(phoneKey)
  const matches = await Lead.find({
    $or: [{ phone: { $regex: pattern } }, { alternatePhone: { $regex: pattern } }],
  })
    .select('_id source metaLeadId createdAt')
    .sort({ createdAt: -1 })
    .limit(20)
    .lean()

  if (matches.length) {
    const typedIn = pickLinkCandidate(matches as any[], submittedAt)
    if (typedIn) {
      await enrich(typedIn._id)
      return { result: 'linked', leadId: typedIn._id as mongoose.Types.ObjectId }
    }
    return { result: 'repeat', leadId: matches[0]._id as mongoose.Types.ObjectId }
  }

  const [deletedId, deletedPhone] = await Promise.all([
    DeletedLeadExternalId.exists({ externalId: leadgenId }),
    DeletedLeadPhone.exists({ phone: phoneKey }),
  ])
  if (deletedId || deletedPhone) return { result: 'deleted', leadId: null }

  if (context.linkOnly) return null

  const lead = await Lead.create({
    name: parsed.name || 'Unknown',
    phone: parsed.phone,
    alternatePhone: parsed.alternatePhone,
    email: parsed.email,
    city: resolveMetaCity(
      parsed,
      [details.campaignName, details.adsetName, details.adName, formName],
      metaConfig.defaultCity
    ),
    source: META_LEAD_SOURCE,
    disposition: 'New',
    externalId: leadgenId,
    metaLeadId: leadgenId,
    campaign: details.campaignName,
    campaignId: details.campaignId,
    ...attribution,
    budget: parsed.budget,
    plotOwned: parsed.plotOwned,
    plotLocation: parsed.plotLocation,
    lastActivity: submittedAt,
    lastActivityNote: answersNote(parsed.answers, formName),
    websiteFormData: answers,
    isInQueue: false,
  })

  emitToTeam('all', 'lead:incoming', {
    lead: {
      id: lead._id,
      name: lead.name,
      phone: lead.phone,
      city: lead.city,
      source: lead.source,
      owner: lead.owner || null,
    },
  })
  void notifyNewLeadCreated(lead).catch(() => null)
  void routeLead(lead._id as mongoose.Types.ObjectId).catch(() => null)

  return { result: 'created', leadId: lead._id as mongoose.Types.ObjectId }
}

// ── Intake queue ────────────────────────────────────────────────────────────

export interface IntakeHint {
  leadgenId: string
  pageId?: string | null
  formId?: string | null
  adId?: string | null
  createdAt?: Date | null
  via: 'webhook' | 'poll' | 'backfill'
}

const isDuplicateKey = (err: unknown): boolean => (err as any)?.code === 11000

/** Record a lead id once. Returns false when it was already known. */
export const enqueueMetaLead = async (hint: IntakeHint): Promise<boolean> => {
  try {
    const result = await MetaLeadIntake.updateOne(
      { leadgenId: hint.leadgenId },
      {
        $setOnInsert: {
          leadgenId: hint.leadgenId,
          pageId: hint.pageId || null,
          formId: hint.formId || null,
          adId: hint.adId || null,
          metaCreatedAt: hint.createdAt || null,
          via: hint.via,
          state: 'pending',
          attempts: 0,
          nextAttemptAt: new Date(),
        },
      },
      { upsert: true }
    )
    return result.upsertedCount > 0
  } catch (err) {
    if (isDuplicateKey(err)) return false // webhook and poll arrived together
    throw err
  }
}

const backoffMs = (attempts: number): number => Math.min(2 ** Math.min(attempts, 6), 60) * MINUTE

const processIntake = async (item: IMetaLeadIntake): Promise<void> => {
  try {
    const raw = await fetchLead(item.leadgenId, item.pageId || null)
    const outcome = await ingestRawLead(
      { ...raw, id: item.leadgenId },
      { pageId: item.pageId || defaultPageId(), fallbackAdId: item.adId }
    )
    await MetaLeadIntake.updateOne(
      { _id: item._id },
      {
        $set: {
          state: 'done',
          result: outcome?.result || 'ignored',
          lead: outcome?.leadId || null,
          metaCreatedAt: metaTime(raw.created_time) || item.metaCreatedAt || null,
          adId: metaId(raw.ad_id) || item.adId || null,
          formId: metaId(raw.form_id) || item.formId || null,
          lockedUntil: null,
          lastError: null,
        },
      }
    )
    logger.info('Meta lead processed', { leadgenId: item.leadgenId, result: outcome?.result, via: item.via })
  } catch (err) {
    const error = toMetaError(err)
    // A bad token is not this lead's fault: keep it waiting however long the
    // token takes to be replaced.
    const givesUp = !error.isAuth && item.attempts >= MAX_ATTEMPTS
    await MetaLeadIntake.updateOne(
      { _id: item._id },
      {
        $set: {
          state: givesUp ? 'failed' : 'pending',
          lockedUntil: null,
          lastError: error.message,
          nextAttemptAt: new Date(Date.now() + (error.isAuth ? 5 * MINUTE : backoffMs(item.attempts))),
        },
        ...(error.isAuth ? { $inc: { attempts: -1 } } : {}),
      }
    )
    logger.warn('Meta lead not processed yet', { leadgenId: item.leadgenId, error: error.message })
  }
}

let draining: Promise<void> | null = null
let drainAgain = false

/**
 * Work through waiting leads one at a time, so two submissions from the same
 * phone can't both look "new". Calls made while it runs trigger one more pass.
 */
export const drainMetaLeads = (): Promise<void> => {
  if (draining) {
    drainAgain = true
    return draining
  }
  draining = (async () => {
    try {
      do {
        drainAgain = false
        for (;;) {
          const now = new Date()
          const item = await MetaLeadIntake.findOneAndUpdate(
            {
              state: 'pending',
              nextAttemptAt: { $lte: now },
              $or: [{ lockedUntil: null }, { lockedUntil: { $lte: now } }],
            },
            { $set: { lockedUntil: new Date(now.getTime() + LOCK_MS) }, $inc: { attempts: 1 } },
            { new: true, sort: { metaCreatedAt: 1, createdAt: 1 } }
          )
          if (!item) break
          await processIntake(item)
        }
      } while (drainAgain)
    } finally {
      draining = null
    }
  })()
  return draining
}

// ── Polling ─────────────────────────────────────────────────────────────────

export interface PollSummary {
  forms: number
  found: number
  added: number
  errors: string[]
}

/** Queue the leads not seen before. Returns how many there were. */
const enqueueFormLeads = async (form: MetaForm, leads: RawMetaLead[]): Promise<number> => {
  const ids = leads.map((raw) => metaId(raw.id)).filter((id): id is string => Boolean(id))
  if (!ids.length) return 0
  const known = new Set(await MetaLeadIntake.distinct('leadgenId', { leadgenId: { $in: ids } }))
  let added = 0
  for (const raw of leads) {
    const leadgenId = metaId(raw.id)
    if (!leadgenId || known.has(leadgenId)) continue
    const isNew = await enqueueMetaLead({
      leadgenId,
      pageId: form.pageId,
      formId: form.id,
      adId: metaId(raw.ad_id),
      createdAt: metaTime(raw.created_time),
      via: 'poll',
    })
    if (isNew) added += 1
  }
  return added
}

/** Forms worth watching closely: they brought a lead, or were made, recently. */
const listBusyForms = async (): Promise<MetaForm[]> => {
  const cached = busyForms.get('all')
  if (cached) return cached
  const since = new Date(Date.now() - BUSY_FORM_MS)
  const [forms, recent] = await Promise.all([
    listLeadForms(),
    MetaLeadIntake.distinct('formId', { metaCreatedAt: { $gte: since } }),
  ])
  const withLeads = new Set(recent.map(String))
  return busyForms.set(
    'all',
    forms.filter((form) => withLeads.has(form.id) || (form.createdAt !== null && form.createdAt >= since))
  )
}

/**
 * Read only the busy forms, only the last few minutes. Leaves the full poll's
 * marker alone, so anything missed here is still picked up within the minute.
 */
export const quickPollMetaLeads = async (): Promise<number> => {
  if (Date.now() < quickPausedUntil) return 0
  const since = new Date(Date.now() - QUICK_WINDOW_MS)
  const results = await Promise.allSettled(
    (await listBusyForms()).map(async (form) => enqueueFormLeads(form, await fetchFormLeads(form, since)))
  )
  let added = 0
  for (const result of results) {
    if (result.status === 'fulfilled') {
      added += result.value
      continue
    }
    // One broken form is the full poll's to report. A bad token, a limit or an
    // outage affects every form, so stop asking for a while.
    const error = toMetaError(result.reason)
    if (!error.isAuth && !error.retryable) continue
    const until = Date.now() + (error.isRateLimit ? 15 * MINUTE : MINUTE)
    if (until > quickPausedUntil + MINUTE) logger.warn('Meta quick lead check paused', { error: error.message })
    quickPausedUntil = Math.max(quickPausedUntil, until)
  }
  return added
}

let polling: Promise<PollSummary> | null = null

const runPoll = async (): Promise<PollSummary> => {
  const startedAt = new Date()
  const summary: PollSummary = { forms: 0, found: 0, added: 0, errors: [] }
  const state = await readMetaState()
  const since = state.lastPollAt
    ? new Date(Math.max(new Date(state.lastPollAt).getTime() - POLL_OVERLAP_MS, startedAt.getTime() - MAX_CATCH_UP_MS))
    : new Date(startedAt.getTime() - metaConfig.lookbackHours * HOUR)

  try {
    const forms = await listLeadForms()
    summary.forms = forms.length
    const waiting = [...forms]
    const pollForm = async (form: MetaForm) => {
      try {
        const leads = await fetchFormLeads(form, since)
        summary.found += leads.length
        summary.added += await enqueueFormLeads(form, leads)
      } catch (err) {
        const error = toMetaError(err)
        if (error.isAuth) {
          waiting.length = 0 // every other form would fail the same way
          throw error
        }
        summary.errors.push(`${form.name || form.id}: ${error.message}`)
      }
    }
    // The Page has 80+ active forms; one at a time takes over half a minute.
    const worker = async () => {
      for (let form = waiting.shift(); form; form = waiting.shift()) await pollForm(form)
    }
    await Promise.all(Array.from({ length: POLL_CONCURRENCY }, worker))
  } catch (err) {
    summary.errors.push(toMetaError(err).message)
  }

  // Only a clean run moves the marker; otherwise the next one re-reads the gap.
  await patchMetaState(
    summary.errors.length
      ? { activeForms: summary.forms, lastPollError: summary.errors.join(' | ').slice(0, 1000), lastPollErrorAt: new Date() }
      : { activeForms: summary.forms, lastPollAt: startedAt, lastPollError: null, lastPollErrorAt: null }
  )
  if (summary.errors.length) logger.warn('Meta lead poll had errors', { errors: summary.errors.slice(0, 5) })
  if (summary.added) logger.info('Meta lead poll found new leads', { added: summary.added, forms: summary.forms })
  return summary
}

export const pollMetaLeads = (): Promise<PollSummary> => {
  if (!polling) {
    polling = runPoll().finally(() => {
      polling = null
    })
  }
  return polling
}

/** Manager's "Sync now": also gives leads that ran out of retries another go. */
export const syncMetaLeadsNow = async (): Promise<PollSummary> => {
  clearMetaCaches()
  await MetaLeadIntake.updateMany(
    { state: { $in: ['pending', 'failed'] } },
    { $set: { state: 'pending', attempts: 0, nextAttemptAt: new Date() } }
  )
  const summary = await pollMetaLeads()
  await drainMetaLeads()
  return summary
}

// ── One-off: ad details for leads typed in by hand ──────────────────────────

export interface BackfillSummary {
  running: boolean
  startedAt: Date
  finishedAt: Date | null
  days: number
  read: number
  linked: number
  repeat: number
  missing: number
  other: number
  error: string | null
}

let backfill: BackfillSummary | null = null
export const getBackfillStatus = (): BackfillSummary | null => backfill

/**
 * Read every Meta lead of the last `days` (Meta keeps 90) and add ad details to
 * the matching CRM leads. Never creates leads: submissions with no CRM lead are
 * only counted as `missing`.
 */
export const startMetaBackfill = (days: number): BackfillSummary => {
  if (backfill?.running) return backfill
  const summary: BackfillSummary = {
    running: true,
    startedAt: new Date(),
    finishedAt: null,
    days,
    read: 0,
    linked: 0,
    repeat: 0,
    missing: 0,
    other: 0,
    error: null,
  }
  backfill = summary
  void (async () => {
    try {
      const since = new Date(Date.now() - days * 24 * HOUR)
      for (const form of await listLeadForms(true)) {
        let leads: RawMetaLead[]
        try {
          leads = await fetchFormLeads(form, since)
        } catch (err) {
          const error = toMetaError(err)
          if (error.isAuth) throw error
          summary.error = `${form.name || form.id}: ${error.message}`
          continue
        }
        for (const raw of leads) {
          summary.read += 1
          const outcome = await ingestRawLead({ form_id: form.id, ...raw }, { pageId: form.pageId, linkOnly: true })
          if (!outcome) summary.missing += 1
          else if (outcome.result === 'linked') summary.linked += 1
          else if (outcome.result === 'repeat') summary.repeat += 1
          else summary.other += 1
        }
      }
    } catch (err) {
      summary.error = toMetaError(err).message
    } finally {
      summary.running = false
      summary.finishedAt = new Date()
      logger.info('Meta ad-details backfill finished', { ...summary })
    }
  })()
  return summary
}
