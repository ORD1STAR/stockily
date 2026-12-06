// End-to-end: outbound webhooks (Espace client > Développeurs), against the
// real stockily_test DB and a local HTTP receiver. Checks the signature, the
// events produced by API and app mutations, retries, auto-disable, and that
// an endpoint only ever receives what its owner may read.
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ThrottlerGuard } from '@nestjs/throttler';
import { createHmac } from 'node:crypto';
import { createServer, IncomingHttpHeaders, Server } from 'node:http';
import { AddressInfo } from 'node:net';
import request from 'supertest';
import { PrismaClient } from '@prisma/client';

process.env.CHARGILY_SECRET_KEY = '';
process.env.MAIL_HOST = '';
// The receiver below listens on 127.0.0.1 over plain http: allowed for tests only
// (the flag is ignored when NODE_ENV=production; see webhook-net.spec for the real rules).
process.env.WEBHOOK_ALLOW_PRIVATE_TARGETS = '1';
process.env.DATABASE_URL = 'postgresql://stockily:stockily@localhost:5432/stockily_test?schema=public';
process.env.APP_DATABASE_URL = 'postgresql://stockily_app:stockily_app@localhost:5432/stockily_test?schema=public';

interface Received {
  path: string;
  headers: IncomingHttpHeaders;
  raw: string;
  body: { id: string; type: string; createdAt: string; organizationId: string; data: { id: string; [k: string]: unknown } };
}

