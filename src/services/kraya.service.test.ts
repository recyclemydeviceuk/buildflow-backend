import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  buildKrayaCallPayload,
  buildKrayaLeadPayload,
  krayaLeadSkipReason,
  krayaNameFor,
  toKrayaPhone,
} from './kraya.service'
import { phoneSuffixPattern, shouldNoteStageChange, toBuildFlowPhone } from '../webhooks/kraya.webhook'

describe('phoneSuffixPattern', () => {
  it('matches stored phones whatever separators they were saved with', () => {
    const re = new RegExp(phoneSuffixPattern('9876543210'))
    assert.ok(re.test('9876543210'))
    assert.ok(re.test('+91 98765 43210'))
    assert.ok(re.test('+91-98765-43210'))
    assert.ok(!re.test('9876543211'))
    assert.ok(!re.test('98765432101'))
  })
})

describe('toKrayaPhone', () => {
  it('formats Indian numbers the way Kraya documents them', () => {
    assert.equal(toKrayaPhone('9876543210'), '+91-9876543210')
    assert.equal(toKrayaPhone('+91 98765 43210'), '+91-9876543210')
    assert.equal(toKrayaPhone('919876543210'), '+91-9876543210')
    assert.equal(toKrayaPhone('09876543210'), '+91-9876543210')
  })

  it('keeps other country codes and rejects junk', () => {
    assert.equal(toKrayaPhone('+1 415 555 2671'), '+14155552671')
    assert.equal(toKrayaPhone('12345'), null)
    assert.equal(toKrayaPhone(null), null)
  })
})

describe('toBuildFlowPhone', () => {
  it('stores Indian numbers as 10 digits', () => {
    assert.equal(toBuildFlowPhone('+91-9123456789'), '9123456789')
    assert.equal(toBuildFlowPhone('9123456789'), '9123456789')
    assert.equal(toBuildFlowPhone('+1 415 555 2671'), '+14155552671')
    assert.equal(toBuildFlowPhone(''), null)
  })
})

describe('krayaNameFor', () => {
  it('never sends BuildFlow placeholder names to Kraya', () => {
    assert.equal(krayaNameFor('Direct 4821', '9876544821'), 'Customer')
    assert.equal(krayaNameFor('Manual Lead', '9876544821'), 'Customer')
    assert.equal(krayaNameFor('9876544821', '9876544821'), 'Customer')
    assert.equal(krayaNameFor('  ', '9876544821'), 'Customer')
    assert.equal(krayaNameFor('Ravi Kumar', '9876544821'), 'Ravi Kumar')
  })
})

describe('buildKrayaLeadPayload', () => {
  it('maps lead fields and drops empty or Unknown values', () => {
    const payload = buildKrayaLeadPayload(
      {
        _id: '65f000000000000000000001',
        name: 'Ravi Kumar',
        phone: '9876543210',
        email: 'ravi@example.com',
        city: 'Unknown',
        source: 'Website',
        campaign: 'Diwali',
        budget: '',
        notes: null,
        lastActivityNote: 'Wants a 2BHK',
      },
      { stage: null, pipeline: 'Leads', sequence: 'Welcome' }
    )
    assert.deepEqual(payload, {
      name: 'Ravi Kumar',
      phone: '+91-9876543210',
      buildflow_lead_id: '65f000000000000000000001',
      email: 'ravi@example.com',
      notes: 'Wants a 2BHK',
      pipeline: 'Leads',
      sequence: 'Welcome',
      source: 'Website',
      campaign: 'Diwali',
    })
  })

  it('returns null without a usable phone', () => {
    assert.equal(buildKrayaLeadPayload({ _id: 'x', name: 'A', phone: '123' }), null)
  })
})

describe('krayaLeadSkipReason', () => {
  it('skips leads that came from Kraya, are linked, duplicated or excluded', () => {
    assert.ok(krayaLeadSkipReason({ source: 'Kraya' }, []))
    assert.ok(krayaLeadSkipReason({ source: 'Website', krayaLeadId: 7 }, []))
    assert.ok(krayaLeadSkipReason({ source: 'Website', isDuplicate: true }, []))
    assert.ok(krayaLeadSkipReason({ source: 'Direct' }, ['direct']))
    assert.equal(krayaLeadSkipReason({ source: 'Website' }, ['direct']), null)
  })
})

describe('buildKrayaCallPayload', () => {
  const base = {
    status: 'completed',
    outcome: 'Connected',
    duration: 95,
    direction: 'outbound',
    representativeName: 'Asha',
    representativeAnswered: true,
    phone: '9876543210',
  }

  it('logs an answered call as done, rounding minutes up, by Kraya lead id when known', () => {
    const payload = buildKrayaCallPayload({ ...base, summary: 'Asked for site visit' }, { krayaLeadId: 55 })
    assert.equal(payload?.lead_id, 55)
    assert.equal(payload?.call_status, 'done')
    assert.equal(payload?.call_duration, 2)
    assert.match(String(payload?.call_notes), /Outgoing call by Asha via BuildFlow\. Talk time 1m 35s\./)
    assert.match(String(payload?.call_notes), /Summary: Asked for site visit/)
  })

  it('logs an unanswered call as no_response by phone, without a duration', () => {
    const payload = buildKrayaCallPayload({ ...base, status: 'no-answer', outcome: 'Not Answered', duration: 0 }, null)
    assert.equal(payload?.phone, '+91-9876543210')
    assert.equal(payload?.call_status, 'no_response')
    assert.equal(payload && 'call_duration' in payload, false)
  })

  it('skips running calls and outbound calls the rep never picked up', () => {
    assert.equal(buildKrayaCallPayload({ ...base, status: 'in-progress' }, null), null)
    assert.equal(
      buildKrayaCallPayload({ ...base, status: 'no-answer', outcome: 'Not Answered', representativeAnswered: false }, null),
      null
    )
  })
})

describe('shouldNoteStageChange', () => {
  it('ignores the entry stage of a freshly pushed lead', () => {
    assert.equal(shouldNoteStageChange(null, 'New Leads'), false)
    assert.equal(shouldNoteStageChange(null, 'Fresh', 'fresh'), false)
  })

  it('notes real moves and the first non-entry stage', () => {
    assert.equal(shouldNoteStageChange('New Leads', 'Qualified'), true)
    assert.equal(shouldNoteStageChange(null, 'Qualified'), true)
    assert.equal(shouldNoteStageChange('Qualified', 'qualified'), false)
    assert.equal(shouldNoteStageChange('Qualified', null), false)
  })
})
