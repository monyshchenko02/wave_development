import { Router, type NextFunction, type Response } from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { pool, tx } from '../db';
import { clearSession, hash, login, requireRole, setSession, type StaffRequest } from '../lib/auth';
import { config } from '../config';
import { pickSlug, shareUrl } from '../domain/links';
import { normalizeCode, randomCode } from '../domain/promo';
import { parseExcludes, perMinute } from '../domain/excludes';
import { deliver, offerFor, refund } from '../services/orders';
import { funnel, latestEvents } from '../services/analytics';
import { SERVER_EVENTS, SITE_EVENTS } from '../domain/attribution';
import { broadcastRecipients, htmlToText, invalidAddresses } from '../domain/broadcast';
import { sendMail } from '../lib/mail';
import { parseExternalList } from '../domain/external';

const router = Router();
const wrap = (fn: (req: StaffRequest, res: Response) => Promise<unknown>) => (req: StaffRequest, res: Response, next: NextFunction) => { fn(req, res).catch(next); };
const bad = (res: Response, error: string, status = 400) => res.status(status).json({ error });

// ── Session ────────────────────────────────────────────────────────────────────
const loginLimiter = rateLimit({ windowMs: 15 * 60_000, max: process.env.NODE_ENV === 'test' ? 1000 : 10, standardHeaders: true, legacyHeaders: false });
router.post('/api/staff/login', loginLimiter, wrap(async (req, res) => {
  const p = z.object({ email: z.string().email(), password: z.string().min(1).max(200) }).safeParse(req.body);
  if (!p.success) return bad(res, 'Вкажи пошту й пароль');
  const s = await login(p.data.email, p.data.password);
  if (!s) return bad(res, 'Невірна пошта або пароль', 401);
  setSession(res, s);
  res.json(s);
}));
router.post('/api/staff/logout', (_req, res) => { clearSession(res); res.status(204).end(); });
router.get('/api/staff/me', requireRole('scanner'), (req: StaffRequest, res) => res.json(req.staff));

const admin = Router();
admin.use('/api/admin', requireRole('admin'));

// ── Events and ticket types ────────────────────────────────────────────────────
const EventBody = z.object({
  slug: z.string().regex(/^[a-z0-9-]{2,60}$/),
  brand: z.string().trim().min(1).max(60),
  title: z.string().trim().min(1).max(120),
  startsAt: z.string().datetime({ offset: true }),
  venue: z.string().trim().min(1).max(120),
  address: z.string().trim().min(1).max(200),
  mapUrl: z.string().url().max(500).nullable().optional(),
  mapImage: z.string().max(500).nullable().optional(),
  mapLat: z.number().min(-90).max(90).nullable().optional(),
  mapLon: z.number().min(-180).max(180).nullable().optional(),
  description: z.string().max(3000).default(''),
  notes: z.string().max(1000).default(''),
  posterUrl: z.string().max(500).nullable().optional(),
  status: z.enum(['draft', 'published', 'closed']),
  provider: z.enum(['monobank', 'fake']),
  orderLimit: z.number().int().positive().nullable().optional(),
  capacity: z.number().int().positive().nullable().optional(),
  closedNote: z.string().trim().max(300).default(''),
});
const TypeBody = z.object({
  id: z.number().int().optional(),
  kind: z.enum(['wave', 'extra']),
  name: z.string().trim().min(1).max(80),
  info: z.string().max(200).default(''),
  sort: z.number().int(),
  total: z.number().int().min(0).max(100000),
  people: z.number().int().min(1).max(10),
  priceMode: z.enum(['fixed', 'plan', 'wave_multiple']),
  price: z.number().int().min(0).max(1000000),
  plan: z.array(z.object({ from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), price: z.number().int().min(0) })).max(20).default([]),
  multiplier: z.number().int().min(1).max(10).default(2),
  plus: z.number().int().min(0).max(10000).default(1),
  salesFrom: z.string().datetime({ offset: true }).nullable().optional(),
  salesUntil: z.string().datetime({ offset: true }).nullable().optional(),
  hidden: z.boolean().default(false),
});

admin.get('/api/admin/events', wrap(async (_req, res) => {
  const r = await pool.query(`SELECT e.id, e.slug, e.title, e.starts_at, e.status, e.provider, b.name AS brand,
      (SELECT COALESCE(SUM(total_uah), 0) FROM orders o WHERE o.event_id = e.id AND o.status = 'paid')::int AS revenue,
      (SELECT COUNT(*) FROM tickets k WHERE k.event_id = e.id AND NOT k.void)::int AS entries
    FROM events e JOIN brands b ON b.id = e.brand_id ORDER BY e.starts_at DESC`);
  res.json({ events: r.rows });
}));

admin.get('/api/admin/events/:id', wrap(async (req, res) => {
  const id = Number(req.params.id);
  const e = (await pool.query(`SELECT e.*, b.name AS brand FROM events e JOIN brands b ON b.id = e.brand_id WHERE e.id = $1`, [id])).rows[0];
  if (!e) return bad(res, 'Не знайдено', 404);
  const types = (await pool.query(`SELECT * FROM ticket_types WHERE event_id = $1 ORDER BY kind DESC, sort, id`, [id])).rows;
  const sold = (await pool.query(`SELECT i.ticket_type_id, SUM(i.qty)::int AS sold FROM order_items i JOIN orders o ON o.id = i.order_id
    WHERE o.event_id = $1 AND o.status = 'paid' GROUP BY 1`, [id])).rows;
  res.json({ event: e, types: types.map((t) => ({ ...t, sold: sold.find((s) => s.ticket_type_id === t.id)?.sold ?? 0 })), offer: await offerFor(id) });
}));

