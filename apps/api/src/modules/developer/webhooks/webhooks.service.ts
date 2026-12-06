import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException, OnModuleDestroy, OnModuleInit, UnauthorizedException } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { Prisma } from '@prisma/client';
import * as bcrypt from 'bcryptjs';
import { randomUUID } from 'node:crypto';
import { runWithTenant } from '@org/infra-db';
import { AdminPrismaService } from '../../../admin/admin-prisma.service';
import { AUDIT_RECORDED_EVENT, AuditRecordedEvent } from '../../audit/audit.interceptor';
import { MailService } from '../../mail/mail.service';
import { webhookDisabledMail } from '../../mail/mail.templates';
import { PublicApiService } from '../v1/public-api.service';
import {
  DISABLE_AFTER_FAILED_DELIVERIES,
  MAX_ATTEMPTS,
  MAX_WEBHOOKS_PER_USER,
  RETRY_DELAYS_MS,
  WEBHOOK_EVENT_BY_KEY,
  WEBHOOK_EVENT_KEYS,
  WEBHOOK_EVENTS,
  WebhookEventDef,
} from './webhook-events';
import { decryptSecret, encryptSecret, generateWebhookSecret, postJson, signPayload, webhookUrlProblem } from './webhook-net';
import { CreateWebhookDto, UpdateWebhookDto } from './webhooks.dto';

type Kind = 'order' | 'delivery' | 'invoice';
/** One outbound event derived from an audited mutation. */
interface PlannedEvent {
  type: string;
  kind: Kind;
  id: string;
  deleted?: boolean;
}

type EndpointRow = Prisma.WebhookEndpointGetPayload<{ include: { user: { select: { id: true; email: true; isActive: true; orgId: true } } } }>;

const CREATED_INVOICE_ACTIONS = new Set([
  'invoicing.invoice.created',
  'invoicing.proforma.converted',
  'sales.order.invoiced',
  'trade.delivery_notes.invoiced',
  'api.order.invoiced',
]);

/** Lease taken on a delivery while it is being sent, so the worker and an immediate send never both send it. */
const SEND_LEASE_MS = 2 * 60_000;
const WORKER_INTERVAL_MS = 5_000;
const KEEP_DELIVERIES_DAYS = 30;

/**
 * Outbound webhooks (Espace client > Développeurs).
 *
 * Source of events: every audited mutation (AuditInterceptor emits
 * `audit.recorded`), whether it came from the app, the desktop sync or the
 * /v1 API. A mutation is mapped to order/delivery/invoice events here, the
 * payload is built per endpoint with the endpoint OWNER's current rights (the
 * same serializers and site visibility as GET /v1/...), stored, and sent.
 *
 * Delivery: signed (HMAC-SHA256, timestamped), at-least-once, retried with
 * backoff for ~2 days, SSRF-guarded (see webhook-net.ts). Tables are RLS
 * deny-all, hence the superuser client, always scoped by org/user here.
 */
