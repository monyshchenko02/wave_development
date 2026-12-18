/** What the team types to leave out of the door analytics: emails, order numbers, ticket codes. */
export const parseExcludes = (text: string): string[] => {
  const out = new Set<string>();
  for (const raw of text.split(/[\s,;]+/)) {
    let v = raw.trim().toLowerCase().replace(/^№/, '');
    if (!v) continue;
    if (/^\d{8}-\d{4}$/.test(v)) v = 'wfpt' + v; // a WayForPay number as printed on the ticket, without WFPT
    if (v.length >= 4 && v.length <= 120) out.add(v);
  }
  return [...out];
};

/** Passes per minute from the start, for the chart: every minute present (zeros too), and the running total. */
export const perMinute = (start: Date, times: Date[], until: Date): { t: string; n: number; total: number }[] => {
  const m0 = Math.floor(start.getTime() / 60000);
  const last = Math.max(Math.floor(until.getTime() / 60000), ...times.map((t) => Math.floor(t.getTime() / 60000)));
  const counts = new Map<number, number>();
  for (const t of times) { const m = Math.floor(t.getTime() / 60000); if (m >= m0) counts.set(m, (counts.get(m) ?? 0) + 1); }
  const out: { t: string; n: number; total: number }[] = [];
  let total = 0;
  for (let m = m0; m <= last && out.length < 24 * 60; m++) { const n = counts.get(m) ?? 0; total += n; out.push({ t: new Date(m * 60000).toISOString(), n, total }); }
  return out;
};
