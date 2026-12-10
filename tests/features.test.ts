import { describe, expect, it } from 'vitest';
import { FEATURE_KEYWORDS, BUILTIN_FACT_KEYWORDS } from '../src/compiler/keywords.js';
import { computeBuiltinFact, computeFeature, getEventField, type EvaluationContext } from '../src/engine/features.js';
import type { CustomerBlock, NightWatchEvent } from '../src/types/events.js';
import type { ProcessedEventRecord } from '../src/types/session.js';
import { parseDhakaTimestamp } from '../src/utils/time.js';

const cust1: CustomerBlock = {
  id: 'C-1',
  segment: 'SALARIED',
  age_band: '26-35',
  account_age_days: 400,
  last_active_days: 3,
  avg_monthly_out: 30000,
  home_geo: 'Dhaka',
};

const cust2: CustomerBlock = {
  ...cust1,
  id: 'C-2',
  home_geo: 'Rajshahi',
};

function rec(event: NightWatchEvent, decision = 'APPROVE'): ProcessedEventRecord {
  return {
    seq: event.seq,
    tsEpochSec: parseDhakaTimestamp(event.ts)!,
    event,
    decision,
  };
}

function makeCtx(
  event: NightWatchEvent,
  history: ProcessedEventRecord[],
  opts?: { availableBalance?: number; confirmedFraud?: string[] }
): EvaluationContext {
  return {
    event,
    tsEpochSec: parseDhakaTimestamp(event.ts)!,
    availableBalance: opts?.availableBalance ?? 50000,
    confirmedFraudPayees: new Set(opts?.confirmedFraud ?? []),
    history,
  };
}

describe('Built-in facts', () => {
  it('computes all 8 built-in facts accurately and respects event-type rules', () => {
    const benAdd: NightWatchEvent = {
      session_id: 'S-1',
      seq: 2,
      type: 'BENEFICIARY_ADD',
      ts: '2026-12-10T22:45:00+06:00',
      received_at: '2026-12-10T22:45:01+06:00',
      customer: cust1,
      beneficiary: { account_id: 'X-9', bank: 'City', name: 'Bob' },
    };
    const transfer: NightWatchEvent = {
      session_id: 'S-1',
      seq: 3,
      type: 'TRANSFER',
      ts: '2026-12-10T23:00:59+06:00',
      received_at: '2026-12-10T23:01:00+06:00',
      customer: cust1,
      account_id: 'A-1',
      amount: 15000,
      rail: 'NPSB',
      device_id: 'D-1',
      geo: 'Dhaka',
      counterparty: { account_id: 'X-9', bank: 'City', name: 'Bob', first_seen: '2026-12-08' },
    };
    const bill: NightWatchEvent = {
      session_id: 'S-1',
      seq: 4,
      type: 'BILL_PAY',
      ts: '2026-12-11T01:10:00+06:00',
      received_at: '2026-12-11T01:10:01+06:00',
      customer: cust1,
      account_id: 'A-1',
      amount: 1000,
      biller_category: 'GAS',
    };

    const tCtx = makeCtx(transfer, [rec(benAdd)], { availableBalance: 75000, confirmedFraud: ['X-9'] });
    expect(computeBuiltinFact('account.balance', tCtx)).toBe(75000);
    expect(computeBuiltinFact('txn.hour', tCtx)).toBe(23);
    expect(computeBuiltinFact('txn.geo_is_home', tCtx)).toBe(true);
    expect(computeBuiltinFact('txn.amount_pct_of_monthly_avg', tCtx)).toBe(50);
    expect(computeBuiltinFact('counterparty.is_new', tCtx)).toBe(false);
    expect(computeBuiltinFact('counterparty.first_seen_days', tCtx)).toBe(2);
    expect(computeBuiltinFact('counterparty.confirmed_fraud', tCtx)).toBe(true);
    expect(computeBuiltinFact('counterparty.mins_since_beneficiary_add', tCtx)).toBe(15);

    // BILL_PAY lacks geo and counterparty
    const bCtx = makeCtx(bill, []);
    expect(computeBuiltinFact('txn.hour', bCtx)).toBe(1);
    expect(computeBuiltinFact('txn.geo_is_home', bCtx)).toBeNull();
    expect(computeBuiltinFact('counterparty.is_new', bCtx)).toBeNull();
    expect(computeBuiltinFact('counterparty.first_seen_days', bCtx)).toBeNull();
    expect(computeBuiltinFact('counterparty.confirmed_fraud', bCtx)).toBeNull();
    expect(computeBuiltinFact('counterparty.mins_since_beneficiary_add', bCtx)).toBeNull();

    // Event fields helper
    expect(getEventField(transfer, 'event.amount')).toBe(15000);
    expect(getEventField(transfer, 'event.memo')).toBeUndefined();
    expect(getEventField(transfer, 'event.counterparty.first_seen')).toBe('2026-12-08');
    expect(BUILTIN_FACT_KEYWORDS.size).toBe(8);
  });
});