@Injectable()
export class WebhooksService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(WebhooksService.name);
  private timer?: NodeJS.Timeout;
  private working = false;
  private lastCleanup = 0;

  constructor(
    private readonly db: AdminPrismaService,
    private readonly api: PublicApiService,
    private readonly mail: MailService,
  ) {}

  onModuleInit() {
    this.timer = setInterval(() => void this.processDue(), WORKER_INTERVAL_MS);
    this.timer.unref();
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  // ─────────────────────────── management ───────────────────────────

  async overview(orgId: string, userId: string) {
    const [actions, modules, rows] = await Promise.all([
      this.userActions(userId),
      this.activeModules(orgId),
      this.db.webhookEndpoint.findMany({ where: { orgId, userId }, orderBy: { createdAt: 'asc' } }),
    ]);
    const last = rows.length
      ? await this.db.webhookDelivery.findMany({
          where: { endpointId: { in: rows.map((r) => r.id) }, eventType: { not: 'ping' } },
          distinct: ['endpointId'],
          orderBy: [{ endpointId: 'asc' }, { createdAt: 'desc' }],
          select: { endpointId: true, status: true, createdAt: true, lastStatusCode: true },
        })
      : [];
    const lastBy = new Map(last.map((d) => [d.endpointId, d]));
    return {
      maxEndpoints: MAX_WEBHOOKS_PER_USER,
      events: WEBHOOK_EVENTS.map((e) => ({ key: e.key, group: e.group, label: e.label, allowed: actions.has(e.action) && modules.has(e.module) })),
      endpoints: rows.map((r) => ({ ...this.view(r), lastDelivery: lastBy.get(r.id) ?? null })),
    };
  }

  async create(orgId: string, userId: string, dto: CreateWebhookDto) {
    await this.checkPassword(orgId, userId, dto.password);
    const url = this.checkUrl(dto.url);
    const events = this.normalizeEvents(dto.events);
    const secret = generateWebhookSecret();
    const row = await this.db.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`webhooks:${userId}`}))`;
      const count = await tx.webhookEndpoint.count({ where: { userId } });
      if (count >= MAX_WEBHOOKS_PER_USER) {
        throw new ConflictException({
          statusCode: 409,
          error: 'webhook_limit_reached',
          message: `Vous avez déjà ${MAX_WEBHOOKS_PER_USER} webhooks. Supprimez-en un avant d’en ajouter un autre.`,
        });
      }
      return tx.webhookEndpoint.create({
        data: { orgId, userId, url, description: dto.description || null, events, secretEnc: encryptSecret(secret), secretLastFour: secret.slice(-4) },
      });
    });
    this.logger.log(`Webhook ${row.id} created by user ${userId} (org ${orgId}) events=${events.join(',')}`);
    return { endpoint: this.view(row), secret };
  }

  async update(orgId: string, userId: string, id: string, dto: UpdateWebhookDto) {
    await this.own(orgId, userId, id);
    const row = await this.db.webhookEndpoint.update({
      where: { id },
      data: {
        ...(dto.url !== undefined ? { url: this.checkUrl(dto.url) } : {}),
        ...(dto.description !== undefined ? { description: dto.description || null } : {}),
        ...(dto.events !== undefined ? { events: this.normalizeEvents(dto.events) } : {}),
        ...(dto.enabled === true ? { enabled: true, disabledReason: null, consecutiveFailures: 0 } : {}),
        ...(dto.enabled === false ? { enabled: false, disabledReason: null } : {}),
      },
    });
    return this.view(row);
  }

  async remove(orgId: string, userId: string, id: string) {
    await this.own(orgId, userId, id);
    await this.db.webhookEndpoint.delete({ where: { id } });
    return { ok: true };
  }

  async rotateSecret(orgId: string, userId: string, id: string, password: string) {
    await this.checkPassword(orgId, userId, password);
    await this.own(orgId, userId, id);
    const secret = generateWebhookSecret();
    const row = await this.db.webhookEndpoint.update({ where: { id }, data: { secretEnc: encryptSecret(secret), secretLastFour: secret.slice(-4) } });
    return { endpoint: this.view(row), secret };
  }

  /** Sends a `ping` event now and reports how the endpoint answered (not retried). */
  async test(orgId: string, userId: string, id: string) {
    const ep = await this.own(orgId, userId, id);
    const eventId = `evt_${randomUUID()}`;
    const delivery = await this.db.webhookDelivery.create({
      data: {
        endpointId: ep.id,
        eventId,
        eventType: 'ping',
        payload: this.envelope(eventId, 'ping', orgId, { message: 'Test Stockily : votre webhook est joignable.', endpointId: ep.id }),
      },
    });
    await this.attempt(delivery.id, { force: true });
    return this.deliveryView(await this.db.webhookDelivery.findUniqueOrThrow({ where: { id: delivery.id } }));
  }

  async deliveries(orgId: string, userId: string, id: string) {
    await this.own(orgId, userId, id);
    const rows = await this.db.webhookDelivery.findMany({ where: { endpointId: id }, orderBy: { createdAt: 'desc' }, take: 50 });
    return rows.map((r) => this.deliveryView(r, true));
  }

  /** Sends a delivery again now (any status), e.g. once the receiving server is fixed. */
  async retry(orgId: string, userId: string, deliveryId: string) {
    const d = await this.db.webhookDelivery.findFirst({ where: { id: deliveryId, endpoint: { orgId, userId } } });
    if (!d) throw new NotFoundException('Envoi introuvable.');
    await this.db.webhookDelivery.update({ where: { id: d.id }, data: { status: 'pending', attempts: 0, nextAttemptAt: new Date() } });
    await this.attempt(d.id, { force: true });
    return this.deliveryView(await this.db.webhookDelivery.findUniqueOrThrow({ where: { id: d.id } }), true);
  }

  // ─────────────────────────── events ───────────────────────────

  @OnEvent(AUDIT_RECORDED_EVENT)
  onAuditRecorded(e: AuditRecordedEvent) {
    // Never blocks or fails the request that produced the event.
    void this.dispatch(e).catch((err) => this.logger.error(`Webhook dispatch failed for ${e.action}: ${err?.stack ?? err}`));
  }

  /** Maps an audited mutation to webhook events and queues one delivery per subscribed endpoint. Returns the delivery ids. */
  async dispatch(e: AuditRecordedEvent): Promise<string[]> {
    const endpoints = await this.db.webhookEndpoint.findMany({
      where: { orgId: e.orgId, enabled: true },
      include: { user: { select: { id: true, email: true, isActive: true, orgId: true } } },
    });
    if (!endpoints.length) return [];
    const planned = await this.plan(e);
    if (!planned.length) return [];

    const ids: string[] = [];
    const modules = await this.activeModules(e.orgId);
    const actionsCache = new Map<string, Set<string>>();
    for (const ev of planned) {
      const def = WEBHOOK_EVENT_BY_KEY.get(ev.type);
      if (!def) continue;
      const eventId = `evt_${randomUUID()}`;
      for (const ep of endpoints) {
        if (!ep.events.includes(ev.type)) continue;
        const data = await this.buildData(ep, def, ev, modules, actionsCache);
        if (!data) continue;
        const d = await this.db.webhookDelivery.create({
          data: { endpointId: ep.id, eventId, eventType: ev.type, payload: this.envelope(eventId, ev.type, e.orgId, data) },
        });
        ids.push(d.id);
      }
    }
    // First attempt right away; failures are picked up by the worker.
    for (const id of ids) void this.attempt(id).catch((err) => this.logger.warn(`Webhook delivery ${id}: ${err}`));
    return ids;
  }

  private async plan(e: AuditRecordedEvent): Promise<PlannedEvent[]> {
    const { orgId, action, entityId, paramsId } = e;
    const out: PlannedEvent[] = [];
    const order = (type: string, id: string | null | undefined, deleted = false) => {
      if (id && !out.some((p) => p.type === type && p.id === id)) out.push({ type, kind: 'order', id, deleted });
    };

    switch (action) {
      case 'sales.order.created':
      case 'api.order.created':
        order('order.created', entityId);
        return out;
      case 'sales.order.status_updated':
      case 'sales.orderline.deleted':
      case 'api.order.confirmed':
      case 'api.order.cancelled':
        order('order.updated', paramsId);
        return out;
      case 'sales.order.deleted':
      case 'api.order.deleted':
        order('order.deleted', paramsId, true);
        return out;
      case 'trade.delivery_note.created':
      case 'api.order.delivered':
      case 'trade.document.cancelled':
      case 'api.delivery.cancelled': {
        const created = action === 'trade.delivery_note.created' || action === 'api.order.delivered';
        const docId = created ? entityId : paramsId;
        if (!docId) return out;
        const doc = await this.db.tradeDocument.findFirst({ where: { id: docId, orgId, type: 'delivery_note' }, select: { id: true, salesOrderId: true } });
        if (!doc) return out;
        out.push({ type: created ? 'delivery.created' : 'delivery.cancelled', kind: 'delivery', id: doc.id });
        order('order.updated', doc.salesOrderId);
        return out;
      }
    }

    const invoiceId = CREATED_INVOICE_ACTIONS.has(action) ? entityId : action.startsWith('invoicing.invoice.') || action.startsWith('invoicing.payment.') ? paramsId : undefined;
    if (!invoiceId) return out;
    const inv = await this.db.invoice.findFirst({
      where: { id: invoiceId, orgId, type: 'CUSTOMER', deletedAt: null },
      select: { id: true, status: true, salesOrderId: true },
    });
    if (!inv) return out;
    if (CREATED_INVOICE_ACTIONS.has(action)) {
      out.push({ type: 'invoice.created', kind: 'invoice', id: inv.id });
      if (inv.status !== 'draft') out.push({ type: 'invoice.finalized', kind: 'invoice', id: inv.id });
    } else if (action === 'invoicing.invoice.finalized') {
      out.push({ type: 'invoice.finalized', kind: 'invoice', id: inv.id });
    } else if (['invoicing.invoice.voided', 'invoicing.payment.created', 'invoicing.payment.reset'].includes(action)) {
      out.push({ type: 'invoice.updated', kind: 'invoice', id: inv.id });
    } else {
      return out;
    }
    // The order(s) it bills changed too (invoiced quantities, status).
    const docs = await this.db.tradeDocument.findMany({ where: { orgId, invoiceId: inv.id, salesOrderId: { not: null } }, select: { salesOrderId: true } });
    for (const id of new Set([inv.salesOrderId, ...docs.map((d) => d.salesOrderId)])) order('order.updated', id);
    return out;
  }

  /** The event's `data`, as the endpoint's owner is allowed to see it right now; null = not delivered to this endpoint. */
  private async buildData(ep: EndpointRow, def: WebhookEventDef, ev: PlannedEvent, modules: Set<string>, cache: Map<string, Set<string>>): Promise<unknown | null> {
    if (!ep.user.isActive || ep.user.orgId !== ep.orgId) return null;
    if (!modules.has(def.module)) return null;
    let actions = cache.get(ep.userId);
    if (!actions) cache.set(ep.userId, (actions = await this.userActions(ep.userId)));
    if (!actions.has(def.action)) return null;

    const caller = { orgId: ep.orgId, userId: ep.userId };
    try {
      return await runWithTenant(ep.orgId, async () => {
        if (ev.kind === 'order' && ev.deleted) {
          const o = await this.db.salesOrder.findFirst({ where: { id: ev.id, orgId: ep.orgId }, select: { id: true, number: true, kind: true, siteId: true } });
          if (!o) return null;
          await this.api.assertSiteVisible(caller, o.siteId, 'Commande', o.id);
          return { id: o.id, number: o.number, kind: o.kind, deleted: true };
        }
        if (ev.kind === 'order') return this.api.getOrder(caller, ev.id);
        if (ev.kind === 'delivery') return this.api.getDelivery(caller, ev.id);
        return this.api.getInvoice(caller, ev.id);
      });
    } catch (err) {
      if (err instanceof NotFoundException) return null; // not visible to this owner
      throw err;
    }
  }

  private envelope(eventId: string, type: string, orgId: string, data: unknown): Prisma.InputJsonValue {
    return JSON.parse(JSON.stringify({ id: eventId, type, createdAt: new Date().toISOString(), organizationId: orgId, data }));
  }

  // ─────────────────────────── sending ───────────────────────────

  /** Worker tick: sends every delivery that is due. */
  async processDue() {
    if (this.working) return;
    this.working = true;
    try {
      for (;;) {
        const due = await this.db.webhookDelivery.findMany({
          where: { status: 'pending', nextAttemptAt: { lte: new Date() } },
          orderBy: { nextAttemptAt: 'asc' },
          select: { id: true },
          take: 20,
        });
        if (!due.length) break;
        await Promise.all(due.map((d) => this.attempt(d.id).catch((err) => this.logger.warn(`Webhook delivery ${d.id}: ${err}`))));
        if (due.length < 20) break;
      }
      if (Date.now() - this.lastCleanup > 3_600_000) {
        this.lastCleanup = Date.now();
        await this.db.webhookDelivery.deleteMany({ where: { createdAt: { lt: new Date(Date.now() - KEEP_DELIVERIES_DAYS * 86_400_000) }, status: { not: 'pending' } } });
      }
    } catch (err) {
      this.logger.error(`Webhook worker: ${err}`);
    } finally {
      this.working = false;
    }
  }

  /** One attempt for one delivery. `force` sends even if not due yet (test / manual retry). */
  async attempt(deliveryId: string, opts: { force?: boolean } = {}) {
    const now = new Date();
    // Claim: only one sender at a time, and only if still pending (and due).
    const claimed = await this.db.webhookDelivery.updateMany({
      where: { id: deliveryId, status: 'pending', ...(opts.force ? {} : { nextAttemptAt: { lte: now } }) },
      data: { nextAttemptAt: new Date(now.getTime() + SEND_LEASE_MS) },
    });
    if (!claimed.count) return;
    const d = await this.db.webhookDelivery.findUniqueOrThrow({ where: { id: deliveryId }, include: { endpoint: { include: { user: { select: { email: true } } } } } });
    const ep = d.endpoint;
    if (!ep.enabled && d.eventType !== 'ping') {
      await this.db.webhookDelivery.update({ where: { id: d.id }, data: { status: 'cancelled', lastError: 'Webhook désactivé.' } });
      return;
    }

    const body = JSON.stringify(d.payload);
    const result = await postJson(ep.url, body, {
      'User-Agent': 'Stockily-Webhooks/1.0',
      'Stockily-Event': d.eventType,
      'Stockily-Delivery': d.id,
      'Stockily-Signature': signPayload(decryptSecret(ep.secretEnc), body),
    });
    const attempts = d.attempts + 1;
    const base = { attempts, lastAttemptAt: new Date(), lastStatusCode: result.status, lastError: result.error };

    if (result.ok) {
      await this.db.webhookDelivery.update({ where: { id: d.id }, data: { ...base, status: 'success', deliveredAt: new Date() } });
      if (ep.consecutiveFailures > 0 && d.eventType !== 'ping') await this.db.webhookEndpoint.update({ where: { id: ep.id }, data: { consecutiveFailures: 0 } });
      return;
    }
    // A test ping is reported, not retried.
    if (d.eventType === 'ping' || attempts >= MAX_ATTEMPTS) {
      await this.db.webhookDelivery.update({ where: { id: d.id }, data: { ...base, status: 'failed' } });
      if (d.eventType !== 'ping') await this.recordFinalFailure(ep.id, ep.url, ep.user.email);
      return;
    }
    await this.db.webhookDelivery.update({ where: { id: d.id }, data: { ...base, nextAttemptAt: new Date(Date.now() + RETRY_DELAYS_MS[attempts - 1]) } });
  }

  private async recordFinalFailure(endpointId: string, url: string, email: string | null) {
    const ep = await this.db.webhookEndpoint.update({ where: { id: endpointId }, data: { consecutiveFailures: { increment: 1 } } });
    if (ep.enabled && ep.consecutiveFailures >= DISABLE_AFTER_FAILED_DELIVERIES) {
      await this.db.webhookEndpoint.update({
        where: { id: endpointId },
        data: { enabled: false, disabledReason: `Désactivé automatiquement après ${ep.consecutiveFailures} envois échoués de suite.` },
      });
      // Pending deliveries won't be sent anymore.
      await this.db.webhookDelivery.updateMany({ where: { endpointId, status: 'pending' }, data: { status: 'cancelled', lastError: 'Webhook désactivé.' } });
      this.logger.warn(`Webhook ${endpointId} disabled after ${ep.consecutiveFailures} failed deliveries`);
      if (email) void this.mail.send(email, webhookDisabledMail({ url, failures: ep.consecutiveFailures }));
    }
  }

  // ─────────────────────────── helpers ───────────────────────────

  private async own(orgId: string, userId: string, id: string) {
    const ep = await this.db.webhookEndpoint.findFirst({ where: { id, orgId, userId } });
    if (!ep) throw new NotFoundException('Webhook introuvable.');
    return ep;
  }

  private async checkPassword(orgId: string, userId: string, password: string) {
    const user = await this.db.user.findFirst({ where: { id: userId, orgId, isActive: true } });
    if (!user) throw new UnauthorizedException();
    if (!(await bcrypt.compare(password, user.passwordHash))) throw new BadRequestException('Mot de passe incorrect.');
  }

  private checkUrl(url: string): string {
    const problem = webhookUrlProblem(url);
    if (problem) throw new BadRequestException(problem);
    return new URL(url).toString();
  }

  private normalizeEvents(events: string[]): string[] {
    const set = new Set(events.map((e) => e.trim()));
    const unknown = [...set].filter((e) => !WEBHOOK_EVENT_KEYS.has(e));
    if (unknown.length) throw new BadRequestException(`Événement inconnu : ${unknown.join(', ').slice(0, 200)}`);
    if (!set.size) throw new BadRequestException('Choisissez au moins un événement.');
    return WEBHOOK_EVENTS.map((e) => e.key).filter((k) => set.has(k));
  }

  private async userActions(userId: string): Promise<Set<string>> {
    const perms = await this.db.rolePermission.findMany({ where: { role: { userRoles: { some: { userId } } } }, select: { action: true } });
    return new Set(perms.map((p) => p.action));
  }

  /** Module keys the org can use right now (active and not expired, or in a running trial). */
  private async activeModules(orgId: string): Promise<Set<string>> {
    const now = new Date();
    const rows = await this.db.organizationModuleEntitlement.findMany({
      where: {
        orgId,
        OR: [
          { status: 'active', OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] },
          { status: 'trial', trialEndsAt: { gt: now } },
        ],
      },
      select: { module: { select: { key: true } } },
    });
    return new Set(rows.map((r) => r.module.key));
  }

  private view(r: { id: string; url: string; description: string | null; events: string[]; secretLastFour: string; enabled: boolean; disabledReason: string | null; consecutiveFailures: number; createdAt: Date }) {
    return {
      id: r.id,
      url: r.url,
      description: r.description,
      events: r.events,
      secretHint: `whsec_…${r.secretLastFour}`,
      enabled: r.enabled,
      disabledReason: r.disabledReason,
      consecutiveFailures: r.consecutiveFailures,
      createdAt: r.createdAt,
    };
  }

  private deliveryView(
    d: {
      id: string;
      eventId: string;
      eventType: string;
      status: string;
      attempts: number;
      nextAttemptAt: Date;
      lastStatusCode: number | null;
      lastError: string | null;
      lastAttemptAt: Date | null;
      deliveredAt: Date | null;
      createdAt: Date;
      payload: Prisma.JsonValue;
    },
    withPayload = false,
  ) {
    return {
      id: d.id,
      eventId: d.eventId,
      eventType: d.eventType,
      status: d.status,
      attempts: d.attempts,
      nextAttemptAt: d.status === 'pending' ? d.nextAttemptAt : null,
      lastStatusCode: d.lastStatusCode,
      lastError: d.lastError,
      lastAttemptAt: d.lastAttemptAt,
      deliveredAt: d.deliveredAt,
      createdAt: d.createdAt,
      ...(withPayload ? { payload: d.payload } : {}),
    };
  }
}