const saveEvent = async (id: number | null, b: z.infer<typeof EventBody>) => tx(async (c) => {
  const brandSlug = b.brand.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'brand';
  const brand = await c.query<{ id: number }>(`INSERT INTO brands (slug, name) VALUES ($1, $2) ON CONFLICT (slug) DO UPDATE SET name = EXCLUDED.name RETURNING id`, [brandSlug, b.brand]);
  const vals = [b.slug, brand.rows[0].id, b.title, b.startsAt, b.venue, b.address, b.mapUrl ?? null, b.description, b.notes, b.posterUrl ?? null, b.status, b.provider, b.orderLimit ?? null, b.capacity ?? null, b.mapImage ?? null, b.mapLat ?? null, b.mapLon ?? null, b.closedNote];
  if (id === null) {
    return (await c.query<{ id: number }>(`INSERT INTO events (slug, brand_id, title, starts_at, venue, address, map_url, description, notes, poster_url, status, provider, order_limit, capacity, map_image, map_lat, map_lon, closed_note)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18) RETURNING id`, vals)).rows[0].id;
  }
  await c.query(`UPDATE events SET slug=$1, brand_id=$2, title=$3, starts_at=$4, venue=$5, address=$6, map_url=$7, description=$8, notes=$9, poster_url=$10, status=$11, provider=$12, order_limit=$13, capacity=$14, map_image=$15, map_lat=$16, map_lon=$17, closed_note=$18 WHERE id=$19`, [...vals, id]);
  return id;
});
admin.post('/api/admin/events', wrap(async (req, res) => {
  const p = EventBody.safeParse(req.body);
  if (!p.success) return bad(res, 'Перевір поля події: ' + p.error.issues.map((i) => i.path.join('.')).join(', '));
  try { res.status(201).json({ id: await saveEvent(null, p.data) }); } catch (e) {
    if ((e as { code?: string }).code === '23505') return bad(res, 'Подія з такою адресою вже є', 409);
    throw e;
  }
}));
admin.put('/api/admin/events/:id', wrap(async (req, res) => {
  const p = EventBody.safeParse(req.body);
  if (!p.success) return bad(res, 'Перевір поля події: ' + p.error.issues.map((i) => i.path.join('.')).join(', '));
  try { res.json({ id: await saveEvent(Number(req.params.id), p.data) }); } catch (e) {
    if ((e as { code?: string }).code === '23505') return bad(res, 'Подія з такою адресою вже є', 409);
    throw e;
  }
}));

/** Replace the event's ticket types. Types that already have orders can be edited but not deleted. */
admin.put('/api/admin/events/:id/types', wrap(async (req, res) => {
  const id = Number(req.params.id);
  const p = z.array(TypeBody).max(30).safeParse(req.body);
  if (!p.success) return bad(res, 'Перевір типи квитків: ' + p.error.issues.map((i) => i.path.join('.')).join(', '));
  if (p.data.some((t) => t.kind === 'wave' && t.priceMode === 'wave_multiple')) return bad(res, 'Хвиля не може коштувати «× ціна хвилі»: обери фіксовану ціну або за датами');
  const err = await tx(async (c) => {
    const existing = (await c.query<{ id: number }>('SELECT id FROM ticket_types WHERE event_id = $1 FOR UPDATE', [id])).rows.map((r) => r.id);
    const keep = new Set(p.data.filter((t) => t.id).map((t) => t.id!));
    for (const t of p.data) if (t.id && !existing.includes(t.id)) return 'Тип квитка з іншої події';
    const gone = existing.filter((x) => !keep.has(x));
    if (gone.length) {
      const used = await c.query('SELECT 1 FROM order_items WHERE ticket_type_id = ANY($1) LIMIT 1', [gone]);
      if (used.rowCount) return 'Тип, на який уже є замовлення, не можна видалити. Сховай його.';
      await c.query('DELETE FROM ticket_types WHERE id = ANY($1)', [gone]);
    }
    for (const t of p.data) {
      const v = [t.kind, t.name, t.info, t.sort, t.total, t.people, t.priceMode, t.price, JSON.stringify(t.plan), t.multiplier, t.plus, t.salesFrom ?? null, t.salesUntil ?? null, t.hidden];
      if (t.id) await c.query(`UPDATE ticket_types SET kind=$1, name=$2, info=$3, sort=$4, total=$5, people=$6, price_mode=$7, price_uah=$8, price_plan=$9, multiplier=$10, plus_uah=$11, sales_from=$12, sales_until=$13, hidden=$14 WHERE id=$15`, [...v, t.id]);
      else await c.query(`INSERT INTO ticket_types (kind, name, info, sort, total, people, price_mode, price_uah, price_plan, multiplier, plus_uah, sales_from, sales_until, hidden, event_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`, [...v, id]);
    }
    return null;
  });
  if (err) return bad(res, err, 409);
  res.json({ ok: true });
}));

