import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { BlockList, isIP } from 'node:net';

// Developer API key format: `stk_live_` + 40 random base62 characters
// (≈ 238 bits of entropy, from the OS CSPRNG) + a 6-character checksum.
//
// - The checksum lets us (and secret scanners) reject a mistyped or made-up
//   key without a database lookup, and keeps random brute-force attempts off
//   the database entirely.
// - Only SHA-256(key) is stored. A plain fast hash is the right tool here
//   (same as GitHub/Stripe tokens): the secret is long and uniformly random,
//   so there is nothing to brute-force offline, unlike a human password that
//   needs bcrypt. The lookup is an exact match on a unique index of that hash.

export const KEY_PREFIX = 'stk_live_';
const BODY_LENGTH = 40;
const CHECKSUM_LENGTH = 6;
const ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const KEY_PATTERN = new RegExp(`^${KEY_PREFIX}[0-9A-Za-z]{${BODY_LENGTH + CHECKSUM_LENGTH}}$`);

/** Unbiased base62 string from the CSPRNG (rejection sampling: 248 = 4 × 62). */
function randomBase62(length: number): string {
  let out = '';
  while (out.length < length) {
    for (const byte of randomBytes(length * 2)) {
      if (byte < 248) out += ALPHABET[byte % 62];
      if (out.length === length) break;
    }
  }
  return out;
}

function checksum(body: string): string {
  const digest = createHash('sha256').update(body).digest();
  let out = '';
  for (let i = 0; i < CHECKSUM_LENGTH; i++) out += ALPHABET[digest[i] % 62];
  return out;
}

export function generateApiKey(): { secret: string; hash: string; prefix: string; lastFour: string } {
  const body = KEY_PREFIX + randomBase62(BODY_LENGTH);
  const secret = body + checksum(body);
  return { secret, hash: hashApiKey(secret), prefix: secret.slice(0, KEY_PREFIX.length + 6), lastFour: secret.slice(-4) };
}

export function hashApiKey(secret: string): string {
  return createHash('sha256').update(secret).digest('hex');
}

/** Shape + checksum check, constant-time on the checksum. Never touches the database. */
export function isWellFormedApiKey(candidate: string): boolean {
  if (!KEY_PATTERN.test(candidate)) return false;
  const body = candidate.slice(0, -CHECKSUM_LENGTH);
  const given = Buffer.from(candidate.slice(-CHECKSUM_LENGTH));
  const expected = Buffer.from(checksum(body));
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/** `::ffff:1.2.3.4` (IPv4 seen through an IPv6 socket) → `1.2.3.4`. */
export function normalizeIp(ip: string | undefined | null): string {
  if (!ip) return '';
  const v = ip.trim();
  return v.toLowerCase().startsWith('::ffff:') && isIP(v.slice(7)) === 4 ? v.slice(7) : v;
}

/**
 * Validates and normalizes an IP allowlist entry: a single address or a CIDR
 * range, IPv4 or IPv6. Returns null when invalid.
 */
export function normalizeIpRule(rule: string): string | null {
  const v = rule.trim();
  const [addr, bits, extra] = v.split('/');
  if (extra !== undefined) return null;
  const family = isIP(addr);
  if (!family) return null;
  if (bits === undefined) return addr.toLowerCase();
  if (!/^\d{1,3}$/.test(bits)) return null;
  const n = Number(bits);
  if (n < 0 || n > (family === 4 ? 32 : 128)) return null;
  // A /0 range would allow every address — refuse it rather than pretend to restrict.
  if (n === 0) return null;
  return `${addr.toLowerCase()}/${n}`;
}

export function ipAllowed(ip: string, rules: readonly string[]): boolean {
  if (rules.length === 0) return true;
  const addr = normalizeIp(ip);
  const family = isIP(addr);
  if (!family) return false;
  const list = new BlockList();
  for (const rule of rules) {
    const [a, bits] = rule.split('/');
    const f = isIP(a);
    if (!f) continue;
    const type = f === 4 ? 'ipv4' : 'ipv6';
    if (bits === undefined) list.addAddress(a, type);
    else list.addSubnet(a, Number(bits), type);
  }
  return list.check(addr, family === 4 ? 'ipv4' : 'ipv6');
}
