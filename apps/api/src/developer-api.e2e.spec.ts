// End-to-end: developer API keys (Espace client > Développeurs) and the
// public /api/v1 surface, against the real stockily_test DB. Most of these
// tests are about what must be REFUSED: no key, a forged/revoked/expired
// key, a JWT on /v1, a key on the internal API, a missing scope, a scope the
// owner's role doesn't grant, a foreign IP, another organization's data.
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ThrottlerGuard } from '@nestjs/throttler';
import request from 'supertest';
import { PrismaClient } from '@prisma/client';

process.env.CHARGILY_SECRET_KEY = '';
// Never email example.com addresses from tests (key-creation notice).
process.env.MAIL_HOST = '';
process.env.DATABASE_URL = 'postgresql://stockily:stockily@localhost:5432/stockily_test?schema=public';
process.env.APP_DATABASE_URL = 'postgresql://stockily_app:stockily_app@localhost:5432/stockily_test?schema=public';

describe('Developer API (keys + /api/v1) e2e', () => {
  let app: INestApplication;
  const api = () => request(app.getHttpServer());
  const stamp = Date.now();
  const password = 'correct-horse-battery';
  const as = (t: string) => ({ Authorization: `Bearer ${t}` });

  let ownerToken: string;
  let siteId: string;
  let productId: string;
  const sku = `API-${stamp}`;
  let otherToken: string;
  // Superuser client, for checks the API itself must never expose.
  let su: PrismaClient;

  async function signup(name: string, email: string) {
    const r = await api().post('/api/auth/signup').send({ organizationName: name, email, password }).expect(201);
    return r.body.accessToken as string;
  }

  // Key creation is throttled per client IP (5/min): each call comes from its own
  // address through the (trusted) proxy header, as it would in production.
  let ipCounter = 1;
  const nextIp = () => `198.51.${Math.floor(ipCounter / 250)}.${(ipCounter++ % 250) + 1}`;
  async function createKey(token: string, body: Record<string, unknown>, expect = 201) {
    const r = await api().post('/api/developer/keys').set(as(token)).set('X-Forwarded-For', nextIp()).send({ password, name: 'Test', scopes: ['*'], ...body });
    if (r.status !== expect) throw new Error(`expected ${expect}, got ${r.status}: ${JSON.stringify(r.body)}`);
    return r.body as { key: { id: string; display: string; status: string; scopes: string[] }; secret: string };
  }

  beforeAll(async () => {
    const { AppModule } = await import('./app/app.module');
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideGuard(ThrottlerGuard)
      .useValue({ canActivate: () => true })
      .compile();
    app = moduleRef.createNestApplication({ rawBody: true });
    app.setGlobalPrefix('api');
    // Same as main.ts in production: req.ip comes from the proxy's X-Forwarded-For.
    app.getHttpAdapter().getInstance().set('trust proxy', 'loopback, linklocal, uniquelocal');
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();
    su = new PrismaClient({ datasourceUrl: process.env.DATABASE_URL });

    ownerToken = await signup('API Org', `api-${stamp}@example.com`);
    otherToken = await signup('Other Org', `api-other-${stamp}@example.com`);
    // Ventes isn't in the trial: buy it ("offered" without a payment provider).
    await api().post('/api/billing/purchase').set(as(ownerToken)).send({ modules: ['sales'], months: 1 }).expect(201);
    siteId = (await api().get('/api/sites').set(as(ownerToken)).expect(200)).body[0].id;
    productId = (await api().post('/api/stock/products').set(as(ownerToken)).send({ sku, name: 'Huile 5L', sellPrice: 1200, minThreshold: 3 }).expect(201)).body.id;
    await api().post('/api/stock/movements').set(as(ownerToken)).send({ productId, siteId, type: 'IN', quantity: 10, unitCost: 900 }).expect(201);
    await api()
      .post('/api/invoicing/organization-profile')
      .set(as(ownerToken))
      .send({ name: 'API Org', address: '1 rue Didouche, Alger', nif: '000000000000001', nis: '000000000000002', rc: '16/00-0000000 B24', taxArticle: '00000000001' })
      .expect(201);
  });

  afterAll(async () => {
    await su?.$disconnect();
    await app.close();
  });

  // ───────────────────────── key management ─────────────────────────

  describe('key management', () => {
    it('requires a session and the account password', async () => {
      await api().get('/api/developer/keys').expect(401);
      await createKey(ownerToken, { password: 'wrong-password' }, 400);
    });

    it('validates scopes, lifetime and IP rules', async () => {
      await createKey(ownerToken, { scopes: ['orders:fly'] }, 400);
      await createKey(ownerToken, { scopes: ['*', 'orders:read'] }, 400);
      await createKey(ownerToken, { scopes: [] }, 400);
      await createKey(ownerToken, { expiresInDays: 3 }, 400);
      await createKey(ownerToken, { allowedIps: ['999.1.1.1'] }, 400);
      await createKey(ownerToken, { allowedIps: ['0.0.0.0/0'] }, 400);
      await createKey(ownerToken, { extra: 'field' }, 400);
    });

    it('shows the secret once, stores only a hash, and lists keys without it', async () => {
      const { key, secret } = await createKey(ownerToken, { name: 'Boutique en ligne', scopes: ['products:read', 'orders:read'], expiresInDays: 90 });
      expect(secret).toMatch(/^stk_live_[0-9A-Za-z]{46}$/);
      expect(key.display.startsWith(secret.slice(0, 15))).toBe(true);
      expect(key.display.endsWith(secret.slice(-4))).toBe(true);
      const list = await api().get('/api/developer/keys').set(as(ownerToken)).expect(200);
      expect(JSON.stringify(list.body)).not.toContain(secret);
      expect(JSON.stringify(list.body)).not.toContain('keyHash');
      const listed = list.body.keys.find((k: { id: string }) => k.id === key.id);
      expect(listed.scopes).toEqual(['products:read', 'orders:read']);
      expect(list.body.maxKeys).toBe(5);
      expect(list.body.scopes.every((s: { allowedByRole: boolean }) => s.allowedByRole)).toBe(true);
    });

    it('allows at most 5 active keys per user; a revoked key frees a slot', async () => {
      const before = (await api().get('/api/developer/keys').set(as(ownerToken)).expect(200)).body.activeKeys;
      const made: string[] = [];
      for (let i = before; i < 5; i++) made.push((await createKey(ownerToken, { name: `k${i}` })).key.id);
      const r = await api().post('/api/developer/keys').set(as(ownerToken)).set('X-Forwarded-For', nextIp()).send({ password, name: 'sixth', scopes: ['*'] }).expect(409);
      expect(r.body.error).toBe('api_key_limit_reached');
      await api().delete(`/api/developer/keys/${made[0] ?? (await api().get('/api/developer/keys').set(as(ownerToken))).body.keys[0].id}`).set(as(ownerToken)).expect(200);
      await createKey(ownerToken, { name: 'replacement' });
      // Clean up for the following tests.
      const all = (await api().get('/api/developer/keys').set(as(ownerToken)).expect(200)).body.keys;
      for (const k of all.filter((x: { status: string }) => x.status === 'active')) await api().delete(`/api/developer/keys/${k.id}`).set(as(ownerToken)).expect(200);
    });

    it('cannot revoke another organization’s key', async () => {
      const { key } = await createKey(otherToken, {});
      await api().delete(`/api/developer/keys/${key.id}`).set(as(ownerToken)).expect(404);
      await api().patch(`/api/developer/keys/${key.id}`).set(as(ownerToken)).send({ name: 'pwned' }).expect(404);
      await api().delete(`/api/developer/keys/${key.id}`).set(as(otherToken)).expect(200);
    });
  });

  describe('documentation', () => {
    it('serves the docs as JSON and as a PDF, to a session only', async () => {
      await api().get('/api/developer/docs').expect(401);
      await api().get('/api/developer/docs/pdf').expect(401);
      const json = await api().get('/api/developer/docs').set(as(ownerToken)).expect(200);
      expect(json.body.endpoints.flatMap((g: { items: { path: string }[] }) => g.items.map((i) => i.path))).toEqual(expect.arrayContaining(['/products', '/orders/{id}/deliver']));
      expect(json.body.webhooks.events.map((e: { key: string }) => e.key)).toContain('order.created');
      const pdf = await api()
        .get('/api/developer/docs/pdf')
        .set(as(ownerToken))
        .buffer(true)
        .parse((res, cb) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () => cb(null, Buffer.concat(chunks)));
        })
        .expect(200);
      expect(pdf.headers['content-type']).toBe('application/pdf');
      expect(pdf.headers['content-disposition']).toBe('attachment; filename="stockily-api-v1.pdf"');
      expect((pdf.body as Buffer).subarray(0, 5).toString()).toBe('%PDF-');
    });
  });

  // ───────────────────────── authentication ─────────────────────────

  describe('authentication', () => {
    let full: string;
    beforeAll(async () => {
      full = (await createKey(ownerToken, { name: 'full' })).secret;
    });

    it('refuses a missing, malformed, forged or JWT credential on /v1', async () => {
      const none = await api().get('/api/v1/me').expect(401);
      expect(none.body.error).toBe('missing_api_key');
      await api().get('/api/v1/me').set(as('stk_live_nope')).expect(401);
      // Well-formed shape, wrong checksum.
      await api().get('/api/v1/me').set(as(full.slice(0, -1) + (full.endsWith('A') ? 'B' : 'A'))).expect(401);
      // A session JWT is not an API key.
      await api().get('/api/v1/me').set(as(ownerToken)).expect(401);
    });

    it('accepts the key in Authorization or X-Api-Key, never on the internal API', async () => {
      const me = await api().get('/api/v1/me').set(as(full)).expect(200);
      expect(me.body.organization.name).toBe('API Org');
      expect(me.body.key.scopes).toEqual(['*']);
      expect(me.headers['cache-control']).toContain('no-store');
      expect(me.headers['x-ratelimit-limit']).toBe('120');
      await api().get('/api/v1/me').set('X-Api-Key', full).expect(200);
      await api().get('/api/stock/products').set(as(full)).expect(401);
      await api().get('/api/developer/keys').set(as(full)).expect(401);
    });

    it('stops working the moment it is revoked', async () => {
      const { key, secret } = await createKey(ownerToken, { name: 'short-lived' });
      await api().get('/api/v1/me').set(as(secret)).expect(200);
      await api().delete(`/api/developer/keys/${key.id}`).set(as(ownerToken)).expect(200);
      const r = await api().get('/api/v1/me').set(as(secret)).expect(401);
      expect(r.body.error).toBe('api_key_revoked');
    });

    it('enforces the IP allowlist', async () => {
      const { key, secret } = await createKey(ownerToken, { name: 'ip', allowedIps: ['10.1.2.3', '192.168.0.0/16'] });
      const r = await api().get('/api/v1/me').set(as(secret)).set('X-Forwarded-For', '203.0.113.9').expect(403);
      expect(r.body.error).toBe('ip_not_allowed');
      await api().get('/api/v1/me').set(as(secret)).set('X-Forwarded-For', '10.1.2.3').expect(200);
      await api().get('/api/v1/me').set(as(secret)).set('X-Forwarded-For', '192.168.44.7').expect(200);
      // A client can't spoof its way in by prepending its own X-Forwarded-For: the right-most hop counts.
      await api().get('/api/v1/me').set(as(secret)).set('X-Forwarded-For', '10.1.2.3, 203.0.113.9').expect(403);
      await api().patch(`/api/developer/keys/${key.id}`).set(as(ownerToken)).send({ allowedIps: ['203.0.113.0/24'] }).expect(200);
      await api().get('/api/v1/me').set(as(secret)).set('X-Forwarded-For', '203.0.113.9').expect(200);
      await api().delete(`/api/developer/keys/${key.id}`).set(as(ownerToken)).expect(200);
    });

    afterAll(async () => {
      const all = (await api().get('/api/developer/keys').set(as(ownerToken))).body.keys;
      for (const k of all.filter((x: { status: string }) => x.status === 'active')) await api().delete(`/api/developer/keys/${k.id}`).set(as(ownerToken));
    });
  });

  // ───────────────────────── authorization ─────────────────────────

  describe('authorization', () => {
    it('a key only reaches its scopes', async () => {
      const { key, secret } = await createKey(ownerToken, { name: 'read-products', scopes: ['products:read'] });
      await api().get('/api/v1/products').set(as(secret)).expect(200);
      const r = await api().get('/api/v1/orders').set(as(secret)).expect(403);
      expect(r.body.error).toBe('insufficient_scope');
      await api().post('/api/v1/orders').set(as(secret)).send({ siteId, customerId: siteId, lines: [{ sku, quantity: 1 }] }).expect(403);
      await api().delete(`/api/developer/keys/${key.id}`).set(as(ownerToken)).expect(200);
    });

    it('a full-access key of a view-only sub-user still cannot write; disabling the user kills the key', async () => {
      const username = `apiview${stamp}`;
      const member = await api()
        .post('/api/members')
        .set(as(ownerToken))
        .send({ username, password: 'viewerpass', access: { modules: [{ key: 'sales', level: 'view' }, { key: 'stock', level: 'view' }], sites: 'all' } })
        .expect(201);
      const login = await api().post('/api/auth/login').send({ identifier: username, password: 'viewerpass' }).expect(200);
      const r = await api().post('/api/developer/keys').set(as(login.body.accessToken)).set('X-Forwarded-For', nextIp()).send({ password: 'viewerpass', name: 'viewer', scopes: ['*'] }).expect(201);
      const scopes = r.body.key ? (await api().get('/api/developer/keys').set(as(login.body.accessToken))).body.scopes : [];
      expect(scopes.find((s: { key: string }) => s.key === 'orders:write').allowedByRole).toBe(false);
      await api().get('/api/v1/orders').set(as(r.body.secret)).expect(200);
      const denied = await api().post('/api/v1/orders').set(as(r.body.secret)).send({ siteId, customerId: siteId, lines: [{ sku, quantity: 1 }] }).expect(403);
      expect(denied.body.error).toBe('permission_denied');
      // The owner disables the sub-user: their key stops working at once.
      await api().patch(`/api/members/${member.body.id}`).set(as(ownerToken)).send({ isActive: false }).expect(200);
      const gone = await api().get('/api/v1/orders').set(as(r.body.secret)).expect(401);
      expect(gone.body.error).toBe('invalid_api_key');
    });

    it('an expired key is refused', async () => {
      const { key, secret } = await createKey(ownerToken, { name: 'expiring', expiresInDays: 7 });
      await api().get('/api/v1/me').set(as(secret)).expect(200);
      await su.apiKey.update({ where: { id: key.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
      const r = await api().get('/api/v1/me').set(as(secret)).expect(401);
      expect(r.body.error).toBe('api_key_expired');
      const listed = (await api().get('/api/developer/keys').set(as(ownerToken))).body.keys.find((k: { id: string }) => k.id === key.id);
      expect(listed.status).toBe('expired');
    });

    it('the database holds only the hash, and the app role cannot read the table at all', async () => {
      const { key, secret } = await createKey(ownerToken, { name: 'hash-check' });
      const row = await su.apiKey.findUniqueOrThrow({ where: { id: key.id } });
      expect(row.keyHash).toMatch(/^[0-9a-f]{64}$/);
      expect(JSON.stringify(row)).not.toContain(secret.slice(15, -4));
      const asApp = new PrismaClient({ datasourceUrl: process.env.APP_DATABASE_URL });
      try {
        // RLS deny-all: zero rows visible, whatever the tenant setting.
        expect(await asApp.apiKey.count()).toBe(0);
      } finally {
        await asApp.$disconnect();
      }
      await api().delete(`/api/developer/keys/${key.id}`).set(as(ownerToken)).expect(200);
    });

    it('module entitlement still applies (Ventes not owned → 402/403)', async () => {
      const { secret } = await createKey(otherToken, { name: 'other' });
      const r = await api().get('/api/v1/orders').set(as(secret));
      expect([402, 403]).toContain(r.status);
    });
  });

  // ───────────────────────── business flow ─────────────────────────

  describe('order → delivery → invoice', () => {
    let key: string;
    let customerId: string;
    let orderId: string;
    let deliveryId: string;

    beforeAll(async () => {
      key = (await createKey(ownerToken, { name: 'flow' })).secret;
    });

    it('lists products with filters, stock per site and pagination', async () => {
      const all = await api().get('/api/v1/products').set(as(key)).expect(200);
      expect(all.body.pagination.total).toBeGreaterThanOrEqual(1);
      const bySku = await api().get(`/api/v1/products?sku=${sku}`).set(as(key)).expect(200);
      expect(bySku.body.data).toHaveLength(1);
      const p = bySku.body.data[0];
      expect(p).toMatchObject({ id: productId, sku, type: 'simple', prices: { retail: 1200 } });
      expect(p.stock).toMatchObject({ onHand: 10, reserved: 0, available: 10, status: 'ok' });
      expect(p.sites[0].siteId).toBe(siteId);
      expect(p).not.toHaveProperty('averageCost');
      const search = await api().get('/api/v1/products?search=huile&limit=1').set(as(key)).expect(200);
      expect(search.body.pagination.limit).toBe(1);
      const out = await api().get(`/api/v1/products?stockStatus=out&sku=${sku}`).set(as(key)).expect(200);
      expect(out.body.data).toHaveLength(0);
      await api().get('/api/v1/products?limit=1000').set(as(key)).expect(400);
      await api().get('/api/v1/products?unknown=1').set(as(key)).expect(400);
      await api().get('/api/v1/products/not-a-uuid').set(as(key)).expect(400);
      const one = await api().get(`/api/v1/products/${productId}`).set(as(key)).expect(200);
      expect(one.body.sku).toBe(sku);
    });

    it('creates a customer', async () => {
      const r = await api().post('/api/v1/customers').set(as(key)).send({ name: 'Supérette Nour', phone: '0555 00 00 00', priceTier: 1 }).expect(201);
      customerId = r.body.id;
      expect(r.body.code).toMatch(/^C\d{4}$/);
      const found = await api().get('/api/v1/customers?search=nour').set(as(key)).expect(200);
      expect(found.body.data.map((c: { id: string }) => c.id)).toContain(customerId);
    });

    it('creates an order by SKU; Idempotency-Key replays instead of duplicating', async () => {
      const body = { siteId, customerId, lines: [{ sku, quantity: 4 }], notes: 'Commande web #1001' };
      const first = await api().post('/api/v1/orders').set(as(key)).set('Idempotency-Key', `order-1001-${stamp}`).send(body).expect(201);
      orderId = first.body.id;
      expect(first.body).toMatchObject({ kind: 'order', status: 'confirmed', customer: { id: customerId } });
      expect(first.body.lines[0]).toMatchObject({ productId, quantity: 4, remaining: 4, unitPrice: 1200 });
      expect(first.body.totals.totalHt).toBe(4800);

      const again = await api().post('/api/v1/orders').set(as(key)).set('Idempotency-Key', `order-1001-${stamp}`).send(body).expect(201);
      expect(again.headers['idempotent-replayed']).toBe('true');
      expect(again.body.id).toBe(orderId);
      const conflict = await api().post('/api/v1/orders').set(as(key)).set('Idempotency-Key', `order-1001-${stamp}`).send({ ...body, notes: 'x' }).expect(422);
      expect(conflict.body.error).toBe('idempotency_key_reused');

      const listed = await api().get(`/api/v1/orders?customerId=${customerId}`).set(as(key)).expect(200);
      expect(listed.body.data).toHaveLength(1);
      // Audited once (the replay didn't log a second creation), with the key recorded.
      await new Promise((r) => setTimeout(r, 200));
      const audit = await su.auditLog.findMany({ where: { entityId: orderId, action: 'api.order.created' } });
      expect(audit).toHaveLength(1);
      expect((audit[0].diff as { _via?: { apiKeyId?: string } })._via?.apiKeyId).toBeTruthy();
      // Stock is reserved for the order.
      const p = await api().get(`/api/v1/products/${productId}`).set(as(key)).expect(200);
      expect(p.body.stock).toMatchObject({ onHand: 10, reserved: 4, available: 6 });
    });

    it('refuses bad lines: unknown SKU, foreign customer, shortage without allowBackorder', async () => {
      await api().post('/api/v1/orders').set(as(key)).send({ siteId, customerId, lines: [{ sku: 'NOPE', quantity: 1 }] }).expect(404);
      await api().post('/api/v1/orders').set(as(key)).send({ siteId, customerId, lines: [{ productId, sku, quantity: 1 }] }).expect(400);
      await api().post('/api/v1/orders').set(as(key)).send({ siteId, customerId, lines: [{ sku, quantity: -1 }] }).expect(400);
      const short = await api().post('/api/v1/orders').set(as(key)).send({ siteId, customerId, lines: [{ sku, quantity: 500 }] });
      expect(short.status).toBeGreaterThanOrEqual(400);
      expect(short.status).toBeLessThan(500);
    });

    it('downloads the order PDF', async () => {
      const r = await api().get(`/api/v1/orders/${orderId}/pdf`).set(as(key)).expect(200);
      expect(r.headers['content-type']).toBe('application/pdf');
      expect(r.headers['content-disposition']).toMatch(/^attachment; filename="CMD-/);
    });

    it('delivers part, then the rest; tracks quantities and status', async () => {
      const order = (await api().get(`/api/v1/orders/${orderId}`).set(as(key)).expect(200)).body;
      const lineId = order.lines[0].id;
      const part = await api().post(`/api/v1/orders/${orderId}/deliver`).set(as(key)).send({ lines: [{ lineId, quantity: 1 }] }).expect(201);
      expect(part.body.number).toMatch(/^BL-/);
      deliveryId = part.body.id;
      let o = (await api().get(`/api/v1/orders/${orderId}`).set(as(key)).expect(200)).body;
      expect(o.status).toBe('partially_delivered');
      expect(o.lines[0]).toMatchObject({ delivered: 1, remaining: 3 });
      await api().post(`/api/v1/orders/${orderId}/deliver`).set(as(key)).send({ lines: [{ lineId, quantity: 9 }] }).expect(400);
      await api().post(`/api/v1/orders/${orderId}/deliver`).set(as(key)).send({}).expect(201);
      o = (await api().get(`/api/v1/orders/${orderId}`).set(as(key)).expect(200)).body;
      expect(o.status).toBe('delivered');
      expect(o.deliveries).toHaveLength(2);
      const nothing = await api().post(`/api/v1/orders/${orderId}/deliver`).set(as(key)).send({}).expect(409);
      expect(nothing.body.error).toBe('nothing_to_deliver');
      const p = await api().get(`/api/v1/products/${productId}`).set(as(key)).expect(200);
      expect(p.body.stock).toMatchObject({ onHand: 6, reserved: 0 });
      const pdf = await api().get(`/api/v1/deliveries/${deliveryId}/pdf`).set(as(key)).expect(200);
      expect(pdf.headers['content-type']).toBe('application/pdf');
      const list = await api().get(`/api/v1/orders/${orderId}/deliveries`).set(as(key)).expect(200);
      expect(list.body.data).toHaveLength(2);
    });

    it('invoices the deliveries (finalized) and serves the invoice PDF', async () => {
      const inv = await api().post(`/api/v1/orders/${orderId}/invoice`).set(as(key)).send({}).expect(201);
      expect(inv.body.number).toBeTruthy();
      expect(inv.body.status).toBe('unpaid');
      expect(inv.body.deliveries).toHaveLength(2);
      expect(inv.body.totals.totalHt).toBe(4800);
      const list = await api().get(`/api/v1/invoices?orderId=${orderId}`).set(as(key)).expect(200);
      expect(list.body.data.map((i: { id: string }) => i.id)).toEqual([inv.body.id]);
      const unpaid = await api().get(`/api/v1/invoices?status=unpaid&customerId=${customerId}`).set(as(key)).expect(200);
      expect(unpaid.body.data).toHaveLength(1);
      const pdf = await api().get(`/api/v1/invoices/${inv.body.id}/pdf`).set(as(key)).expect(200);
      expect(pdf.headers['content-type']).toBe('application/pdf');
      // An invoiced delivery can't be cancelled.
      await api().post(`/api/v1/deliveries/${deliveryId}/cancel`).set(as(key)).send({}).expect(400);
    });

    it('creates, cancels and deletes another order', async () => {
      const o = await api().post('/api/v1/orders').set(as(key)).send({ kind: 'quote', siteId, customerId, lines: [{ productId, quantity: 1 }] }).expect(201);
      expect(o.body.status).toBe('draft');
      const confirmed = await api().post(`/api/v1/orders/${o.body.id}/confirm`).set(as(key)).send({}).expect(200);
      expect(confirmed.body.kind).toBe('order');
      const cancelled = await api().post(`/api/v1/orders/${o.body.id}/cancel`).set(as(key)).send({}).expect(200);
      expect(cancelled.body.status).toBe('cancelled');
      await api().delete(`/api/v1/orders/${o.body.id}`).set(as(key)).expect(204);
      await api().get(`/api/v1/orders/${o.body.id}`).set(as(key)).expect(404);
    });

    it('another organization’s key sees none of it', async () => {
      await api().post('/api/billing/purchase').set(as(otherToken)).send({ modules: ['sales'], months: 1 }).expect(201);
      const other = (await createKey(otherToken, { name: 'other-flow' })).secret;
      await api().get(`/api/v1/orders/${orderId}`).set(as(other)).expect(404);
      await api().get(`/api/v1/products/${productId}`).set(as(other)).expect(404);
      await api().get(`/api/v1/deliveries/${deliveryId}/pdf`).set(as(other)).expect(404);
      const products = await api().get(`/api/v1/products?sku=${sku}`).set(as(other)).expect(200);
      expect(products.body.data).toHaveLength(0);
      await api().post('/api/v1/orders').set(as(other)).send({ siteId, customerId, lines: [{ sku, quantity: 1 }] }).expect((r) => expect([403, 404]).toContain(r.status));
    });

    it('rate-limits each key', async () => {
      const { secret } = await createKey(ownerToken, { name: 'burst', scopes: ['sites:read'] });
      let last = 200;
      for (let i = 0; i < 121; i++) last = (await api().get('/api/v1/me').set(as(secret))).status;
      expect(last).toBe(429);
    });
  });
});