// ── Tracking links ─────────────────────────────────────────────────────────────
const campaignFor = async (eventId: number | null): Promise<string | null> => eventId === null ? null
  : (await pool.query<{ slug: string }>('SELECT slug FROM events WHERE id = $1', [eventId])).rows[0]?.slug ?? null;
const slugTaken = async (): Promise<(s: string) => boolean> => {
  const all = new Set((await pool.query<{ slug: string }>('SELECT slug FROM links')).rows.map((r) => r.slug));
  return (s) => all.has(s);
};
// utm_content is the address without the channel prefix, so two creatives never share it.
const contentOf = (slug: string) => slug.slice(3);
const Creative = z.object({ channel: z.enum(['instagram', 'tiktok', 'telegram']), name: z.string().trim().min(2).max(100), eventId: z.number().int().nullable() });

admin.get('/api/admin/links', wrap(async (_req, res) => {
  const r = await pool.query(`SELECT l.id, l.slug, l.name, l.channel, l.utm_content, l.created_at, e.slug AS event_slug, e.title AS event_title,
      (SELECT COUNT(*) FROM clicks c WHERE c.link_id = l.id)::int AS clicks
    FROM links l LEFT JOIN events e ON e.id = l.event_id ORDER BY l.created_at DESC`);
  res.json({ links: r.rows.map((l) => ({ ...l, url: shareUrl(config.PUBLIC_URL, l, l.event_slug) })) });
}));
// What the creative form will produce, shown while the admin types.
admin.get('/api/admin/links/preview', wrap(async (req, res) => {
  const p = Creative.safeParse({ channel: req.query.channel, name: req.query.name, eventId: Number(req.query.event) || null });
  if (!p.success) { res.json({ url: null }); return; }
  const slug = pickSlug(p.data.channel, p.data.name, await slugTaken());
  if (!slug) { res.json({ url: null }); return; }
  res.json({ slug, url: shareUrl(config.PUBLIC_URL, { slug, channel: p.data.channel, utm_content: contentOf(slug) }, await campaignFor(p.data.eventId)) });
}));
admin.post('/api/admin/links', wrap(async (req, res) => {
  const insert = async (slug: string, name: string, eventId: number | null, channel: string | null, utmContent: string | null) => {
    const r = await pool.query('INSERT INTO links (slug, name, event_id, channel, utm_content) VALUES ($1, $2, $3, $4, $5) RETURNING id', [slug, name, eventId, channel, utmContent]);
    return { id: r.rows[0].id, slug, url: shareUrl(config.PUBLIC_URL, { slug, channel, utm_content: utmContent }, await campaignFor(eventId)) };
  };
  try {
    if (req.body?.channel !== undefined) {
      // Social creative: the address and UTM tags come from the creative's description.
      const p = Creative.safeParse(req.body);
      if (!p.success) return bad(res, 'Вибери канал і опиши креатив, від 2 до 100 символів');
      const slug = pickSlug(p.data.channel, p.data.name, await slugTaken());
      if (!slug) return bad(res, 'Назва має містити літери або цифри');
      res.status(201).json(await insert(slug, p.data.name, p.data.eventId, p.data.channel, contentOf(slug)));
      return;
    }
    const p = z.object({ slug: z.string().trim().toLowerCase().regex(/^[a-z0-9-]{1,40}$/), name: z.string().trim().min(1).max(100), eventId: z.number().int().nullable() }).safeParse(req.body);
    if (!p.success) return bad(res, 'Адреса: лише латиниця, цифри й дефіс, до 40 символів');
    res.status(201).json(await insert(p.data.slug, p.data.name, p.data.eventId, null, null));
  } catch (e) {
    if ((e as { code?: string }).code === '23505') return bad(res, 'Таке посилання вже є', 409);
    throw e;
  }
}));

// ── Analytics: funnel by channel and creative, live event log ─────────────────────
const EVENT_NAMES: readonly string[] = [...SITE_EVENTS, ...SERVER_EVENTS];
admin.get('/api/admin/events/:id/funnel', wrap(async (req, res) => {
  const days = Number(req.query.days);
  // "Today" is a Kyiv calendar day; other periods count back from now.
  const since = req.query.days === 'today'
    ? (await pool.query<{ t: Date }>(`SELECT (date_trunc('day', now() AT TIME ZONE 'Europe/Kyiv') AT TIME ZONE 'Europe/Kyiv') AS t`)).rows[0].t
    : Number.isInteger(days) && days > 0 && days <= 365 ? new Date(Date.now() - days * 864e5) : null;
  res.json(await funnel(Number(req.params.id), since));
}));
admin.get('/api/admin/events/:id/activity', wrap(async (req, res) => {
  const name = typeof req.query.name === 'string' && EVENT_NAMES.includes(req.query.name) ? req.query.name : null;
  res.json({ events: await latestEvents(Number(req.params.id), name) });
}));

