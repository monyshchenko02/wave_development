import { describe, expect, it } from 'vitest';
import { parseExternalList, parseWfpCode } from './external';

const TYPES = [{ name: 'Early Birds', people: 1 }, { name: 'Хвиля 2', people: 1 }, { name: 'Квиток на трьох', people: 3 }];

describe('WayForPay tickets', () => {
  it('reads the number from the QR and as printed on the ticket', () => {
    expect(parseWfpCode('WFPT12345678-0001')).toBe('WFPT12345678-0001');
    expect(parseWfpCode(' wfpt12345678-0001 ')).toBe('WFPT12345678-0001');
    expect(parseWfpCode('12345678-0001')).toBe('WFPT12345678-0001');
  });
  it('rejects anything else', () => {
    for (const s of ['', 'WFP-SOC-11758517-6b1d66f886d44', 'https://wavetickets.store/c/ABCDEFGHJKMNPQ', 'WFPT1234567-0001', 'xWFPT12345678-0001', 'WFPT12345678-00012']) expect(parseWfpCode(s)).toBeNull();
  });
  it('reads pasted table rows, with the type and the number of people', () => {
    const text = [
      'Номер замовлення\tЧас\tТип квитка\tНомер квитка',
      'WFP-SOC-11758517-6b1d66f886d44\t12.12.2026\t300.00 UAH\tІмʼя\ta@b.ua\t380501234567\tEarly Birds\tWFPT12345678-0001\tПрохід',
      'WFP-SOC-11758517-12345678\t12.12.2026\t601.00 UAH\tІмʼя\ta@b.ua\t380501234567\tКвиток на трьох\tWFPT12345678-0002',
      '', '12345678-0003', '"WFPT12345678-0003";"Хвиля 2"'].join('\r\n');
    expect(parseExternalList(text, TYPES)).toEqual({ skipped: 1, tickets: [
      { code: 'WFPT12345678-0001', type: 'Early Birds', people: 1, email: 'a@b.ua' },
      { code: 'WFPT12345678-0002', type: 'Квиток на трьох', people: 3, email: 'a@b.ua' },
      { code: 'WFPT12345678-0003', type: 'Хвиля 2', people: 1, email: null },
    ] });
  });
  it('reads the WayForPay CSV, where a ticket takes two lines', () => {
    const csv = '"№ платежу";"Тип квитка";"Номер квитка"\nWFP-SOC-1;"Квиток на трьох\nвхід для 3 людей";WFPT12345678-0001\nWFP-SOC-2;"Хвиля 2\n";WFPT12345678-0002\n';
    expect(parseExternalList(csv, TYPES)).toEqual({ skipped: 1, tickets: [
      { code: 'WFPT12345678-0001', type: 'Квиток на трьох', people: 3, email: null }, { code: 'WFPT12345678-0002', type: 'Хвиля 2', people: 1, email: null }] });
  });
  it('a ticket for three lets in three even if the event has no such type', () => {
    expect(parseExternalList('WFPT12345678-0004 Квиток на трьох', []).tickets[0].people).toBe(3);
  });
});
