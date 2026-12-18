import { config } from '../config';
import { pool } from '../db';
import { resolveSource, STAGE, type FunnelEvent, type KnownLink, type SiteEvent, type Touch } from '../domain/attribution';

const ownHost = new URL(config.PUBLIC_URL).host;

const findLink = async (slug: string | null | undefined): Promise<KnownLink | null> => !slug ? null
  : (await pool.query<KnownLink>('SELECT slug, channel, utm_content FROM links WHERE slug = $1', [slug])).rows[0] ?? null;

/** An event from the site. Unknown event pages are ignored. */
export const recordSiteEvent = async (e: { name: SiteEvent; eventSlug: string; visitor: string | null; touch: Touch | null; browser: string; device: string;
  props: Record<string, string | number | null> }): Promise<void> => {
  const ev = (await pool.query<{ id: number }>('SELECT id FROM events WHERE slug = $1', [e.eventSlug])).rows[0];
  if (!ev) return;
  const s = resolveSource(e.touch, await findLink(e.touch?.link), ownHost);
  await pool.query(`INSERT INTO analytics_events (name, event_id, visitor, source, content, campaign, link, browser, device, props)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [e.name, ev.id, e.visitor, s.source, s.content, s.campaign, s.link, e.browser, e.device, JSON.stringify(e.props)]);
};

/**
 * An order event from the server. The source is copied from this browser's last event on the site, so a payment
 * is credited to the creative that brought the buyer; without one, from the order's link. Never breaks a payment.
 */
export const trackOrder = (name: Exclude<FunnelEvent, SiteEvent>, orderId: string, props: Record<string, string | number | null> = {}): void => {
  pool.query(
    `INSERT INTO analytics_events (name, event_id, visitor, order_id, source, content, campaign, link, browser, device, props)
     SELECT $1, o.event_id, o.visitor, o.id,
            COALESCE(a.source, CASE WHEN l.channel IS NOT NULL THEN l.channel WHEN l.slug IS NOT NULL THEN 'other' ELSE 'direct' END),
            COALESCE(a.content, l.utm_content, l.slug), a.campaign, COALESCE(a.link, l.slug), o.browser, o.device,
            jsonb_build_object('order', o.code, 'total', o.total_uah) || $3::jsonb
       FROM orders o
       LEFT JOIN links l ON l.slug = o.source_last
       LEFT JOIN LATERAL (SELECT source, content, campaign, link FROM analytics_events x
                           WHERE o.visitor IS NOT NULL AND x.visitor = o.visitor AND x.event_id = o.event_id AND x.order_id IS NULL
                           ORDER BY x.id DESC LIMIT 1) a ON true
      WHERE o.id = $2`,
    [name, orderId, JSON.stringify(props)],
  ).catch((err) => console.error('analytics: track failed', name, (err as Error).message));
};

export type FunnelRow = { source: string | null; content: string | null; visitors: number; selected: number; checkout: number; payment: number; paid: number; came: number; revenue: number };

/**
 * Funnel for one event since a moment: every visitor counted once, at the furthest step they reached,
 * and credited to the source of their latest event. Grouped by channel and by channel + creative.
 */
export const funnel = async (eventId: number, since: Date | null): Promise<{ total: FunnelRow; channels: FunnelRow[]; creatives: FunnelRow[] }> => {
  const stage = Object.entries(STAGE).map(([n, s]) => `WHEN '${n}' THEN ${s}`).join(' ');
  const r = await pool.query<FunnelRow & { g: number }>(`
    -- The team's test passes (admin list of emails, order numbers, ticket codes) don't count as "came".
    WITH test_orders AS (SELECT o.id FROM orders o JOIN analytics_excludes x ON x.event_id = o.event_id
                          WHERE x.event_id = $1 AND (x.value = lower(o.email) OR x.value = lower(o.code)
                                OR EXISTS (SELECT 1 FROM tickets k WHERE k.order_id = o.id AND lower(k.code) = x.value))),
    e AS (SELECT * FROM analytics_events WHERE event_id = $1 AND ($2::timestamptz IS NULL OR created_at >= $2)
            AND NOT (name = 'checked_in' AND order_id IN (SELECT id FROM test_orders))),
    v AS (SELECT COALESCE(visitor, 'e' || id) AS vk, MAX(CASE name ${stage} ELSE 0 END) AS st,
                 COALESCE(SUM((props->>'total')::int) FILTER (WHERE name = 'order_paid'), 0) AS rev,
                 (array_agg(source ORDER BY id DESC))[1] AS source, (array_agg(content ORDER BY id DESC))[1] AS content
            FROM e GROUP BY 1)
    SELECT source, content, GROUPING(source, content)::int AS g, COUNT(*)::int AS visitors,
           COUNT(*) FILTER (WHERE st >= 2)::int AS selected, COUNT(*) FILTER (WHERE st >= 3)::int AS checkout,
           COUNT(*) FILTER (WHERE st >= 4)::int AS payment, COUNT(*) FILTER (WHERE st >= 5)::int AS paid, COUNT(*) FILTER (WHERE st >= 6)::int AS came, SUM(rev)::int AS revenue
      FROM v GROUP BY GROUPING SETS ((), (source), (source, content))
     ORDER BY revenue DESC, paid DESC, visitors DESC`, [eventId, since]);
  const empty: FunnelRow = { source: null, content: null, visitors: 0, selected: 0, checkout: 0, payment: 0, paid: 0, came: 0, revenue: 0 };
  const strip = ({ g: _g, ...row }: FunnelRow & { g: number }) => row;
  return {
    total: strip(r.rows.find((x) => x.g === 3) ?? { ...empty, g: 3 }),
    channels: r.rows.filter((x) => x.g === 1).map(strip),
    creatives: r.rows.filter((x) => x.g === 0).map(strip),
  };
};

/** Latest events for the live log in the admin. */
export const latestEvents = async (eventId: number, name: string | null, limit = 150) => (await pool.query(
  `SELECT a.id, a.name, a.created_at, a.visitor, a.source, a.content, a.link, a.browser, a.device, a.props, l.name AS link_name,
          COALESCE(oe.email, ov.email) AS email
     FROM analytics_events a LEFT JOIN links l ON l.slug = a.link
     -- The person's email once they typed it and went to pay (any order status), for every event from that browser.
     LEFT JOIN orders oe ON oe.id = a.order_id
     LEFT JOIN LATERAL (SELECT email FROM orders o WHERE a.visitor IS NOT NULL AND o.visitor = a.visitor ORDER BY o.created_at DESC LIMIT 1) ov ON true
    WHERE a.event_id = $1 AND ($2::text IS NULL OR a.name = $2) ORDER BY a.id DESC LIMIT $3`, [eventId, name, limit])).rows;
