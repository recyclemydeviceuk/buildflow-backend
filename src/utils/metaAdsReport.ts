// Pure roll-up of CRM leads and Meta spend into campaign → ad set → ad.

export interface ReportLead {
  disposition: string
  campaign?: string | null
  campaignId?: string | null
  metaAdsetId?: string | null
  metaAdsetName?: string | null
  metaAdId?: string | null
  metaAdName?: string | null
  dispositionHistory?: Array<{ to: string; kind?: string }> | null
  statusNotes?: Array<{ status: string }> | null
}

export interface AdSpend {
  campaignId: string | null
  campaignName: string | null
  adsetId: string | null
  adsetName: string | null
  adId: string | null
  adName: string | null
  spend: number
  impressions: number
  clicks: number
}

export interface ReportMetrics {
  leads: number
  contacted: number
  qualified: number
  meetings: number
  bookings: number
  failed: number
  spend: number
  impressions: number
  clicks: number
}

export interface ReportNode extends ReportMetrics {
  key: string
  id: string | null
  name: string
  children: ReportNode[]
}

const emptyMetrics = (): ReportMetrics => ({
  leads: 0,
  contacted: 0,
  qualified: 0,
  meetings: 0,
  bookings: 0,
  failed: 0,
  spend: 0,
  impressions: 0,
  clicks: 0,
})

// A lead that went further certainly passed the earlier steps, even when the
// rep skipped recording them.
const BOOKED = ['Booking Done', 'Agreement Done']
const MET = ['Visit Done', 'Meeting Done', 'Negotiation Done', ...BOOKED]
const QUALIFIED = ['Qualified', ...MET]

/** What one lead adds to the totals, by the furthest it ever got. */
export const leadMetrics = (lead: ReportLead): ReportMetrics => {
  const reached = new Set<string>([lead.disposition])
  for (const change of lead.dispositionHistory || []) if (change.kind !== 'undo') reached.add(change.to)
  for (const note of lead.statusNotes || []) reached.add(note.status)
  const any = (stages: string[]) => (stages.some((stage) => reached.has(stage)) ? 1 : 0)
  return {
    ...emptyMetrics(),
    leads: 1,
    contacted: reached.size > 1 || lead.disposition !== 'New' ? 1 : 0,
    qualified: any(QUALIFIED),
    meetings: any(MET),
    bookings: any(BOOKED),
    failed: lead.disposition === 'Failed' ? 1 : 0,
  }
}

const add = (target: ReportMetrics, source: ReportMetrics) => {
  for (const key of Object.keys(emptyMetrics()) as Array<keyof ReportMetrics>) target[key] += source[key]
}

const childOf = (siblings: ReportNode[], id: string | null, name: string | null, unknown: string): ReportNode => {
  const key = id || (name ? `name:${name.toLowerCase()}` : 'unknown')
  let node = siblings.find((item) => item.key === key)
  if (!node) {
    node = { key, id, name: name || (id ? `ID ${id}` : unknown), children: [], ...emptyMetrics() }
    siblings.push(node)
  } else if (name && node.name.startsWith('ID ')) {
    node.name = name
  }
  return node
}

export const buildAdsReport = (leads: ReportLead[], spend: AdSpend[]) => {
  const campaigns: ReportNode[] = []
  const totals = emptyMetrics()
  const untracked = emptyMetrics()

  const place = (
    ids: { campaignId: string | null; campaignName: string | null; adsetId: string | null; adsetName: string | null; adId: string | null; adName: string | null },
    metrics: ReportMetrics
  ) => {
    const campaign = childOf(campaigns, ids.campaignId, ids.campaignName, 'Unknown campaign')
    const adset = childOf(campaign.children, ids.adsetId, ids.adsetName, 'Ad set not recorded')
    const ad = childOf(adset.children, ids.adId, ids.adName, 'Ad not recorded')
    for (const node of [campaign, adset, ad]) add(node, metrics)
  }

  for (const lead of leads) {
    const metrics = leadMetrics(lead)
    add(totals, metrics)
    if (!lead.campaignId && !lead.campaign && !lead.metaAdsetId && !lead.metaAdId) {
      add(untracked, metrics)
      continue
    }
    place(
      {
        campaignId: lead.campaignId || null,
        campaignName: lead.campaign || null,
        adsetId: lead.metaAdsetId || null,
        adsetName: lead.metaAdsetName || null,
        adId: lead.metaAdId || null,
        adName: lead.metaAdName || null,
      },
      metrics
    )
  }
  for (const row of spend) {
    const metrics = { ...emptyMetrics(), spend: row.spend, impressions: row.impressions, clicks: row.clicks }
    add(totals, metrics)
    place(row, metrics)
  }

  const order = (nodes: ReportNode[]) => {
    nodes.sort((a, b) => b.leads - a.leads || b.spend - a.spend || a.name.localeCompare(b.name))
    nodes.forEach((node) => order(node.children))
  }
  order(campaigns)
  return { campaigns, totals, untracked }
}
