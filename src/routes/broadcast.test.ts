import { beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';

process.env.DATABASE_URL ??= 'postgres://x@localhost/x';
process.env.JWT_SECRET ??= 'test-secret-0123456789';
process.env.NODE_ENV = 'test';

// No database in tests: the staff lookup and the paid-orders query answer from here.
const staff = { id: 2, email: 'admin@test.ua', role: 'admin' };
const buyers = ['buyer1@gmail.com', 'buyer2@ukr.net'];
vi.mock('../db', () => ({
  pool: {
    query: vi.fn(async (sql: string) => {
      if (sql.includes('FROM users')) return { rows: [staff] };
      if (sql.includes("status = 'paid'")) return { rows: buyers.map((email) => ({ email })) };
      return { rows: [] };
    }),
  },
  tx: vi.fn(),
}));

describe('розсилка з адмінки', async () => {
  const { default: app } = await import('../app');
  const { outbox } = await import('../lib/mail');
  const cookie = `wave_staff=${jwt.sign({ sub: '2', role: 'admin', email: staff.email }, process.env.JWT_SECRET!)}`;
  const post = (path: string, body: object) => request(app).post('/api/admin/events/1/broadcast/' + path).set('Cookie', cookie).send(body);
  const letter = { subject: 'Локацію вечірки 18.12 перенесено', html: '<p>Нова адреса: вул. Омеляновича-Павленка, 4/6</p>' };
  beforeEach(() => { outbox.length = 0; });

  it('без входу — нічого', async () => {
    const r = await request(app).post('/api/admin/events/1/broadcast/test').send({ ...letter, to: 'me@test.ua' });
    expect(r.status).toBe(401);
    expect(outbox).toHaveLength(0);
  });

  it('тест іде тільки на одну адресу, з позначкою [Тест]', async () => {
    const r = await post('test', { ...letter, to: ' Me@Test.ua ' });
    expect(r.status).toBe(200);
    expect(outbox.map((m) => m.to)).toEqual(['me@test.ua']);
    expect(outbox[0].subject).toBe('[Тест] Локацію вечірки 18.12 перенесено');
    expect(outbox[0].text).toContain('Нова адреса');
  });

  it('перевірка переліку нічого не надсилає; покупці додаються лише за галочкою', async () => {
    const only = await post('preview', { list: ['a@gmail.com', 'A@gmail.com', 'oops'] });
    expect(only.body).toMatchObject({ count: 1, to: ['a@gmail.com'], invalid: ['oops'], buyers: 0 });
    const withBuyers = await post('preview', { list: ['a@gmail.com'], buyers: true, exclude: ['buyer2@ukr.net'] });
    expect(withBuyers.body.to).toEqual(['buyer1@gmail.com', 'a@gmail.com']);
    expect(outbox).toHaveLength(0);
  });

  it('усім — лише з тією кількістю, яку бачили при перевірці', async () => {
    const changed = await post('send', { ...letter, list: ['a@gmail.com', 'b@gmail.com'], count: 1 });
    expect(changed.status).toBe(409);
    expect(outbox).toHaveLength(0);
    const ok = await post('send', { ...letter, list: ['a@gmail.com', 'b@gmail.com'], count: 2 });
    expect(ok.body).toEqual({ sent: 2, failed: [] });
    expect(outbox.map((m) => m.to)).toEqual(['a@gmail.com', 'b@gmail.com']);
    expect(outbox[0].subject).toBe(letter.subject);
  });

  it('порожній перелік — нікому', async () => {
    const r = await post('send', { ...letter, list: [], count: 1 });
    expect(r.status).toBe(400);
    expect(outbox).toHaveLength(0);
  });
});
