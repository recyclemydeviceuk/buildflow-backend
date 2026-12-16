import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  answersNote,
  detectServedCity,
  metaId,
  metaPhone,
  metaTime,
  parseMetaAnswers,
  phoneKeyOf,
  pickLinkCandidate,
  resolveMetaCity,
} from './metaLeadFields'

const FORM = [
  { name: 'do_you_already_own_a_plot?_(yes/no)', values: ['Yes'] },
  { name: 'what_is_the_katha_status_of_your_plot?_(e-katha,_b-katha,_a-katha)', values: ['B Khata'] },
  {
    name: 'which_area_of_bengaluru_or_mysuru_is_your_plot_located_in?_(currently,_we_provide_house_construction_services_only_in_these_locations.)',
    values: ['Yelahanka'],
  },
  {
    name: 'what_is_your_estimated_new_house_construction_budget?_we_undertake_residential_construction_projects_with_budgets_starting_from_₹50_lakhs.',
    values: ['50 Lakh'],
  },
  { name: 'email', values: ['Person@Example.com'] },
  { name: 'full_name', values: ['Test Person'] },
  { name: 'phone_number', values: ['+919900000001'] },
]

describe('Meta lead fields', () => {
  it('reads the live form layout', () => {
    const parsed = parseMetaAnswers(FORM)
    assert.equal(parsed.name, 'Test Person')
    assert.equal(parsed.phone, '+919900000001')
    assert.equal(parsed.email, 'person@example.com')
    assert.equal(parsed.plotOwned, true)
    assert.equal(parsed.plotLocation, 'Yelahanka')
    assert.equal(parsed.budget, '50 Lakh')
    assert.equal(Object.keys(parsed.answers).length, 4)
    assert.ok(Object.keys(parsed.answers).every((key) => !key.includes('.') && !key.startsWith('$')))
    assert.ok(!answersNote(parsed.answers).includes('9900000001'))
  })

  it('handles split names, two phones, repeated questions and unclear answers', () => {
    const parsed = parseMetaAnswers([
      { name: 'first_name', values: ['Asha'] },
      { name: 'last_name', values: ['R'] },
      { name: 'phone_number', values: ['p:+91 99000 00001'] },
      { name: 'whatsapp_number', values: ['09900000002'] },
      { name: 'do_you_already_own_a_plot?', values: ['S'] },
      { name: 'floors', values: ['G+1'] },
      { name: 'floors', values: ['G+2'] },
      { name: 'email', values: ['not an email'] },
      { name: 'empty', values: [] },
    ])
    assert.equal(parsed.name, 'Asha R')
    assert.equal(parsed.phone, '+919900000001')
    assert.equal(parsed.alternatePhone, '+919900000002')
    assert.equal(parsed.plotOwned, null)
    assert.equal(parsed.email, null)
    assert.equal(parsed.answers['Floors'], 'G+1')
    assert.equal(parsed.answers['Floors (2)'], 'G+2')
  })

  it("gives Meta's dummy test lead no phone", () => {
    assert.equal(parseMetaAnswers([{ name: 'phone_number', values: ['<test lead: dummy data for phone_number>'] }]).phone, null)
    assert.equal(parseMetaAnswers(null).phone, null)
  })

  it('normalises ids, phones and times', () => {
    assert.equal(metaId('l:1628327672381636'), '1628327672381636')
    assert.equal(metaId('12345678901234567'), '12345678901234567')
    assert.equal(metaId('abc'), null)
    assert.equal(metaPhone('1234'), null)
    assert.equal(phoneKeyOf('p:+91 99000-00001'), '9900000001')
    assert.equal(metaTime(1797000000)?.getTime(), 1797000000000)
    assert.equal(metaTime('2026-12-16T05:38:08+0000')?.toISOString(), '2026-12-16T05:38:08.000Z')
    assert.equal(metaTime(''), null)
  })

  it("uses the customer's own city before the ad's", () => {
    assert.equal(detectServedCity('BLR June 2026'), 'Bangalore')
    assert.equal(detectServedCity('Bengaluru or Mysuru'), null)
    const none = { city: null, plotLocation: null }
    assert.equal(resolveMetaCity({ city: null, plotLocation: 'Ilwala, Mysore' }, ['Prospecting BLR'], 'Unknown'), 'Mysore')
    assert.equal(resolveMetaCity({ city: 'Bengaluru', plotLocation: 'Yelahanka' }, [], 'Unknown'), 'Bangalore')
    assert.equal(resolveMetaCity({ city: 'Tumkur', plotLocation: null }, ['Mysore'], 'Unknown'), 'Tumkur')
    assert.equal(resolveMetaCity(none, ['DEC 2026 V3', 'Mysore set'], 'Unknown'), 'Mysore')
    assert.equal(resolveMetaCity(none, ['DEC 2026 V3'], 'Unknown'), 'Unknown')
  })

  it('links only a hand-typed Meta lead added after the form was sent', () => {
    const submitted = new Date('2026-12-15T14:50:00Z')
    const lead = (id: string, createdAt: string, extra = {}) => ({ _id: id, source: 'Meta', createdAt: new Date(createdAt), ...extra })
    assert.equal(pickLinkCandidate([lead('next-morning', '2026-12-16T02:52:00Z')], submitted)?._id, 'next-morning')
    assert.equal(pickLinkCandidate([lead('months-before', '2026-08-01T00:00:00Z')], submitted), null)
    assert.equal(pickLinkCandidate([lead('too-late', '2027-01-15T00:00:00Z')], submitted), null)
    assert.equal(pickLinkCandidate([lead('direct', '2026-12-16T02:52:00Z', { source: 'Direct' })], submitted), null)
    assert.equal(pickLinkCandidate([lead('other-form', '2026-12-16T02:52:00Z', { metaLeadId: '1' })], submitted), null)
  })
})
