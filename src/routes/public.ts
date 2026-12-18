import path from 'path';
import { Router, type Request, type Response, type NextFunction } from 'express';
import rateLimit from 'express-rate-limit';
import QRCode from 'qrcode';
import { z } from 'zod';
import { config, isProd } from '../config';
import { pool } from '../db';
import { browserOf, deviceOf, refHost } from '../lib/ua';
import { closeUnpaid, confirmPaid, createOrder, quotePromo, getEvent, offerFor, syncIfStale } from '../services/orders';
import { fmtDate, loadOrderView } from '../services/mails';
import { isBot, SITE_EVENTS } from '../domain/attribution';
import { promoAllowed } from '../domain/promo';
import { recordSiteEvent } from '../services/analytics';

export const PUBLIC_DIR = path.join(__dirname, '..', '..', 'public');
const router = Router();
const wrap = (fn: (req: Request, res: Response) => Promise<unknown>) => (req: Request, res: Response, next: NextFunction) => { fn(req, res).catch(next); };

const SLUG = /^[a-z0-9-]{1,60}$/;
const COOKIE_DAYS = 30;
const cookieOpts = { httpOnly: false, sameSite: 'lax' as const, secure: isProd, maxAge: COOKIE_DAYS * 24 * 3600_000, path: '/' };

// ── Pages ──────────────────────────────────────────────────────────────────────
/** The event the site opens on: the nearest upcoming published one. */
const currentEventSlug = async (): Promise<string | null> => (await pool.query<{ slug: string }>(
  `SELECT slug FROM events WHERE status = 'published' ORDER BY (starts_at > now() - interval '6 hours') DESC, starts_at ASC LIMIT 1`)).rows[0]?.slug ?? null;
router.get('/', wrap(async (req, res) => {
  const slug = await currentEventSlug();
  const q = new URLSearchParams(req.query as Record<string, string>).toString();
  if (slug) res.redirect(302, `/e/${slug}${q ? '?' + q : ''}`);
  else res.sendFile(path.join(PUBLIC_DIR, 'soon.html'));
}));
router.get('/e/:slug', (_req, res) => res.sendFile(path.join(PUBLIC_DIR, 'event.html')));
router.get('/t/:token', (_req, res) => res.sendFile(path.join(PUBLIC_DIR, 'ticket.html')));

