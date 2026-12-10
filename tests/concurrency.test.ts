import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import type { FastifyInstance } from 'fastify';

const cust = {
  id: 'C-1',
  segment: 'SALARIED',
  age_band: '26-35',
  account_age_days: 500,
  last_active_days: 2,
  avg_monthly_out: 20000,
  home_geo: 'Dhaka',
};

describe('Concurrency, Session Isolation & 30-Request Same-Account Bursts', () => {
  let app: FastifyInstance;
  let baseUrl: string;

  beforeAll(async () => {
    const built = buildApp({ dbPath: ':memory:', logger: false });
    app = built.app;
    baseUrl = await app.listen({ port: 0, host: '127.0.0.1' });
  });

  afterAll(async () => {
    await app.close();
  });

  async function post(body: unknown) {
    const res = await fetch(`${baseUrl}/decide`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  }

  it('handles 30 concurrent out-of-order requests on the same account without overspending', async () => {
    await post({
      session_id: 'S-BURST',
      seq: 1,
      type: 'SESSION_START',
      ts: '2026-12-10T22:30:00+06:00',
      received_at: '2026-12-10T22:30:00+06:00',
      config: {
        night_start: '2026-12-10T22:30:00+06:00',
        night_end: '2026-12-11T04:00:00+06:00',
        hold_capacity_per_hour: 5,
        gap_timeout_ms: 1000,
        accounts: [{ account_id: 'A-1', customer_id: 'C-1', balance: 10000 }],
        rules: {
          version: 'R-BURST',
          default: { decision: 'APPROVE', reason: 'NONE' },
          rules: [],
        },
      },
    });

    // 30 concurrent withdrawals of 1000 Taka each (total 30000 against 10000 balance)
    // Shuffle arrival order so seq 2..31 hit concurrently out of order!
    const seqs = Array.from({ length: 30 }, (_, i) => i + 2);
    const shuffled = [...seqs].reverse();

    const start = Date.now();
    const responses = await Promise.all(
      shuffled.map(async (seq) => {
        const sec = String(seq).padStart(2, '0');
        const ts = `2026-12-10T22:31:${sec}+06:00`;
        const res = await post({
          session_id: 'S-BURST',
          seq,
          type: 'BILL_PAY',
          ts,
          received_at: ts,
          customer: cust,
          account_id: 'A-1',
          amount: 1000,
          biller_category: 'GAS',
        });
        return { seq, ...res };
      })
    );
    const elapsed = Date.now() - start;
    expect(elapsed).toBeLessThan(3000);

    responses.sort((a, b) => a.seq - b.seq);
    for (let i = 0; i < 30; i++) {
      const r = responses[i];
      expect(r.status).toBe(200);
      if (i < 10) {
        expect(r.body.decision).toBe('APPROVE');
        expect(r.body.balance_after).toBe(10000 - (i + 1) * 1000);
      } else {
        expect(r.body.decision).toBe('DECLINE');
        expect(r.body.reason_codes).toEqual(['INSUFFICIENT_FUNDS']);
        expect(r.body.balance_after).toBe(0);
      }
    }
  });

  it('maintains strict isolation across concurrent sessions', async () => {
    const startSession = (sid: string, balance: number) =>
      post({
        session_id: sid,
        seq: 1,
        type: 'SESSION_START',
        ts: '2026-12-10T22:30:00+06:00',
        received_at: '2026-12-10T22:30:00+06:00',
        config: {
          night_start: '2026-12-10T22:30:00+06:00',
          night_end: '2026-12-11T04:00:00+06:00',
          hold_capacity_per_hour: 1,
          gap_timeout_ms: 500,
          accounts: [{ account_id: 'A-1', customer_id: 'C-1', balance }],
          rules: {
            version: 'R-ISO',
            default: { decision: 'APPROVE', reason: 'NONE' },
            rules: [
              {
                id: 'R-1',
                priority: 10,
                enabled: true,
                text: 'If the customer has failed to log in 2 or more times in the 30 minutes before this event, then decline it as an account takeover, freeze the account, and don\'t check any further rules.',
              },
            ],
          },
        },
      });

    await Promise.all([startSession('S-ISO-1', 50000), startSession('S-ISO-2', 20000)]);

    // Only S-ISO-1 gets 2 failed logins (and freezes A-1 in S-ISO-1)
    await post({
      session_id: 'S-ISO-1',
      seq: 2,
      type: 'LOGIN',
      ts: '2026-12-10T22:31:00+06:00',
      received_at: '2026-12-10T22:31:00+06:00',
      customer: cust,
      device_id: 'D-1',
      geo: 'Dhaka',
      success: false,
    });
    await post({
      session_id: 'S-ISO-1',
      seq: 3,
      type: 'LOGIN',
      ts: '2026-12-10T22:32:00+06:00',
      received_at: '2026-12-10T22:32:00+06:00',
      customer: cust,
      device_id: 'D-1',
      geo: 'Dhaka',
      success: false,
    });

    const [iso1Res, iso2Res] = await Promise.all([
      post({
        session_id: 'S-ISO-1',
        seq: 4,
        type: 'BILL_PAY',
        ts: '2026-12-10T22:35:00+06:00',
        received_at: '2026-12-10T22:35:00+06:00',
        customer: cust,
        account_id: 'A-1',
        amount: 1000,
        biller_category: 'GAS',
      }),
      post({
        session_id: 'S-ISO-2',
        seq: 2,
        type: 'BILL_PAY',
        ts: '2026-12-10T22:35:00+06:00',
        received_at: '2026-12-10T22:35:00+06:00',
        customer: cust,
        account_id: 'A-1',
        amount: 1000,
        biller_category: 'GAS',
      }),
    ]);

    expect(iso1Res.body.decision).toBe('DECLINE');
    expect(iso1Res.body.actions).toEqual([{ type: 'FREEZE', account_id: 'A-1' }]);

    // S-ISO-2 must remain completely unaffected
    expect(iso2Res.body.decision).toBe('APPROVE');
    expect(iso2Res.body.facts).toEqual({ 'f.failed_logins_30m': 0 });
    expect(iso2Res.body.balance_after).toBe(19000);
  });
});
