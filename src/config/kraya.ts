// Kraya AI (WhatsApp lead-qualification CRM) integration settings.
//
// Everything is read lazily so tests and scripts can set env vars after import.
//   KRAYA_ENABLED          'true' to send new leads and finished calls to Kraya.
//                          Off by default, so deploying this code changes nothing.
//   KRAYA_API_KEY          sent as X-KRAYA-API-KEY on every outbound request.
//   KRAYA_API_BASE_URL     account-specific base, e.g.
//                          https://api.kraya-ai.com/api/external/<account-id>
//                          (/leads and /calls are appended).
//   KRAYA_WEBHOOK_SECRET   must match the X-KRAYA-WEBHOOK-SECRET header Kraya sends
//                          to /api/webhooks/kraya/lead. Without it the endpoint
//                          refuses every request.
//   KRAYA_PIPELINE / KRAYA_STAGE / KRAYA_SEQUENCE
//                          optional names to file pushed leads under in Kraya
//                          (Kraya defaults: pipeline "Leads", stage "New Leads").
//   KRAYA_EXCLUDED_SOURCES comma-separated BuildFlow sources never sent to Kraya.

const csv = (value?: string): string[] =>
  String(value || '')
    .split(',')
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean)

const optional = (value?: string): string | null => {
  const trimmed = String(value || '').trim()
  return trimmed || null
}

export const krayaConfig = {
  get enabled(): boolean {
    return String(process.env.KRAYA_ENABLED || '').trim().toLowerCase() === 'true'
  },
  get apiKey(): string | null {
    return optional(process.env.KRAYA_API_KEY)
  },
  get apiBaseUrl(): string | null {
    const base = optional(process.env.KRAYA_API_BASE_URL)
    return base ? base.replace(/\/+$/, '') : null
  },
  get webhookSecret(): string | null {
    return optional(process.env.KRAYA_WEBHOOK_SECRET)
  },
  get pipeline(): string | null {
    return optional(process.env.KRAYA_PIPELINE)
  },
  get stage(): string | null {
    return optional(process.env.KRAYA_STAGE)
  },
  get sequence(): string | null {
    return optional(process.env.KRAYA_SEQUENCE)
  },
  get excludedSources(): string[] {
    return csv(process.env.KRAYA_EXCLUDED_SOURCES)
  },
  // Outbound sync needs the switch on plus both connection settings.
  get outboundReady(): boolean {
    return this.enabled && Boolean(this.apiKey) && Boolean(this.apiBaseUrl)
  },
}

// BuildFlow source name for leads that Kraya sends us first.
export const KRAYA_LEAD_SOURCE = 'Kraya'
