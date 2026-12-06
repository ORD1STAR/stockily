import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from 'node:crypto';
import { lookup as dnsLookup, LookupAddress } from 'node:dns';
import * as http from 'node:http';
import * as https from 'node:https';
import { BlockList, isIP } from 'node:net';

// Outbound side of the webhooks: URL validation, SSRF protection, signing,
// and encryption of the per-endpoint signing secret.
//
// SSRF: a webhook URL is chosen by a customer, and the server then makes
// requests to it. Without protection, a customer could point it at
// 127.0.0.1:5432, the docker network, the cloud metadata service
// (169.254.169.254)... So:
//  - https only, no credentials in the URL, limited ports;
//  - every address the host name resolves to must be public — checked inside
//    the socket's own DNS lookup, i.e. on the exact address we then connect
//    to (a DNS-rebinding answer that changes between "check" and "connect"
//    can't slip through);
//  - redirects are never followed, the request times out, and only a few
//    bytes of the response are read.
// WEBHOOK_ALLOW_PRIVATE_TARGETS=1 lifts the address/https rules for local
// development and tests only; it is ignored when NODE_ENV=production.

// Two lists: a single BlockList also matches IPv4 addresses against
// IPv4-mapped IPv6 rules (::ffff:0:0/96), which would block every IPv4.
const BLOCKED4 = new BlockList();
const BLOCKED6 = new BlockList();
for (const [net, bits] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const)
  BLOCKED4.addSubnet(net, bits, 'ipv4');
for (const [net, bits] of [
  ['::', 128],
  ['::1', 128],
  ['::ffff:0:0', 96],
  ['64:ff9b::', 96],
  ['64:ff9b:1::', 48],
  ['100::', 64],
  ['2001::', 32],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['fc00::', 7],
  ['fe80::', 10],
  ['ff00::', 8],
] as const)
  BLOCKED6.addSubnet(net, bits, 'ipv6');

export function allowPrivateTargets(): boolean {
  return process.env.WEBHOOK_ALLOW_PRIVATE_TARGETS === '1' && process.env.NODE_ENV !== 'production';
}

/** True when `ip` is a public unicast address a webhook may be sent to. */
export function isPublicAddress(ip: string): boolean {
  const family = isIP(ip);
  if (!family) return false;
  if (family === 6) {
    const mapped = ip.toLowerCase().match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return isPublicAddress(mapped[1]);
  }
  return family === 4 ? !BLOCKED4.check(ip, 'ipv4') : !BLOCKED6.check(ip, 'ipv6');
}

const ALLOWED_PORTS = (port: number) => port === 443 || port === 8443 || (port >= 1024 && port <= 65535);

/** Static checks on a webhook URL. Returns an error message (French, shown to the user) or null. */
export function webhookUrlProblem(raw: string, allowPrivate = allowPrivateTargets()): string | null {
  if (raw.length > 2048) return 'URL trop longue.';
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return 'URL invalide.';
  }
  if (url.protocol !== 'https:' && !(allowPrivate && url.protocol === 'http:')) return 'L’URL doit commencer par https://';
  if (url.username || url.password) return 'L’URL ne doit pas contenir d’identifiants.';
  if (url.hash) return 'L’URL ne doit pas contenir de #fragment.';
  const port = url.port ? Number(url.port) : url.protocol === 'https:' ? 443 : 80;
  if (!allowPrivate && !ALLOWED_PORTS(port)) return 'Port non autorisé (443, 8443 ou 1024 à 65535).';
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (!allowPrivate) {
    if (isIP(host) && !isPublicAddress(host)) return 'Adresse privée ou réservée refusée.';
    if (/^(localhost|.*\.localhost|.*\.local|.*\.internal|.*\.lan|.*\.home\.arpa)$/i.test(host) || !host.includes('.')) {
      return 'Nom d’hôte interne refusé : utilisez une adresse publique.';
    }
  }
  return null;
}

