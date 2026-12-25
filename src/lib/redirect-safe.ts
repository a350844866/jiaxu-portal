/**
 * Pure browser-safe redirect target validation (no Node.js imports).
 * Returns the canonical serialized href if safe, or null if rejected.
 *
 * Policy:
 * - Only http: / https: without userinfo.
 * - Prevents HTTPS -> HTTP downgrade when currentProtocol is "https:".
 * - For *.liulin.work / liulin.work, allows exact liulin.work or any subdomain
 *   *.liulin.work (no suffix spoofing like evilliulin.work, no multi-label TLD
 *   confusion like other.co.uk).
 * - For localhost, IPv4, IPv6, or any other host, requires exact host match.
 */
function stripIpv6Brackets(h: string): string {
  return h.startsWith("[") && h.endsWith("]") ? h.slice(1, -1) : h
}

const TRUSTED_SSO_DOMAIN = "liulin.work"

export function safeRedirectHref(
  raw: string,
  currentHostname: string,
  currentProtocol?: string
): string | null {
  if (!raw || typeof raw !== "string") return null
  const cur = stripIpv6Brackets(currentHostname.trim().toLowerCase())
  if (!cur) return null

  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return null
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") return null
  if (currentProtocol === "https:" && url.protocol !== "https:") return null
  if (url.username || url.password) return null

  const target = stripIpv6Brackets(url.hostname.toLowerCase())
  if (!target) return null

  const allowed =
    cur === TRUSTED_SSO_DOMAIN || cur.endsWith(`.${TRUSTED_SSO_DOMAIN}`)
      ? target === TRUSTED_SSO_DOMAIN || target.endsWith(`.${TRUSTED_SSO_DOMAIN}`)
      : target === cur

  return allowed ? url.href : null
}

export function isSafeRedirectTarget(
  raw: string,
  currentHostname: string,
  currentProtocol?: string
): boolean {
  return safeRedirectHref(raw, currentHostname, currentProtocol) !== null
}