// ── Door log: every scan with who it was, how and by whom ─────────────────────
admin.get('/api/admin/events/:id/doorlog', wrap(async (req, res) => {
  const eventId = Number(req.params.id);
  const filter = req.query.filter === 'ok' ? 'ok' : req.query.filter === 'bad' ? 'bad' : null;
  const ev = (await pool.query<{ starts_at: Date }>('SELECT starts_at FROM events WHERE id = $1', [eventId])).rows[0];
  if (!ev) return bad(res, 'Подію не знайдено', 404);
  // Every scan of the event, with whose ticket it was (scans made before the log kept it: found again by the code),
  // and whether it is one of the team's test passes (by email, order number or ticket code from the admin list).
  const all = (await pool.query(`SELECT s.id, s.at, s.result, s.via, s.device, s.code, u.email AS staff,
      COALESCE(s.ticket_type, tt.name, CASE WHEN x.id IS NOT NULL THEN NULLIF(x.type, '') || ' · WayForPay' END) AS type, s.grp,
      o.code AS order_code, o.name, COALESCE(o.email, x.email) AS email,
      a.source, a.content, l.name AS link_name, (s.code LIKE 'WFPT%') AS wfp,
      EXISTS (SELECT 1 FROM analytics_excludes e WHERE e.event_id = s.event_id
               AND e.value IN (lower(s.code), lower(COALESCE(o.email, x.email, '')), lower(COALESCE(o.code, ''))))
        OR EXISTS (SELECT 1 FROM analytics_excludes e JOIN tickets kk ON lower(kk.code) = e.value
                    WHERE e.event_id = s.event_id AND kk.order_id = o.id) AS test
    FROM scans s
    LEFT JOIN users u ON u.id = s.by_user
    LEFT JOIN tickets k ON k.code = s.code
    LEFT JOIN ticket_types tt ON tt.id = k.ticket_type_id
    LEFT JOIN external_tickets x ON x.code = s.code AND x.event_id = s.event_id
    LEFT JOIN orders o ON o.id = COALESCE(s.order_id, k.order_id)
    LEFT JOIN links l ON l.slug = o.source_last
    LEFT JOIN LATERAL (SELECT source, content FROM analytics_events e WHERE e.order_id = o.id ORDER BY e.id LIMIT 1) a ON true
    WHERE s.event_id = $1 ORDER BY s.at DESC, s.id DESC LIMIT 5000`, [eventId])).rows as Array<Record<string, unknown> & { at: Date; result: string; via: string | null; code: string; test: boolean }>;
  const real = all.filter((r) => !r.test), ok = real.filter((r) => r.result === 'ok');
  const tickets = (await pool.query(`SELECT (SELECT COUNT(*) FROM tickets WHERE event_id = $1 AND NOT void)::int
      + (SELECT COALESCE(SUM(people), 0) FROM external_tickets WHERE event_id = $1 AND NOT void)::int AS n`, [eventId])).rows[0].n as number;
  const okAt = ok.map((r) => r.at).sort((p, q) => p.getTime() - q.getTime());
  const summary = {
    tickets, inside: ok.length, passed: ok.length, passed_wfp: ok.filter((r) => r.code.startsWith('WFPT')).length,
    refused: real.length - ok.length, offline: real.filter((r) => r.via === 'offline').length, manual: real.filter((r) => r.via === 'manual').length,
    first_at: okAt.find((t) => t >= ev.starts_at) ?? null, last_at: okAt[okAt.length - 1] ?? null, before_start: okAt.filter((t) => t < ev.starts_at).length,
    tests: all.filter((r) => r.test).length,
  };
  // Chart: from the start of the event, minute by minute, until the last pass (or now while it is still going).
  const until = new Date(Math.min(Date.now(), Math.max(ev.starts_at.getTime(), (okAt[okAt.length - 1] ?? ev.starts_at).getTime() + 5 * 60000)));
  const timeline = perMinute(ev.starts_at, okAt.filter((t) => t >= ev.starts_at), until);
  const rows = real.filter((r) => !filter || (filter === 'ok' ? r.result === 'ok' : r.result !== 'ok')).slice(0, 300);
  const excludes = (await pool.query<{ value: string }>('SELECT value FROM analytics_excludes WHERE event_id = $1 ORDER BY created_at, value', [eventId])).rows.map((r) => r.value);
  res.json({ rows, summary, timeline, startsAt: ev.starts_at, excludes });
}));
admin.put('/api/admin/events/:id/excludes', wrap(async (req, res) => {
  const p = z.object({ text: z.string().max(20_000) }).safeParse(req.body);
  if (!p.success) return bad(res, 'Перевір список');
  const eventId = Number(req.params.id);
  const values = parseExcludes(p.data.text).slice(0, 500);
  await tx(async (c) => {
    await c.query('DELETE FROM analytics_excludes WHERE event_id = $1', [eventId]);
    if (values.length) await c.query('INSERT INTO analytics_excludes (event_id, value) SELECT $1, unnest($2::text[])', [eventId, values]);
  });
  res.json({ values });
}));

