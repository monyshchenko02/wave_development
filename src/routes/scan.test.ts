import { describe, expect, it } from 'vitest';

process.env.DATABASE_URL ??= 'postgres://x@localhost/x';
process.env.JWT_SECRET ??= 'test-secret-0123456789';

describe('сканер розпізнає', async () => {
  const { parseCode, parseOrderToken } = await import('./scan');

  it('посилання на сторінку квитка з листа', () => {
    expect(parseOrderToken('https://wavetickets.store/t/kXn6ZqVJCrudR8y79qbgzGK2')).toBe('kXn6ZqVJCrudR8y79qbgzGK2');
    expect(parseOrderToken('https://wavetickets.store/t/kXn6ZqVJCrudR8y79qbgzGK2/')).toBe('kXn6ZqVJCrudR8y79qbgzGK2');
    expect(parseOrderToken('https://wavetickets.store/t/kXn6ZqVJ-rudR8y79_bgzGK2?utm_source=mail')).toBe('kXn6ZqVJ-rudR8y79_bgzGK2');
    expect(parseOrderToken('T:kXn6ZqVJCrudR8y79qbgzGK2')).toBe('kXn6ZqVJCrudR8y79qbgzGK2');
  });

  it('код квитка — як і раніше, і не плутає його з посиланням', () => {
    expect(parseCode('https://wavetickets.store/c/EFSWJZ3M6E3GPY')).toBe('EFSWJZ3M6E3GPY');
    expect(parseOrderToken('https://wavetickets.store/c/EFSWJZ3M6E3GPY')).toBeNull();
    expect(parseOrderToken('https://example.com/other')).toBeNull();
  });
});
