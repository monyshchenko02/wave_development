/** Funnel events and how a visit is credited to a source. Pure functions, tested in attribution.test.ts. */
export const SITE_EVENTS = ['page_view', 'ticket_select', 'checkout_open'] as const;
export const SERVER_EVENTS = ['order_created', 'order_paid', 'payment_failed', 'checked_in'] as const;
export type SiteEvent = (typeof SITE_EVENTS)[number];
export type FunnelEvent = SiteEvent | (typeof SERVER_EVENTS)[number];

/** Funnel step each event proves: a visitor who opened checkout also chose a ticket, even without tapping one. */
export const STAGE: Record<FunnelEvent, number> = { page_view: 1, ticket_select: 2, checkout_open: 3, order_created: 4, payment_failed: 4, order_paid: 5, checked_in: 6 };

export type Touch = { link?: string | null; utm_source?: string | null; utm_campaign?: string | null; utm_content?: string | null; ref?: string | null };
export type KnownLink = { slug: string; channel: string | null; utm_content: string | null };
export type Source = { source: string; content: string | null; campaign: string | null; link: string | null };

const clean = (v: unknown, max = 60): string | null => {
  if (typeof v !== 'string') return null;
  const s = v.trim().toLowerCase().replace(/[^\p{L}\p{N}._ -]+/gu, '').replace(/\s+/g, '-').slice(0, max);
  return s || null;
};

// Sites that send visitors without a tagged link (bio links, shares): credit the network itself.
const REF_HOSTS: [RegExp, string][] = [
  [/(^|\.)instagram\.com$/, 'instagram'], [/(^|\.)tiktok\.com$/, 'tiktok'], [/(^|\.)(t\.me|telegram\.org|telegram\.me)$/, 'telegram'],
  [/(^|\.)(facebook\.com|fb\.com)$/, 'facebook'], [/(^|\.)google\.[a-z.]+$/, 'google'],
];

/**
 * Where this visit came from. A known /go link wins (it was made in the admin), then UTM tags on the address,
 * then the referring site, else direct. Posters, Slack and other untagged links count as "other".
 */
export const resolveSource = (t: Touch | null | undefined, link: KnownLink | null, ownHost: string): Source => {
  if (link) {
    if (link.channel) return { source: link.channel, content: link.utm_content || link.slug, campaign: clean(t?.utm_campaign), link: link.slug };
    return { source: 'other', content: link.slug, campaign: clean(t?.utm_campaign), link: link.slug };
  }
  const utm = clean(t?.utm_source, 40);
  if (utm) return { source: utm, content: clean(t?.utm_content), campaign: clean(t?.utm_campaign), link: null };
  const ref = clean(t?.ref, 100);
  if (ref && ref !== ownHost.toLowerCase()) {
    const hit = REF_HOSTS.find(([re]) => re.test(ref));
    return { source: hit ? hit[1] : 'referral', content: hit ? null : ref, campaign: null, link: null };
  }
  return { source: 'direct', content: null, campaign: null, link: null };
};

/** Link previews and crawlers fetch pages too; they are not people. */
export const isBot = (ua: string | undefined): boolean =>
  !ua || /bot|crawl|spider|preview|facebookexternalhit|embedly|whatsapp|discord|headless|curl|wget|python-requests/i.test(ua);
