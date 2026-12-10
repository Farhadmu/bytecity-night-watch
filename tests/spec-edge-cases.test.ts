import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { compileRule } from '../src/compiler/parser.js';
import type { FastifyInstance } from 'fastify';

const cust = {
  id: 'C-1',
  segment: 'ELDERLY',
  age_band: '60+',
  account_age_days: 1000,
  last_active_days: 5,
  avg_monthly_out: 1000000,
  home_geo: 'Dhaka',
};

describe('Specification Edge Cases (Nesting, >32-bit Ints, 422 SESSION_START, Cross-Midnight Capacity, Analyst Verdicts)', () => {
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

  it('compiles deeply nested both/either/not structures and new shorthand phrasings', () => {
    const r = compileRule({
      id: 'R-DEEP',
      priority: 1,
      enabled: true,
      text: 'If both either elderly customers or the transaction amount is 500% of their average monthly outgoing or more and it is not the case that either both the hour of this event is 12 or more and the payee is new or the rail is "INTERNAL", then hold it for the analysts as a social engineering scam, and don\'t check any further rules.',
    });
    expect(r.when).toEqual({
      all: [
        {
          any: [
            { fact: 'event.customer.segment', op: 'eq', value: 'ELDERLY' },
            { fact: 'txn.amount_pct_of_monthly_avg', op: 'gte', value: 500 },
          ],
        },
        {
          not: {
            any: [
              {
                all: [
                  { fact: 'txn.hour', op: 'gte', value: 12 },
                  { fact: 'counterparty.is_new', op: 'eq', value: true },
                ],
              },
              { fact: 'event.rail', op: 'eq', value: 'INTERNAL' },
            ],
          },
        },
      ],
    });
  });

  it('handles >32-bit integers accurately in rules, features, and ledger balances', async () => {
    const sid = 'S-BIGINT';
    await post({
      session_id: sid,
      seq: 1,
      type: 'SESSION_START',
      ts: '2026-12-10T22:00:00+06:00',
      received_at: '2026-12-10T22:00:00+06:00',
      config: {
        night_start: '2026-12-10T22:00:00+06:00',
        night_end: '2026-12-11T04:00:00+06:00',
        hold_capacity_per_hour: 2,
        gap_timeout_ms: 300,
        accounts: [{ account_id: 'A-1', customer_id: 'C-1', balance: 10000000000 }],
        rules: {
          version: 'R-BIG',
          default: { decision: 'APPROVE', reason: 'NONE' },
          rules: [
            {
              id: 'R-BIG-1',
              priority: 10,
              enabled: true,
              text: 'If the amount is 5000000000 or more, then hold it for the analysts as mule activity, and don\'t check any further rules.',
            },
          ],
        },
      },
    });

    const r2 = await post({
      session_id: sid,
      seq: 2,
      type: 'BILL_PAY',
      ts: '2026-12-10T22:10:00+06:00',
      received_at: '2026-12-10T22:10:00+06:00',
      customer: cust,
      account_id: 'A-1',
      amount: 5000000000,
      biller_category: 'TAX',
    });
    expect(r2.status).toBe(200);
    expect(r2.body.decision).toBe('HOLD');
    expect(r2.body.balance_after).toBe(5000000000);
  });

  it('keeps session alive with default rules when SESSION_START has an unreadable rule, and replays on duplicate', async () => {
    const sid = 'S-422-START';
    const badStart = {
      session_id: sid,
      seq: 1,
      type: 'SESSION_START',
      ts: '2026-12-10T22:00:00+06:00',
      received_at: '2026-12-10T22:00:00+06:00',
      config: {
        night_start: '2026-12-10T22:00:00+06:00',
        night_end: '2026-12-11T04:00:00+06:00',
        hold_capacity_per_hour: 1,
        gap_timeout_ms: 300,
        accounts: [{ account_id: 'A-1', customer_id: 'C-1', balance: 10000 }],
        rules: {
          version: 'R-BAD',
          default: { decision: 'HOLD', reason: 'ACCOUNT_TAKEOVER' },
          rules: [{ id: 'X', priority: 1, enabled: true, text: 'broken rule text' }],
        },
      },
    };

    expect(await post(badStart)).toEqual({ status: 200, body: { decision: 'ACK', reason_codes: ['NONE'], matched_rules: [], actions: [] } });
    expect(await post(badStart)).toEqual({ status: 200, body: { decision: 'ACK', reason_codes: ['NONE'], matched_rules: [], actions: [] } });

    // Session exists with config/accounts and default HOLD rule
    const r2 = await post({
      session_id: sid,
      seq: 2,
      type: 'BILL_PAY',
      ts: '2026-12-10T22:05:00+06:00',
      received_at: '2026-12-10T22:05:00+06:00',
      customer: cust,
      account_id: 'A-1',
      amount: 3000,
      biller_category: 'GAS',
    });
    expect(r2.status).toBe(200);
    expect(r2.body.decision).toBe('HOLD');
    expect(r2.body.reason_codes).toEqual(['ACCOUNT_TAKEOVER']);
    expect(r2.body.balance_after).toBe(7000);
  });

  it('tracks Dhaka hourly hold capacity across midnight and preserves pre-RULES_UPDATE history', async () => {
    const sid = 'S-MIDNIGHT';
    await post({
      session_id: sid,
      seq: 1,
      type: 'SESSION_START',
      ts: '2026-12-10T23:00:00+06:00',
      received_at: '2026-12-10T23:00:00+06:00',
      config: {
        night_start: '2026-12-10T23:00:00+06:00',
        night_end: '2026-12-11T04:00:00+06:00',
        hold_capacity_per_hour: 1,
        gap_timeout_ms: 300,
        accounts: [{ account_id: 'A-1', customer_id: 'C-1', balance: 50000 }],
        rules: {
          version: 'R-1',
          default: { decision: 'APPROVE', reason: 'NONE' },
          rules: [
            {
              id: 'R-H1',
              priority: 10,
              enabled: true,
              text: 'If the amount is 2000 or more, then hold it for the analysts as card testing, and don\'t check any further rules.',
            },
          ],
        },
      },
    });

    // Hour 23:50 -> HOLD (1 of 1 used)
    const r2 = await post({
      session_id: sid,
      seq: 2,
      type: 'BILL_PAY',
      ts: '2026-12-10T23:50:00+06:00',
      received_at: '2026-12-10T23:50:00+06:00',
      customer: cust,
      account_id: 'A-1',
      amount: 2000,
      biller_category: 'GAS',
    });
    expect(r2.body.decision).toBe('HOLD');

    // Hour 23:55 -> HOLD_CAPACITY_EXCEEDED -> APPROVE
    const r3 = await post({
      session_id: sid,
      seq: 3,
      type: 'BILL_PAY',
      ts: '2026-12-10T23:55:00+06:00',
      received_at: '2026-12-10T23:55:00+06:00',
      customer: cust,
      account_id: 'A-1',
      amount: 2000,
      biller_category: 'GAS',
    });
    expect(r3.body.decision).toBe('APPROVE');
    expect(r3.body.reason_codes).toEqual(['HOLD_CAPACITY_EXCEEDED']);

    // RULES_UPDATE adds f.out_sum_60m rule (must see seq 2 & 3 from before RULES_UPDATE!)
    await post({
      session_id: sid,
      seq: 4,
      type: 'RULES_UPDATE',
      ts: '2026-12-11T00:01:00+06:00',
      received_at: '2026-12-11T00:01:00+06:00',
      rules: {
        version: 'R-2',
        default: { decision: 'APPROVE', reason: 'NONE' },
        rules: [
          {
            id: 'R-SUM',
            priority: 5,
            enabled: true,
            text: 'If the sum of amount over earlier outgoing payments (transfers, MFS cash-outs, card payments or bill payments) of the same account in the 60 minutes before this event is 4000 or more, then hold it for the analysts as mule activity, and don\'t check any further rules.',
          },
        ],
      },
    });

    // Hour 00:05 (new Dhaka hour!) -> sees 2000+2000=4000 in 60m -> HOLD succeeds!
    const r5 = await post({
      session_id: sid,
      seq: 5,
      type: 'BILL_PAY',
      ts: '2026-12-11T00:05:00+06:00',
      received_at: '2026-12-11T00:05:00+06:00',
      customer: cust,
      account_id: 'A-1',
      amount: 1000,
      biller_category: 'GAS',
    });
    expect(r5.body.decision).toBe('HOLD');
    expect(r5.body.reason_codes).toEqual(['MULE_ACTIVITY']);
    expect(r5.body.facts).toEqual({ 'f.out_sum_60m': 4000 });

    // Repeated ANALYST_VERDICT FRAUD on seq 2 + verdict on future/non-existent seq 99
    await post({
      session_id: sid,
      seq: 6,
      type: 'ANALYST_VERDICT',
      ts: '2026-12-11T00:06:00+06:00',
      received_at: '2026-12-11T00:06:00+06:00',
      ref_seq: 2,
      verdict: 'FRAUD',
    });
    await post({
      session_id: sid,
      seq: 7,
      type: 'ANALYST_VERDICT',
      ts: '2026-12-11T00:07:00+06:00',
      received_at: '2026-12-11T00:07:00+06:00',
      ref_seq: 2,
      verdict: 'FRAUD', // repeated -> must NOT release 2000 twice!
    });
    await post({
      session_id: sid,
      seq: 8,
      type: 'ANALYST_VERDICT',
      ts: '2026-12-11T00:08:00+06:00',
      received_at: '2026-12-11T00:08:00+06:00',
      ref_seq: 99,
      verdict: 'LEGIT', // future/non-existent -> no effect!
    });

    // Balance: 50000 - 2000 (seq 2 released) - 2000 (seq 3 approved) - 1000 (seq 5 held) + 2000 (released once) = 47000
    // Next 1000 bill pay -> 46000
    const r9 = await post({
      session_id: sid,
      seq: 9,
      type: 'BILL_PAY',
      ts: '2026-12-11T00:09:00+06:00',
      received_at: '2026-12-11T00:09:00+06:00',
      customer: cust,
      account_id: 'A-1',
      amount: 1000,
      biller_category: 'GAS',
    });
    expect(r9.body.balance_after).toBe(46000);
  });
});
