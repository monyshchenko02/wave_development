import { describe, expect, it } from 'vitest';
import { broadcastRecipients, htmlToText, invalidAddresses } from './broadcast';

describe('кому йде розсилка', () => {
  it('перелік, за бажанням покупці, мінус пропущені: кожна адреса один раз, без зіпсованих', () => {
    const r = broadcastRecipients(
      ['Anna@Gmail.com ', 'own@gmail.com'],
      ['b@ukr.net', 'anna@gmail.com', 'B@UKR.NET', 'not-an-email', ''],
      ['OWN@gmail.com'],
    );
    expect(r).toEqual(['anna@gmail.com', 'b@ukr.net']);
  });
  it('без покупців — тільки те, що вписали', () => {
    expect(broadcastRecipients([], ['dvasylchuk@kse.org.ua'])).toEqual(['dvasylchuk@kse.org.ua']);
  });
  it('порожньо — нікому', () => {
    expect(broadcastRecipients([], [], [])).toEqual([]);
  });
  it('зіпсовані адреси показуються, щоб їх виправити', () => {
    expect(invalidAddresses(['ok@test.ua', 'gmail.com', 'a@b', ' ', 'gmail.com'])).toEqual(['gmail.com', 'a@b']);
  });
});

describe('текстова версія листа', () => {
  const html = `<html><head><title>Тема</title><style>td{color:red}</style></head><body><table>
    <tr><td><b>Нова адреса</b><br>вул. Омеляновича-Павленка, 4/6</td></tr>
    <tr><td><div style="text-decoration:line-through">Мала опера, вул. Дегтярівська, 5</div></td></tr>
    <tr><td><a href="https://maps.app.goo.gl/x">Відкрити на мапі</a><a href="https://t.me/x">Telegram</a></td></tr></table></body></html>`;
  const t = htmlToText(html);
  it('без тегів, заголовка й стилів; посилання з адресою, кожне окремо', () => {
    expect(t).toContain('Нова адреса\nвул. Омеляновича-Павленка, 4/6');
    expect(t).toContain('Відкрити на мапі: https://maps.app.goo.gl/x\nTelegram: https://t.me/x');
    expect(t).not.toMatch(/<[^>]+>/);
    expect(t).not.toContain('color:red');
    expect(t.startsWith('Тема')).toBe(false);
  });
  it('закреслена стара адреса не читається як чинна', () => {
    expect(t).toContain('Більше не діє: Мала опера, вул. Дегтярівська, 5');
  });
});