// ── Promo codes ────────────────────────────────────────────────────────────────
admin.get('/api/admin/promos', wrap(async (req, res) => {
  const eventId = Number(req.query.event) || null;
  const r = await pool.query(`SELECT p.id, p.code, p.event_id, e.title AS event_title, p.kind, p.value, p.max_uses, p.valid_until, p.active, p.note, p.created_at,
      u.email AS created_by,
      COUNT(o.id) FILTER (WHERE o.status = 'paid')::int AS paid,
      COUNT(o.id) FILTER (WHERE o.status IN ('pending', 'review'))::int AS pending,
      COALESCE(SUM(o.discount_uah) FILTER (WHERE o.status = 'paid'), 0)::int AS discount,
      COALESCE(SUM(o.total_uah) FILTER (WHERE o.status = 'paid'), 0)::int AS revenue
    FROM promo_codes p LEFT JOIN events e ON e.id = p.event_id LEFT JOIN users u ON u.id = p.created_by
    LEFT JOIN orders o ON o.promo_id = p.id
    WHERE ($1::int IS NULL OR p.event_id IS NULL OR p.event_id = $1)
    GROUP BY p.id, e.title, u.email ORDER BY p.created_at DESC`, [eventId]);
  res.json({ promos: r.rows });
}));
admin.post('/api/admin/promos', wrap(async (req, res) => {
  const p = z.object({
    code: z.string().optional(), kind: z.enum(['percent', 'amount']), value: z.number().int().positive().max(100_000),
    multi: z.boolean(), maxUses: z.number().int().positive().max(100_000).nullable().optional(),
    validUntil: z.string().datetime({ offset: true }).nullable().optional(), note: z.string().trim().max(200).default(''), eventId: z.number().int().nullable(),
  }).safeParse(req.body);
  if (!p.success) return bad(res, 'Перевір знижку й тип промокоду');
  const b = p.data;
  if (b.kind === 'percent' && b.value > 100) return bad(res, 'Знижка у відсотках — не більше 100');
  const typed = b.code?.trim() ? normalizeCode(b.code) : null;
  if (b.code?.trim() && !typed) return bad(res, 'Код: латинські літери, цифри й дефіс, від 3 до 30 символів');
  const maxUses = b.multi ? (b.maxUses ?? null) : 1;
  for (let attempt = 0; attempt < 5; attempt++) {
    const code = typed ?? randomCode(8);
    try {
      const r = await pool.query(`INSERT INTO promo_codes (code, event_id, kind, value, max_uses, valid_until, note, created_by)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id, code`, [code, b.eventId, b.kind, b.value, maxUses, b.validUntil ?? null, b.note, req.staff!.id]);
      res.status(201).json(r.rows[0]); return;
    } catch (e) {
      if ((e as { code?: string }).code !== '23505') throw e;
      if (typed) return bad(res, 'Такий промокод уже є', 409);
    }
  }
  return bad(res, 'Не вдалося згенерувати код, спробуй ще раз', 500);
}));
admin.post('/api/admin/promos/:id/active', wrap(async (req, res) => {
  const p = z.object({ active: z.boolean() }).safeParse(req.body);
  if (!p.success) return bad(res, 'bad request');
  await pool.query('UPDATE promo_codes SET active = $2 WHERE id = $1', [Number(req.params.id), p.data.active]);
  res.json({ ok: true });
}));

// ── Orders ─────────────────────────────────────────────────────────────────────
admin.get('/api/admin/orders', wrap(async (req, res) => {
  const eventId = Number(req.query.event) || null;
  const q = typeof req.query.q === 'string' && req.query.q.trim() ? '%' + req.query.q.trim().replace(/[\\%_]/g, (c) => '\\' + c) + '%' : null;
  const status = typeof req.query.status === 'string' && ['pending', 'paid', 'failed', 'expired', 'refunded'].includes(req.query.status) ? req.query.status : null;
  const r = await pool.query(`SELECT o.id, o.code, o.status, o.name, o.email, o.phone, o.total_uah, o.created_at, o.paid_at, o.refunded_at, o.source_last, o.source_first, o.heard,
      o.browser, o.device, o.mail_sent_at, o.mail_error, o.invoice_id, o.provider, e.title AS event,
      o.card_mask, o.card_last4, o.card_system, o.pay_method, o.card_bank, o.card_country, o.fail_reason, o.payment_info,
      o.subtotal_uah, o.discount_uah, (SELECT code FROM promo_codes WHERE id = o.promo_id) AS promo_code,
      -- Source as the funnel saw it (creative, UTM or referrer); older orders fall back to their link.
      COALESCE(a.source, CASE WHEN l.channel IS NOT NULL THEN l.channel WHEN l.slug IS NOT NULL THEN 'other' ELSE 'direct' END) AS src,
      COALESCE(a.content, l.utm_content, l.slug) AS src_content, a.campaign AS src_campaign, l.name AS link_name, lf.name AS first_link_name,
      (SELECT string_agg(t.name || ' × ' || i.qty, ', ') FROM order_items i JOIN ticket_types t ON t.id = i.ticket_type_id WHERE i.order_id = o.id) AS items,
      (SELECT COUNT(*) FROM tickets k WHERE k.order_id = o.id AND k.checked_in_at IS NOT NULL)::int AS checked_in
    FROM orders o JOIN events e ON e.id = o.event_id
    LEFT JOIN links l ON l.slug = o.source_last
    LEFT JOIN links lf ON lf.slug = o.source_first
    LEFT JOIN LATERAL (SELECT source, content, campaign FROM analytics_events x WHERE x.order_id = o.id ORDER BY x.id LIMIT 1) a ON true
    WHERE ($1::int IS NULL OR o.event_id = $1) AND ($3::text IS NULL OR o.status = $3)
      AND ($2::text IS NULL OR o.name ILIKE $2 OR o.email ILIKE $2 OR o.phone ILIKE $2 OR o.code ILIKE $2)
    ORDER BY o.created_at DESC LIMIT 500`, [eventId, q, status]);
  res.json({ orders: r.rows });
}));
admin.post('/api/admin/orders/:id/resend', wrap(async (req, res) => {
  const o = (await pool.query("SELECT status FROM orders WHERE id = $1", [req.params.id])).rows[0];
  if (!o || o.status !== 'paid') return bad(res, 'Надіслати можна лише оплачене замовлення');
  await deliver(String(req.params.id));
  const r = (await pool.query('SELECT mail_error FROM orders WHERE id = $1', [req.params.id])).rows[0];
  if (r.mail_error) return bad(res, 'Лист не пішов: ' + r.mail_error, 502);
  res.json({ ok: true });
}));
admin.post('/api/admin/orders/:id/refund', requireRole('owner'), wrap(async (req, res) => {
  const r = await refund(String(req.params.id));
  if (!r.ok) return bad(res, r.error!, 409);
  res.json({ ok: true });
}));

