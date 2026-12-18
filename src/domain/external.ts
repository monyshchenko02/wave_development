/**
 * WayForPay tickets. Their QR holds only the ticket number (WFPT00000000-0000); the ticket itself prints it without "WFPT".
 * One "ticket for three" is one QR there, so it lets in three people.
 */
const NUMBER = /(?:^|[^0-9A-Z])(?:WFPT)?(\d{8}-\d{4})(?![0-9A-Z-])/i;
const PREFIXED = /WFPT(\d{8}-\d{4})(?![0-9A-Z-])/i;

/** Ticket number from a scanned QR or typed by hand; null if this is not a WayForPay ticket. */
export const parseWfpCode = (raw: string): string | null => {
  const m = raw.trim().match(/^(?:WFPT)?(\d{8}-\d{4})$/i);
  return m ? 'WFPT' + m[1] : null;
};

export interface ExternalTicket { code: string; type: string; people: number; email: string | null }

const EMAIL = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i;

/**
 * Pasted rows (copied table, CSV or plain numbers), one ticket per line. The type is recognised by the names of this
 * event's ticket types, and gives the number of people. Lines with text but no number are counted as skipped.
 */
export const parseExternalList = (text: string, types: { name: string; people: number }[]): { tickets: ExternalTicket[]; skipped: number } => {
  const byCode = new Map<string, ExternalTicket>();
  let skipped = 0;
  const known = [...types].sort((a, b) => b.name.length - a.name.length);
  // The WayForPay CSV breaks lines inside quoted cells (the ticket type and its description), so join those first.
  for (const line of text.replace(/"[^"]*"/g, (cell) => cell.replace(/[\r\n]+/g, ' ')).split(/\r?\n/)) {
    if (!line.trim()) continue;
    const m = line.match(PREFIXED) ?? line.match(NUMBER);
    if (!m) { skipped++; continue; }
    const low = line.toLowerCase();
    const t = known.find((k) => low.includes(k.name.toLowerCase()));
    const code = 'WFPT' + m[1];
    // The buyer's email when the row has it (the WayForPay export does), for the door log.
    const email = line.match(EMAIL)?.[0].toLowerCase().slice(0, 120) ?? null;
    byCode.set(code, { code, type: t?.name ?? '', people: t?.people ?? (low.includes('на трьох') ? 3 : 1), email });
  }
  return { tickets: [...byCode.values()], skipped };
};
