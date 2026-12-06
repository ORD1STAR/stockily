import { HttpException, HttpStatus, Injectable, Logger, NestMiddleware } from '@nestjs/common';
import { NextFunction, Request, Response } from 'express';
import { runWithTenant } from '@org/infra-db';
import { API_RATE_LIMIT } from './api-scopes';
import { ApiKeyAuthError, ApiKeysService, AuthenticatedApiKey } from './api-keys.service';
import { normalizeIp } from './api-key.util';
import { FixedWindowLimiter } from './rate-limiter';

export type ApiKeyRequest = Request & { apiKey?: AuthenticatedApiKey; authUser?: { userId: string; orgId: string } };

const perKey = new FixedWindowLimiter(API_RATE_LIMIT.limit, API_RATE_LIMIT.windowMs);
// Failed authentications per client IP: slows down anyone guessing keys
// (on top of the checksum, which already rejects random strings for free).
const failuresPerIp = new FixedWindowLimiter(20, 10 * 60_000);

/** Headers are set on the response right away: the exception filter keeps them. */
function apiError(res: Response, status: number, error: string, message: string, headers: Record<string, string> = {}) {
  for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
  return new HttpException({ statusCode: status, error, message }, status);
}

/**
 * Authenticates /api/v1 requests by developer API key, BEFORE the guards:
 * the tenant (RLS) context must wrap the whole request, and only middleware
 * can do that (same reason as TenantContextMiddleware for JWT sessions).
 *
 * - `Authorization: Bearer stk_live_…` (or `X-Api-Key: stk_live_…`).
 * - Sets `req.apiKey` and `req.authUser = { userId: owner, orgId }`, so the
 *   standard ModuleEntitlementGuard / PermissionGuard / SiteScopeGuard check
 *   the OWNER's current modules and roles on every call.
 * - A JWT session token is NOT accepted here, and an API key is not accepted
 *   anywhere else (JwtAuthGuard only verifies JWTs): the two surfaces stay apart.
 * - No key at all: passes through and ApiKeyGuard answers 401.
 */
@Injectable()
export class ApiKeyMiddleware implements NestMiddleware {
  private readonly logger = new Logger(ApiKeyMiddleware.name);

  constructor(private readonly keys: ApiKeysService) {}

  async use(req: ApiKeyRequest, res: Response, next: NextFunction) {
    // API responses carry business data: never cached by a browser or proxy.
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Pragma', 'no-cache');

    const secret = extractKey(req);
    if (!secret) return next();

    const ip = normalizeIp(req.ip);
    if (failuresPerIp.isBlocked(ip)) {
      throw apiError(res, HttpStatus.TOO_MANY_REQUESTS, 'too_many_failed_attempts', 'Trop de tentatives avec une clé invalide. Réessayez plus tard.', { 'Retry-After': '600' });
    }

    let key: AuthenticatedApiKey;
    try {
      key = await this.keys.authenticate(secret, ip);
    } catch (err) {
      if (!(err instanceof ApiKeyAuthError)) throw err;
      failuresPerIp.hit(ip);
      this.logger.warn(`Rejected API key (${err.code}) from ${ip}`);
      const status = err.code === 'ip_not_allowed' ? HttpStatus.FORBIDDEN : HttpStatus.UNAUTHORIZED;
      throw apiError(res, status, err.code, err.message, status === 401 ? { 'WWW-Authenticate': 'Bearer error="invalid_token"' } : {});
    }

    const rate = perKey.hit(key.id);
    res.setHeader('X-RateLimit-Limit', String(perKey.limit));
    res.setHeader('X-RateLimit-Remaining', String(rate.remaining));
    res.setHeader('X-RateLimit-Reset', String(Math.ceil(rate.resetAt / 1000)));
    if (!rate.allowed) {
      const retry = Math.max(1, Math.ceil((rate.resetAt - Date.now()) / 1000));
      throw apiError(res, HttpStatus.TOO_MANY_REQUESTS, 'rate_limited', `Limite de ${perKey.limit} requêtes par minute atteinte pour cette clé.`, { 'Retry-After': String(retry) });
    }

    req.apiKey = key;
    req.authUser = { userId: key.userId, orgId: key.orgId };
    // Keep next() synchronous inside the callback: the whole downstream chain
    // (guards, handler, every Prisma query) then runs in this tenant context.
    void runWithTenant(key.orgId, () => next());
  }
}

function extractKey(req: Request): string | null {
  const auth = req.headers['authorization'];
  if (typeof auth === 'string' && auth.startsWith('Bearer ')) {
    const token = auth.slice(7).trim();
    // A JWT (session token) on /v1 is simply "no API key".
    return token.startsWith('stk_') ? token : null;
  }
  const header = req.headers['x-api-key'];
  return typeof header === 'string' && header.trim() ? header.trim() : null;
}
