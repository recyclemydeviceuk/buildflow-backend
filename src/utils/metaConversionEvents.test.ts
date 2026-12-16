import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { buildEventsBody, matchDataFor, matchedBy, stagesReached, stagesToReport } from './metaConversionEvents'
import { isSignedByMeta, leadHintsFrom } from '../services/metaWebhook.service'

const now = new Date('2026-12-16T12:00:00Z')
const ago = (minutes: number) => new Date(now.getTime() - minutes * 60_000)
const DAY = 24 * 60
const sha = (value: string) => crypto.createHash('sha256').update(value).digest('hex')

describe('Meta conversion events', () => {
  it('reports each stage once, at the time it was first reached', () => {
    const events = stagesReached({
      _id: 'L1',
      disposition: 'Qualified',
      createdAt: ago(300),
      dispositionHistory: [
        { to: 'Contacted/Open', kind: 'change', changedAt: ago(200) },
        { to: 'Qualified', kind: 'change', changedAt: ago(100) },
        { to: 'Contacted/Open', kind: 'change', changedAt: ago(50) },
        { to: 'Qualified', kind: 'change', changedAt: ago(20) },
      ],
    })
    assert.deepEqual(events.map((event) => event.eventName), ['New Lead', 'Contacted', 'Qualified'])
    assert.equal(events[2].eventTime.getTime(), ago(100).getTime())
    assert.equal(events[2].eventId, 'L1:Qualified')
  })

  it('includes a status set without history', () => {
    const events = stagesReached({ _id: 'L1', disposition: 'Visit Done', createdAt: ago(300), updatedAt: ago(30), dispositionHistory: [] })
    assert.equal(events[1].eventName, 'Virtual Meeting')
    assert.equal(events[1].eventTime.getTime(), ago(30).getTime())
  })

  it('never dates an event before the form was submitted', () => {
    const events = stagesReached({ _id: 'L1', disposition: 'New', createdAt: ago(10), metaCreatedAt: ago(10) })
    assert.equal(events[0].eventTime.getTime(), ago(10).getTime() + 1000)
    assert.deepEqual(stagesToReport({ _id: 'L1', disposition: 'New', createdAt: now, metaCreatedAt: now }, now), [])
  })

  it('holds fresh changes back and drops ones Meta would refuse', () => {
    const report = (disposition: string, changed: number, created = 8 * DAY) =>
      stagesToReport(
        { _id: 'L1', disposition, createdAt: ago(created), dispositionHistory: [{ to: disposition, kind: 'change', changedAt: ago(changed) }] },
        now
      ).map((event) => event.stage)
    assert.deepEqual(report('Qualified', 1), [])
    assert.deepEqual(report('Qualified', 3), ['Qualified'])
    assert.deepEqual(report('Qualified', 7 * DAY), [])
    assert.deepEqual(report('Qualified', 3, 10), ['New', 'Qualified'])
  })

  it('hashes contact details the way Meta expects', () => {
    const match = matchDataFor({ metaLeadId: 'l:12345678901234567', email: ' A@B.com ', phone: '99000 00001', alternatePhone: '+91 99000-00001' })
    assert.equal(match.emailHash, sha('a@b.com'))
    assert.deepEqual(match.phoneHashes, [sha('919900000001')])
    assert.deepEqual(matchedBy(match), ['lead_id', 'phone', 'email'])
    assert.deepEqual(matchedBy(matchDataFor({ phone: '123' })), [])
  })

  it('writes a 17-digit lead id exactly, as a number', () => {
    const body = buildEventsBody(
      [{ eventId: 'L1:Qualified', eventName: 'Qualified', eventTime: now, match: matchDataFor({ metaLeadId: '12345678901234567', phone: '9900000001' }) }],
      'TEST1'
    )
    assert.ok(body.includes('"lead_id":12345678901234567,'))
    assert.ok(!body.includes('9900000001'))
    const parsed = JSON.parse(body)
    assert.equal(parsed.test_event_code, 'TEST1')
    assert.equal(parsed.data[0].action_source, 'system_generated')
    assert.equal(parsed.data[0].custom_data.event_source, 'crm')
    assert.equal(parsed.data[0].event_time, Math.floor(now.getTime() / 1000))
  })
})

describe('Meta webhook', () => {
  it('accepts only bodies signed with the app secret', () => {
    const raw = Buffer.from('{"object":"page"}')
    const signature = `sha256=${crypto.createHmac('sha256', 'secret').update(raw).digest('hex')}`
    assert.equal(isSignedByMeta(raw, signature, 'secret'), true)
    assert.equal(isSignedByMeta(raw, signature, 'other'), false)
    assert.equal(isSignedByMeta(Buffer.from('{}'), signature, 'secret'), false)
    assert.equal(isSignedByMeta(raw, undefined, 'secret'), false)
    assert.equal(isSignedByMeta(undefined, signature, 'secret'), false)
  })

  it('pulls every lead id out of a batched call and ignores the rest', () => {
    const hints = leadHintsFrom({
      object: 'page',
      entry: [
        { id: '113212004939132', changes: [
          { field: 'leadgen', value: { leadgen_id: '1628327672381636', form_id: '555555', ad_id: '120250879638720716', created_time: 1797000000 } },
          { field: 'feed', value: { item: 'post' } },
        ] },
        { id: '113212004939132', changes: [{ field: 'leadgen', value: { leadgen_id: 1725943619048014 } }] },
      ],
    })
    assert.deepEqual(hints.map((hint) => hint.leadgenId), ['1628327672381636', '1725943619048014'])
    assert.equal(hints[0].pageId, '113212004939132')
    assert.deepEqual(leadHintsFrom({ object: 'user' }), [])
    assert.deepEqual(leadHintsFrom(null), [])
  })
})