// ── Short tracking links: log the click, remember the source, go to the event page ─────────
const KEEP = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term'];
router.get('/go/:slug', wrap(async (req, res) => {
  const slug = String(req.params.slug).toLowerCase();
  const link = SLUG.test(slug) ? (await pool.query<{ id: number; event_slug: string | null }>(
    `SELECT l.id, e.slug AS event_slug FROM links l LEFT JOIN events e ON e.id = l.event_id WHERE l.slug = $1`, [slug])).rows[0] : undefined;
  if (!link) { res.redirect(302, '/'); return; }
  const ua = req.get('user-agent');
  // Link previews (Telegram, Slack, Facebook) open the link too: send them on without counting a click.
  if (isBot(ua)) { const ev = link.event_slug ?? await currentEventSlug(); res.redirect(302, ev ? `/e/${ev}` : '/'); return; }
  const params: Record<string, string | boolean> = {};
  for (const k of KEEP) { const v = req.query[k]; if (typeof v === 'string' && v) params[k] = v.slice(0, 100); }
  for (const k of ['fbclid', 'ttclid', 'gclid']) if (req.query[k]) params[k] = true;
  const visitor = typeof req.cookies?.wv_vid === 'string' && /^[\w-]{8,40}$/.test(req.cookies.wv_vid) ? req.cookies.wv_vid : null;
  const c = await pool.query<{ id: string }>(
    `INSERT INTO clicks (link_id, visitor, browser, device, referrer, params) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
    [link.id, visitor, browserOf(ua), deviceOf(ua), refHost(req.get('referer')), JSON.stringify(params)]);
  res.cookie('wv_last', slug, cookieOpts);
  if (!req.cookies?.wv_first) res.cookie('wv_first', slug, cookieOpts);
  const ev = link.event_slug ?? await currentEventSlug();
  const target = ev ? `/e/${ev}` : '/';
  // The source also travels in the URL: in-app browsers (Instagram, Telegram) may drop cookies.
  const q = new URLSearchParams({ src: slug, cid: c.rows[0].id });
  if (req.query.fbclid) q.set('fbclid', String(req.query.fbclid).slice(0, 500));
  for (const k of KEEP) if (typeof params[k] === 'string') q.set(k, params[k] as string);
  res.redirect(302, `${target}?${q}`);
}));

// ── Funnel events from the site ─────────────────────────────────────────────────
const short = z.string().max(120).nullish();
const SiteEventBody = z.object({
  name: z.enum(SITE_EVENTS),
  eventSlug: z.string().regex(SLUG),
  visitor: z.string().regex(/^[\w-]{8,40}$/).nullish(),
  touch: z.object({ link: z.string().regex(SLUG).nullish(), utm_source: short, utm_campaign: short, utm_content: short, ref: short }).nullish(),
  props: z.record(z.union([z.string().max(80), z.number(), z.null()])).refine((p) => Object.keys(p).length <= 8).optional(),
});
const eventLimiter = rateLimit({ windowMs: 60_000, max: process.env.NODE_ENV === 'test' ? 10_000 : 60, standardHeaders: true, legacyHeaders: false });
router.post('/api/t', eventLimiter, wrap(async (req, res) => {
  const ua = req.get('user-agent');
  const p = SiteEventBody.safeParse(req.body);
  if (!p.success || isBot(ua)) { res.status(204).end(); return; }
  await recordSiteEvent({ name: p.data.name, eventSlug: p.data.eventSlug, visitor: p.data.visitor ?? null, touch: p.data.touch ?? null,
    browser: browserOf(ua), device: deviceOf(ua), props: p.data.props ?? {} });
  res.status(204).end();
}));

// ── Event data ─────────────────────────────────────────────────────────────────
router.get('/api/events/:slug', wrap(async (req, res) => {
  const e = await getEvent(String(req.params.slug));
  if (!e || e.status === 'draft') { res.status(404).json({ error: 'Подію не знайдено' }); return; }
  const offer = await offerFor(e.id);
  const item = (i: NonNullable<typeof offer.wave>) => ({ id: i.id, name: i.name, info: i.info, people: i.people, price: i.price, low: i.low, promo: promoAllowed(i.kind), max: Math.min(e.order_limit ?? 10, 10) }); // never the exact number left
  res.set('Cache-Control', 'no-store').json({
    event: { slug: e.slug, brand: e.brand, title: e.title, startsAt: e.starts_at, when: fmtDate(e.starts_at), venue: e.venue, address: e.address,
      mapUrl: e.map_url, mapImage: e.map_image, mapPoint: e.map_lat !== null && e.map_lon !== null ? [e.map_lat, e.map_lon] : null, description: e.description, notes: e.notes, poster: e.poster_url, onSale: e.status === 'published', closedNote: e.closed_note || null },
    offer: { wave: offer.wave ? item(offer.wave) : null, extras: offer.extras.map(item), ladder: offer.ladder },
    seller: { contact: config.CONTACT_TELEGRAM, email: config.CONTACT_EMAIL },
  });
}));

// ── Checkout ───────────────────────────────────────────────────────────────────
const OrderBody = z.object({
  eventSlug: z.string().regex(SLUG),
  typeId: z.number().int().positive(),
  qty: z.number().int().min(1).max(10),
  name: z.string().trim().min(2).max(80),
  email: z.string().trim().email().max(120),
  phone: z.string().trim().regex(/^\+?[\d\s()-]{9,20}$/),
  heard: z.string().trim().max(40).optional(),
  agree: z.literal(true),
  source: z.object({
    last: z.string().regex(SLUG).optional(), first: z.string().regex(SLUG).optional(), clickId: z.number().int().positive().optional(),
  }).optional().catch(undefined),
  visitor: z.string().regex(/^[\w-]{8,40}$/).optional().catch(undefined),
  promo: z.string().trim().max(40).optional(),
});
// Per buyer (IP + email): a whole campus behind one NAT address must still be able to buy at the same time.
const orderLimiter = rateLimit({ windowMs: 10 * 60_000, max: config.NODE_ENV === 'test' ? 1000 : 15, standardHeaders: true, legacyHeaders: false,
  keyGenerator: (req) => `${req.ip}|${typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase().slice(0, 120) : ''}` });
const ipLimiter = rateLimit({ windowMs: 10 * 60_000, max: config.NODE_ENV === 'test' ? 5000 : 300, standardHeaders: true, legacyHeaders: false });

// Promo check on the checkout form. Limited per address so codes can't be guessed by brute force.
const promoLimiter = rateLimit({ windowMs: 10 * 60_000, max: config.NODE_ENV === 'test' ? 1000 : 20, standardHeaders: true, legacyHeaders: false,
  handler: (_req, res) => { res.status(429).json({ error: 'Забагато спроб. Зачекай кілька хвилин.' }); } });
router.post('/api/promo/check', promoLimiter, wrap(async (req, res) => {
  const p = z.object({ eventSlug: z.string().regex(SLUG), code: z.string().max(40), typeId: z.number().int().positive(), qty: z.number().int().min(1).max(10) }).safeParse(req.body);
  if (!p.success) { res.status(400).json({ error: 'Перевір промокод' }); return; }
  const q = await quotePromo(p.data.eventSlug, p.data.code, p.data.typeId, p.data.qty);
  if (!q.ok) { res.status(404).json({ error: q.error }); return; }
  res.json(q);
}));

router.post('/api/orders', ipLimiter, orderLimiter, wrap(async (req, res) => {
  const p = OrderBody.safeParse(req.body);
  if (!p.success) {
    const field = String(p.error.issues[0]?.path[0] ?? '');
    const msg: Record<string, string> = { name: 'Вкажи ім\'я', email: 'Перевір пошту', phone: 'Перевір телефон', agree: 'Потрібна згода з офертою' };
    res.status(400).json({ error: msg[field] ?? 'Перевір дані замовлення', field }); return;
  }
  const b = p.data;
  const ua = req.get('user-agent');
  const cookieSlug = (k: string) => (typeof req.cookies?.[k] === 'string' && SLUG.test(req.cookies[k]) ? req.cookies[k] : undefined);
  const r = await createOrder({
    eventSlug: b.eventSlug, typeId: b.typeId, qty: b.qty, name: b.name, email: b.email, phone: b.phone, heard: b.heard,
    sourceLast: b.source?.last ?? cookieSlug('wv_last'), sourceFirst: b.source?.first ?? cookieSlug('wv_first') ?? b.source?.last,
    clickId: b.source?.clickId, visitor: b.visitor, browser: browserOf(ua), device: deviceOf(ua), promo: b.promo || undefined,
  });
  if (!r.ok) { res.status(r.status).json({ error: r.error, field: r.field }); return; }
  res.status(201).json({ payUrl: r.payUrl, ticketUrl: `/t/${r.token}` });
}));

// ── Ticket page data ───────────────────────────────────────────────────────────
router.get('/api/tickets/:token', wrap(async (req, res) => {
  const t = String(req.params.token);
  if (!/^[\w-]{20,40}$/.test(t)) { res.status(404).json({ error: 'Не знайдено' }); return; }
  let o = await loadOrderView('token', t);
  if (!o) { res.status(404).json({ error: 'Не знайдено' }); return; }
  // The buyer is back from monobank and waiting: if the webhook is late, ask monobank ourselves.
  if (o.status === 'pending') { await syncIfStale(o.id); o = (await loadOrderView('token', t))!; }
  res.set('Cache-Control', 'no-store').json({
    code: o.code, status: o.status, name: o.name, email: o.email, total: o.total_uah,
    event: { slug: o.event.slug, title: o.event.title, when: fmtDate(o.event.starts_at), venue: o.event.venue, address: o.event.address, mapUrl: o.event.map_url },
    tickets: o.status === 'paid' ? o.tickets.filter((x) => !x.void).map((x) => ({ code: x.code, type: x.type, seq: x.seq, used: x.checked_in })) : [],
  });
}));

router.get('/qr/:code.png', wrap(async (req, res) => {
  const code = String(req.params.code);
  if (!/^[A-Z2-9]{14}$/.test(code)) { res.status(404).end(); return; }
  const png = await QRCode.toBuffer(`${config.PUBLIC_URL}/c/${code}`, { errorCorrectionLevel: 'M', margin: 2, width: 440 });
  res.set('Content-Type', 'image/png').set('Cache-Control', 'private, max-age=86400').send(png);
}));
// A scanned QR opened in a normal camera app: show the ticket code, nothing private.
router.get('/c/:code', (req, res) => {
  res.type('html').send(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Квиток</title><body style="background:#061316;color:#F1FFFF;font:18px system-ui;padding:24px">Це квиток Next Wave Party. Покажи цей QR на вході.<br><br><code>${String(req.params.code).replace(/[^A-Z0-9]/g, '')}</code></body>`);
});

// ── Test payments (only with FAKE_PAYMENTS=true: local development and end-to-end tests) ───────
if (config.FAKE_PAYMENTS) {
  router.get('/pay/fake/:token', (_req, res) => res.sendFile(path.join(PUBLIC_DIR, 'fake-pay.html')));
  router.post('/api/fake/:token/:result', wrap(async (req, res) => {
    const o = (await pool.query<{ id: string }>(`SELECT id FROM orders WHERE token = $1 AND provider = 'fake'`, [req.params.token])).rows[0];
    if (!o) { res.status(404).end(); return; }
    if (req.params.result === 'success') await confirmPaid(o.id);
    else await closeUnpaid(o.id, 'failed', 'declined');
    res.json({ ok: true });
  }));
}

export default router;
