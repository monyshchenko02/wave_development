-- Door log for the admin: how each scan was made and whose ticket it was.
ALTER TABLE scans
  ADD COLUMN via text,          -- camera | manual | more ("let one more in") | offline
  ADD COLUMN order_id uuid REFERENCES orders(id) ON DELETE SET NULL,
  ADD COLUMN ticket_type text,
  ADD COLUMN grp text;          -- "2 з 3" for a group ticket
CREATE INDEX scans_event_at_idx ON scans (event_id, at DESC);

-- Check-ins made before the funnel had the "came" step (the party is already on): one event per ticket that went in,
-- at its own time, credited to the source of the order like every other order event.
INSERT INTO analytics_events (name, event_id, visitor, order_id, source, content, campaign, link, browser, device, props, created_at)
SELECT 'checked_in', k.event_id, o.visitor, o.id,
       COALESCE(a.source, CASE WHEN l.channel IS NOT NULL THEN l.channel WHEN l.slug IS NOT NULL THEN 'other' ELSE 'direct' END),
       COALESCE(a.content, l.utm_content, l.slug), a.campaign, COALESCE(a.link, l.slug), o.browser, o.device,
       jsonb_build_object('order', o.code, 'total', o.total_uah, 'type', t.name, 'via', 'earlier'), k.checked_in_at
  FROM tickets k
  JOIN orders o ON o.id = k.order_id
  JOIN ticket_types t ON t.id = k.ticket_type_id
  LEFT JOIN links l ON l.slug = o.source_last
  LEFT JOIN LATERAL (SELECT source, content, campaign, link FROM analytics_events x WHERE x.order_id = o.id ORDER BY x.id LIMIT 1) a ON true
 WHERE k.checked_in_at IS NOT NULL;
