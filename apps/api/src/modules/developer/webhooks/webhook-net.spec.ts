import { createServer } from 'node:http';
import { AddressInfo } from 'node:net';
import { decryptSecret, encryptSecret, isPublicAddress, postJson, signPayload, webhookUrlProblem } from './webhook-net';

describe('webhook-net (production rules)', () => {
  const saved = process.env.WEBHOOK_ALLOW_PRIVATE_TARGETS;
  beforeAll(() => delete process.env.WEBHOOK_ALLOW_PRIVATE_TARGETS);
  afterAll(() => {
    if (saved !== undefined) process.env.WEBHOOK_ALLOW_PRIVATE_TARGETS = saved;
  });

  it('accepts public https URLs only', () => {
    expect(webhookUrlProblem('https://shop.example.com/hooks/stockily?x=1')).toBeNull();
    expect(webhookUrlProblem('https://shop.example.com:8443/h')).toBeNull();
    expect(webhookUrlProblem('https://8.8.8.8/h')).toBeNull();
    for (const bad of [
      'http://shop.example.com/h',
      'ftp://shop.example.com/h',
      'https://user:pw@shop.example.com/h',
      'https://shop.example.com:22/h',
      'https://shop.example.com/h#frag',
      'https://localhost/h',
      'https://api.localhost/h',
      'https://db.internal/h',
      'https://printer.local/h',
      'https://intranet/h',
      'https://127.0.0.1/h',
      'https://127.1/h',
      'https://2130706433/h',
      'https://0x7f000001/h',
      'https://10.0.0.5/h',
      'https://172.17.0.1/h',
      'https://192.168.1.1/h',
      'https://169.254.169.254/latest/meta-data',
      'https://100.64.0.1/h',
      'https://0.0.0.0/h',
      'https://[::1]/h',
      'https://[::ffff:127.0.0.1]/h',
      'https://[::ffff:7f00:1]/h',
      'https://[fd00::1]/h',
      'https://[fe80::1]/h',
      'not a url',
      `https://example.com/${'a'.repeat(2100)}`,
    ]) {
      expect([bad, webhookUrlProblem(bad)]).not.toEqual([bad, null]);
    }
  });

  it('classifies addresses', () => {
    for (const ip of ['8.8.8.8', '1.1.1.1', '2606:4700:4700::1111']) expect(isPublicAddress(ip)).toBe(true);
    for (const ip of ['127.0.0.1', '10.1.1.1', '172.31.255.255', '192.168.0.1', '169.254.169.254', '100.100.100.100', '224.0.0.1', '255.255.255.255', '::1', '::', 'fc00::1', 'fe80::1', '::ffff:10.0.0.1', '64:ff9b::a00:1', '2002:a00:1::', 'nope']) {
      expect([ip, isPublicAddress(ip)]).toEqual([ip, false]);
    }
  });

  it('refuses to connect to a private target even if asked directly', async () => {
    let hit = false;
    const server = createServer((_req, res) => {
      hit = true;
      res.end('ok');
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as AddressInfo).port;
    const r1 = await postJson(`http://127.0.0.1:${port}/h`, '{}', {});
    const r2 = await postJson(`https://localhost:${port}/h`, '{}', {});
    server.close();
    expect(r1.ok).toBe(false);
    expect(r2.ok).toBe(false);
    expect(hit).toBe(false);
  });

  it('signs as t=<unix>,v1=<hmac(secret, "t.body")> and round-trips encrypted secrets', () => {
    expect(signPayload('whsec_test', '{"a":1}', 1700000000)).toBe('t=1700000000,v1=' + require('node:crypto').createHmac('sha256', 'whsec_test').update('1700000000.{"a":1}').digest('hex'));
    const enc = encryptSecret('whsec_abc');
    expect(enc).not.toContain('whsec_abc');
    expect(encryptSecret('whsec_abc')).not.toBe(enc); // random IV
    expect(decryptSecret(enc)).toBe('whsec_abc');
    const [v, iv, tag, ct] = enc.split(':');
    const tampered = [v, iv, tag, Buffer.from('x' + Buffer.from(ct, 'base64').toString('latin1').slice(1), 'latin1').toString('base64')].join(':');
    expect(() => decryptSecret(tampered)).toThrow();
  });
});
