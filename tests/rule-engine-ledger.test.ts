import { describe, expect, it } from 'vitest';
import { compileRuleset } from '../src/compiler/parser.js';
import { evaluateCondition } from '../src/engine/evaluator.js';
import { processEventOnSession } from '../src/engine/ledger.js';
import { evaluateRuleset } from '../src/engine/ruleset.js';
import type { CustomerBlock, NightWatchEvent } from '../src/types/events.js';
import type { DecisionResponse } from '../src/types/responses.js';
import type { SessionSnapshot } from '../src/types/session.js';
import { parseDhakaTimestamp } from '../src/utils/time.js';

const cust1: CustomerBlock = {
  id: 'C-1',
  segment: 'SALARIED',
  age_band: '26-35',
  account_age_days: 500,
  last_active_days: 2,
  avg_monthly_out: 20000,
  home_geo: 'Dhaka',
};

function makeSession(rules = compileRuleset({ version: 'R-0', default: { decision: 'APPROVE', reason: 'NONE' }, rules: [] })): SessionSnapshot {
  return {
    session_id: 'S-TEST',
    night_start: '2026-12-10T22:00:00+06:00',
    night_end: '2026-12-11T04:00:00+06:00',
    hold_capacity_per_hour: 1,
    gap_timeout_ms: 1500,
    next_seq: 2,
    accounts: {
      'A-1': { account_id: 'A-1', customer_id: 'C-1', available_balance: 50000, reserved: 0, frozen: false },
      'A-2': { account_id: 'A-2', customer_id: 'C-2', available_balance: 10000, reserved: 0, frozen: false },
    },
    customer_to_account: { 'C-1': 'A-1', 'C-2': 'A-2' },
    active_ruleset: rules,
    holds_by_hour: {},
    holds: {},
    confirmed_fraud_payees: [],
    history: [],
    responses: {},
    skipped_seqs: [],
  };
}

describe('Condition evaluator', () => {
  it('handles strict types, missing/null values, NFC contains_any, and empty groups/lists', () => {
    const facts: Record<string, unknown> = {
      'counterparty.is_new': true,
      'event.amount': 7000,
      'event.memo': 'Cafe\u0301 Urgent', // decomposed e + combining acute
      'event.rail': 'NPSB',
      'f.last_memo': null,
    };
    const lookup = (k: string) => facts[k];

    // Strict type mismatches
    expect(evaluateCondition({ fact: 'counterparty.is_new', op: 'eq', value: 1 }, lookup)).toBe(false);
    expect(evaluateCondition({ fact: 'counterparty.is_new', op: 'neq', value: 1 }, lookup)).toBe(false);
    expect(evaluateCondition({ fact: 'counterparty.is_new', op: 'gt', value: 0 }, lookup)).toBe(false);
    expect(evaluateCondition({ fact: 'event.amount', op: 'eq', value: '7000' }, lookup)).toBe(false);

    // Missing/null facts
    expect(evaluateCondition({ fact: 'f.last_memo', op: 'is_missing', value: true }, lookup)).toBe(true);
    expect(evaluateCondition({ fact: 'f.last_memo', op: 'neq', value: 'x' }, lookup)).toBe(false);
    expect(evaluateCondition({ fact: 'f.last_memo', op: 'not_in', value: ['x'] }, lookup)).toBe(false);
    expect(evaluateCondition({ not: { fact: 'f.last_memo', op: 'neq', value: 'x' } }, lookup)).toBe(true);
    expect(evaluateCondition({ fact: 'unknown.field', op: 'is_missing', value: true }, lookup)).toBe(true);

    // NFC + case insensitive contains_any
    expect(
      evaluateCondition({ fact: 'event.memo', op: 'contains_any', value: ['caf\u00e9'] }, lookup)
    ).toBe(true);
    expect(evaluateCondition({ fact: 'event.memo', op: 'contains_any', value: [''] }, lookup)).toBe(true);
    expect(evaluateCondition({ fact: 'event.amount', op: 'contains_any', value: ['7000'] }, lookup)).toBe(false);

    // Empty lists & groups
    expect(evaluateCondition({ all: [] }, lookup)).toBe(true);
    expect(evaluateCondition({ any: [] }, lookup)).toBe(false);
    expect(evaluateCondition({ fact: 'event.rail', op: 'in', value: [] }, lookup)).toBe(false);
    expect(evaluateCondition({ fact: 'event.rail', op: 'not_in', value: [] }, lookup)).toBe(true);
    expect(evaluateCondition({ fact: 'event.memo', op: 'contains_any', value: [] }, lookup)).toBe(false);

    // Exact string comparison (no trimming, case-sensitive)
    expect(evaluateCondition({ fact: 'event.rail', op: 'eq', value: 'npsb' }, lookup)).toBe(false);
    expect(evaluateCondition({ fact: 'event.rail', op: 'eq', value: ' NPSB ' }, lookup)).toBe(false);
  });
});

