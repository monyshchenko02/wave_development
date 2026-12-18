import type { PoolClient } from 'pg';
import { config } from '../config';
import { pool, tx } from '../db';
import { buildOffer, checkOrder, type Offer, type TypeRow } from '../domain/pricing';
import { alert } from '../lib/alert';
import { orderCode, ticketCode, token } from '../lib/codes';
import { logEvent } from '../lib/log';
import { trackOrder } from './analytics';
import { applyPromo, checkPromo, normalizeCode, promoAllowed, PROMO_MESSAGES, type PromoRow } from '../domain/promo';
import { cardDetails } from '../domain/payment';
import * as mono from '../lib/monobank';
import { sendTicketsMail } from './mails';

type Q = Pick<PoolClient, 'query'>;

export interface EventRow {
  id: number; slug: string; title: string; starts_at: Date; venue: string; address: string; map_url: string | null; map_image: string | null; map_lat: number | null; map_lon: number | null;
  description: string; notes: string; poster_url: string | null; status: 'draft' | 'published' | 'closed';
  provider: 'monobank' | 'fake'; order_limit: number | null; capacity: number | null; brand: string; closed_note: string;
}

export const getEvent = async (slug: string): Promise<EventRow | null> => {
  const r = await pool.query<EventRow>(
    `SELECT e.*, b.name AS brand FROM events e JOIN brands b ON b.id = e.brand_id WHERE e.slug = $1`, [slug]);
  return r.rows[0] ?? null;
};

/**
 * Ticket types with how many are taken: paid, plus every unpaid order that is still pending. A pending order
 * keeps its seats until monobank gives a final answer (the sweep settles it): a payment that is still being
 * confirmed after the hold ran out must not lose its seat to someone else.
 */
export const loadTypes = async (q: Q, eventId: number, lock = false): Promise<TypeRow[]> => {
  if (lock) await q.query('SELECT id FROM ticket_types WHERE event_id = $1 ORDER BY id FOR UPDATE', [eventId]);
  const r = await q.query<TypeRow>(
    `SELECT t.*, COALESCE(u.used, 0)::int AS used
       FROM ticket_types t
       LEFT JOIN (
         SELECT i.ticket_type_id, SUM(i.qty) AS used
           FROM order_items i JOIN orders o ON o.id = i.order_id
          WHERE o.event_id = $1 AND o.status IN ('paid', 'pending', 'review')
          GROUP BY i.ticket_type_id
       ) u ON u.ticket_type_id = t.id
      WHERE t.event_id = $1`, [eventId]);
  return r.rows;
};

export const offerFor = async (eventId: number): Promise<Offer> => buildOffer(await loadTypes(pool, eventId), new Date());

export interface OrderInput {
  eventSlug: string; typeId: number; qty: number; name: string; email: string; phone: string; heard?: string;
  sourceLast?: string; sourceFirst?: string; clickId?: number; visitor?: string; browser: string; device: string;
  promo?: string;
}
export type CreateResult = { ok: true; payUrl: string; token: string } | { ok: false; status: number; error: string; field?: string };

const REASONS: Record<string, string> = {
  not_on_sale: 'Ця хвиля вже закрилась. Онови сторінку: там актуальна ціна.',
  sold_out: 'Стільки квитків уже немає. Зменш кількість або онови сторінку.',
  too_many: 'Забагато квитків в одному замовленні.',
  bad_qty: 'Невірна кількість.',
  capacity: 'Зал заповнений: стільки квитків уже немає.',
  pending: 'У тебе вже є неоплачене замовлення. Заверши оплату або зачекай 15 хвилин.',
};
/** Unpaid orders one buyer (email or browser) may hold at once for an event. */
const MAX_PENDING = 2;

/**
 * Create an order and hold the seats atomically: the event's ticket types are locked for the duration of the
 * check-and-insert, so two buyers can never take the same last seats. The payment invoice is created after
 * the hold; if that fails, the order is marked failed and the hold is released.
 */
