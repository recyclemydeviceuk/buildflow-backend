// Pure helpers that turn a raw Meta lead into BuildFlow lead values. Kept free
// of database and network code so the rules can be tested on their own.

export interface MetaFieldDatum {
  name?: string | null
  values?: unknown[] | null
}

export interface RawMetaLead {
  id?: string | number | null
  created_time?: string | number | null
  ad_id?: string | number | null
  ad_name?: string | null
  adset_id?: string | number | null
  adset_name?: string | null
  campaign_id?: string | number | null
  campaign_name?: string | null
  form_id?: string | number | null
  platform?: string | null
  is_organic?: boolean | null
  field_data?: MetaFieldDatum[] | null
}

export interface ParsedMetaAnswers {
  name: string | null
  phone: string | null
  alternatePhone: string | null
  email: string | null
  city: string | null
  budget: string | null
  plotOwned: boolean | null
  plotLocation: string | null
  /** Every other question on the form, keyed by readable question text. */
  answers: Record<string, string>
}

const NAME_KEYS = new Set(['full_name', 'name', 'your_name', 'full name'])
const EMAIL_KEYS = new Set(['email', 'email_address', 'work_email', 'e-mail'])
const CITY_KEYS = new Set(['city', 'your_city', 'current_city', 'location', 'your_location'])

const clean = (value: unknown): string =>
  typeof value === 'string' || typeof value === 'number' ? String(value).trim() : ''

export const metaId = (value: unknown): string | null => {
  // Exports prefix ids ("l:123", "ag:123"); the API does not.
  const digits = clean(value).replace(/^[a-z]+:/i, '')
  return /^\d{5,20}$/.test(digits) ? digits : null
}

/** ISO string (API), unix seconds (webhook) → Date. */
export const metaTime = (value: unknown): Date | null => {
  if (typeof value === 'number' || /^\d{9,11}$/.test(clean(value))) {
    return new Date(Number(value) * 1000)
  }
  const parsed = new Date(clean(value))
  return clean(value) && !Number.isNaN(parsed.getTime()) ? parsed : null
}

const digitsOf = (value: string): string => value.replace(/\D/g, '').replace(/^0+/, '')

/** "p:+91 98765 43210" → "+919876543210". Null when it is not a phone number. */
export const metaPhone = (raw: unknown): string | null => {
  const digits = digitsOf(clean(raw))
  if (digits.length === 10) return `+91${digits}`
  if (digits.length > 10 && digits.length <= 15) return `+${digits}`
  return null
}

/** Last ten digits, the part every stored phone format has in common. */
export const phoneKeyOf = (raw: unknown): string | null => {
  const digits = digitsOf(clean(raw))
  return digits.length >= 10 ? digits.slice(-10) : null
}

/**
 * Meta sends questions as keys: "do_you_already_own_a_plot?_(yes/no)".
 * Dots are removed because MongoDB treats them as paths.
 */
export const questionLabel = (key: string): string => {
  const label = key.replace(/_/g, ' ').replace(/\./g, '').replace(/^\$+/, '').replace(/\s+/g, ' ').trim()
  return label ? label.charAt(0).toUpperCase() + label.slice(1) : 'Question'
}

/**
 * Multiple-choice answers also arrive as keys: "____₹50–75_lakhs". They never
 * contain a space, which is how they differ from what a customer typed.
 */
const answerText = (value: string): string => {
  if (!value.includes('_') || /\s/.test(value)) return value
  const text = value.replace(/_+/g, ' ').trim()
  return text ? text.charAt(0).toUpperCase() + text.slice(1) : value
}

const isBlankAnswer = (value: string): boolean => /^(na|n\/a|nil|none|no|[-.]+)$/i.test(value)

const yesNo = (value: string): boolean | null => {
  if (/^(y|yes|yeah|yep)\b/i.test(value)) return true
  if (/^(n|no|nope)\b/i.test(value)) return false
  return null
}

