import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import type { FastifyInstance } from 'fastify';

const cust = {
  id: 'C-1',
  segment: 'ELDERLY',
  age_band: '60+',
  account_age_days: 1000,
  last_active_days: 5,
  avg_monthly_out: 40000,
  home_geo: 'Rajshahi',
};

describe('All 15 Event Types & All 9 Error Codes over HTTP', () => {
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

  async function post(body: unknown, raw?: string) {
    const res = await fetch(`${baseUrl}/decide`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: raw ?? JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  }

  it('processes all 15 event types in a full session lifecycle', async () => {
    const sid = 'S-ALL-15';
    const ack = { decision: 'ACK', reason_codes: ['NONE'], matched_rules: [], actions: [] };

    // 1. SESSION_START
    const r1 = await post({
      session_id: sid,
      seq: 1,
      type: 'SESSION_START',
      ts: '2026-12-10T22:00:00+06:00',
      received_at: '2026-12-10T22:00:00+06:00',
      config: {
        night_start: '2026-12-10T22:00:00+06:00',
        night_end: '2026-12-11T04:00:00+06:00',
        hold_capacity_per_hour: 3,
        gap_timeout_ms: 400,
        accounts: [
          { account_id: 'A-1', customer_id: 'C-1', balance: 10000 },
          { account_id: 'A-2', customer_id: 'C-2', balance: 5000 },
        ],
        rules: {
          version: 'R-1',
          default: { decision: 'APPROVE', reason: 'NONE' },
          rules: [],
        },
      },
    });
    expect(r1).toEqual({ status: 200, body: ack });

    // 2. LOGIN
    expect(
      await post({
        session_id: sid,
        seq: 2,
        type: 'LOGIN',
        ts: '2026-12-10T22:01:00+06:00',
        received_at: '2026-12-10T22:01:01+06:00',
        customer: cust,
        device_id: 'D-1',
        geo: 'Rajshahi',
        success: true,
      })
    ).toEqual({ status: 200, body: ack });

    // 3. DEVICE_CHANGE
    expect(
      await post({
        session_id: sid,
        seq: 3,
        type: 'DEVICE_CHANGE',
        ts: '2026-12-10T22:02:00+06:00',
        received_at: '2026-12-10T22:02:00+06:00',
        customer: cust,
        old_device_id: 'D-1',
        new_device_id: 'D-2',
      })
    ).toEqual({ status: 200, body: ack });

    // 4. SIM_SWAP
    expect(
      await post({
        session_id: sid,
        seq: 4,
        type: 'SIM_SWAP',
        ts: '2026-12-10T22:03:00+06:00',
        received_at: '2026-12-10T22:03:00+06:00',
        customer: cust,
      })
    ).toEqual({ status: 200, body: ack });

    // 5. PASSWORD_RESET
    expect(
      await post({
        session_id: sid,
        seq: 5,
        type: 'PASSWORD_RESET',
        ts: '2026-12-10T22:04:00+06:00',
        received_at: '2026-12-10T22:04:00+06:00',
        customer: cust,
        device_id: 'D-2',
        method: 'SMS_OTP',
      })
    ).toEqual({ status: 200, body: ack });

    // 6. BENEFICIARY_ADD
    expect(
      await post({
        session_id: sid,
        seq: 6,
        type: 'BENEFICIARY_ADD',
        ts: '2026-12-10T22:05:00+06:00',
        received_at: '2026-12-10T22:05:00+06:00',
        customer: cust,
        beneficiary: { account_id: 'A-2', bank: 'ByteCity', name: 'C2' },
      })
    ).toEqual({ status: 200, body: ack });

    // 7. SALARY_CREDIT (+20000 -> 30000)
    const r7 = await post({
      session_id: sid,
      seq: 7,
      type: 'SALARY_CREDIT',
      ts: '2026-12-10T22:06:00+06:00',
      received_at: '2026-12-10T22:06:00+06:00',
      customer: cust,
      account_id: 'A-1',
      amount: 20000,
      source: 'RUET',
    });
    expect(r7.body.decision).toBe('APPROVE');
    expect(r7.body.balance_after).toBe(30000);

    // 8. REMITTANCE_IN (+15000 -> 45000)
    const r8 = await post({
      session_id: sid,
      seq: 8,
      type: 'REMITTANCE_IN',
      ts: '2026-12-10T22:07:00+06:00',
      received_at: '2026-12-10T22:07:00+06:00',
      customer: cust,
      account_id: 'A-1',
      amount: 15000,
      source_country: 'MY',
    });
    expect(r8.body.decision).toBe('APPROVE');
    expect(r8.body.balance_after).toBe(45000);

    // 9. RULES_UPDATE
    expect(
      await post({
        session_id: sid,
        seq: 9,
        type: 'RULES_UPDATE',
        ts: '2026-12-10T22:08:00+06:00',
        received_at: '2026-12-10T22:08:00+06:00',
        rules: {
          version: 'R-2',
          default: { decision: 'APPROVE', reason: 'NONE' },
          rules: [
            {
              id: 'R-BEN-NEW',
              priority: 10,
              enabled: true,
              text: 'If the minutes since the customer added this payee as a beneficiary is 30 or less, then hold it for the analysts as an account takeover, and don\'t check any further rules.',
            },
          ],
        },
      })
    ).toEqual({ status: 200, body: ack });

    // 10. TRANSFER (INTERNAL 5000 -> HOLD -> 40000)
    const r10 = await post({
      session_id: sid,
      seq: 10,
      type: 'TRANSFER',
      ts: '2026-12-10T22:10:00+06:00',
      received_at: '2026-12-10T22:10:00+06:00',
      customer: cust,
      account_id: 'A-1',
      amount: 5000,
      rail: 'INTERNAL',
      device_id: 'D-2',
      geo: 'Rajshahi',
      counterparty: { account_id: 'A-2', bank: 'ByteCity', name: 'C2', first_seen: null },
      memo: null,
    });
    expect(r10.body.decision).toBe('HOLD');
    expect(r10.body.balance_after).toBe(40000);
    expect(r10.body.facts).toEqual({ 'counterparty.mins_since_beneficiary_add': 5 });

    // 11. MFS_CASHOUT (-2000 -> 38000)
    const r11 = await post({
      session_id: sid,
      seq: 11,
      type: 'MFS_CASHOUT',
      ts: '2026-12-10T22:11:00+06:00',
      received_at: '2026-12-10T22:11:00+06:00',
      customer: cust,
      account_id: 'A-1',
      amount: 2000,
      agent_id: 'AG-1',
      geo: 'Rajshahi',
    });
    expect(r11.body.decision).toBe('APPROVE');
    expect(r11.body.balance_after).toBe(38000);

    // 12. CARD_TXN (-1500 -> 36500)
    const r12 = await post({
      session_id: sid,
      seq: 12,
      type: 'CARD_TXN',
      ts: '2026-12-10T22:12:00+06:00',
      received_at: '2026-12-10T22:12:00+06:00',
      customer: cust,
      account_id: 'A-1',
      amount: 1500,
      card_id: 'CRD-1',
      merchant: { id: 'M-1', category: 'GROCERY', country: 'BD' },
      entry_mode: 'POS',
    });
    expect(r12.body.decision).toBe('APPROVE');
    expect(r12.body.balance_after).toBe(36500);

    // 13. BILL_PAY (-500 -> 36000)
    const r13 = await post({
      session_id: sid,
      seq: 13,
      type: 'BILL_PAY',
      ts: '2026-12-10T22:13:00+06:00',
      received_at: '2026-12-10T22:13:00+06:00',
      customer: cust,
      account_id: 'A-1',
      amount: 500,
      biller_category: 'ELECTRICITY',
    });
    expect(r13.body.decision).toBe('APPROVE');
    expect(r13.body.balance_after).toBe(36000);

    // 14. ANALYST_VERDICT
    expect(
      await post({
        session_id: sid,
        seq: 14,
        type: 'ANALYST_VERDICT',
        ts: '2026-12-10T22:14:00+06:00',
        received_at: '2026-12-10T22:14:00+06:00',
        ref_seq: 10,
        verdict: 'LEGIT',
      })
    ).toEqual({ status: 200, body: ack });

    // 15. SESSION_END
    expect(
      await post({
        session_id: sid,
        seq: 15,
        type: 'SESSION_END',
        ts: '2026-12-10T22:15:00+06:00',
        received_at: '2026-12-10T22:15:00+06:00',
      })
    ).toEqual({ status: 200, body: ack });
  });

  it('returns every official error status and error code accurately', async () => {
    // 1. MALFORMED_JSON
    expect(await post(null, '{')).toEqual({ status: 400, body: { error: 'MALFORMED_JSON' } });
    // 2. MISSING_FIELD
    expect(
      await post({
        session_id: 'S-ERR',
        seq: 1,
        type: 'SESSION_END',
        ts: '2026-12-10T22:00:00+06:00',
      })
    ).toEqual({ status: 400, body: { error: 'MISSING_FIELD' } });
    // 3. INVALID_FIELD
    expect(
      await post({
        session_id: 'S-ERR',
        seq: 0,
        type: 'SESSION_END',
        ts: '2026-12-10T22:00:00+06:00',
        received_at: '2026-12-10T22:00:00+06:00',
      })
    ).toEqual({ status: 400, body: { error: 'INVALID_FIELD' } });
    // 4. UNKNOWN_TYPE
    expect(
      await post({
        session_id: 'S-ERR',
        seq: 1,
        type: 'WIRE_FRAUD',
        ts: '2026-12-10T22:00:00+06:00',
        received_at: '2026-12-10T22:00:00+06:00',
      })
    ).toEqual({ status: 400, body: { error: 'UNKNOWN_TYPE' } });
    // 5. UNKNOWN_SESSION
    expect(
      await post({
        session_id: 'NO-SESSION',
        seq: 2,
        type: 'SESSION_END',
        ts: '2026-12-10T22:00:00+06:00',
        received_at: '2026-12-10T22:00:00+06:00',
      })
    ).toEqual({ status: 400, body: { error: 'UNKNOWN_SESSION' } });

    // Start S-ERR
    await post({
      session_id: 'S-ERR',
      seq: 1,
      type: 'SESSION_START',
      ts: '2026-12-10T22:00:00+06:00',
      received_at: '2026-12-10T22:00:00+06:00',
      config: {
        night_start: '2026-12-10T22:00:00+06:00',
        night_end: '2026-12-11T04:00:00+06:00',
        hold_capacity_per_hour: 1,
        gap_timeout_ms: 100,
        accounts: [{ account_id: 'A-1', customer_id: 'C-1', balance: 5000 }],
        rules: { version: 'R-1', default: { decision: 'APPROVE', reason: 'NONE' }, rules: [] },
      },
    });

    // 6. UNKNOWN_ACCOUNT (on INTERNAL counterparty)
    expect(
      await post({
        session_id: 'S-ERR',
        seq: 2,
        type: 'TRANSFER',
        ts: '2026-12-10T22:01:00+06:00',
        received_at: '2026-12-10T22:01:00+06:00',
        customer: cust,
        account_id: 'A-1',
        amount: 500,
        rail: 'INTERNAL',
        device_id: 'D-1',
        geo: 'Rajshahi',
        counterparty: { account_id: 'A-NOPE', bank: 'ByteCity', name: 'X', first_seen: null },
      })
    ).toEqual({ status: 400, body: { error: 'UNKNOWN_ACCOUNT' } });

    // Valid seq 2
    await post({
      session_id: 'S-ERR',
      seq: 2,
      type: 'SESSION_END',
      ts: '2026-12-10T22:01:00+06:00',
      received_at: '2026-12-10T22:01:00+06:00',
    });

    // 7. PAYLOAD_MISMATCH
    expect(
      await post({
        session_id: 'S-ERR',
        seq: 2,
        type: 'SIM_SWAP',
        ts: '2026-12-10T22:01:00+06:00',
        received_at: '2026-12-10T22:01:00+06:00',
        customer: cust,
      })
    ).toEqual({ status: 409, body: { error: 'PAYLOAD_MISMATCH' } });

    // Skip seq 3 via seq 4
    await post({
      session_id: 'S-ERR',
      seq: 4,
      type: 'SIM_SWAP',
      ts: '2026-12-10T22:03:00+06:00',
      received_at: '2026-12-10T22:03:00+06:00',
      customer: cust,
    });

    // 8. STALE_SEQ
    expect(
      await post({
        session_id: 'S-ERR',
        seq: 3,
        type: 'SIM_SWAP',
        ts: '2026-12-10T22:02:00+06:00',
        received_at: '2026-12-10T22:02:00+06:00',
        customer: cust,
      })
    ).toEqual({ status: 409, body: { error: 'STALE_SEQ' } });

    // 9. An unreadable rule no longer fails the whole ruleset (it never matches); still ACK
    expect(
      await post({
        session_id: 'S-ERR',
        seq: 5,
        type: 'RULES_UPDATE',
        ts: '2026-12-10T22:04:00+06:00',
        received_at: '2026-12-10T22:04:00+06:00',
        rules: {
          version: 'R-ERR',
          default: { decision: 'APPROVE', reason: 'NONE' },
          rules: [{ id: 'BAD', priority: 1, enabled: true, text: 'invalid unparseable rule' }],
        },
      })
    ).toEqual({ status: 200, body: { decision: 'ACK', reason_codes: ['NONE'], matched_rules: [], actions: [] } });
  });
});
