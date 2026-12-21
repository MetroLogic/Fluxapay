/**
 * IP whitelist helpers for the public rate limiters.
 *
 * RATE_LIMIT_IP_WHITELIST takes a comma-separated list of exact IPs or IPv4
 * CIDRs (e.g. "10.0.0.0/8,127.0.0.1") for internal services and health probes.
 */

/** Strips the IPv4-mapped IPv6 prefix so "::ffff:10.0.0.1" matches "10.0.0.1". */
export function normalizeIp(ip: string): string {
  const trimmed = ip.trim();
  return trimmed.toLowerCase().startsWith("::ffff:") && trimmed.includes(".")
    ? trimmed.slice(7)
    : trimmed;
}

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let out = 0;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const n = Number(p);
    if (n > 255) return null;
    out = out * 256 + n;
  }
  return out;
}

/** Returns true when `ip` equals an entry or falls inside an IPv4 CIDR entry. */
export function isIpWhitelisted(ip: string, whitelist: string[]): boolean {
  const candidate = normalizeIp(ip);
  for (const raw of whitelist) {
    const entry = normalizeIp(raw);
    if (!entry) continue;

    if (!entry.includes("/")) {
      if (entry.toLowerCase() === candidate.toLowerCase()) return true;
      continue;
    }

    const [base, bitsRaw] = entry.split("/");
    const bits = Number(bitsRaw);
    const baseInt = ipv4ToInt(base);
    const ipInt = ipv4ToInt(candidate);
    if (baseInt === null || ipInt === null || !Number.isInteger(bits) || bits < 0 || bits > 32) {
      continue;
    }
    if (bits === 0) return true;
    const block = 2 ** (32 - bits);
    if (Math.floor(baseInt / block) === Math.floor(ipInt / block)) return true;
  }
  return false;
}

export function parseWhitelist(value: string | undefined): string[] {
  return (value || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

/** Whitelist read from RATE_LIMIT_IP_WHITELIST on each call, so tests and config reloads apply immediately. */
export function envIpWhitelist(): string[] {
  return parseWhitelist(process.env.RATE_LIMIT_IP_WHITELIST);
}
