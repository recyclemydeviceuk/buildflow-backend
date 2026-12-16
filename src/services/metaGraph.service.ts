import axios from 'axios'
import { metaConfig } from '../config/meta'

// Thin Graph API client. The token travels in the Authorization header and
// errors are rebuilt from Meta's message, so a token can never reach a log.

export class MetaApiError extends Error {
  constructor(
    message: string,
    readonly status: number | null,
    readonly code: number | null,
    readonly subcode: number | null
  ) {
    super(message)
  }

  /** The token is expired, revoked or wrong: nothing will work until it is replaced. */
  get isAuth(): boolean {
    return this.code === 190 || this.code === 102
  }

  /** The token is fine but may not read this; asking for less can still work. */
  get isPermission(): boolean {
    return this.code === 10 || this.code === 3 || (this.code !== null && this.code >= 200 && this.code <= 299)
  }

  get isInvalidRequest(): boolean {
    return this.code === 100
  }

  get isRateLimit(): boolean {
    return this.code !== null && ([4, 17, 32, 613].includes(this.code) || (this.code >= 80000 && this.code <= 80014))
  }

  get retryable(): boolean {
    return this.status === null || this.status >= 500 || this.status === 429 || this.isRateLimit || this.code === 1 || this.code === 2
  }
}

export const toMetaError = (err: unknown): MetaApiError => {
  if (err instanceof MetaApiError) return err
  if (axios.isAxiosError(err)) {
    const status = err.response?.status ?? null
    const detail = (err.response?.data as any)?.error
    const message = detail?.error_user_msg || detail?.message || err.code || 'request failed'
    const code = Number.isFinite(Number(detail?.code)) && detail?.code !== undefined ? Number(detail.code) : null
    const subcode = detail?.error_subcode ? Number(detail.error_subcode) : null
    return new MetaApiError(
      `Meta ${code !== null ? `error ${code}` : status ?? 'network error'}: ${String(message).slice(0, 300)}`,
      status,
      code,
      subcode
    )
  }
  return new MetaApiError(err instanceof Error ? err.message : String(err), null, null, null)
}

interface GraphOptions {
  token?: string | null
  params?: Record<string, unknown>
}

const urlFor = (path: string): string =>
  `${metaConfig.graphBaseUrl}/${metaConfig.graphVersion}/${path.replace(/^\/+/, '')}`

const headersFor = (token?: string | null) => {
  const resolved = token === undefined ? metaConfig.accessToken : token
  if (!resolved) throw new MetaApiError('META_ACCESS_TOKEN is not set', null, 190, null)
  return { Authorization: `Bearer ${resolved}` }
}

export const graphGet = async <T = any>(path: string, options: GraphOptions = {}): Promise<T> => {
  const headers = headersFor(options.token)
  try {
    const response = await axios.get(urlFor(path), { params: options.params, headers, timeout: 20_000 })
    return response.data as T
  } catch (err) {
    throw toMetaError(err)
  }
}

/** `body` may be a pre-serialised JSON string (see metaConversions: 17-digit ids). */
export const graphPost = async <T = any>(
  path: string,
  body: Record<string, unknown> | string,
  options: GraphOptions = {}
): Promise<T> => {
  const headers = { ...headersFor(options.token), 'Content-Type': 'application/json' }
  try {
    const response = await axios.post(urlFor(path), body, { params: options.params, headers, timeout: 20_000 })
    return response.data as T
  } catch (err) {
    throw toMetaError(err)
  }
}

/** Follow cursor paging. `maxPages` is a safety stop, not an expected limit. */
export const graphGetAll = async <T = any>(
  path: string,
  options: GraphOptions = {},
  maxPages = 50
): Promise<T[]> => {
  const rows: T[] = []
  let after: string | undefined
  for (let page = 0; page < maxPages; page += 1) {
    const data: any = await graphGet(path, { ...options, params: { ...options.params, ...(after ? { after } : {}) } })
    if (Array.isArray(data?.data)) rows.push(...data.data)
    const next = data?.paging?.next ? data?.paging?.cursors?.after : undefined
    if (!next || next === after) break
    after = next
  }
  return rows
}
