import { metaConfig } from '../config/meta'
import { Lead } from '../models/Lead'
import { IMetaConversionEvent, MetaConversionEvent } from '../models/MetaConversionEvent'
import { patchMetaState } from '../models/MetaSyncState'
import { logger } from '../utils/logger'
import {
  buildEventsBody,
  matchDataFor,
  matchedBy,
  MAX_EVENT_AGE_MS,
  OutgoingEvent,
  stagesToReport,
} from '../utils/metaConversionEvents'
import { graphPost, toMetaError } from './metaGraph.service'

// BuildFlow → Meta: tells Meta which leads were contacted, qualified, met and
// booked (Conversions API for CRM).
//
// Statuses change in many places, some through raw database updates, so
// instead of hooking each one this sweeps recently touched Meta leads, files
// any stage Meta has not heard about, and sends what is waiting.

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const RECENT_SWEEP_MS = 30 * MINUTE
const FULL_SWEEP_EVERY_MS = HOUR
const BATCH_SIZE = 50
const MAX_ATTEMPTS = 20

let lastFullSweep = 0

/** Leads Meta can learn from: its own, however they were entered. */
const META_LEADS = { $or: [{ source: /^\s*meta\s*$/i }, { metaLeadId: { $gt: '' } }] }

export const queueStageEvents = async (): Promise<number> => {
  const now = Date.now()
  const full = now - lastFullSweep >= FULL_SWEEP_EVERY_MS
  const since = new Date(now - (full ? MAX_EVENT_AGE_MS : RECENT_SWEEP_MS))

  const leads = await Lead.find({ $and: [META_LEADS, { updatedAt: { $gte: since } }] })
    .select('disposition createdAt updatedAt metaCreatedAt dispositionHistory statusNotes.status statusNotes.createdAt')
    .lean()

  const events = leads.flatMap((lead) =>
    stagesToReport(lead as any, new Date(now)).map((event) => ({ ...event, lead: lead._id }))
  )
  let queued = 0
  for (let index = 0; index < events.length; index += 500) {
    const result = await MetaConversionEvent.bulkWrite(
      events.slice(index, index + 500).map((event) => ({
        updateOne: {
          filter: { eventId: event.eventId },
          update: {
            $setOnInsert: {
              eventId: event.eventId,
              lead: event.lead as any,
              stage: event.stage,
              eventName: event.eventName,
              eventTime: event.eventTime,
              state: 'pending' as const,
              attempts: 0,
              nextAttemptAt: new Date(now),
            },
          },
          upsert: true,
        },
      })),
      { ordered: false }
    )
    queued += result.upsertedCount
  }
  if (full) lastFullSweep = now
  return queued
}

type Prepared = { row: IMetaConversionEvent; event: OutgoingEvent }

const sendBatch = async (batch: Prepared[]): Promise<void> => {
  const response = await graphPost<{ fbtrace_id?: string }>(
    `${metaConfig.datasetId}/events`,
    buildEventsBody(batch.map((item) => item.event), metaConfig.testEventCode),
    { token: metaConfig.conversionsToken }
  )
  await MetaConversionEvent.bulkWrite(
    batch.map(({ row, event }) => ({
      updateOne: {
        filter: { _id: row._id as any },
        update: {
          $set: {
            state: 'sent' as const,
            sentAt: new Date(),
            traceId: response?.fbtrace_id || null,
            lastError: null,
            matchedBy: matchedBy(event.match),
          },
          $inc: { attempts: 1 },
        },
      },
    }))
  )
}

const markRetry = async (batch: Prepared[], message: string, countAttempt: boolean): Promise<void> => {
  for (const { row } of batch) {
    const attempts = row.attempts + (countAttempt ? 1 : 0)
    await MetaConversionEvent.updateOne(
      { _id: row._id },
      {
        $set: {
          attempts,
          lastError: message,
          state: attempts >= MAX_ATTEMPTS ? 'failed' : 'pending',
          nextAttemptAt: new Date(Date.now() + Math.min(2 ** Math.min(attempts, 6), 60) * MINUTE),
        },
      }
    )
  }
}

export const sendPendingEvents = async (): Promise<number> => {
  let sent = 0
  for (;;) {
    const rows = await MetaConversionEvent.find({ state: 'pending', nextAttemptAt: { $lte: new Date() } })
      .sort({ eventTime: 1 })
      .limit(BATCH_SIZE)
    if (!rows.length) return sent

    const leads = new Map(
      (
        await Lead.find({ _id: { $in: rows.map((row) => row.lead) } })
          .select('metaLeadId email phone alternatePhone')
          .lean()
      ).map((lead) => [String(lead._id), lead])
    )

    const batch: Prepared[] = []
    for (const row of rows) {
      const lead = leads.get(String(row.lead))
      const tooOld = Date.now() - row.eventTime.getTime() > MAX_EVENT_AGE_MS
      const match = lead ? matchDataFor(lead) : null
      if (tooOld || !match || !matchedBy(match).length) {
        await MetaConversionEvent.updateOne(
          { _id: row._id },
          {
            $set: {
              state: tooOld ? 'expired' : 'failed',
              lastError: tooOld
                ? row.lastError || 'Older than the 7 days Meta accepts'
                : lead
                  ? 'No lead ID, phone or email to match on'
                  : 'Lead was deleted',
            },
          }
        )
        continue
      }
      batch.push({ row, event: { eventId: row.eventId, eventName: row.eventName, eventTime: row.eventTime, match } })
    }
    if (!batch.length) continue

    try {
      await sendBatch(batch)
      sent += batch.length
      await patchMetaState({ lastConversionError: null })
    } catch (err) {
      const error = toMetaError(err)
      await patchMetaState({ lastConversionError: error.message })
      if (error.isAuth || error.isPermission || error.retryable) {
        // Token, access or Meta itself: none of these events are at fault.
        await markRetry(batch, error.message, false)
        logger.warn('Meta conversions not accepted, will retry', { waiting: batch.length, error: error.message })
        return sent
      }
      // Meta refuses a whole batch for one bad event, so find it.
      for (const item of batch) {
        try {
          await sendBatch([item])
          sent += 1
        } catch (single) {
          await markRetry([item], toMetaError(single).message, true)
        }
      }
    }
  }
}

let running: Promise<{ queued: number; sent: number }> | null = null

export const syncMetaConversions = (): Promise<{ queued: number; sent: number }> => {
  if (!running) {
    running = (async () => {
      const queued = await queueStageEvents()
      const sent = await sendPendingEvents()
      if (sent) logger.info('Lead statuses sent to Meta', { sent })
      return { queued, sent }
    })().finally(() => {
      running = null
    })
  }
  return running
}
