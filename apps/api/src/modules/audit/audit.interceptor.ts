import { CallHandler, ExecutionContext, Injectable, Logger, NestInterceptor, Optional } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Reflector } from '@nestjs/core';
import { Prisma } from '@prisma/client';
import { Observable, tap } from 'rxjs';
import { runWithTenant } from '@org/infra-db';
import { PrismaService } from '../../prisma/prisma.service';
import { AUDIT_KEY, AuditMeta } from './audit.decorator';

// The shapes of the handler results this interceptor knows how to read an
// org/actor/entity id out of. Loose by design — every future controller
// using @Audit(...) either runs authenticated (req.authUser covers it) or
// returns one of these two conventional shapes.
interface AuditableResult {
  organization?: { id: string };
  user?: { id: string };
  id?: string;
  orgId?: string;
}

export const AUDIT_RECORDED_EVENT = 'audit.recorded';
export interface AuditRecordedEvent {
  orgId: string;
  action: string;
  /** Id read from the handler's result (the created/changed entity). */
  entityId: string;
  /** The route's `:id` parameter, when it has one. */
  paramsId?: string;
}

const SENSITIVE_KEY_PATTERN = /password|token|secret/i;

// Recursively strips anything that looks like a credential before it's
// persisted as the audit log's `diff` — never write a plaintext password
// into a table that (per §11's 10-year Algerian retention requirement)
// is expected to live for a long time.
function sanitize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sanitize);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [
        k,
        SENSITIVE_KEY_PATTERN.test(k) ? '[redacted]' : sanitize(v),
      ]),
    );
  }
  return value;
}

// Generic across all mutating endpoints that opt in via @Audit(...). Wired
// onto POST /auth/signup as the working example this milestone; Stock/
// Quality/Invoicing controllers in later milestones adopt the same
// decorator once they exist — no interceptor changes needed for them.
@Injectable()
export class AuditInterceptor implements NestInterceptor {
  private readonly logger = new Logger(AuditInterceptor.name);

  constructor(
    private readonly reflector: Reflector,
    private readonly prisma: PrismaService,
    @Optional() private readonly events?: EventEmitter2,
  ) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const meta = this.reflector.get<AuditMeta | undefined>(AUDIT_KEY, context.getHandler());
    if (!meta) return next.handle();

    const req = context.switchToHttp().getRequest();

    return next.handle().pipe(
      tap((result: unknown) => {
        // Prefer the authenticated identity when one exists (every
        // mutating endpoint added from Milestone 2 onward runs behind
        // JwtAuthGuard, so req.authUser will be set). Signup is the one
        // endpoint in this milestone that mutates *before* an identity
        // exists, so it falls back to reading the freshly created
        // organization/user out of the handler's own return value.
        const r = result as AuditableResult | undefined;
        const orgId: string | undefined = req.authUser?.orgId ?? r?.organization?.id ?? r?.orgId;
        const actorId: string | undefined = req.authUser?.userId ?? r?.user?.id ?? r?.id;
        const entityId: string | undefined = r?.organization?.id ?? r?.id ?? orgId;

        if (!orgId || !entityId) {
          this.logger.warn(`Skipped audit log for ${meta.action}: could not resolve orgId/entityId from response.`);
          return;
        }

        // Milestone 8 (RLS) — explicit even though `req.authUser?.orgId`
        // usually already matches whatever TenantContextMiddleware set:
        // signup's fallback path (no authUser yet) means there's often no
        // ALS context active at all for this specific call, and
        // `audit_log`'s policy (unlike users/refresh_tokens) has no "unset
        // context" carve-out — it doesn't need one everywhere else, since
        // every other @Audit(...) use runs behind JwtAuthGuard.
        runWithTenant(orgId, () =>
          this.prisma.auditLog.create({
            data: {
              orgId,
              actorId: actorId ?? null,
              entityType: meta.entityType,
              entityId,
              action: meta.action,
              // A developer API call is logged under the key's owner, with the key itself recorded too.
              diff: sanitize(req.apiKey ? { ...(req.body ?? {}), _via: { apiKeyId: req.apiKey.id, apiKeyPrefix: req.apiKey.prefix } } : req.body) as Prisma.InputJsonValue,
            },
          }),
        )
          // Audit-write failure must not take down the primary request —
          // it has already succeeded and responded by the time this runs.
          // Logged loudly so a silent gap in the trail is at least visible
          // in server logs, not silently swallowed.
          .catch((err) => this.logger.error(`Failed to write audit log for ${meta.action}`, err));

        // Every audited mutation is also announced in-process: the developer
        // webhooks turn the relevant ones into outbound events. Never awaited,
        // never able to fail the request.
        try {
          this.events?.emit(AUDIT_RECORDED_EVENT, {
            orgId,
            action: meta.action,
            entityId,
            paramsId: typeof req.params?.id === 'string' ? req.params.id : undefined,
          } satisfies AuditRecordedEvent);
        } catch (err) {
          this.logger.error(`audit.recorded listener failed for ${meta.action}`, err as Error);
        }
      }),
    );
  }
}