export const parseMetaAnswers = (fieldData?: MetaFieldDatum[] | null): ParsedMetaAnswers => {
  const result: ParsedMetaAnswers = {
    name: null,
    phone: null,
    alternatePhone: null,
    email: null,
    city: null,
    budget: null,
    plotOwned: null,
    plotLocation: null,
    answers: {},
  }
  let plotCityOnly = false
  let firstName = ''
  let lastName = ''

  for (const field of fieldData || []) {
    const key = clean(field?.name).toLowerCase()
    const raw = (field?.values || []).map(clean).filter(Boolean)
    let value = raw.join(', ')
    if (!key || !value) continue

    if (NAME_KEYS.has(key)) {
      result.name = result.name || value
      continue
    }
    if (key === 'first_name') {
      firstName = value
      continue
    }
    if (key === 'last_name') {
      lastName = value
      continue
    }
    if (EMAIL_KEYS.has(key)) {
      result.email = result.email || (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value) ? value.toLowerCase() : null)
      continue
    }
    if (/phone|mobile|whatsapp/.test(key)) {
      const phone = metaPhone(value)
      if (phone) {
        if (!result.phone) result.phone = phone
        else if (phone !== result.phone && !result.alternatePhone) result.alternatePhone = phone
        continue
      }
      // A question such as "Can we contact you on WhatsApp?" is an answer, and
      // an unreadable number is worth showing to the rep.
      if (/^(phone|phone_number|mobile|mobile_number|work_phone_number)$/.test(key)) continue
    }
    value = raw.map(answerText).join(', ')
    if (CITY_KEYS.has(key)) result.city = result.city || value

    if (!result.budget && key.includes('budget')) result.budget = value.slice(0, 200)
    else if (result.plotOwned === null && /\b(own|have)\b.*plot/.test(key.replace(/_/g, ' '))) result.plotOwned = yesNo(value)
    else if (/(which area|where|locat).*plot|plot.*(locat|area)/.test(key.replace(/_/g, ' ')) && !isBlankAnswer(value)) {
      if (!result.plotLocation) result.plotLocation = value.slice(0, 300)
      // Newer forms ask for the city first, then the area: keep both.
      else if (plotCityOnly) result.plotLocation = `${value}, ${result.plotLocation}`.slice(0, 300)
      plotCityOnly = detectServedCity(value) !== null && value.length <= 12
      if (plotCityOnly) result.city = result.city || value
    }

    let label = questionLabel(key)
    for (let n = 2; result.answers[label] !== undefined; n += 1) label = `${questionLabel(key)} (${n})`
    result.answers[label] = value
  }

  if (!result.name) result.name = `${firstName} ${lastName}`.trim() || null
  return result
}

/** The two cities the team serves, under the names its routing rules use. */
export const detectServedCity = (text?: string | null): 'Bangalore' | 'Mysore' | null => {
  // Mysore Road is a part of Bangalore.
  const value = String(text || '').replace(/(mysore|mysuru)\s*(road|rd)\b/gi, 'Bangalore')
  const bangalore = /bang[ae]?l[ou]+re?|beng[ae]?l[ou]+ru|(^|[^a-z])blr([^a-z]|$)/i.test(value)
  const mysore = /mysore|mysuru|maisuru/i.test(value)
  if (bangalore === mysore) return null
  return bangalore ? 'Bangalore' : 'Mysore'
}

/**
 * City decides which rep gets the lead, so use the customer's own words first,
 * then what the ad was targeting.
 */
export const resolveMetaCity = (
  parsed: Pick<ParsedMetaAnswers, 'city' | 'plotLocation'>,
  adNames: Array<string | null | undefined>,
  fallback: string
): string => {
  const fromPlot = detectServedCity(parsed.plotLocation)
  if (fromPlot) return fromPlot
  if (parsed.city) return detectServedCity(parsed.city) || parsed.city.slice(0, 100)
  for (const name of adNames) {
    const city = detectServedCity(name)
    if (city) return city
  }
  return fallback
}

/** Readable summary shown to the rep as the lead's first activity note. */
export const answersNote = (answers: Record<string, string>, formName?: string | null): string => {
  const lines = Object.entries(answers).map(([question, answer]) => `${question}: ${answer}`)
  return (lines.length ? lines.join('\n') : `Meta lead form${formName ? `: ${formName}` : ''}`).slice(0, 2000)
}

export interface LinkCandidate {
  _id: unknown
  source?: string | null
  metaLeadId?: string | null
  createdAt: Date
}

const MINUTE = 60_000
const LINK_WINDOW_MS = 14 * 24 * 60 * MINUTE
const CLOCK_SLACK_MS = 10 * MINUTE

/**
 * Which existing CRM lead, if any, is this very form submission typed in by
 * hand? Only a Meta (or Kraya) lead added shortly AFTER the form was filled
 * qualifies. Anything older is the same person coming back, and stamping the
 * new ad on it would credit that ad with old work.
 */
export const pickLinkCandidate = <T extends LinkCandidate>(candidates: T[], submittedAt: Date): T | null => {
  const eligible = candidates.filter((lead) => {
    if (lead.metaLeadId) return false
    if (!/^(meta|kraya)/i.test(String(lead.source || '').trim())) return false
    const delay = new Date(lead.createdAt).getTime() - submittedAt.getTime()
    return delay >= -CLOCK_SLACK_MS && delay <= LINK_WINDOW_MS
  })
  eligible.sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime())
  return eligible[0] || null
}
