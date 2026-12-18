import { Router, type NextFunction, type Response } from 'express';
import { z } from 'zod';
import { pool } from '../db';
import { requireRole, type StaffRequest } from '../lib/auth';
import { parseWfpCode } from '../domain/external';
import { trackOrder } from '../services/analytics';

/**
 * Door scanner API (role scanner and above). The check-in is one atomic UPDATE: two phones scanning the same
 * code at the same moment can't both let it in. The ticket list for offline mode holds codes and types only.
 */
const router = Router();
router.use('/api/scan', requireRole('scanner'));
const wrap = (fn: (req: StaffRequest, res: Response) => Promise<unknown>) => (req: StaffRequest, res: Response, next: NextFunction) => { fn(req, res).catch(next); };

const CODE = /^[A-Z2-9]{14}$/;
/** QR holds https://<site>/c/<CODE>; staff can also type the code. */
export const parseCode = (raw: string): string | null => {
  const m = raw.trim().toUpperCase().match(/([A-Z2-9]{14})\/?$/);
  return m && CODE.test(m[1]) ? m[1] : null;
};

router.get('/api/scan/events', wrap(async (_req, res) => {
  const r = await pool.query(`SELECT id, slug, title, starts_at FROM events WHERE status <> 'draft' AND starts_at > now() - interval '2 days' ORDER BY starts_at`);
  res.json({ events: r.rows });
}));

router.get('/api/scan/events/:id/tickets', wrap(async (req, res) => {
  const id = Number(req.params.id);
  const r = await pool.query(`SELECT k.code, t.name AS type, k.seq, k.of_group, k.void, k.checked_in_at, o.code AS order_code
    FROM tickets k JOIN ticket_types t ON t.id = k.ticket_type_id JOIN orders o ON o.id = k.order_id WHERE k.event_id = $1`, [id]);
  const x = await pool.query('SELECT code, type, people, used, void, last_at FROM external_tickets WHERE event_id = $1', [id]);
  const c = await pool.query(`SELECT COUNT(*) FILTER (WHERE checked_in_at IS NOT NULL)::int + (SELECT COALESCE(SUM(used), 0) FROM external_tickets WHERE event_id = $1)::int AS inside,
      COUNT(*) FILTER (WHERE NOT void)::int + (SELECT COALESCE(SUM(people), 0) FROM external_tickets WHERE event_id = $1 AND NOT void)::int AS total
    FROM tickets WHERE event_id = $1`, [id]);
  res.set('Cache-Control', 'no-store').json({ tickets: r.rows, external: x.rows, ...c.rows[0], at: new Date().toISOString() });
}));

export type ScanResult = { result: 'ok' | 'already' | 'not_found' | 'void' | 'wrong_event'; type?: string; group?: string; left?: number; at?: string; inside?: number };
type LogExtra = { orderId?: string | null; type?: string | null; group?: string | null };
type Log = (r: ScanResult['result'], x?: LogExtra) => Promise<unknown>;

/** Everyone who came in: site tickets plus people on WayForPay tickets. */
const insideCount = async (eventId: number): Promise<number> => (await pool.query(`SELECT
  (SELECT COUNT(*) FROM tickets WHERE event_id = $1 AND checked_in_at IS NOT NULL)::int + (SELECT COALESCE(SUM(used), 0) FROM external_tickets WHERE event_id = $1)::int AS n`, [eventId])).rows[0].n;

/** WayForPay ticket: one QR may let in several people, one per check-in. The UPDATE is atomic, so it never lets in more. */
const checkInExternal = async (eventId: number, code: string, device: string, at: Date, log: Log): Promise<ScanResult> => {
  const state = async () => (await pool.query<{ event_id: number; type: string; people: number; used: number; void: boolean; last_at: Date | null }>(
    'SELECT event_id, type, people, used, void, last_at FROM external_tickets WHERE code = $1 ORDER BY (event_id = $2) DESC LIMIT 1', [code, eventId])).rows[0];
  const type = (t: string) => (t ? t + ' · ' : '') + 'WayForPay';
  const group = (k: { used: number; people: number }) => (k.people > 1 ? `${k.used} з ${k.people}` : undefined);
  const u = (await pool.query<{ type: string; people: number; used: number }>(
    `UPDATE external_tickets SET used = used + 1, last_at = $3, last_by = $4 WHERE event_id = $1 AND code = $2 AND NOT void AND used < people RETURNING type, people, used`,
    [eventId, code, at, device.slice(0, 60)])).rows[0];
  if (u) {
    await log('ok', { type: type(u.type), group: group(u) });
    return { result: 'ok', type: type(u.type), group: group(u), left: u.people - u.used, inside: await insideCount(eventId) };
  }
  const k = await state();
  const result: ScanResult['result'] = !k ? 'not_found' : k.event_id !== eventId ? 'wrong_event' : k.void ? 'void' : 'already';
  await log(result, k ? { type: type(k.type), group: group(k) } : {});
  return { result, at: k?.last_at?.toISOString(), group: k && group(k), inside: await insideCount(eventId) };
};

