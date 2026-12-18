import { Router, type NextFunction, type Response } from 'express';
import { z } from 'zod';
import { pool } from '../db';
import { requireRole, type StaffRequest } from '../lib/auth';
import { parseWfpCode } from '../domain/external';

/**
 * Door scanner API (role scanner and above). The check-in is one atomic UPDATE: two phones scanning the same
 * code at the same moment can't both let it in. The ticket list for offline mode holds codes and types only.
 */
const router = Router();
router.use('/api/scan', requireRole('scanner'));
const wrap = (fn: (req: StaffRequest, res: Response) => Promise<unknown>) => (req: StaffRequest, res: Response, next: NextFunction) => { fn(req, res).catch(next); };

const CODE = /^[A-Z2-9]{14}$/;
/** QR holds https://<site>/c/<CODE>; staff can also type the code. */
/**
 * A QR with the ticket page link (https://<site>/t/<token>, as in the email) instead of a ticket code:
 * the token stands for the whole order. Also "T:<token>" as the scanner sends it.
 */
export const parseOrderToken = (raw: string): string | null => {
  const m = raw.trim().match(/(?:^T:|\/t\/)([A-Za-z0-9_-]{16,40})\/?(?:[?#].*)?$/);
  return m ? m[1] : null;
};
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
  const r = await pool.query(`SELECT k.code, t.name AS type, k.seq, k.of_group, k.void, k.checked_in_at, o.code AS order_code, o.token AS order_token
    FROM tickets k JOIN ticket_types t ON t.id = k.ticket_type_id JOIN orders o ON o.id = k.order_id WHERE k.event_id = $1`, [id]);
  const x = await pool.query('SELECT code, type, people, used, void, last_at FROM external_tickets WHERE event_id = $1', [id]);
  const c = await pool.query(`SELECT COUNT(*) FILTER (WHERE checked_in_at IS NOT NULL)::int + (SELECT COALESCE(SUM(used), 0) FROM external_tickets WHERE event_id = $1)::int AS inside,
      COUNT(*) FILTER (WHERE NOT void)::int + (SELECT COALESCE(SUM(people), 0) FROM external_tickets WHERE event_id = $1 AND NOT void)::int AS total
    FROM tickets WHERE event_id = $1`, [id]);
  res.set('Cache-Control', 'no-store').json({ tickets: r.rows, external: x.rows, ...c.rows[0], at: new Date().toISOString() });
}));

export type ScanResult = { result: 'ok' | 'already' | 'not_found' | 'void' | 'wrong_event'; type?: string; group?: string; left?: number; at?: string; inside?: number };

/** Everyone who came in: site tickets plus people on WayForPay tickets. */
const insideCount = async (eventId: number): Promise<number> => (await pool.query(`SELECT
  (SELECT COUNT(*) FROM tickets WHERE event_id = $1 AND checked_in_at IS NOT NULL)::int + (SELECT COALESCE(SUM(used), 0) FROM external_tickets WHERE event_id = $1)::int AS n`, [eventId])).rows[0].n;

/** WayForPay ticket: one QR may let in several people, one per check-in. The UPDATE is atomic, so it never lets in more. */
const checkInExternal = async (eventId: number, code: string, device: string, at: Date, log: (r: ScanResult['result']) => Promise<unknown>): Promise<ScanResult> => {
  const state = async () => (await pool.query<{ event_id: number; type: string; people: number; used: number; void: boolean; last_at: Date | null }>(
    'SELECT event_id, type, people, used, void, last_at FROM external_tickets WHERE code = $1 ORDER BY (event_id = $2) DESC LIMIT 1', [code, eventId])).rows[0];
  const type = (t: string) => (t ? t + ' · ' : '') + 'WayForPay';
  const group = (k: { used: number; people: number }) => (k.people > 1 ? `${k.used} з ${k.people}` : undefined);
  const u = (await pool.query<{ type: string; people: number; used: number }>(
    `UPDATE external_tickets SET used = used + 1, last_at = $3, last_by = $4 WHERE event_id = $1 AND code = $2 AND NOT void AND used < people RETURNING type, people, used`,
    [eventId, code, at, device.slice(0, 60)])).rows[0];
  if (u) {
    await log('ok');
    return { result: 'ok', type: type(u.type), group: group(u), left: u.people - u.used, inside: await insideCount(eventId) };
  }
  const k = await state();
  const result: ScanResult['result'] = !k ? 'not_found' : k.event_id !== eventId ? 'wrong_event' : k.void ? 'void' : 'already';
  await log(result);
  return { result, at: k?.last_at?.toISOString(), group: k && group(k), inside: await insideCount(eventId) };
};

/**
 * Ticket page link in the QR: let in the next person of that order (one ticket per scan, in order),
 * so "1 з 3", "2 з 3" works like separate QR codes. Atomic: two phones can't use the same ticket.
 */