describe('All 49 Published Features', () => {
  const baseTs = '2026-12-10T23:00:00+06:00'; // t = 23:00:00

  function evTransfer(
    seq: number,
    ts: string,
    opts?: {
      acc?: string;
      cust?: CustomerBlock;
      amount?: number;
      device_id?: string;
      cp?: string;
      first_seen?: string | null;
      memo?: string | null;
    }
  ): NightWatchEvent {
    const e: NightWatchEvent = {
      session_id: 'S-1',
      seq,
      type: 'TRANSFER',
      ts,
      received_at: ts,
      customer: opts?.cust ?? cust1,
      account_id: opts?.acc ?? 'A-1',
      amount: opts?.amount ?? 5000,
      rail: 'NPSB',
      device_id: opts?.device_id ?? 'D-1',
      geo: 'Dhaka',
      counterparty: {
        account_id: opts?.cp ?? 'X-1',
        bank: 'EBL',
        name: 'Payee',
        first_seen: opts && 'first_seen' in opts ? opts.first_seen! : '2026-12-01',
      },
    };
    if (opts && 'memo' in opts) e.memo = opts.memo;
    return e;
  }

  function evMfs(
    seq: number,
    ts: string,
    opts?: { acc?: string; cust?: CustomerBlock; amount?: number; agent_id?: string; memo?: string | null }
  ): NightWatchEvent {
    const e: NightWatchEvent = {
      session_id: 'S-1',
      seq,
      type: 'MFS_CASHOUT',
      ts,
      received_at: ts,
      customer: opts?.cust ?? cust1,
      account_id: opts?.acc ?? 'A-1',
      amount: opts?.amount ?? 2000,
      agent_id: opts?.agent_id ?? 'AG-1',
      geo: 'Dhaka',
    };
    if (opts && 'memo' in opts) e.memo = opts.memo;
    return e;
  }

  function evCard(
    seq: number,
    ts: string,
    opts?: { acc?: string; card_id?: string; amount?: number }
  ): NightWatchEvent {
    return {
      session_id: 'S-1',
      seq,
      type: 'CARD_TXN',
      ts,
      received_at: ts,
      customer: cust1,
      account_id: opts?.acc ?? 'A-1',
      amount: opts?.amount ?? 500,
      card_id: opts?.card_id ?? 'CARD-1',
      merchant: { id: 'M-1', category: 'GROCERY', country: 'BD' },
      entry_mode: 'POS',
    };
  }

  function evBill(seq: number, ts: string, amount = 300): NightWatchEvent {
    return {
      session_id: 'S-1',
      seq,
      type: 'BILL_PAY',
      ts,
      received_at: ts,
      customer: cust1,
      account_id: 'A-1',
      amount,
      biller_category: 'ELECTRICITY',
    };
  }

  function evLogin(
    seq: number,
    ts: string,
    opts?: { cust?: CustomerBlock; device_id?: string; success?: boolean }
  ): NightWatchEvent {
    return {
      session_id: 'S-1',
      seq,
      type: 'LOGIN',
      ts,
      received_at: ts,
      customer: opts?.cust ?? cust1,
      device_id: opts?.device_id ?? 'D-1',
      geo: 'Dhaka',
      success: opts?.success ?? false,
    };
  }

  const tested = new Set<string>();
  function check(keyword: string, ctx: EvaluationContext, expected: unknown) {
    tested.add(keyword);
    expect(computeFeature(keyword, ctx)).toEqual(expected);
  }

  it('tests every single one of the 49 features individually', () => {
    // 1. f.agents_90m (inclusive)
    {
      const h = [
        rec(evMfs(2, '2026-12-10T21:30:00+06:00', { agent_id: 'AG-1' })), // exact 90m boundary -> included
        rec(evMfs(3, '2026-12-10T21:29:59+06:00', { agent_id: 'AG-OLD' })), // 90m+1s -> excluded
      ];
      const cur = evMfs(4, baseTs, { agent_id: 'AG-2' });
      check('f.agents_90m', makeCtx(cur, h), 2);
    }

    // 2. f.bills_20m
    {
      const h = [
        rec(evBill(2, '2026-12-10T22:40:00+06:00')), // exact 20m boundary -> included
        rec(evBill(3, '2026-12-10T22:39:59+06:00')), // outside
      ];
      check('f.bills_20m', makeCtx(evBill(4, baseTs), h), 1);
    }

    // 3-8 & 48. Card features: f.card_cnt_5m, f.card_count_10m, f.card_txn_15m, f.card_30m, f.card_max_30m, f.card_max_120m, f.small_card_10m
    {
      const h = [
        rec(evCard(2, '2026-12-10T22:55:00+06:00', { amount: 50 })),   // 5m ago, <=100
        rec(evCard(3, '2026-12-10T22:50:00+06:00', { amount: 100 })),  // 10m ago, <=100
        rec(evCard(4, '2026-12-10T22:45:00+06:00', { amount: 250 })),  // 15m ago
        rec(evCard(5, '2026-12-10T22:30:00+06:00', { amount: 400 })),  // 30m ago
        rec(evCard(6, '2026-12-10T21:00:00+06:00', { amount: 900 })),  // 120m ago
        rec(evCard(7, '2026-12-10T22:58:00+06:00', { card_id: 'CARD-OTHER', amount: 9999 })),
      ];
      const cur = evCard(8, baseTs, { amount: 1200 });
      const ctx = makeCtx(cur, h);
      check('f.card_cnt_5m', ctx, 1);
      check('f.card_count_10m', ctx, 2);
      check('f.card_txn_15m', ctx, 3);
      check('f.card_30m', ctx, 4);
      check('f.card_max_30m', ctx, 400);
      check('f.card_max_120m', ctx, 1200); // includes current
      check('f.small_card_10m', ctx, 2);
    }

    // 9-11. Cash features: f.cash_count_60m, f.cash_max_45m, f.cashouts_10m
    {
      const h = [
        rec(evMfs(2, '2026-12-10T22:50:00+06:00', { amount: 3000 })), // 10m ago
        rec(evMfs(3, '2026-12-10T22:15:00+06:00', { amount: 7000 })), // 45m ago
        rec(evMfs(4, '2026-12-10T22:00:00+06:00', { amount: 9000 })), // 60m ago
      ];
      const cur = evMfs(5, baseTs, { amount: 15000 });
      const ctx = makeCtx(cur, h);
      check('f.cashouts_10m', ctx, 1);
      check('f.cash_max_45m', ctx, 7000);
      check('f.cash_count_60m', ctx, 3);
    }

    // 12, 45-47. Counterparty sender features: f.senders_15m (inc), f.cp_senders_30m (inc), f.payers_60m (exc), f.senders_to_cp_60m (inc)
    {
      const h = [
        rec(evTransfer(2, '2026-12-10T22:45:00+06:00', { acc: 'A-2', cust: cust2, cp: 'X-99' })),
        rec(evTransfer(3, '2026-12-10T22:30:00+06:00', { acc: 'A-3', cust: cust2, cp: 'X-99' })),
        rec(evTransfer(4, '2026-12-10T22:00:00+06:00', { acc: 'A-4', cust: cust2, cp: 'X-99' })),
      ];
      const cur = evTransfer(5, baseTs, { acc: 'A-1', cp: 'X-99' });
      const ctx = makeCtx(cur, h);
      check('f.senders_15m', ctx, 2);       // A-2 + A-1 (current)
      check('f.cp_senders_30m', ctx, 3);    // A-2, A-3 + A-1 (current)
      check('f.payers_60m', ctx, 3);        // A-2, A-3, A-4 (excludes current)
      check('f.senders_to_cp_60m', ctx, 4); // A-2, A-3, A-4 + A-1 (current)
    }

    // 13. f.cust_amt_60m
    {
      const h = [
        rec(evTransfer(2, '2026-12-10T22:00:00+06:00', { amount: 12000 })),
        rec(evLogin(3, '2026-12-10T22:30:00+06:00', { success: true })), // no amount -> skipped
      ];
      const cur = evTransfer(4, baseTs, { amount: 5000 });
      check('f.cust_amt_60m', makeCtx(cur, h), 17000 - 5000); // excludes current -> 12000
    }

    // 14-17. Device features: f.dev_big_60m, f.dev_fail_30m, f.dev_people_60m, f.devices_60m
    {
      const h = [
        rec(evTransfer(2, '2026-12-10T22:10:00+06:00', { device_id: 'D-1', amount: 10000, cust: cust1 })),
        rec(evTransfer(3, '2026-12-10T22:20:00+06:00', { device_id: 'D-1', amount: 9999, cust: cust2 })),
        rec(evLogin(4, '2026-12-10T22:30:00+06:00', { device_id: 'D-1', success: false, cust: cust1 })),
        rec(evLogin(5, '2026-12-10T22:40:00+06:00', { device_id: 'D-2', success: true, cust: cust1 })),
      ];
      const cur = evTransfer(6, baseTs, { device_id: 'D-1', cust: cust1 });
      const ctx = makeCtx(cur, h);
      check('f.dev_big_60m', ctx, 1);
      check('f.dev_fail_30m', ctx, 1);
      check('f.dev_people_60m', ctx, 2); // cust1 and cust2 on D-1
      check('f.devices_60m', ctx, 2);    // D-1 and D-2 for cust1
    }

    // 18-22. Failed logins windows: 20, 25, 30, 45, 60
    {
      const h = [
        rec(evLogin(2, '2026-12-10T22:40:00+06:00', { success: false })), // 20m
        rec(evLogin(3, '2026-12-10T22:35:00+06:00', { success: false })), // 25m
        rec(evLogin(4, '2026-12-10T22:30:00+06:00', { success: false })), // 30m
        rec(evLogin(5, '2026-12-10T22:15:00+06:00', { success: false })), // 45m
        rec(evLogin(6, '2026-12-10T22:00:00+06:00', { success: false })), // 60m
        rec(evLogin(7, '2026-12-10T22:50:00+06:00', { success: true })),  // ignored
      ];
      const ctx = makeCtx(evTransfer(8, baseTs), h);
      check('f.failed_logins_20m', ctx, 1);
      check('f.failed_25m', ctx, 2);
      check('f.failed_logins_30m', ctx, 3);
      check('f.failed_logins_45m', ctx, 4);
      check('f.failed_logins_60m', ctx, 5);
    }

    // 23-25, 32. Latest fields: f.last_memo, f.last_out_memo, f.last_reset_method, f.new_device
    {
      const h = [
        rec(evTransfer(2, '2026-12-10T21:00:00+06:00', { memo: 'first' })),
        rec(evTransfer(3, '2026-12-10T21:10:00+06:00', { memo: null })), // latest transfer has null memo!
        rec(evMfs(4, '2026-12-10T21:20:00+06:00', { memo: 'cashout note' })),
        rec({
          session_id: 'S-1',
          seq: 5,
          type: 'PASSWORD_RESET',
          ts: '2026-12-10T22:00:00+06:00',
          received_at: '2026-12-10T22:00:00+06:00',
          customer: cust1,
          device_id: 'D-1',
          method: 'CALL_CENTER',
        }),
        rec({
          session_id: 'S-1',
          seq: 6,
          type: 'DEVICE_CHANGE',
          ts: '2026-12-10T22:10:00+06:00',
          received_at: '2026-12-10T22:10:00+06:00',
          customer: cust1,
          old_device_id: 'D-1',
          new_device_id: 'D-99',
        }),
      ];
      const ctx = makeCtx(evTransfer(7, baseTs), h);
      check('f.last_memo', ctx, null); // must NOT skip seq 3 back to seq 2!
      check('f.last_out_memo', ctx, 'cashout note');
      check('f.last_reset_method', ctx, 'CALL_CENTER');
      check('f.new_device', ctx, 'D-99');
    }

    // 26-31. mins_since_*
    {
      const h = [
        rec({
          session_id: 'S-1',
          seq: 2,
          type: 'DEVICE_CHANGE',
          ts: '2026-12-10T22:49:10+06:00',
          received_at: '2026-12-10T22:49:10+06:00',
          customer: cust1,
          old_device_id: 'D-0',
          new_device_id: 'D-1',
        }), // 10m50s -> floor 10
        rec(evLogin(3, '2026-12-10T22:45:00+06:00', { success: false })), // 15m
        rec(evLogin(4, '2026-12-10T22:40:00+06:00', { success: true })),  // 20m
        rec(evBill(5, '2026-12-10T22:55:00+06:00')),                      // 5m
        rec({
          session_id: 'S-1',
          seq: 6,
          type: 'PASSWORD_RESET',
          ts: '2026-12-10T22:30:00+06:00',
          received_at: '2026-12-10T22:30:00+06:00',
          customer: cust1,
          device_id: 'D-1',
          method: 'SMS_OTP',
        }), // 30m
        rec({
          session_id: 'S-1',
          seq: 7,
          type: 'SIM_SWAP',
          ts: '2026-12-10T22:50:00+06:00',
          received_at: '2026-12-10T22:50:00+06:00',
          customer: cust1,
        }), // 10m
      ];
      const ctx = makeCtx(evTransfer(8, baseTs), h);
      check('f.mins_since_device_change', ctx, 10);
      check('f.mins_since_fail', ctx, 15);
      check('f.mins_since_login', ctx, 20);
      check('f.mins_since_out', ctx, 5);
      check('f.mins_since_reset', ctx, 30);
      check('f.mins_since_sim_swap', ctx, 10);
    }

    // 33-44, 49. Outgoing counts/sums & tr_max_60m
    {
      const h = [
        rec(evTransfer(2, '2026-12-10T22:50:00+06:00', { amount: 1000, first_seen: null })),   // 10m
        rec(evMfs(3, '2026-12-10T22:45:00+06:00', { amount: 2000 })),                          // 15m
        rec(evCard(4, '2026-12-10T22:40:00+06:00', { amount: 3000 })),                         // 20m
        rec(evBill(5, '2026-12-10T22:35:00+06:00', 4000)),                                     // 25m
        rec(evTransfer(6, '2026-12-10T22:30:00+06:00', { amount: 5000, first_seen: '2026-12-01' })), // 30m
        rec(evTransfer(7, '2026-12-10T22:00:00+06:00', { amount: 6000, first_seen: null })),   // 60m
        rec(evBill(8, '2026-12-10T21:30:00+06:00', 7000)),                                     // 90m
      ];
      const cur = evTransfer(9, baseTs, { amount: 500 });
      const ctx = makeCtx(cur, h);
      check('f.out_count_10m', ctx, 1);
      check('f.out_count_15m', ctx, 2);
      check('f.out_count_20m', ctx, 3);
      check('f.out_count_25m', ctx, 4);
      check('f.out_count_30m', ctx, 5);
      check('f.out_cnt_60m', ctx, 6);
      check('f.out_sum_15m', ctx, 3000);
      check('f.out_sum_30m', ctx, 15000);
      check('f.out_sum_30m_inc', ctx, 15500);
      check('f.out_sum_60m', ctx, 21000);
      check('f.out_sum_90m', ctx, 28000);
      check('f.out_new_sum_90m', ctx, 7000); // 1000 + 6000
      check('f.tr_max_60m', ctx, 6000);
    }

    // Confirm EVERY SINGLE ONE of the 49 features was tested!
    expect(tested.size).toBe(FEATURE_KEYWORDS.size);
    for (const k of FEATURE_KEYWORDS) {
      expect(tested.has(k)).toBe(true);
    }
  });
});
