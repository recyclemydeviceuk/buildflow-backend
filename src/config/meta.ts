// Direct Meta (Facebook / Instagram) integration settings.
//
// Two independent halves, each with its own switch so deploying this code
// changes nothing until it is turned on:
//   Meta → BuildFlow  lead feed (webhook for speed, polling as the safety net)
//   BuildFlow → Meta  Conversions API (lead status changes)
//
// Everything is read lazily so tests and scripts can set env vars after import.
//   META_LEADS_ENABLED        'true' to bring new Meta leads into the CRM.
//   META_CONVERSIONS_ENABLED  'true' to send lead statuses back to Meta.
//   META_ACCESS_TOKEN         system-user token. Needs leads_retrieval,
//                             pages_show_list, pages_read_engagement,
//                             pages_manage_metadata, pages_manage_ads,
//                             ads_management, ads_read, business_management.
//   META_PAGE_ID              Facebook Page id(s) the lead forms belong to.
//   META_DATASET_ID           Events Manager dataset that receives statuses.
//   META_APP_ID / META_APP_SECRET
//                             the app the token was made for. The secret checks
//                             the signature on webhooks; without it webhooks are
//                             refused and polling alone brings leads in.
//   META_VERIFY_TOKEN         any private string, used once when Meta checks the
//                             webhook address.
// Optional:
//   META_FORM_IDS             only poll these forms (default: every active form).
//   META_AD_ACCOUNT_IDS       ad accounts for spend (default: all the token sees).
//   META_CONVERSIONS_TOKEN    separate token for the Conversions API.
//   META_TEST_EVENT_CODE      routes statuses to Events Manager → Test events.
//   META_DEFAULT_CITY         city for leads whose form gives no usable city.
//   META_LOOKBACK_HOURS       how far back the very first poll looks (default 72).
//   META_GRAPH_VERSION        default v25.0.
//   META_GRAPH_BASE_URL       only for tests.

const optional = (value?: string): string | null => {
  const trimmed = String(value || '').trim()
  return trimmed || null
}

const list = (value?: string): string[] =>
  String(value || '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)

const flag = (value?: string): boolean => String(value || '').trim().toLowerCase() === 'true'

const positive = (value: string | undefined, fallback: number, max: number): number => {
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed > 0 ? Math.min(parsed, max) : fallback
}

export const META_LEAD_SOURCE = 'Meta'

export const metaConfig = {
  get leadsEnabled(): boolean {
    return flag(process.env.META_LEADS_ENABLED)
  },
  get conversionsEnabled(): boolean {
    return flag(process.env.META_CONVERSIONS_ENABLED)
  },
  get accessToken(): string | null {
    return optional(process.env.META_ACCESS_TOKEN)
  },
  get conversionsToken(): string | null {
    return optional(process.env.META_CONVERSIONS_TOKEN) || optional(process.env.META_ACCESS_TOKEN)
  },
  get appId(): string | null {
    return optional(process.env.META_APP_ID)
  },
  get appSecret(): string | null {
    return optional(process.env.META_APP_SECRET)
  },
  get verifyToken(): string | null {
    return optional(process.env.META_VERIFY_TOKEN)
  },
  get datasetId(): string | null {
    return optional(process.env.META_DATASET_ID)
  },
  get pageIds(): string[] {
    return list(process.env.META_PAGE_ID)
  },
  get formIds(): string[] {
    return list(process.env.META_FORM_IDS)
  },
  get adAccountIds(): string[] {
    return list(process.env.META_AD_ACCOUNT_IDS).map((id) => id.replace(/^act_/, ''))
  },
  get testEventCode(): string | null {
    return optional(process.env.META_TEST_EVENT_CODE)
  },
  get defaultCity(): string {
    return optional(process.env.META_DEFAULT_CITY) || 'Unknown'
  },
  get lookbackHours(): number {
    return positive(process.env.META_LOOKBACK_HOURS, 72, 24 * 90)
  },
  get graphBaseUrl(): string {
    const base = optional(process.env.META_GRAPH_BASE_URL) || 'https://graph.facebook.com'
    return base.replace(/\/+$/, '')
  },
  get graphVersion(): string {
    return optional(process.env.META_GRAPH_VERSION) || 'v25.0'
  },
  /** Public address Meta posts new leads to. */
  get webhookUrl(): string | null {
    const base = optional(process.env.APP_BASE_URL)
    return base ? `${base.replace(/\/+$/, '')}/api/webhooks/meta` : null
  },
  get leadsReady(): boolean {
    return this.leadsEnabled && Boolean(this.accessToken) && (this.pageIds.length > 0 || this.formIds.length > 0)
  },
  get conversionsReady(): boolean {
    return this.conversionsEnabled && Boolean(this.conversionsToken) && Boolean(this.datasetId)
  },
}