// ── Stats by source ────────────────────────────────────────────────────────────
const statsQuery = async (eventId: number) => {
  const sources = (await pool.query(`
    WITH c AS (SELECT l.slug, COUNT(*)::int AS clicks FROM clicks k JOIN links l ON l.id = k.link_id WHERE l.event_id = $1 GROUP BY l.slug),
         o AS (SELECT COALESCE(source_last, '') AS slug, COUNT(*)::int AS orders,
                      COUNT(*) FILTER (WHERE status IN ('paid', 'refunded'))::int AS paid_orders,
                      COALESCE(SUM(total_uah) FILTER (WHERE status = 'paid'), 0)::int AS revenue,
                      COUNT(*) FILTER (WHERE status = 'paid')::int AS paid
                 FROM orders WHERE event_id = $1 GROUP BY 1),
         f AS (SELECT COALESCE(source_first, '') AS slug, COUNT(*) FILTER (WHERE status = 'paid')::int AS first_paid FROM orders WHERE event_id = $1 GROUP BY 1)
    SELECT COALESCE(c.slug, o.slug, f.slug) AS slug, l.name, l.channel, COALESCE(c.clicks, 0) AS clicks, COALESCE(o.orders, 0) AS orders,
           COALESCE(o.paid, 0) AS paid, COALESCE(o.revenue, 0) AS revenue, COALESCE(f.first_paid, 0) AS first_paid
      FROM c FULL JOIN o ON o.slug = c.slug FULL JOIN f ON f.slug = COALESCE(c.slug, o.slug)
      LEFT JOIN links l ON l.slug = COALESCE(c.slug, o.slug, f.slug)
     ORDER BY revenue DESC, clicks DESC`, [eventId])).rows;
  const days = (await pool.query(`SELECT to_char(o.paid_at AT TIME ZONE 'Europe/Kyiv', 'YYYY-MM-DD') AS day, COUNT(DISTINCT o.id)::int AS orders,
      COUNT(k.id)::int AS entries
    FROM orders o LEFT JOIN tickets k ON k.order_id = o.id AND NOT k.void
    WHERE o.event_id = $1 AND o.status = 'paid' GROUP BY 1 ORDER BY 1`, [eventId])).rows;
  const types = (await pool.query(`SELECT t.name, t.kind, t.total, t.people, COALESCE(SUM(i.qty) FILTER (WHERE o.status = 'paid'), 0)::int AS sold,
      COALESCE(SUM(i.qty * i.unit_price_uah) FILTER (WHERE o.status = 'paid'), 0)::int AS revenue
    FROM ticket_types t LEFT JOIN order_items i ON i.ticket_type_id = t.id LEFT JOIN orders o ON o.id = i.order_id
    WHERE t.event_id = $1 GROUP BY t.id ORDER BY t.kind DESC, t.sort, t.id`, [eventId])).rows;
  const clicksByDay = (await pool.query(`SELECT to_char(k.created_at AT TIME ZONE 'Europe/Kyiv', 'YYYY-MM-DD') AS day, COUNT(*)::int AS clicks
    FROM clicks k JOIN links l ON l.id = k.link_id WHERE l.event_id = $1 GROUP BY 1 ORDER BY 1`, [eventId])).rows;
  const heard = (await pool.query(`SELECT heard, COUNT(*)::int AS n FROM orders WHERE event_id = $1 AND status = 'paid' AND heard IS NOT NULL GROUP BY 1 ORDER BY 2 DESC`, [eventId])).rows;
  const browsers = (await pool.query(`SELECT browser, COUNT(*)::int AS orders, COUNT(*) FILTER (WHERE status = 'paid')::int AS paid FROM orders WHERE event_id = $1 GROUP BY 1 ORDER BY 2 DESC`, [eventId])).rows;
  const totals = (await pool.query(`SELECT COUNT(*) FILTER (WHERE status = 'paid')::int AS paid, COALESCE(SUM(total_uah) FILTER (WHERE status = 'paid'), 0)::int AS revenue,
      (SELECT COUNT(*) FROM tickets k WHERE k.event_id = $1 AND NOT k.void)::int AS entries,
      (SELECT COUNT(*) FROM tickets k WHERE k.event_id = $1 AND k.checked_in_at IS NOT NULL)::int + (SELECT COALESCE(SUM(used), 0) FROM external_tickets WHERE event_id = $1)::int AS inside
    FROM orders WHERE event_id = $1`, [eventId])).rows[0];
  return { sources, days, clicksByDay, types, heard, browsers, totals };
};
admin.get('/api/admin/events/:id/stats', wrap(async (req, res) => { res.json(await statsQuery(Number(req.params.id))); }));