/** A promo code with how many times it is taken (paid, or being paid like a held seat). `lock` for the order transaction. */
const loadPromo = async (q: Q, code: string, lock = false): Promise<PromoRow | null> => {
  const p = (await q.query<Omit<PromoRow, 'used'>>(`SELECT id, code, event_id, kind, value, max_uses, valid_until, active FROM promo_codes WHERE code = $1${lock ? ' FOR UPDATE' : ''}`, [code])).rows[0];
  if (!p) return null;
  const u = await q.query<{ n: number }>(`SELECT COUNT(*)::int AS n FROM orders WHERE promo_id = $1 AND status IN ('paid', 'pending', 'review')`, [p.id]);
  return { ...p, used: u.rows[0].n };
};

/** For the checkout form: is this code good for this order, and what does it give. Nothing is reserved. */
export const quotePromo = async (eventSlug: string, rawCode: string, typeId: number, qty: number):
  Promise<{ ok: true; code: string; kind: string; value: number; subtotal: number; discount: number; total: number } | { ok: false; error: string }> => {
  const code = normalizeCode(rawCode);
  const event = await getEvent(eventSlug);
  if (!event) return { ok: false, error: 'Подію не знайдено.' };
  if (!code) return { ok: false, error: PROMO_MESSAGES.not_found };
  const promo = await loadPromo(pool, code);
  const why = checkPromo(promo, event.id, new Date());
  if (why || !promo) return { ok: false, error: PROMO_MESSAGES[why ?? 'not_found'] };
  const offer = await offerFor(event.id);
  const item = offer.wave?.id === typeId ? offer.wave : offer.extras.find((e) => e.id === typeId);
  if (!item) return { ok: false, error: REASONS.not_on_sale };
  if (!promoAllowed(item.kind)) return { ok: false, error: PROMO_MESSAGES.not_for_type };
  const subtotal = item.price * Math.max(1, Math.min(qty, 10));
  return { ok: true, code, kind: promo.kind, value: promo.value, subtotal, ...applyPromo(subtotal, promo) };
};

