import { describe, expect, it } from 'vitest';
import { parseExcludes, perMinute } from './excludes';

describe('тестові проходи й графік', () => {
  it('пошти, номери замовлень і коди квитків — у будь-якому вигляді', () => {
    expect(parseExcludes(' Team@Example.com\nWFPT12283200-8722, 12283200-8723;№A7VU4Q  EFSWJZ3M6E3GPY '))
      .toEqual(['team@example.com', 'wfpt12283200-8722', 'wfpt12283200-8723', 'a7vu4q', 'efswjz3m6e3gpy']);
    expect(parseExcludes('a\n\n')).toEqual([]);
  });

  it('похвилинно від старту, з нулями й накопиченням', () => {
    const start = new Date('2026-12-18T16:00:00Z');
    const r = perMinute(start, [new Date('2026-12-18T15:55:00Z'), new Date('2026-12-18T16:00:30Z'), new Date('2026-12-18T16:02:10Z'), new Date('2026-12-18T16:02:50Z')], new Date('2026-12-18T16:03:00Z'));
    expect(r.map((x) => [x.n, x.total])).toEqual([[1, 1], [0, 1], [2, 3], [0, 3]]);
    expect(r[0].t).toBe('2026-12-18T16:00:00.000Z');
  });
});