// Quote every cell and defuse spreadsheet formulas (=, +, -, @, tab, CR at the start).
const csvCell = (v: unknown) => { const s = v === null || v === undefined ? '' : v instanceof Date ? v.toISOString() : String(v); return `"${s.replace(/^([=+\-@\t\r])/, "'$1").replace(/"/g, '""')}"`; };
admin.get('/api/admin/events/:id/orders.csv', wrap(async (req, res) => {
  const r = await pool.query(`SELECT o.code, o.status, o.created_at, o.paid_at, o.name, o.email, o.phone, o.total_uah, o.source_last, o.source_first, o.heard, o.browser, o.device,
      o.subtotal_uah, o.discount_uah, (SELECT code FROM promo_codes WHERE id = o.promo_id) AS promo_code,
      o.card_mask, o.card_system, o.pay_method, o.card_bank, o.card_country, o.fail_reason, o.payment_info->>'approvalCode' AS approval_code, o.payment_info->>'rrn' AS rrn, o.payment_info->>'tranId' AS tran_id, a.source AS utm_source, a.content AS ad_name, a.campaign AS utm_campaign, l.name AS link_name,
      (SELECT string_agg(t.name || ' x ' || i.qty, ', ') FROM order_items i JOIN ticket_types t ON t.id = i.ticket_type_id WHERE i.order_id = o.id) AS items
    FROM orders o
    LEFT JOIN links l ON l.slug = o.source_last
    LEFT JOIN LATERAL (SELECT source, content, campaign FROM analytics_events x WHERE x.order_id = o.id ORDER BY x.id LIMIT 1) a ON true
    WHERE o.event_id = $1 ORDER BY o.created_at`, [Number(req.params.id)]);
  const cols = ['code', 'status', 'created_at', 'paid_at', 'name', 'email', 'phone', 'total_uah', 'subtotal_uah', 'discount_uah', 'promo_code', 'items', 'utm_source', 'ad_name', 'utm_campaign', 'link_name', 'source_last', 'source_first', 'heard',
    'browser', 'device', 'card_mask', 'card_system', 'pay_method', 'card_bank', 'card_country', 'approval_code', 'rrn', 'tran_id', 'fail_reason'];
  res.type('text/csv; charset=utf-8').set('Content-Disposition', 'attachment; filename="orders.csv"')
    .send('﻿' + [cols.join(','), ...r.rows.map((row) => cols.map((c) => csvCell(row[c])).join(','))].join('\n'));
}));

// ── Announcement to buyers (new venue, changed time) ───────────────────────────
// Same sender as the tickets email (MAIL_FROM through Resend). The organiser sets the list; a test goes to one address;
// the real send needs the count the organiser saw after checking the list, so a changed list is never sent blindly.
const Addr = z.array(z.string().max(200)).max(2000).default([]);
const ListBody = z.object({ list: Addr, buyers: z.boolean().default(false), exclude: Addr });
const LetterBody = z.object({ subject: z.string().trim().min(1).max(150), html: z.string().min(20).max(150_000) });
const paidEmails = async (eventId: number) =>
  (await pool.query<{ email: string }>("SELECT DISTINCT lower(email) AS email FROM orders WHERE event_id = $1 AND status = 'paid' AND email IS NOT NULL", [eventId])).rows.map((r) => r.email);
const recipientsFor = async (eventId: number, b: z.infer<typeof ListBody>) => {
  const buyers = b.buyers ? await paidEmails(eventId) : [];
  return { to: broadcastRecipients(buyers, b.list, b.exclude), buyers: buyers.length, invalid: invalidAddresses(b.list) };
};
let broadcasting = false; // one send at a time, so a double click cannot send twice