export const createOrder = async (input: OrderInput): Promise<CreateResult> => {
  let o = input;
  const event = await getEvent(o.eventSlug);
  if (!event || event.status !== 'published') return { ok: false, status: 404, error: 'Подію не знайдено або продаж закрито.' };
  if (event.provider === 'fake' && !config.FAKE_PAYMENTS) return { ok: false, status: 503, error: 'Оплата ще не підключена.' };
  if (event.starts_at.getTime() + 6 * 3600_000 < Date.now()) return { ok: false, status: 410, error: 'Подія вже минула.' };

  const held = await tx(async (c) => {
    const offer = buildOffer(await loadTypes(c, event.id, true), new Date());
    const types = await loadTypes(c, event.id);
    const chk = checkOrder(offer, o.typeId, o.qty, event.order_limit);
    if (!chk.ok) return { error: REASONS[chk.reason] };
    if (event.capacity !== null) {
      const people = types.reduce((n, t) => n + t.used * t.people, 0);
      if (people + o.qty * chk.item.people > event.capacity) return { error: REASONS.capacity };
    }
    const mine = await c.query(`SELECT COUNT(*)::int AS n FROM orders WHERE event_id = $1 AND status = 'pending'
      AND (lower(email) = lower($2) OR ($3::text IS NOT NULL AND visitor = $3))`, [event.id, o.email, o.visitor ?? null]);
    if (mine.rows[0].n >= MAX_PENDING) return { error: REASONS.pending };
    // Only known links count as a source: a hand-made ?src=… must not invent a channel in the report.
    const known = await c.query<{ slug: string }>('SELECT slug FROM links WHERE slug = ANY($1)', [[o.sourceLast, o.sourceFirst].filter(Boolean)]);
    const ok = (x?: string) => (x && known.rows.some((r) => r.slug === x) ? x : undefined);
    o = { ...o, sourceLast: ok(o.sourceLast), sourceFirst: ok(o.sourceFirst) ?? ok(o.sourceLast) };
    const subtotal = chk.item.price * o.qty;
    // Promo: locked like the ticket types, so a single-use code can't be taken by two orders at once.
    let promo: PromoRow | null = null;
    if (o.promo && !promoAllowed(chk.item.kind)) return { error: PROMO_MESSAGES.not_for_type, field: 'promo' };
    if (o.promo) {
      const code = normalizeCode(o.promo);
      promo = code ? await loadPromo(c, code, true) : null;
      const why = checkPromo(promo, event.id, new Date());
      if (why) return { error: PROMO_MESSAGES[why], field: 'promo' };
    }
    const { discount, total } = promo ? applyPromo(subtotal, promo) : { discount: 0, total: subtotal };
    const r = await c.query<{ id: string; code: string; token: string }>(
      `INSERT INTO orders (code, token, event_id, name, email, phone, total_uah, provider, hold_until,
                           source_last, source_first, click_id, heard, visitor, browser, device, promo_id, subtotal_uah, discount_uah)
       VALUES ($1, $2, $3, $4, lower($5), $6, $7, $8, now() + make_interval(mins => $9), $10, $11, $12, $13, $14, $15, $16, $17, $18, $19)
       RETURNING id, code, token`,
      [orderCode(), token(), event.id, o.name, o.email, o.phone, total, event.provider, config.HOLD_MINUTES,
        o.sourceLast ?? null, o.sourceFirst ?? null, o.clickId ?? null, o.heard ?? null, o.visitor ?? null, o.browser, o.device,
        promo?.id ?? null, subtotal, discount]);
    await c.query('INSERT INTO order_items (order_id, ticket_type_id, qty, unit_price_uah) VALUES ($1, $2, $3, $4)',
      [r.rows[0].id, chk.item.id, o.qty, chk.item.price]);
    return { order: r.rows[0], item: chk.item, total, discount, promo: promo?.code ?? null };
  });
  if ('error' in held) return { ok: false, status: 409, error: held.error!, field: held.field };
  const { order, item, total, discount, promo } = held;
  logEvent('order_created', { order: order.code, party: event.slug, type: item.name, qty: o.qty, total, discount, promo, source: o.sourceLast ?? null, browser: o.browser, provider: event.provider });

  // 100% promo (an invitation): nothing to pay, the tickets are issued right away.
  if (total === 0) {
    await pool.query("UPDATE orders SET provider = 'free' WHERE id = $1", [order.id]);
    trackOrder('order_created', order.id, { type: item.name, qty: o.qty, promo });
    await confirmPaid(order.id);
    return { ok: true, payUrl: `${config.PUBLIC_URL}/t/${order.token}`, token: order.token };
  }

  if (event.provider === 'fake') {
    const payUrl = `${config.PUBLIC_URL}/pay/fake/${order.token}`;
    await pool.query('UPDATE orders SET page_url = $2 WHERE id = $1', [order.id, payUrl]);
    trackOrder('order_created', order.id, { type: item.name, qty: o.qty, promo });
    return { ok: true, payUrl, token: order.token };
  }
  try {
    const inv = await mono.createInvoice({
      amountUah: total, reference: order.code,
      destination: `Квиток на ${event.title}, ${item.name} × ${o.qty}. Замовлення ${order.code}`,
      redirectUrl: `${config.PUBLIC_URL}/t/${order.token}`,
      webhookUrl: `${config.PUBLIC_URL}/api/mono/webhook`,
      validitySec: config.HOLD_MINUTES * 60,
      // With a discount the basket is one line at the paid amount, so it always adds up to the invoice.
      basket: discount ? [{ name: `${event.title}: ${item.name} × ${o.qty}, промокод ${promo}`, qty: 1, sum: total }]
        : [{ name: `${event.title}: ${item.name}`, qty: o.qty, sum: item.price }],
    });
    await pool.query('UPDATE orders SET invoice_id = $2, page_url = $3 WHERE id = $1', [order.id, inv.invoiceId, inv.pageUrl]);
    trackOrder('order_created', order.id, { type: item.name, qty: o.qty, promo });
    return { ok: true, payUrl: inv.pageUrl, token: order.token };
  } catch (e) {
    await pool.query("UPDATE orders SET status = 'failed' WHERE id = $1", [order.id]);
    logEvent('invoice_failed', { order: order.code, error: (e as Error).message.slice(0, 200) });
    void alert(`Не вдалося створити рахунок monobank: ${(e as Error).message}`, 'mono-create');
    return { ok: false, status: 502, error: 'Оплата зараз недоступна. Спробуй за хвилину.' };
  }
};

