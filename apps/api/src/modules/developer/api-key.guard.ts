import { CanActivate, ExecutionContext, ForbiddenException, Injectable, SetMetadata, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { keyHasScope } from './api-scopes';
import type { ApiKeyRequest } from './api-key.middleware';

export const API_SCOPE_KEY = 'apiScope';

/** The key scope a /v1 route needs (on top of the owner's role permission, checked by PermissionGuard). */
export const ApiScope = (scope: string | null) => SetMetadata(API_SCOPE_KEY, scope);

/**
 * First guard of every /v1 controller: the request must carry a valid API
 * key (resolved by ApiKeyMiddleware) whose scopes include the route's
 * @ApiScope. A route without @ApiScope is refused: forgetting the decorator
 * must fail closed, never open. `@ApiScope(null)` explicitly marks a route
 * that any valid key may call (GET /v1/me).
 */
@Injectable()
export class ApiKeyGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<ApiKeyRequest>();
    const res = context.switchToHttp().getResponse();
    if (!req.apiKey) {
      res.setHeader('WWW-Authenticate', 'Bearer realm="stockily"');
      throw new UnauthorizedException({
        statusCode: 401,
        error: 'missing_api_key',
        message: 'Clé API manquante : envoyez « Authorization: Bearer stk_live_… ».',
      });
    }
    const scope = this.reflector.getAllAndOverride<string | null | undefined>(API_SCOPE_KEY, [context.getHandler(), context.getClass()]);
    if (scope === undefined) throw new ForbiddenException({ statusCode: 403, error: 'insufficient_scope', message: 'Route non disponible.' });
    if (scope !== null && !keyHasScope(req.apiKey.scopes, scope)) {
      throw new ForbiddenException({
        statusCode: 403,
        error: 'insufficient_scope',
        scope,
        message: `Cette clé API n’a pas la permission « ${scope} ».`,
      });
    }
    return true;
  }
}
