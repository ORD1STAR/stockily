import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import * as bcrypt from 'bcryptjs';
import { AdminPrismaService } from '../../admin/admin-prisma.service';
import { MailService } from '../mail/mail.service';
import { apiKeyCreatedMail } from '../mail/mail.templates';
import { ALL_SCOPES, API_RATE_LIMIT, API_SCOPES, MAX_KEYS_PER_USER, SCOPE_KEYS } from './api-scopes';
import { generateApiKey, hashApiKey, ipAllowed, isWellFormedApiKey, normalizeIp, normalizeIpRule } from './api-key.util';
import { CreateApiKeyDto, UpdateApiKeyDto } from './developer.dto';

/** What a valid key resolves to, attached to the request as `req.apiKey`. */
export interface AuthenticatedApiKey {
  id: string;
  orgId: string;
  userId: string;
  name: string;
  prefix: string;
  scopes: string[];
  expiresAt: Date | null;
}

type ApiKeyRow = Prisma.ApiKeyGetPayload<{ include: { user: { select: { id: true; displayName: true; email: true; username: true } } } }>;

/** Error codes the auth middleware turns into 401/403 responses. */
export class ApiKeyAuthError extends Error {
  constructor(
    readonly code: 'invalid_api_key' | 'api_key_revoked' | 'api_key_expired' | 'ip_not_allowed',
    message: string,
  ) {
    super(message);
  }
}

// Developer API keys. Runs on the superuser client because api_keys is an
// RLS deny-all table (the key must be resolved before its tenant is known);
// every management query below is therefore explicitly scoped to the JWT's
// orgId/userId — never trust an id from the request on its own.
@Injectable()
export class ApiKeysService {
  private readonly logger = new Logger(ApiKeysService.name);
  /** lastUsedAt is written at most once a minute per key (no write per request). */
  private readonly lastTouch = new Map<string, number>();

  constructor(
    private readonly db: AdminPrismaService,
    private readonly mail: MailService,
  ) {}

  // ─────────────────────────── management (Espace client) ───────────────────────────

  async overview(orgId: string, userId: string) {
    const [actions, canManage, keys] = await Promise.all([this.userActions(userId), this.canManage(userId), this.ownKeys(orgId, userId)]);
    return {
      maxKeys: MAX_KEYS_PER_USER,
      activeKeys: keys.filter((k) => k.status === 'active').length,
      canManageOrgKeys: canManage,
      rateLimit: { requests: API_RATE_LIMIT.limit, perSeconds: API_RATE_LIMIT.windowMs / 1000 },
      scopes: API_SCOPES.map((s) => ({
        key: s.key,
        label: s.label,
        group: s.group,
        // The key could use this scope today: the owner's roles grant every action it maps to.
        allowedByRole: s.requires.every((r) => actions.has(r.action)),
      })),
      keys,
    };
  }

  async orgKeys(orgId: string, userId: string) {
    if (!(await this.canManage(userId))) throw new ForbiddenException('Seul un administrateur du compte peut voir les clés de tous les utilisateurs.');
    const rows = await this.db.apiKey.findMany({
      where: { orgId, OR: [{ revokedAt: null }, { revokedAt: { gt: new Date(Date.now() - 30 * 86_400_000) } }] },
      include: { user: { select: { id: true, displayName: true, email: true, username: true } } },
      orderBy: { createdAt: 'desc' },
      take: 200,
    });
    return rows.map((r) => this.view(r, true));
  }

