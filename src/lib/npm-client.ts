const NPM_URL = process.env.NPM_URL || ""
const NPM_EMAIL = process.env.NPM_EMAIL || ""
const NPM_PASSWORD = process.env.NPM_PASSWORD || ""
const NPM_ACCESS_LIST_ID = Number(process.env.NPM_ACCESS_LIST_ID || "1")

let cachedToken: { token: string; expiresAt: number } | null = null

const NPM_TIMEOUT_MS = 15_000

async function npmFetch(path: string, init?: RequestInit): Promise<Response> {
  const token = await getToken()
  const res = await fetch(`${NPM_URL}/api${path}`, {
    ...init,
    signal: init?.signal ?? AbortSignal.timeout(NPM_TIMEOUT_MS),
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
      ...init?.headers,
    },
  })
  if (res.status === 401) {
    cachedToken = null
  }
  return res
}

function toNpmBool(v: unknown, field: string): boolean {
  if (typeof v === "boolean") return v
  if (v === 0 || v === 1) return Boolean(v)
  throw new Error(`NPM proxy host missing or invalid boolean field: ${field}`)
}

function sanitizeNpmLocations(raw: unknown): Record<string, unknown>[] {
  if (raw === undefined || raw === null) return []
  if (!Array.isArray(raw)) {
    throw new Error("NPM proxy host has malformed locations field")
  }
  return raw.map((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new Error("NPM proxy host has malformed location entry")
    }
    const src = item as Record<string, unknown>
    const clean: Record<string, unknown> = {}
    if (src.path !== undefined) {
      if (typeof src.path !== "string") throw new Error("NPM location invalid path")
      clean.path = src.path
    }
    if (src.forward_scheme !== undefined) {
      if (src.forward_scheme !== "http" && src.forward_scheme !== "https") {
        throw new Error("NPM location invalid forward_scheme")
      }
      clean.forward_scheme = src.forward_scheme
    }
    if (src.forward_host !== undefined) {
      if (typeof src.forward_host !== "string" || !src.forward_host.trim()) {
        throw new Error("NPM location invalid forward_host")
      }
      clean.forward_host = src.forward_host
    }
    if (src.forward_port !== undefined) {
      if (typeof src.forward_port !== "number" || !Number.isSafeInteger(src.forward_port) || src.forward_port < 1 || src.forward_port > 65535) {
        throw new Error("NPM location invalid forward_port")
      }
      clean.forward_port = src.forward_port
    }
    if (src.advanced_config !== undefined) {
      if (typeof src.advanced_config !== "string") throw new Error("NPM location invalid advanced_config")
      clean.advanced_config = src.advanced_config
    }
    return clean
  })
}

async function getToken(): Promise<string> {
  if (cachedToken && cachedToken.expiresAt > Date.now() + 60_000) {
    return cachedToken.token
  }
  const res = await fetch(`${NPM_URL}/api/tokens`, {
    method: "POST",
    signal: AbortSignal.timeout(NPM_TIMEOUT_MS),
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ identity: NPM_EMAIL, secret: NPM_PASSWORD }),
  })
  if (!res.ok) throw new Error(`NPM auth failed: ${res.status}`)
  const data = await res.json()
  cachedToken = {
    token: data.token,
    expiresAt: new Date(data.expires).getTime(),
  }
  return data.token
}

export interface NpmProxyHost {
  id: number
  domain_names: string[]
  forward_host: string
  forward_port: number
  forward_scheme: string
  access_list_id: number
  ssl_forced: boolean
  certificate_id: number
  http2_support?: boolean
  block_exploits?: boolean
  allow_websocket_upgrade?: boolean
  caching_enabled?: boolean
  hsts_enabled?: boolean
  hsts_subdomains?: boolean
  advanced_config?: string
  locations?: unknown[]
  enabled: boolean
  meta: Record<string, unknown>
}