/** Mark paid and issue tickets, exactly once. Safe to call repeatedly (webhook retries, sweeps). */
export const confirmPaid = async (orderId: string): Promise<boolean> => {
  const done = await tx(async (c) => {
    const r = await c.query<{ id: string; event_id: number; code: string; total_uah: number; source_last: string | null }>(
      `UPDATE orders SET status = 'paid', paid_at = now()
        WHERE id = $1 AND status IN ('pending', 'expired', 'failed')
        RETURNING id, event_id, code, total_uah, source_last`, [orderId]);
    const o = r.rows[0];
    if (!o) return null;
    const items = await c.query<{ ticket_type_id: number; qty: number; people: number }>(
      `SELECT i.ticket_type_id, i.qty, t.people FROM order_items i JOIN ticket_types t ON t.id = i.ticket_type_id WHERE i.order_id = $1`, [orderId]);
    let seq = 0;
    for (const it of items.rows) {
      for (let k = 0; k < it.qty * it.people; k++) {
        seq++;
        await c.query(`INSERT INTO tickets (code, order_id, event_id, ticket_type_id, seq, of_group) VALUES ($1, $2, $3, $4, $5, $6)`,
          [ticketCode(), orderId, o.event_id, it.ticket_type_id, seq, it.people]);
      }
    }
    return { ...o, tickets: seq };
  });
  if (!done) return false;
  logEvent('order_paid', { order: done.code, total: done.total_uah, tickets: done.tickets, source: done.source_last });
  trackOrder('order_paid', orderId, { tickets: done.tickets });
  await deliver(orderId);
  return true;
};

/** Pending order that will not be paid: free the seats and note it in the funnel (once, by the status change). */
export const closeUnpaid = async (orderId: string, status: 'failed' | 'expired', reason: string): Promise<void> => {
  const r = await pool.query(`UPDATE orders SET status = $2 WHERE id = $1 AND status = 'pending'`, [orderId, status]);
  if (r.rowCount) trackOrder('payment_failed', orderId, { reason });
};

const codeOf = async (orderId: string) => (await pool.query<{ code: string }>('SELECT code FROM orders WHERE id = $1', [orderId])).rows[0]?.code ?? orderId;

/** Send (or resend) the tickets email; failures are recorded and alerted, the sweep retries. */
export const deliver = async (orderId: string): Promise<void> => {
  try {
    await sendTicketsMail(orderId);
    await pool.query('UPDATE orders SET mail_sent_at = now(), mail_error = NULL WHERE id = $1', [orderId]);
    logEvent('tickets_mail_sent', { order: await codeOf(orderId) });
  } catch (e) {
    await pool.query('UPDATE orders SET mail_error = $2 WHERE id = $1', [orderId, (e as Error).message.slice(0, 300)]);
    logEvent('tickets_mail_failed', { order: await codeOf(orderId), error: (e as Error).message.slice(0, 200) });
    void alert(`Оплата пройшла, але лист з квитком не надіслано (замовлення ${orderId}): ${(e as Error).message}`, 'mail-' + orderId);
  }
};

