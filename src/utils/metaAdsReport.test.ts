import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { buildAdsReport, leadMetrics } from './metaAdsReport'

describe('Meta ads report', () => {
  it('counts a lead by the furthest it got, even if it later failed', () => {
    const metrics = leadMetrics({ disposition: 'Failed', dispositionHistory: [{ to: 'Meeting Done', kind: 'change' }, { to: 'Failed', kind: 'change' }] })
    assert.deepEqual([metrics.contacted, metrics.qualified, metrics.meetings, metrics.bookings, metrics.failed], [1, 1, 1, 0, 1])
    assert.equal(leadMetrics({ disposition: 'New' }).contacted, 0)
  })

  it('joins leads and spend by id and keeps hand-typed leads apart', () => {
    const ad = { campaign: 'DEC', campaignId: '1', metaAdsetId: '2', metaAdsetName: 'V4', metaAdId: '3', metaAdName: 'Carnival' }
    const report = buildAdsReport(
      [{ disposition: 'Qualified', ...ad }, { disposition: 'New', ...ad }, { disposition: 'Failed' }],
      [
        { campaignId: '1', campaignName: 'DEC', adsetId: '2', adsetName: 'V4', adId: '3', adName: 'Carnival', spend: 500, impressions: 10, clicks: 2 },
        { campaignId: '9', campaignName: 'No leads', adsetId: '8', adsetName: 'X', adId: '7', adName: 'Y', spend: 50, impressions: 1, clicks: 0 },
      ]
    )
    assert.equal(report.campaigns.length, 2)
    assert.equal(report.campaigns[0].leads, 2)
    assert.equal(report.campaigns[0].children[0].children[0].spend, 500)
    assert.equal(report.campaigns[0].children[0].children[0].name, 'Carnival')
    assert.equal(report.untracked.leads, 1)
    assert.equal(report.totals.leads, 3)
    assert.equal(report.totals.spend, 550)
  })
})