describe('Webhooks e2e', () => {
  let app: INestApplication;
  const api = () => request(app.getHttpServer());
  const stamp = Date.now();
  const password = 'correct-horse-battery';
  const as = (t: string) => ({ Authorization: `Bearer ${t}` });
  let su: PrismaClient;

  let receiver: Server;
  let base: string;
  const received: Received[] = [];
  let flakyStatus = 500;

  let ownerToken: string;
  let otherToken: string;
  let siteId: string;
  let key: string;
  let customerId: string;
  const sku = `WH-${stamp}`;

  async function signup(name: string, email: string) {
    return (await api().post('/api/auth/signup').send({ organizationName: name, email, password }).expect(201)).body.accessToken as string;
  }

  let ipCounter = 1;
  const nextIp = () => `198.18.${Math.floor(ipCounter / 250)}.${(ipCounter++ % 250) + 1}`;
  async function createWebhook(token: string, body: Record<string, unknown>, expect = 201, pw = password) {
    const r = await api().post('/api/developer/webhooks').set(as(token)).set('X-Forwarded-For', nextIp()).send({ password: pw, url: `${base}/ok`, events: ['order.created'], ...body });
    if (r.status !== expect) throw new Error(`expected ${expect}, got ${r.status}: ${JSON.stringify(r.body)}`);
    return r.body as { endpoint: { id: string; url: string; secretHint: string; events: string[]; enabled: boolean }; secret: string };
  }

  async function waitFor(pred: (r: Received) => boolean, ms = 6000): Promise<Received> {
    const end = Date.now() + ms;
    for (;;) {
      const hit = received.find(pred);
      if (hit) return hit;
      if (Date.now() > end) throw new Error(`No webhook matched within ${ms} ms. Got: ${received.map((r) => `${r.path} ${r.body.type} ${r.body.data?.id}`).join(' | ')}`);
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  const verify = (secret: string, r: Received) => {
    const sig = String(r.headers['stockily-signature']);
    const m = sig.match(/^t=(\d+),v1=([0-9a-f]{64})$/);
    expect(m).toBeTruthy();
    const [, t, v1] = m as RegExpMatchArray;
    expect(Math.abs(Date.now() / 1000 - Number(t))).toBeLessThan(60);
    expect(createHmac('sha256', secret).update(`${t}.${r.raw}`).digest('hex')).toBe(v1);
  };

  beforeAll(async () => {
    receiver = createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        try {
          received.push({ path: req.url ?? '', headers: req.headers, raw, body: JSON.parse(raw) });
        } catch {
          /* ignore */
        }
        res.statusCode = req.url?.startsWith('/flaky') ? flakyStatus : req.url?.startsWith('/down') ? 503 : 200;
        res.end('ok');
      });
    });
    await new Promise<void>((r) => receiver.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}`;

    const { AppModule } = await import('./app/app.module');
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideGuard(ThrottlerGuard)
      .useValue({ canActivate: () => true })
      .compile();
    app = moduleRef.createNestApplication({ rawBody: true });
    app.setGlobalPrefix('api');
    app.getHttpAdapter().getInstance().set('trust proxy', 'loopback, linklocal, uniquelocal');
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();
    su = new PrismaClient({ datasourceUrl: process.env.DATABASE_URL });

    ownerToken = await signup('Webhook Org', `wh-${stamp}@example.com`);
    otherToken = await signup('Webhook Other', `wh-other-${stamp}@example.com`);
    await api().post('/api/billing/purchase').set(as(ownerToken)).send({ modules: ['sales'], months: 1 }).expect(201);
    siteId = (await api().get('/api/sites').set(as(ownerToken)).expect(200)).body[0].id;
    const productId = (await api().post('/api/stock/products').set(as(ownerToken)).send({ sku, name: 'Semoule 25kg', sellPrice: 2500 }).expect(201)).body.id;
    await api().post('/api/stock/movements').set(as(ownerToken)).send({ productId, siteId, type: 'IN', quantity: 50, unitCost: 2000 }).expect(201);
    await api()
      .post('/api/invoicing/organization-profile')
      .set(as(ownerToken))
      .send({ name: 'Webhook Org', address: '2 rue Larbi Ben Mhidi, Alger', nif: '000000000000011', nis: '000000000000012', rc: '16/00-0000001 B24', taxArticle: '00000000002' })
      .expect(201);
    key = (await api().post('/api/developer/keys').set(as(ownerToken)).set('X-Forwarded-For', nextIp()).send({ password, name: 'wh', scopes: ['*'] }).expect(201)).body.secret;
    customerId = (await api().post('/api/v1/customers').set(as(key)).send({ name: 'Client Webhook' }).expect(201)).body.id;
  });

  afterAll(async () => {
    await su?.$disconnect();
    await app?.close();
    await new Promise((r) => receiver?.close(r));
  });

  describe('management', () => {
    it('requires a session, the password, a valid URL and known events', async () => {
      await api().get('/api/developer/webhooks').expect(401);
      await api().get('/api/developer/webhooks').set(as(key)).expect(401); // an API key can't manage webhooks
      await createWebhook(ownerToken, {}, 400, 'wrong-password');
      await createWebhook(ownerToken, { url: 'not a url' }, 400);
      await createWebhook(ownerToken, { url: 'ftp://example.com/hook' }, 400);
      await createWebhook(ownerToken, { url: 'https://user:pw@example.com/hook' }, 400);
      await createWebhook(ownerToken, { events: ['order.exploded'] }, 400);
      await createWebhook(ownerToken, { events: [] }, 400);
      await createWebhook(ownerToken, { extra: 1 }, 400);
    });

    it('shows the signing secret once and never lists it', async () => {
      const { endpoint, secret } = await createWebhook(ownerToken, { description: 'ERP' });
      expect(secret).toMatch(/^whsec_[A-Za-z0-9_-]{43}$/);
      expect(endpoint.secretHint).toBe(`whsec_…${secret.slice(-4)}`);
      const list = await api().get('/api/developer/webhooks').set(as(ownerToken)).expect(200);
      expect(JSON.stringify(list.body)).not.toContain(secret);
      expect(JSON.stringify(list.body)).not.toContain('secretEnc');
      expect(list.body.maxEndpoints).toBe(5);
      expect(list.body.events.every((e: { allowed: boolean }) => e.allowed)).toBe(true);
      // Stored encrypted, not in clear.
      const row = await su.webhookEndpoint.findUniqueOrThrow({ where: { id: endpoint.id } });
      expect(row.secretEnc).not.toContain(secret);
      expect(row.secretEnc.startsWith('v1:')).toBe(true);
      // Rotation needs the password and returns a new secret.
      await api().post(`/api/developer/webhooks/${endpoint.id}/rotate-secret`).set(as(ownerToken)).send({ password: 'nope' }).expect(400);
      const rot = await api().post(`/api/developer/webhooks/${endpoint.id}/rotate-secret`).set(as(ownerToken)).send({ password }).expect(201);
      expect(rot.body.secret).not.toBe(secret);
      await api().delete(`/api/developer/webhooks/${endpoint.id}`).set(as(ownerToken)).expect(200);
    });

    it('allows at most 5 endpoints per user', async () => {
      const ids: string[] = [];
      for (let i = 0; i < 5; i++) ids.push((await createWebhook(ownerToken, { description: `n${i}` })).endpoint.id);
      const r = await api().post('/api/developer/webhooks').set(as(ownerToken)).set('X-Forwarded-For', nextIp()).send({ password, url: `${base}/ok`, events: ['order.created'] }).expect(409);
      expect(r.body.error).toBe('webhook_limit_reached');
      for (const id of ids) await api().delete(`/api/developer/webhooks/${id}`).set(as(ownerToken)).expect(200);
    });

    it('cannot touch another organization’s endpoint', async () => {
      const { endpoint } = await createWebhook(otherToken, {});
      await api().patch(`/api/developer/webhooks/${endpoint.id}`).set(as(ownerToken)).send({ url: `${base}/stolen` }).expect(404);
      await api().delete(`/api/developer/webhooks/${endpoint.id}`).set(as(ownerToken)).expect(404);
      await api().post(`/api/developer/webhooks/${endpoint.id}/test`).set(as(ownerToken)).expect(404);
      await api().get(`/api/developer/webhooks/${endpoint.id}/deliveries`).set(as(ownerToken)).expect(404);
      await api().delete(`/api/developer/webhooks/${endpoint.id}`).set(as(otherToken)).expect(200);
    });
  });

  describe('delivery', () => {
    let endpointId: string;
    let secret: string;

    beforeAll(async () => {
      const all = ['order.created', 'order.updated', 'order.deleted', 'delivery.created', 'delivery.cancelled', 'invoice.created', 'invoice.finalized', 'invoice.updated'];
      const w = await createWebhook(ownerToken, { url: `${base}/all`, events: all });
      endpointId = w.endpoint.id;
      secret = w.secret;
    });

    it('test ping is signed and reported', async () => {
      const r = await api().post(`/api/developer/webhooks/${endpointId}/test`).set(as(ownerToken)).expect(201);
      expect(r.body).toMatchObject({ eventType: 'ping', status: 'success', lastStatusCode: 200, attempts: 1 });
      const got = await waitFor((x) => x.path === '/all' && x.body.type === 'ping');
      verify(secret, got);
      expect(got.headers['stockily-event']).toBe('ping');
      expect(got.headers['user-agent']).toBe('Stockily-Webhooks/1.0');
      expect(got.headers['stockily-delivery']).toBe(r.body.id);
    });

    it('order → delivery → invoice produce signed events with the same data as GET /v1', async () => {
      const order = (await api().post('/api/v1/orders').set(as(key)).send({ siteId, customerId, lines: [{ sku, quantity: 3 }] }).expect(201)).body;
      const created = await waitFor((x) => x.path === '/all' && x.body.type === 'order.created' && x.body.data.id === order.id);
      verify(secret, created);
      expect(created.body.id).toMatch(/^evt_/);
      expect(created.body.data).toMatchObject({ id: order.id, number: order.number, status: 'confirmed' });
      expect(created.body.data).not.toHaveProperty('averageCost');

      const bl = (await api().post(`/api/v1/orders/${order.id}/deliver`).set(as(key)).send({}).expect(201)).body;
      const dlv = await waitFor((x) => x.body.type === 'delivery.created' && x.body.data.id === bl.id);
      verify(secret, dlv);
      await waitFor((x) => x.body.type === 'order.updated' && x.body.data.id === order.id && x.body.data.status === 'delivered');

      const inv = (await api().post(`/api/v1/orders/${order.id}/invoice`).set(as(key)).send({}).expect(201)).body;
      await waitFor((x) => x.body.type === 'invoice.created' && x.body.data.id === inv.id);
      const fin = await waitFor((x) => x.body.type === 'invoice.finalized' && x.body.data.id === inv.id);
      expect(fin.body.data.number).toBe(inv.number);

      const deliveries = await api().get(`/api/developer/webhooks/${endpointId}/deliveries`).set(as(ownerToken)).expect(200);
      expect(deliveries.body.some((d: { eventType: string; status: string }) => d.eventType === 'invoice.finalized' && d.status === 'success')).toBe(true);
    });

    it('a mutation made in the app (not the API) is announced too', async () => {
      const order = (await api().post('/api/v1/orders').set(as(key)).send({ siteId, customerId, lines: [{ sku, quantity: 1 }] }).expect(201)).body;
      await api().delete(`/api/sales/orders/${order.id}`).set(as(ownerToken)).expect(200);
      const del = await waitFor((x) => x.body.type === 'order.deleted' && x.body.data.id === order.id);
      expect(del.body.data).toMatchObject({ id: order.id, deleted: true });
    });

    it('only subscribed events are sent; a disabled endpoint gets nothing', async () => {
      const only = await createWebhook(ownerToken, { url: `${base}/only-invoices`, events: ['invoice.created'] });
      await api().patch(`/api/developer/webhooks/${endpointId}`).set(as(ownerToken)).send({ enabled: false }).expect(200);
      const order = (await api().post('/api/v1/orders').set(as(key)).send({ siteId, customerId, lines: [{ sku, quantity: 1 }] }).expect(201)).body;
      await new Promise((r) => setTimeout(r, 800));
      expect(received.some((x) => x.body.data?.id === order.id)).toBe(false);
      await api().patch(`/api/developer/webhooks/${endpointId}`).set(as(ownerToken)).send({ enabled: true }).expect(200);
      await api().delete(`/api/developer/webhooks/${only.endpoint.id}`).set(as(ownerToken)).expect(200);
    });
  });

  describe('retries', () => {
    it('retries a failed delivery with backoff, then succeeds', async () => {
      const { endpoint } = await createWebhook(ownerToken, { url: `${base}/flaky`, events: ['order.created'] });
      flakyStatus = 500;
      const order = (await api().post('/api/v1/orders').set(as(key)).send({ siteId, customerId, lines: [{ sku, quantity: 1 }] }).expect(201)).body;
      await waitFor((x) => x.path === '/flaky' && x.body.data.id === order.id);
      let d = await waitForDelivery(endpoint.id, (x) => x.attempts === 1);
      expect(d.status).toBe('pending');
      expect(d.lastStatusCode).toBe(500);
      expect(d.nextAttemptAt.getTime() - Date.now()).toBeGreaterThan(50_000); // ~1 min
      // Time passes; the receiver is fixed.
      flakyStatus = 200;
      await su.webhookDelivery.update({ where: { id: d.id }, data: { nextAttemptAt: new Date(Date.now() - 1000) } });
      const { WebhooksService } = await import('./modules/developer/webhooks/webhooks.service');
      await app.get(WebhooksService).processDue();
      d = await waitForDelivery(endpoint.id, (x) => x.status === 'success');
      expect(d.attempts).toBe(2);
      // Same event id on every attempt (lets the receiver de-duplicate).
      const ids = new Set(received.filter((x) => x.path === '/flaky' && x.body.data.id === order.id).map((x) => x.body.id));
      expect(ids.size).toBe(1);
      await api().delete(`/api/developer/webhooks/${endpoint.id}`).set(as(ownerToken)).expect(200);
    });

    it('a delivery that exhausts its retries counts toward auto-disable', async () => {
      const { endpoint } = await createWebhook(ownerToken, { url: `${base}/down`, events: ['order.created'] });
      await su.webhookEndpoint.update({ where: { id: endpoint.id }, data: { consecutiveFailures: 9 } });
      const order = (await api().post('/api/v1/orders').set(as(key)).send({ siteId, customerId, lines: [{ sku, quantity: 1 }] }).expect(201)).body;
      const first = await waitForDelivery(endpoint.id, (x) => x.attempts === 1);
      expect(received.some((x) => x.path === '/down' && x.body.data.id === order.id)).toBe(true);
      // Fast-forward to the last attempt.
      await su.webhookDelivery.update({ where: { id: first.id }, data: { attempts: 7, nextAttemptAt: new Date(Date.now() - 1000) } });
      const { WebhooksService } = await import('./modules/developer/webhooks/webhooks.service');
      await app.get(WebhooksService).attempt(first.id);
      const last = await su.webhookDelivery.findUniqueOrThrow({ where: { id: first.id } });
      expect(last).toMatchObject({ status: 'failed', attempts: 8 });
      const ep = await su.webhookEndpoint.findUniqueOrThrow({ where: { id: endpoint.id } });
      expect(ep.enabled).toBe(false);
      expect(ep.disabledReason).toMatch(/10 envois/);
      // A manual retry is still possible from the deliveries list.
      const retried = await api().post(`/api/developer/webhooks/deliveries/${first.id}/retry`).set(as(ownerToken)).expect(201);
      expect(retried.body.status).toBe('cancelled'); // endpoint is off: nothing sent
      await api().post(`/api/developer/webhooks/deliveries/${first.id}/retry`).set(as(otherToken)).expect(404);
      await api().delete(`/api/developer/webhooks/${endpoint.id}`).set(as(ownerToken)).expect(200);
    });

    async function waitForDelivery(endpointId: string, pred: (d: { attempts: number; status: string }) => boolean, ms = 6000) {
      const end = Date.now() + ms;
      for (;;) {
        const rows = await su.webhookDelivery.findMany({ where: { endpointId }, orderBy: { createdAt: 'desc' } });
        const hit = rows.find(pred);
        if (hit) return hit;
        if (Date.now() > end) throw new Error(`No delivery matched: ${JSON.stringify(rows.map((r) => [r.status, r.attempts]))}`);
        await new Promise((r) => setTimeout(r, 50));
      }
    }
  });

  describe('owner rights', () => {
    it('a sub-user without sales access never receives order events', async () => {
      const username = `whstock${stamp}`;
      await api()
        .post('/api/members')
        .set(as(ownerToken))
        .send({ username, password: 'stockpass1', access: { modules: [{ key: 'stock', level: 'view' }], sites: 'all' } })
        .expect(201);
      const login = await api().post('/api/auth/login').send({ identifier: username, password: 'stockpass1' }).expect(200);
      const token = login.body.accessToken as string;
      const overview = await api().get('/api/developer/webhooks').set(as(token)).expect(200);
      expect(overview.body.events.find((e: { key: string }) => e.key === 'order.created').allowed).toBe(false);
      const { endpoint } = await createWebhook(token, { url: `${base}/stock-user`, events: ['order.created', 'order.updated'] }, 201, 'stockpass1');
      const order = (await api().post('/api/v1/orders').set(as(key)).send({ siteId, customerId, lines: [{ sku, quantity: 1 }] }).expect(201)).body;
      await waitFor((x) => x.path === '/all' && x.body.data.id === order.id);
      await new Promise((r) => setTimeout(r, 300));
      expect(received.some((x) => x.path === '/stock-user')).toBe(false);
      expect(await su.webhookDelivery.count({ where: { endpointId: endpoint.id } })).toBe(0);
    });

    it('another organization’s endpoint never receives this organization’s events', async () => {
      const { endpoint } = await createWebhook(otherToken, { url: `${base}/other-org`, events: ['order.created', 'order.updated'] });
      const order = (await api().post('/api/v1/orders').set(as(key)).send({ siteId, customerId, lines: [{ sku, quantity: 1 }] }).expect(201)).body;
      await waitFor((x) => x.path === '/all' && x.body.data.id === order.id);
      await new Promise((r) => setTimeout(r, 300));
      expect(received.some((x) => x.path === '/other-org')).toBe(false);
      expect(await su.webhookDelivery.count({ where: { endpointId: endpoint.id } })).toBe(0);
    });
  });
});