export const checkIn = async (eventId: number, raw: string, device: string, userId: number, at?: Date, pass?: string, via = 'camera'): Promise<ScanResult> => {
  const wfp = parseWfpCode(raw);
  const code = wfp ?? parseCode(raw);
  const log: Log = (result, x = {}) => pool.query(`INSERT INTO scans (event_id, code, result, device, by_user, at, pass, via, order_id, ticket_type, grp)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
    [eventId, (code ?? raw.trim()).slice(0, 120), result, device.slice(0, 60), userId, at ?? new Date(), pass ?? null, via, x.orderId ?? null, x.type ?? null, x.group ?? null]);
  if (!code) { await log('not_found'); return { result: 'not_found' }; }
  // The same pass again: the phone never got our answer, let the person in and sent it once more. Count it once.
  if (pass && (await pool.query(`SELECT 1 FROM scans WHERE pass = $1 AND event_id = $2 AND code = $3 AND result = 'ok'`, [pass, eventId, code])).rowCount) return { result: 'ok', inside: await insideCount(eventId) };
  if (wfp) return checkInExternal(eventId, wfp, device, at ?? new Date(), log);
  const upd = await pool.query<{ type: string; seq: number; of_group: number; order_id: string }>(
    `UPDATE tickets k SET checked_in_at = $3, checked_in_by = $4 FROM ticket_types t
      WHERE k.code = $1 AND k.event_id = $2 AND NOT k.void AND k.checked_in_at IS NULL AND t.id = k.ticket_type_id
      RETURNING t.name AS type, k.seq, k.of_group, k.order_id`, [code, eventId, at ?? new Date(), device.slice(0, 60)]);
  const inside = () => insideCount(eventId);
  if (upd.rows[0]) {
    const u = upd.rows[0];
    let group: string | undefined;
    if (u.of_group > 1) {
      const g = await pool.query(`SELECT COUNT(*) FILTER (WHERE checked_in_at IS NOT NULL)::int AS used, COUNT(*)::int AS total FROM tickets WHERE order_id = $1 AND of_group > 1 AND NOT void`, [u.order_id]);
      group = `${g.rows[0].used} з ${g.rows[0].total}`;
    }
    await log('ok', { orderId: u.order_id, type: u.type, group });
    trackOrder('checked_in', u.order_id, { type: u.type, group: group ?? null, via });
    return { result: 'ok', type: u.type, group, inside: await inside() };
  }
  const k = (await pool.query<{ event_id: number; void: boolean; checked_in_at: Date | null; checked_in_by: string | null; order_id: string; type: string }>(
    'SELECT k.event_id, k.void, k.checked_in_at, k.checked_in_by, k.order_id, t.name AS type FROM tickets k JOIN ticket_types t ON t.id = k.ticket_type_id WHERE k.code = $1', [code])).rows[0];
  const result: ScanResult['result'] = !k ? 'not_found' : k.event_id !== eventId ? 'wrong_event' : k.void ? 'void' : 'already';
  await log(result, k ? { orderId: k.order_id, type: k.type } : {});
  return { result, at: k?.checked_in_at?.toISOString(), inside: await inside() };
};

router.post('/api/scan/checkin', wrap(async (req, res) => {
  const p = z.object({ eventId: z.number().int(), code: z.string().max(300), device: z.string().max(60).default(''), pass: z.string().max(40).optional(),
    via: z.enum(['camera', 'manual', 'more']).default('camera') }).safeParse(req.body);
  if (!p.success) { res.status(400).json({ error: 'bad request' }); return; }
  res.json(await checkIn(p.data.eventId, p.data.code, p.data.device, req.staff!.id, undefined, p.data.pass, p.data.via));
}));

/** Scans made while offline, sent when the phone is back online. */
router.post('/api/scan/sync', wrap(async (req, res) => {
  const p = z.object({ eventId: z.number().int(), device: z.string().max(60).default(''),
    scans: z.array(z.object({ code: z.string().max(300), at: z.string().datetime(), pass: z.string().max(40).optional() })).max(500) }).safeParse(req.body);
  if (!p.success) { res.status(400).json({ error: 'bad request' }); return; }
  const results = [];
  for (const s of p.data.scans) results.push({ code: s.code, ...(await checkIn(p.data.eventId, s.code, p.data.device + ' (offline)', req.staff!.id, new Date(s.at), s.pass, 'offline')) });
  res.json({ results });
}));

export default router;