/** Apply the real invoice state from monobank (never from the webhook body). Returns monobank's status. */
export const syncInvoice = async (invoiceId: string, verified = true): Promise<mono.InvoiceStatus | null> => {
  const o = (await pool.query<{ id: string; status: string; total_uah: number }>('SELECT id, status, total_uah FROM orders WHERE invoice_id = $1', [invoiceId])).rows[0];
  const st = await mono.invoiceStatus(invoiceId);
  await pool.query('INSERT INTO payment_events (order_id, invoice_id, status, verified) VALUES ($1, $2, $3, $4)', [o?.id ?? null, invoiceId, st.status, verified]);
  logEvent('invoice_status', { order: o ? await codeOf(o.id) : null, status: st.status, known: Boolean(o) });
  if (!o) return st.status;
  const card = cardDetails(st);
  await pool.query(`UPDATE orders SET synced_at = now(), card_mask = COALESCE($2, card_mask), card_last4 = COALESCE($3, card_last4),
      card_system = COALESCE($4, card_system), pay_method = COALESCE($5, pay_method), card_bank = COALESCE($6, card_bank),
      card_country = COALESCE($7, card_country), fail_reason = COALESCE($8, fail_reason),
      payment_info = COALESCE(payment_info, '{}'::jsonb) || COALESCE($9::jsonb, '{}'::jsonb) WHERE id = $1`,
    [o.id, card.mask, card.last4, card.system, card.method, card.bank, card.country,
      typeof st.failureReason === 'string' ? st.failureReason.slice(0, 200) : null, card.info ? JSON.stringify(card.info) : null]);
  if (st.status === 'success') {
    if (st.amount !== o.total_uah * 100) {
      // Money taken but not the amount we asked for: park it for a human, the sweep leaves 'review' alone.
      await pool.query("UPDATE orders SET status = 'review' WHERE id = $1 AND status IN ('pending', 'expired', 'failed')", [o.id]);
      void alert(`Сума оплати не збігається із замовленням ${o.id}: ${st.amount / 100} грн замість ${o.total_uah}. Замовлення на перевірці.`);
      return st.status;
    }
    await confirmPaid(o.id);
  } else if (st.status === 'failure') {
    await closeUnpaid(o.id, 'failed', 'declined');
  } else if (st.status === 'expired') {
    await closeUnpaid(o.id, 'expired', 'expired');
  } else if (st.status === 'reversed') {
    await markRefunded(o.id);
  }
  return st.status;
};

/** The ticket page asks while the buyer waits: check with monobank at most every 10 seconds per order. */
export const syncIfStale = async (orderId: string): Promise<void> => {
  const r = await pool.query<{ invoice_id: string }>(
    `UPDATE orders SET synced_at = now() WHERE id = $1 AND status = 'pending' AND provider = 'monobank' AND invoice_id IS NOT NULL
       AND created_at < now() - interval '15 seconds' AND (synced_at IS NULL OR synced_at < now() - interval '10 seconds')
     RETURNING invoice_id`, [orderId]);
  if (r.rows[0]) await syncInvoice(r.rows[0].invoice_id).catch((e) => console.error('sync', orderId, e));
};

const markRefunded = (orderId: string) => tx(async (c) => {
  const r = await c.query("UPDATE orders SET status = 'refunded', refunded_at = now() WHERE id = $1 AND status = 'paid'", [orderId]);
  if (!r.rowCount) return false;
  await c.query('UPDATE tickets SET void = true WHERE order_id = $1', [orderId]);
  return true;
});

/**
 * Full refund from the admin: the order is claimed first (so a double click can't refund twice), then money
 * goes back through monobank; if monobank refuses, the order returns to 'paid'.
 */