admin.post('/api/admin/events/:id/broadcast/preview', wrap(async (req, res) => {
  const p = ListBody.safeParse(req.body);
  if (!p.success) return bad(res, 'Перевір перелік адрес');
  const r = await recipientsFor(Number(req.params.id), p.data);
  res.json({ count: r.to.length, ...r });
}));
admin.post('/api/admin/events/:id/broadcast/test', wrap(async (req, res) => {
  const p = LetterBody.extend({ to: z.string().trim().toLowerCase().pipe(z.string().email()) }).safeParse(req.body);
  if (!p.success) return bad(res, 'Потрібні тема, лист і правильна адреса для тесту');
  const { subject, html, to } = p.data;
  try {
    await sendMail({ to, subject: `[Тест] ${subject}`, html, text: htmlToText(html) });
  } catch (e) { return bad(res, 'Лист не пішов: ' + (e as Error).message.slice(0, 200), 502); }
  console.log(`[broadcast] test by ${req.staff!.email} to ${to}: ${subject}`);
  res.json({ ok: true, to });
}));
admin.post('/api/admin/events/:id/broadcast/send', wrap(async (req, res) => {
  const p = ListBody.merge(LetterBody).extend({ count: z.number().int().positive() }).safeParse(req.body);
  if (!p.success) return bad(res, 'Потрібні тема, лист і перевірений перелік');
  const { to } = await recipientsFor(Number(req.params.id), p.data);
  if (!to.length) return bad(res, 'Перелік порожній');
  if (to.length !== p.data.count) return bad(res, `Перелік змінився: тепер ${to.length} адрес. Перевір його ще раз.`, 409);
  if (broadcasting) return bad(res, 'Розсилка вже йде, зачекай', 409);
  broadcasting = true;
  const failed: { to: string; error: string }[] = [];
  try {
    console.log(`[broadcast] send by ${req.staff!.email} to ${to.length}: ${p.data.subject}`);
    const text = htmlToText(p.data.html);
    for (const [i, addr] of to.entries()) {
      if (i && process.env.NODE_ENV !== 'test') await new Promise((r) => setTimeout(r, 600)); // under Resend's 2 requests a second
      try { await sendMail({ to: addr, subject: p.data.subject, html: p.data.html, text }); } catch (e) { failed.push({ to: addr, error: (e as Error).message.slice(0, 200) }); }
    }
  } finally { broadcasting = false; }
  console.log(`[broadcast] done: ${to.length - failed.length} sent, ${failed.length} failed`);
  res.json({ sent: to.length - failed.length, failed });
}));

// ── Door: tickets sold through WayForPay ─────────────────────────────────────────
admin.get('/api/admin/events/:id/external', wrap(async (req, res) => {
  const r = await pool.query('SELECT id, code, type, people, used, void, last_at FROM external_tickets WHERE event_id = $1 ORDER BY id', [Number(req.params.id)]);
  res.set('Cache-Control', 'no-store').json({ tickets: r.rows });
}));
/** Adds pasted tickets. Safe to repeat with a longer list: known tickets keep their passes and stay refunded if marked so. */
admin.post('/api/admin/events/:id/external', wrap(async (req, res) => {
  const p = z.object({ text: z.string().min(1).max(190_000) }).safeParse(req.body);
  if (!p.success) return bad(res, 'Встав список квитків');
  const eventId = Number(req.params.id);
  const types = (await pool.query<{ name: string; people: number }>('SELECT name, people FROM ticket_types WHERE event_id = $1', [eventId])).rows;
  const { tickets, skipped } = parseExternalList(p.data.text, types);
  if (!tickets.length) return bad(res, 'Номерів квитків WayForPay (WFPT…) у списку не знайдено');
  let added = 0;
  await tx(async (c) => {
    for (const t of tickets) {
      // A bare number pasted later must not turn a ticket for three into a single one.
      const r = await c.query<{ is_new: boolean }>(`INSERT INTO external_tickets AS x (event_id, code, type, people, email) VALUES ($1, $2, $3, $4, $5)
        ON CONFLICT (event_id, code) DO UPDATE SET type = COALESCE(NULLIF(EXCLUDED.type, ''), x.type), people = GREATEST(x.people, EXCLUDED.people),
          email = COALESCE(EXCLUDED.email, x.email) RETURNING (xmax = 0) AS is_new`,
        [eventId, t.code, t.type, t.people, t.email]);
      if (r.rows[0].is_new) added++;
    }
  });
  res.json({ found: tickets.length, people: tickets.reduce((n, t) => n + t.people, 0), added, skipped });
}));
admin.post('/api/admin/external/:id/void', wrap(async (req, res) => {
  const p = z.object({ void: z.boolean() }).safeParse(req.body);
  if (!p.success) return bad(res, 'bad request');
  await pool.query('UPDATE external_tickets SET void = $2 WHERE id = $1', [Number(req.params.id), p.data.void]);
  res.json({ ok: true });
}));

// ── Staff (owner only) ─────────────────────────────────────────────────────────
admin.get('/api/admin/users', requireRole('owner'), wrap(async (_req, res) => {
  res.json({ users: (await pool.query('SELECT id, email, role, created_at FROM users ORDER BY id')).rows });
}));
admin.post('/api/admin/users', requireRole('owner'), wrap(async (req, res) => {
  const p = z.object({ email: z.string().email(), password: z.string().min(10).max(200), role: z.enum(['admin', 'scanner']) }).safeParse(req.body);
  if (!p.success) return bad(res, 'Пошта й пароль від 10 символів');
  try {
    await pool.query('INSERT INTO users (email, password_hash, role) VALUES (lower($1), $2, $3)', [p.data.email, await hash(p.data.password), p.data.role]);
    res.status(201).json({ ok: true });
  } catch (e) {
    if ((e as { code?: string }).code === '23505') return bad(res, 'Такий користувач уже є', 409);
    throw e;
  }
}));
admin.delete('/api/admin/users/:id', requireRole('owner'), wrap(async (req, res) => {
  if (Number(req.params.id) === req.staff!.id) return bad(res, 'Себе видалити не можна');
  await pool.query("DELETE FROM users WHERE id = $1 AND role <> 'owner'", [Number(req.params.id)]);
  res.status(204).end();
}));

router.use(admin);
export default router;