  async create(orgId: string, userId: string, dto: CreateApiKeyDto, ip: string | null) {
    const user = await this.db.user.findFirst({ where: { id: userId, orgId, isActive: true } });
    if (!user) throw new UnauthorizedException();
    // Step-up: a long-lived credential is only issued to someone who knows the
    // password right now, not to whoever holds a (possibly stolen) session.
    if (!(await bcrypt.compare(dto.password, user.passwordHash))) throw new BadRequestException('Mot de passe incorrect.');

    const scopes = this.normalizeScopes(dto.scopes);
    const allowedIps = this.normalizeIps(dto.allowedIps ?? []);
    const expiresAt = dto.expiresInDays ? new Date(Date.now() + dto.expiresInDays * 86_400_000) : null;
    const generated = generateApiKey();

    const row = await this.db.$transaction(async (tx) => {
      // Serializes concurrent creations by the same user, so two parallel
      // requests can't both pass the "fewer than 5" check.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`api_keys:${userId}`}))`;
      const active = await tx.apiKey.count({ where: { userId, revokedAt: null, OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }] } });
      if (active >= MAX_KEYS_PER_USER) {
        throw new ConflictException({
          statusCode: 409,
          error: 'api_key_limit_reached',
          message: `Vous avez déjà ${MAX_KEYS_PER_USER} clés API actives. Révoquez-en une avant d’en créer une nouvelle.`,
        });
      }
      return tx.apiKey.create({
        data: { orgId, userId, name: dto.name, prefix: generated.prefix, lastFour: generated.lastFour, keyHash: generated.hash, scopes, allowedIps, expiresAt },
        include: { user: { select: { id: true, displayName: true, email: true, username: true } } },
      });
    });

    this.logger.log(`API key ${row.prefix}… created for user ${userId} (org ${orgId}) scopes=${scopes.join(',')}`);
    const view = this.view(row);
    void this.mail.send(user.email, apiKeyCreatedMail({ keyName: row.name, display: view.display, scopes, expiresAt, ip }));
    // The only time the secret ever leaves the server.
    return { key: view, secret: generated.secret };
  }

  async update(orgId: string, userId: string, id: string, dto: UpdateApiKeyDto) {
    const key = await this.db.apiKey.findFirst({ where: { id, orgId, userId, revokedAt: null } });
    if (!key) throw new NotFoundException('Clé API introuvable.');
    const row = await this.db.apiKey.update({
      where: { id },
      data: {
        ...(dto.name !== undefined ? { name: dto.name } : {}),
        ...(dto.allowedIps !== undefined ? { allowedIps: this.normalizeIps(dto.allowedIps) } : {}),
      },
      include: { user: { select: { id: true, displayName: true, email: true, username: true } } },
    });
    return this.view(row);
  }

  /** The owner revokes their key; an org administrator may revoke any key of the org. Effective on the next request. */
  async revoke(orgId: string, userId: string, id: string) {
    const key = await this.db.apiKey.findFirst({ where: { id, orgId } });
    if (!key) throw new NotFoundException('Clé API introuvable.');
    if (key.userId !== userId && !(await this.canManage(userId))) throw new NotFoundException('Clé API introuvable.');
    if (!key.revokedAt) {
      await this.db.apiKey.update({ where: { id }, data: { revokedAt: new Date(), revokedById: userId } });
      this.logger.log(`API key ${key.prefix}… revoked by user ${userId} (org ${orgId})`);
    }
    return { ok: true };
  }

  // ─────────────────────────── authentication (/api/v1) ───────────────────────────

  async authenticate(secret: string, ip: string): Promise<AuthenticatedApiKey> {
    if (!isWellFormedApiKey(secret)) throw new ApiKeyAuthError('invalid_api_key', 'Clé API invalide.');
    const key = await this.db.apiKey.findUnique({
      where: { keyHash: hashApiKey(secret) },
      include: { user: { select: { isActive: true, orgId: true } } },
    });
    // Same answer for "unknown" and "owner disabled": nothing to learn by probing.
    if (!key || !key.user.isActive || key.user.orgId !== key.orgId) throw new ApiKeyAuthError('invalid_api_key', 'Clé API invalide.');
    if (key.revokedAt) throw new ApiKeyAuthError('api_key_revoked', 'Cette clé API a été révoquée.');
    if (key.expiresAt && key.expiresAt.getTime() <= Date.now()) throw new ApiKeyAuthError('api_key_expired', 'Cette clé API a expiré.');
    if (!ipAllowed(ip, key.allowedIps)) throw new ApiKeyAuthError('ip_not_allowed', 'Cette adresse IP n’est pas autorisée pour cette clé API.');
    this.touch(key.id, ip);
    return { id: key.id, orgId: key.orgId, userId: key.userId, name: key.name, prefix: key.prefix, scopes: key.scopes, expiresAt: key.expiresAt };
  }

  private touch(id: string, ip: string) {
    const now = Date.now();
    if (now - (this.lastTouch.get(id) ?? 0) < 60_000) return;
    this.lastTouch.set(id, now);
    if (this.lastTouch.size > 10_000) this.lastTouch.clear();
    this.db.apiKey
      .update({ where: { id }, data: { lastUsedAt: new Date(), lastUsedIp: normalizeIp(ip) || null } })
      .catch((err) => this.logger.warn(`Could not record API key usage: ${err}`));
  }

  // ─────────────────────────── helpers ───────────────────────────

  private async ownKeys(orgId: string, userId: string) {
    const rows = await this.db.apiKey.findMany({
      where: { orgId, userId, OR: [{ revokedAt: null }, { revokedAt: { gt: new Date(Date.now() - 30 * 86_400_000) } }] },
      include: { user: { select: { id: true, displayName: true, email: true, username: true } } },
      orderBy: { createdAt: 'desc' },
      take: 50,
    });
    return rows.map((r) => this.view(r));
  }

  private view(r: ApiKeyRow, withOwner = false) {
    const status = r.revokedAt ? 'revoked' : r.expiresAt && r.expiresAt.getTime() <= Date.now() ? 'expired' : 'active';
    return {
      id: r.id,
      name: r.name,
      display: `${r.prefix}…${r.lastFour}`,
      scopes: r.scopes,
      allowedIps: r.allowedIps,
      expiresAt: r.expiresAt,
      lastUsedAt: r.lastUsedAt,
      lastUsedIp: r.lastUsedIp,
      createdAt: r.createdAt,
      revokedAt: r.revokedAt,
      status,
      ...(withOwner ? { owner: { id: r.user.id, name: r.user.displayName ?? r.user.email ?? (r.user.username ? `@${r.user.username}` : '') } } : {}),
    };
  }

  private normalizeScopes(scopes: string[]): string[] {
    const set = new Set(scopes.map((s) => s.trim()));
    if (set.has(ALL_SCOPES)) {
      if (set.size > 1) throw new BadRequestException('« Toutes les permissions » ne se combine pas avec d’autres permissions.');
      return [ALL_SCOPES];
    }
    const unknown = [...set].filter((s) => !SCOPE_KEYS.has(s));
    if (unknown.length) throw new BadRequestException(`Permission inconnue : ${unknown.join(', ')}`);
    if (set.size === 0) throw new BadRequestException('Choisissez au moins une permission.');
    return API_SCOPES.map((s) => s.key).filter((k) => set.has(k));
  }

  private normalizeIps(rules: string[]): string[] {
    const out = new Set<string>();
    for (const raw of rules) {
      if (!raw.trim()) continue;
      const rule = normalizeIpRule(raw);
      if (!rule) throw new BadRequestException(`Adresse IP ou plage invalide : ${raw.slice(0, 60)}`);
      out.add(rule);
    }
    return [...out];
  }

  private async userActions(userId: string): Promise<Set<string>> {
    const perms = await this.db.rolePermission.findMany({ where: { role: { userRoles: { some: { userId } } } }, select: { action: true } });
    return new Set(perms.map((p) => p.action));
  }

  private async canManage(userId: string): Promise<boolean> {
    const n = await this.db.rolePermission.count({ where: { action: 'members.user.manage', role: { userRoles: { some: { userId } } } } });
    return n > 0;
  }
}