export const refund = async (orderId: string): Promise<{ ok: boolean; error?: string }> => {
  const claimed = (await pool.query<{ provider: string; invoice_id: string | null; code: string }>(
    `UPDATE orders SET status = 'refunded', refunded_at = now() WHERE id = $1 AND status = 'paid' RETURNING provider, invoice_id, code`, [orderId])).rows[0];
  if (!claimed) return { ok: false, error: 'Повернути можна лише оплачене замовлення' };
  const undo = () => pool.query("UPDATE orders SET status = 'paid', refunded_at = NULL WHERE id = $1 AND status = 'refunded'", [orderId]);
  if (claimed.provider === 'monobank') {
    if (!claimed.invoice_id) { await undo(); return { ok: false, error: 'Немає рахунку monobank' }; }
    try {
      const r = await mono.cancelInvoice(claimed.invoice_id, `refund-${claimed.code}`);
      if (r.status === 'failure') { await undo(); return { ok: false, error: 'monobank відхилив повернення' }; }
    } catch (e) { await undo(); return { ok: false, error: `monobank: ${(e as Error).message}` }; }
  }
  await pool.query('UPDATE tickets SET void = true WHERE order_id = $1', [orderId]);
  logEvent('order_refunded', { order: claimed.code });
  return { ok: true };
};

/**
 * Every minute: ask monobank about unpaid orders (a lost webhook must not leave a paid buyer waiting), expire
 * holds that ran out without a payment in progress, and retry tickets emails that failed.
 */
let sweeping = false;
export const sweep = async (): Promise<void> => {
  if (sweeping) return;
  sweeping = true;
  try {
    const due = await pool.query<{ id: string; invoice_id: string | null; provider: string; over: boolean }>(
      `SELECT id, invoice_id, provider, (hold_until < now()) AS over FROM orders
        WHERE status = 'pending' AND created_at < now() - interval '2 minutes'
          AND (synced_at IS NULL OR synced_at < now() - interval '1 minute') ORDER BY created_at LIMIT 50`);
    for (const o of due.rows) {
      try {
        if (o.provider === 'monobank' && o.invoice_id) {
          const st = await syncInvoice(o.invoice_id);
          // Not paid and nobody is paying right now: close the invoice and free the seats.
          if (o.over && (st === 'created' || st === null)) {
            await mono.removeInvoice(o.invoice_id).catch(() => undefined);
            await closeUnpaid(o.id, 'expired', 'not_paid');
            logEvent('order_expired', { order: await codeOf(o.id) });
          }
          if (o.over && (st === 'processing' || st === 'hold')) void alert(`Оплата замовлення ${o.id} довго в стані ${st}`, 'slow-' + o.id);
        } else if (o.over || !o.invoice_id) {
          if (o.over) await closeUnpaid(o.id, 'expired', 'not_paid');
        }
      } catch (e) { console.error('sweep', o.id, e); }
    }
    const unsent = await pool.query<{ id: string }>(
      `SELECT id FROM orders WHERE status = 'paid' AND mail_sent_at IS NULL AND paid_at < now() - interval '2 minutes' AND paid_at > now() - interval '2 days' LIMIT 20`);
    for (const o of unsent.rows) await deliver(o.id);
  } finally { sweeping = false; }
};

/** Orders paid before card details were kept: ask monobank once, so the admin shows the card for them too. */
export const backfillCards = async (): Promise<void> => {
  const r = await pool.query<{ invoice_id: string }>(`SELECT invoice_id FROM orders
    WHERE provider = 'monobank' AND invoice_id IS NOT NULL AND card_last4 IS NULL AND status IN ('paid', 'refunded', 'review')
    ORDER BY created_at DESC LIMIT 100`);
  for (const o of r.rows) await syncInvoice(o.invoice_id).catch((e) => console.error('backfill', (e as Error).message));
};

export const startSweeper = () => {
  const run = () => { sweep().catch((e) => console.error('sweep failed', e)); };
  setTimeout(() => { backfillCards().catch((e) => console.error('backfill failed', e)); }, 15_000).unref();
  setInterval(run, 60_000).unref();
};
