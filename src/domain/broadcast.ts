/**
 * Announcements to buyers (a new venue, a changed time), sent from the same address as the tickets email.
 * The organiser sets the list: addresses typed or pasted in the admin (buyers from WayForPay are not in our database),
 * optionally plus every paid order of the event, minus addresses to skip. Addresses are trimmed and lowercased,
 * invalid ones are reported back, and each address gets the letter once.
 */
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const norm = (e: string) => e.trim().toLowerCase();

/** Final list: buyers + typed list − exclude, valid and unique, in that order. */
export const broadcastRecipients = (buyers: string[], list: string[] = [], exclude: string[] = []): string[] => {
  const skip = new Set(exclude.map(norm));
  const out = new Set<string>();
  for (const e of [...buyers, ...list].map(norm)) if (EMAIL.test(e) && !skip.has(e)) out.add(e);
  return [...out];
};

/** Typed entries that are not email addresses, to show the organiser before sending. */
export const invalidAddresses = (list: string[]): string[] =>
  [...new Set(list.map((s) => s.trim()).filter((s) => s && !EMAIL.test(s.toLowerCase())))];

/** Plain-text part from the HTML, for mail clients that do not show HTML. Struck-through text is marked as no longer valid. */
export const htmlToText = (html: string): string =>
  html
    .replace(/<head[\s\S]*?<\/head>/gi, '')
    .replace(/<(style|script|title)[\s\S]*?<\/\1>/gi, '')
    .replace(/<(s|del|strike)\b[^>]*>([\s\S]*?)<\/\1>/gi, 'Більше не діє: $2')
    .replace(/<(div|span|p|td)\b[^>]*line-through[^>]*>([\s\S]*?)<\/\1>/gi, '<$1>Більше не діє: $2</$1>')
    .replace(/<a\s[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, (_m, href: string, label: string) => {
      const l = label.replace(/<[^>]+>/g, '').trim();
      return l ? `${l}: ${href}\n` : `${href}\n`;
    })
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|tr|h\d|li|table)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&')
    .split('\n').map((l) => l.replace(/\s+/g, ' ').trim()).filter((l, i, a) => l || (a[i - 1] ?? '').trim() !== '')
    .join('\n').trim();
