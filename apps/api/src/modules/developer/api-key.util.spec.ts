import { generateApiKey, hashApiKey, ipAllowed, isWellFormedApiKey, normalizeIpRule } from './api-key.util';

describe('api-key.util', () => {
  it('generates unique, well-formed keys whose hash is stable', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 200; i++) {
      const k = generateApiKey();
      expect(k.secret).toMatch(/^stk_live_[0-9A-Za-z]{46}$/);
      expect(isWellFormedApiKey(k.secret)).toBe(true);
      expect(k.hash).toBe(hashApiKey(k.secret));
      expect(k.secret.startsWith(k.prefix)).toBe(true);
      expect(k.secret.endsWith(k.lastFour)).toBe(true);
      seen.add(k.secret);
    }
    expect(seen.size).toBe(200);
  });

  it('rejects a tampered key by checksum, without any lookup', () => {
    const { secret } = generateApiKey();
    const i = 20;
    const tampered = secret.slice(0, i) + (secret[i] === 'a' ? 'b' : 'a') + secret.slice(i + 1);
    expect(isWellFormedApiKey(tampered)).toBe(false);
    expect(isWellFormedApiKey(secret + 'x')).toBe(false);
    expect(isWellFormedApiKey('stk_live_')).toBe(false);
    expect(isWellFormedApiKey('eyJhbGciOiJIUzI1NiJ9.e30.x')).toBe(false);
  });

  it('validates IP rules and matches v4 / v6 / CIDR / IPv4-mapped addresses', () => {
    expect(normalizeIpRule(' 10.0.0.1 ')).toBe('10.0.0.1');
    expect(normalizeIpRule('10.0.0.0/8')).toBe('10.0.0.0/8');
    expect(normalizeIpRule('2001:DB8::/32')).toBe('2001:db8::/32');
    for (const bad of ['10.0.0.0/33', '0.0.0.0/0', '::/0', 'abc', '10.0.0.1/8/1', '1.2.3.4/x', '']) expect(normalizeIpRule(bad)).toBeNull();
    expect(ipAllowed('1.2.3.4', [])).toBe(true);
    expect(ipAllowed('10.9.8.7', ['10.0.0.0/8'])).toBe(true);
    expect(ipAllowed('::ffff:10.9.8.7', ['10.0.0.0/8'])).toBe(true);
    expect(ipAllowed('11.0.0.1', ['10.0.0.0/8'])).toBe(false);
    expect(ipAllowed('2001:db8::5', ['2001:db8::/32'])).toBe(true);
    expect(ipAllowed('', ['10.0.0.0/8'])).toBe(false);
  });
});