const checkInOrder = async (eventId: number, token: string, device: string, at: Date, log: (r: ScanResult['result']) => Promise<unknown>): Promise<ScanResult> => {
  const u = (await pool.query<{ order_id: string; type: string }>(
    `UPDATE tickets k SET checked_in_at = $3, checked_in_by = $4 FROM ticket_types t
      WHERE k.id = (SELECT x.id FROM tickets x JOIN orders o ON o.id = x.order_id
                     WHERE o.token = $1 AND x.event_id = $2 AND NOT x.void AND x.checked_in_at IS NULL
                     ORDER BY x.seq LIMIT 1 FOR UPDATE OF x SKIP LOCKED)
        AND t.id = k.ticket_type_id
      RETURNING k.order_id, t.name AS type`, [token, eventId, at, device.slice(0, 60)])).rows[0];
  const count = async (orderId: string) => (await pool.query<{ used: number; total: number; last: Date | null }>(
    `SELECT COUNT(*) FILTER (WHERE checked_in_at IS NOT NULL)::int AS used, COUNT(*)::int AS total, MAX(checked_in_at) AS last
       FROM tickets WHERE order_id = $1 AND NOT void`, [orderId])).rows[0];
  if (u) {
    const c = await count(u.order_id);
    await log('ok');
    return { result: 'ok', type: u.type, group: c.total > 1 ? `${c.used} з ${c.total}` : undefined, left: c.total - c.used, inside: await insideCount(eventId) };
  }
  const o = (await pool.query<{ id: string; event_id: number; status: string }>('SELECT id, event_id, status FROM orders WHERE token = $1', [token])).rows[0];
  if (!o || !['paid', 'refunded'].includes(o.status)) { await log('not_found'); return { result: 'not_found', inside: await insideCount(eventId) }; }
  if (o.event_id !== eventId) { await log('wrong_event'); return { result: 'wrong_event', inside: await insideCount(eventId) }; }
  const c = await count(o.id);
  const result: ScanResult['result'] = c.total === 0 ? 'void' : 'already';
  await log(result);
  return { result, at: c.last?.toISOString(), group: c.total > 1 ? `${c.used} з ${c.total}` : undefined, inside: await insideCount(eventId) };
};

export const checkIn = async (eventId: number, raw: string, device: string, userId: number, at?: Date, pass?: string): Promise<ScanResult> => {
  const wfp = parseWfpCode(raw);
  const token = wfp ? null : parseOrderToken(raw);
  const code = wfp ?? (token ? `T:${token}` : parseCode(raw));
  const log = (result: ScanResult['result']) => pool.query('INSERT INTO scans (event_id, code, result, device, by_user, at, pass) VALUES ($1, $2, $3, $4, $5, $6, $7)',
    [eventId, (code ?? raw).slice(0, 64), result, device.slice(0, 60), userId, at ?? new Date(), pass ?? null]);
  if (!code) { await log('not_found'); return { result: 'not_found' }; }
  // The same pass again: the phone never got our answer, let the person in and sent it once more. Count it once.
  if (pass && (await pool.query(`SELECT 1 FROM scans WHERE pass = $1 AND event_id = $2 AND code = $3 AND result = 'ok'`, [pass, eventId, code])).rowCount) return { result: 'ok', inside: await insideCount(eventId) };
  if (wfp) return checkInExternal(eventId, wfp, device, at ?? new Date(), log);
  if (token) return checkInOrder(eventId, token, device, at ?? new Date(), log);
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
    await log('ok');
    return { result: 'ok', type: u.type, group, inside: await inside() };
  }
  const k = (await pool.query<{ event_id: number; void: boolean; checked_in_at: Date | null; checked_in_by: string | null }>(
    'SELECT event_id, void, checked_in_at, checked_in_by FROM tickets WHERE code = $1', [code])).rows[0];
  const result: ScanResult['result'] = !k ? 'not_found' : k.event_id !== eventId ? 'wrong_event' : k.void ? 'void' : 'already';
  await log(result);
  return { result, at: k?.checked_in_at?.toISOString(), inside: await inside() };
};

router.post('/api/scan/checkin', wrap(async (req, res) => {
  const p = z.object({ eventId: z.number().int(), code: z.string().max(300), device: z.string().max(60).default(''), pass: z.string().max(40).optional() }).safeParse(req.body);
  if (!p.success) { res.status(400).json({ error: 'bad request' }); return; }
  res.json(await checkIn(p.data.eventId, p.data.code, p.data.device, req.staff!.id, undefined, p.data.pass));
}));

/** Scans made while offline, sent when the phone is back online. */
router.post('/api/scan/sync', wrap(async (req, res) => {
  const p = z.object({ eventId: z.number().int(), device: z.string().max(60).default(''),
    scans: z.array(z.object({ code: z.string().max(300), at: z.string().datetime(), pass: z.string().max(40).optional() })).max(500) }).safeParse(req.body);
  if (!p.success) { res.status(400).json({ error: 'bad request' }); return; }
  const results = [];
  for (const s of p.data.scans) results.push({ code: s.code, ...(await checkIn(p.data.eventId, s.code, p.data.device + ' (offline)', req.staff!.id, new Date(s.at), s.pass)) });
  res.json({ results });
}));

export default router;
