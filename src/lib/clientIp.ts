/**
 * The IP address of the visitor, as far as our own proxies can vouch for it.
 *
 * THE FLAW THIS FIXES
 *
 * Rate limits and the admin IP allowlist used to read the FIRST entry of
 * `X-Forwarded-For`. That entry is whatever the client sent: proxies append to
 * the header, they do not replace it. So `X-Forwarded-For: 82.14.3.10` from an
 * attacker's laptop walked straight past the admin allowlist, and a fresh made-
 * up value on every request made each one a brand new "IP" to the rate limiter.
 *
 * THE FIX
 *
 * Each trusted proxy in front of the app appends the address it received the
 * connection from. Counting `TRUSTED_PROXY_HOPS` entries back from the RIGHT
 * lands on the address our outermost proxy saw — the first one nobody but the
 * visitor's own network could have chosen. Everything left of it is client
 * supplied and ignored.
 *
 *   Vercel, or a single nginx/Caddy in front      → 1 (the default)
 *   Cloudflare in front of nginx                  → 2
 *
 * Edge-safe: plain string work only, so middleware can use it.
 */

/** IPv4, IPv6 and IPv4-mapped IPv6. Anything else is not an address. */
const IP_PATTERN = /^[0-9a-fA-F:.]{2,45}$/;

type HeaderGetter = (name: string) => string | null | undefined;

export function trustedProxyHops(value = process.env.TRUSTED_PROXY_HOPS): number {
  const hops = Number(value);
  return Number.isInteger(hops) && hops >= 1 ? hops : 1;
}

export function clientIp(getHeader: HeaderGetter, hops: number = trustedProxyHops()): string | null {
  const forwardedFor = getHeader("x-forwarded-for");
  if (forwardedFor) {
    const entries = forwardedFor.split(",").map((entry) => entry.trim()).filter(Boolean);
    // Fewer entries than proxies means the request did not come through all of
    // them, so no entry can be trusted.
    if (entries.length < hops) return null;
    const candidate = entries[entries.length - hops];
    return IP_PATTERN.test(candidate) ? candidate : null;
  }

  const realIp = getHeader("x-real-ip")?.trim();
  return realIp && IP_PATTERN.test(realIp) ? realIp : null;
}

/** For rate-limit keys, where "no trustworthy address" still needs a bucket. */
export function clientIpKey(getHeader: HeaderGetter): string {
  return clientIp(getHeader) ?? "unknown";
}