type LookupCb = (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void;

/** Socket-level DNS lookup that refuses non-public answers (the address checked is the address used). */
function guardedLookup(allowPrivate: boolean) {
  return (hostname: string, options: { all?: boolean }, cb: LookupCb) => {
    dnsLookup(hostname, { all: true, verbatim: true }, (err, addresses) => {
      if (err) return cb(err, '');
      const list = addresses as LookupAddress[];
      if (!list.length) return cb(Object.assign(new Error('Aucune adresse pour cet hôte.'), { code: 'ENOTFOUND' }), '');
      if (!allowPrivate && list.some((a) => !isPublicAddress(a.address))) {
        return cb(Object.assign(new Error('L’hôte pointe vers une adresse privée ou réservée.'), { code: 'EBLOCKED' }), '');
      }
      if (options?.all) cb(null, list);
      else cb(null, list[0].address, list[0].family);
    });
  };
}

export interface SendResult {
  ok: boolean;
  status: number | null;
  error: string | null;
  durationMs: number;
}

export function postJson(rawUrl: string, body: string, headers: Record<string, string>, timeoutMs = 10_000): Promise<SendResult> {
  const allowPrivate = allowPrivateTargets();
  const started = Date.now();
  const problem = webhookUrlProblem(rawUrl, allowPrivate);
  if (problem) return Promise.resolve({ ok: false, status: null, error: problem, durationMs: 0 });
  const url = new URL(rawUrl);
  const client = url.protocol === 'https:' ? https : http;
  return new Promise((resolve) => {
    let settled = false;
    const done = (r: Omit<SendResult, 'durationMs'>) => {
      if (settled) return;
      settled = true;
      resolve({ ...r, durationMs: Date.now() - started });
    };
    const req = client.request(
      url,
      {
        method: 'POST',
        agent: false,
        lookup: guardedLookup(allowPrivate) as unknown as typeof dnsLookup,
        timeout: timeoutMs,
        headers: { ...headers, 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(body)) },
      },
      (res) => {
        const status = res.statusCode ?? 0;
        // Only the status matters; read and drop at most a little of the body.
        let read = 0;
        res.on('data', (chunk: Buffer) => {
          read += chunk.length;
          if (read > 4096) res.destroy();
        });
        res.on('close', () => done({ ok: status >= 200 && status < 300, status, error: status >= 200 && status < 300 ? null : `HTTP ${status}` }));
        res.on('error', () => done({ ok: status >= 200 && status < 300, status, error: null }));
      },
    );
    req.on('timeout', () => {
      req.destroy(new Error('Délai dépassé (10 s).'));
    });
    req.on('error', (err) => done({ ok: false, status: null, error: String(err.message || err).slice(0, 300) }));
    req.end(body);
  });
}

/** `Stockily-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<body>")>` */
export function signPayload(secret: string, body: string, timestamp = Math.floor(Date.now() / 1000)): string {
  const v1 = createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');
  return `t=${timestamp},v1=${v1}`;
}

export function generateWebhookSecret(): string {
  return `whsec_${randomBytes(32).toString('base64url')}`;
}

// Signing secrets must be readable again to sign, so they are encrypted at
// rest (AES-256-GCM) rather than hashed. Key: WEBHOOK_ENCRYPTION_KEY, else
// derived from JWT_SECRET (both server-only).
function encryptionKey(): Buffer {
  const material = process.env.WEBHOOK_ENCRYPTION_KEY || process.env.JWT_SECRET || 'dev-insecure-secret-change-me';
  return createHash('sha256').update(`stockily-webhook-secret:${material}`).digest();
}

export function encryptSecret(plain: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', encryptionKey(), iv);
  const ct = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return ['v1', iv.toString('base64'), cipher.getAuthTag().toString('base64'), ct.toString('base64')].join(':');
}

export function decryptSecret(enc: string): string {
  const [v, iv, tag, ct] = enc.split(':');
  if (v !== 'v1') throw new Error('Unknown secret format');
  const decipher = createDecipheriv('aes-256-gcm', encryptionKey(), Buffer.from(iv, 'base64'));
  decipher.setAuthTag(Buffer.from(tag, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(ct, 'base64')), decipher.final()]).toString('utf8');
}