export async function listProxyHosts(): Promise<NpmProxyHost[]> {
  const res = await npmFetch("/nginx/proxy-hosts")
  if (!res.ok) throw new Error(`NPM list failed: ${res.status}`)
  return res.json()
}

export async function getProxyHost(id: number): Promise<NpmProxyHost> {
  const res = await npmFetch(`/nginx/proxy-hosts/${id}`)
  if (!res.ok) throw new Error(`NPM get ${id} failed: ${res.status}`)
  return res.json()
}

export async function setProxyHostAuth(
  id: number,
  enabled: boolean
): Promise<NpmProxyHost> {
  if (enabled && (!Number.isSafeInteger(NPM_ACCESS_LIST_ID) || NPM_ACCESS_LIST_ID <= 0)) {
    throw new Error("Invalid NPM_ACCESS_LIST_ID configuration")
  }
  // Fetch current state and fail closed if required security-sensitive fields are
  // missing/malformed (prevents erasing advanced_config/locations or inventing defaults).
  const current = await getProxyHost(id)
  if (
    !Array.isArray(current.domain_names) ||
    current.domain_names.length === 0 ||
    !current.domain_names.every((d) => typeof d === "string" && d.trim().length > 0)
  ) {
    throw new Error(`NPM proxy host ${id} missing or invalid domain_names`)
  }
  if (current.forward_scheme !== "http" && current.forward_scheme !== "https") {
    throw new Error(`NPM proxy host ${id} missing or invalid forward_scheme`)
  }
  if (typeof current.forward_host !== "string" || !current.forward_host.trim()) {
    throw new Error(`NPM proxy host ${id} missing forward_host`)
  }
  if (
    typeof current.forward_port !== "number" ||
    !Number.isSafeInteger(current.forward_port) ||
    current.forward_port < 1 ||
    current.forward_port > 65535
  ) {
    throw new Error(`NPM proxy host ${id} missing or invalid forward_port`)
  }
  if (
    typeof current.certificate_id !== "number" ||
    !Number.isSafeInteger(current.certificate_id) ||
    current.certificate_id < 0
  ) {
    throw new Error(`NPM proxy host ${id} missing or invalid certificate_id`)
  }
  if (typeof current.advanced_config !== "string" && current.advanced_config !== null) {
    throw new Error(`NPM proxy host ${id} missing advanced_config`)
  }
  const locations = sanitizeNpmLocations(current.locations)
  const accessListId = enabled ? NPM_ACCESS_LIST_ID : 0

  // Note: intentionally omit `enabled` (NPM v2 PUT schema forbids it; toggle uses /enable|/disable)
  const res = await npmFetch(`/nginx/proxy-hosts/${id}`, {
    method: "PUT",
    body: JSON.stringify({
      domain_names: current.domain_names,
      forward_scheme: current.forward_scheme,
      forward_host: current.forward_host,
      forward_port: current.forward_port,
      certificate_id: current.certificate_id,
      ssl_forced: toNpmBool(current.ssl_forced, "ssl_forced"),
      http2_support: toNpmBool(current.http2_support, "http2_support"),
      block_exploits: toNpmBool(current.block_exploits, "block_exploits"),
      allow_websocket_upgrade: toNpmBool(current.allow_websocket_upgrade, "allow_websocket_upgrade"),
      access_list_id: accessListId,
      meta: current.meta && typeof current.meta === "object" ? current.meta : {},
      advanced_config: current.advanced_config ?? "",
      locations,
      caching_enabled: toNpmBool(current.caching_enabled, "caching_enabled"),
      hsts_enabled: toNpmBool(current.hsts_enabled, "hsts_enabled"),
      hsts_subdomains: toNpmBool(current.hsts_subdomains, "hsts_subdomains"),
    }),
  })
  if (!res.ok) {
    const text = await res.text()
    throw new Error(`NPM update ${id} failed: ${res.status} ${text}`)
  }
  return res.json()
}