describe('Ruleset execution & Banking ledger', () => {
  it('sorts ties by code-point, skips disabled rules, aggregates multi-match stop=false', () => {
    const ruleset = compileRuleset({
      version: 'R-SORT',
      default: { decision: 'APPROVE', reason: 'NONE' },
      rules: [
        {
          id: 'R-B',
          priority: 10,
          enabled: true,
          text: 'If the amount is 1000 or more, then hold it for the analysts as mule activity, and keep checking the rest.',
        },
        {
          id: 'R-A',
          priority: 10,
          enabled: true,
          text: 'If the available balance is 5000 or more, then decline it as an account takeover, and keep checking the rest.',
        },
        {
          id: 'R-DISABLED',
          priority: 1,
          enabled: false,
          text: 'If the payee is new, then decline it as card testing, and don\'t check any further rules.',
        },
      ],
    });

    // R-A (priority 10, id 'R-A') comes before R-B (priority 10, id 'R-B'); R-DISABLED excluded from facts
    expect(ruleset.enabledFacts).toEqual(['account.balance']);

    const ev: NightWatchEvent = {
      session_id: 'S-1',
      seq: 2,
      type: 'BILL_PAY',
      ts: '2026-12-10T23:00:00+06:00',
      received_at: '2026-12-10T23:00:00+06:00',
      customer: cust1,
      account_id: 'A-1',
      amount: 2000,
      biller_category: 'GAS',
    };

    const res = evaluateRuleset(ruleset, {
      event: ev,
      tsEpochSec: parseDhakaTimestamp(ev.ts)!,
      availableBalance: 20000,
      confirmedFraudPayees: new Set(),
      history: [],
    });

    expect(res.matched_rules).toEqual(['R-A', 'R-B']);
    expect(res.decision).toBe('DECLINE'); // DECLINE > HOLD
    expect(res.reason_codes).toEqual(['ACCOUNT_TAKEOVER', 'MULE_ACTIVITY']);
    expect(res.facts).toEqual({ 'account.balance': 20000 });
  });

  it('handles HOLD capacity, INTERNAL transfers, ANALYST_VERDICT, FREEZE, and confirmed_fraud', () => {
    const ruleset = compileRuleset({
      version: 'R-BANK',
      default: { decision: 'APPROVE', reason: 'NONE' },
      rules: [
        {
          id: 'R-HOLD-NEW',
          priority: 10,
          enabled: true,
          text: "If it's a transfer to a payee they have never paid before, and the amount is 5000 or more, then hold it for the analysts as an account takeover, and don't check any further rules.",
        },
        {
          id: 'R-FREEZE-FRAUD',
          priority: 20,
          enabled: true,
          text: "If the payee has been confirmed as a fraudster, then decline it as mule activity, freeze the account, and don't check any further rules.",
        },
      ],
    });
    const session = makeSession(ruleset);

    // seq 2: INTERNAL transfer 15000 -> HOLD (uses 1 of 1 hold capacity in hour 23)
    const r2 = processEventOnSession(session, {
      session_id: 'S-TEST',
      seq: 2,
      type: 'TRANSFER',
      ts: '2026-12-10T23:10:00+06:00',
      received_at: '2026-12-10T23:10:00+06:00',
      customer: cust1,
      account_id: 'A-1',
      amount: 15000,
      rail: 'INTERNAL',
      device_id: 'D-1',
      geo: 'Dhaka',
      counterparty: { account_id: 'A-2', bank: 'ByteCity', name: 'A2', first_seen: null },
    }).body as DecisionResponse;
    expect(r2.decision).toBe('HOLD');
    expect(r2.balance_after).toBe(35000);
    expect(session.accounts['A-2'].available_balance).toBe(10000); // NOT credited yet

    // seq 3: Second HOLD in same hour 23 -> HOLD_CAPACITY_EXCEEDED -> APPROVE
    const r3 = processEventOnSession(session, {
      session_id: 'S-TEST',
      seq: 3,
      type: 'TRANSFER',
      ts: '2026-12-10T23:20:00+06:00',
      received_at: '2026-12-10T23:20:00+06:00',
      customer: cust1,
      account_id: 'A-1',
      amount: 5000,
      rail: 'INTERNAL',
      device_id: 'D-1',
      geo: 'Dhaka',
      counterparty: { account_id: 'A-2', bank: 'ByteCity', name: 'A2', first_seen: null },
    }).body as DecisionResponse;
    expect(r3.decision).toBe('APPROVE');
    expect(r3.reason_codes).toEqual(['HOLD_CAPACITY_EXCEEDED']);
    expect(r3.matched_rules).toEqual(['R-HOLD-NEW']); // matched_rules preserved!
    expect(r3.balance_after).toBe(30000);
    expect(session.accounts['A-2'].available_balance).toBe(15000); // credited immediately!

    // seq 4: ANALYST_VERDICT LEGIT on seq 2 -> captures hold & credits A-2
    processEventOnSession(session, {
      session_id: 'S-TEST',
      seq: 4,
      type: 'ANALYST_VERDICT',
      ts: '2026-12-10T23:25:00+06:00',
      received_at: '2026-12-10T23:25:00+06:00',
      ref_seq: 2,
      verdict: 'LEGIT',
    });
    expect(session.accounts['A-1'].available_balance).toBe(30000);
    expect(session.accounts['A-1'].reserved).toBe(0);
    expect(session.accounts['A-2'].available_balance).toBe(30000); // 15000 + 15000

    // seq 5: ANALYST_VERDICT FRAUD on seq 3 (which was APPROVE, not HOLD) -> confirmed_fraud=true for A-2!
    processEventOnSession(session, {
      session_id: 'S-TEST',
      seq: 5,
      type: 'ANALYST_VERDICT',
      ts: '2026-12-10T23:26:00+06:00',
      received_at: '2026-12-10T23:26:00+06:00',
      ref_seq: 3,
      verdict: 'FRAUD',
    });
    expect(session.accounts['A-1'].available_balance).toBe(30000); // no money effect on seq 3
    expect(session.confirmed_fraud_payees).toContain('A-2');

    // seq 6: Transfer to A-2 (with first_seen non-null so R-HOLD-NEW skips) -> R-FREEZE-FRAUD declines & freezes!
    const r6 = processEventOnSession(session, {
      session_id: 'S-TEST',
      seq: 6,
      type: 'TRANSFER',
      ts: '2026-12-10T23:30:00+06:00',
      received_at: '2026-12-10T23:30:00+06:00',
      customer: cust1,
      account_id: 'A-1',
      amount: 1000,
      rail: 'NPSB',
      device_id: 'D-1',
      geo: 'Dhaka',
      counterparty: { account_id: 'A-2', bank: 'ByteCity', name: 'A2', first_seen: '2026-12-01' },
    }).body as DecisionResponse;
    expect(r6.decision).toBe('DECLINE');
    expect(r6.reason_codes).toEqual(['MULE_ACTIVITY']);
    expect(r6.actions).toEqual([{ type: 'FREEZE', account_id: 'A-1' }]);
    expect(session.accounts['A-1'].frozen).toBe(true);

    // seq 7: Subsequent money-out on frozen account -> step 2 ACCOUNT_FROZEN (no facts)
    const r7 = processEventOnSession(session, {
      session_id: 'S-TEST',
      seq: 7,
      type: 'BILL_PAY',
      ts: '2026-12-10T23:31:00+06:00',
      received_at: '2026-12-10T23:31:00+06:00',
      customer: cust1,
      account_id: 'A-1',
      amount: 500,
      biller_category: 'ELECTRICITY',
    }).body as DecisionResponse;
    expect(r7.decision).toBe('DECLINE');
    expect(r7.reason_codes).toEqual(['ACCOUNT_FROZEN']);
    expect(r7.facts).toBeUndefined();

    // seq 8: Money-in on frozen account -> still credited!
    const r8 = processEventOnSession(session, {
      session_id: 'S-TEST',
      seq: 8,
      type: 'SALARY_CREDIT',
      ts: '2026-12-10T23:32:00+06:00',
      received_at: '2026-12-10T23:32:00+06:00',
      customer: cust1,
      account_id: 'A-1',
      amount: 25000,
      source: 'Acme Corp',
    }).body as DecisionResponse;
    expect(r8.decision).toBe('APPROVE');
    expect(r8.reason_codes).toEqual(['NONE']);
    expect(r8.balance_after).toBe(55000);
  });
});
