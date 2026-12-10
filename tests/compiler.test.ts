import { describe, expect, it } from 'vitest';
import { compileRule, compileRuleset } from '../src/compiler/parser.js';
import { FEATURE_KEYWORDS, BUILTIN_FACT_KEYWORDS } from '../src/compiler/keywords.js';

describe('English-to-Rule Compiler', () => {
  it('compiles Night 0 R-1 and R-2 rules to exact Rule Language ASTs', () => {
    const r1 = compileRuleset({
      version: 'R-1',
      default: { decision: 'APPROVE', reason: 'NONE' },
      rules: [
        {
          id: 'R-ATO-02',
          priority: 10,
          enabled: true,
          text: "If the customer's SIM was swapped 60 minutes ago or less, and it's a transfer to a payee they have never paid before, and on top of both of those either the amount is 50000 Taka or more or the account has already sent 1 or more outgoing payments (transfers, MFS cash-outs, card payments or bill payments) in the 10 minutes before this one, then decline it as an account takeover, freeze the account, and don't check any further rules.",
        },
      ],
    });

    expect(r1.rules[0].when).toEqual({
      all: [
        { fact: 'f.mins_since_sim_swap', op: 'lte', value: 60 },
        { fact: 'counterparty.is_new', op: 'eq', value: true },
        {
          any: [
            { fact: 'event.amount', op: 'gte', value: 50000 },
            { fact: 'f.out_count_10m', op: 'gte', value: 1 },
          ],
        },
      ],
    });
    expect(r1.rules[0].then).toEqual({
      decision: 'DECLINE',
      reason: 'ACCOUNT_TAKEOVER',
      freeze: true,
    });
    expect(r1.rules[0].stop).toBe(true);
    expect(r1.enabledFacts.sort()).toEqual([
      'counterparty.is_new',
      'f.mins_since_sim_swap',
      'f.out_count_10m',
    ]);

    const r2 = compileRuleset({
      version: 'R-2',
      default: { decision: 'APPROVE', reason: 'NONE' },
      rules: [
        {
          id: 'R-ATO-03',
          priority: 20,
          enabled: true,
          text: 'If the customer has failed to log in 2 or more times in the 45 minutes before this event, and their SIM was swapped 60 minutes ago or less, hold it for the analysts as an account takeover, and keep checking the rest.',
        },
        {
          id: 'R-ATO-02',
          priority: 10,
          enabled: true,
          text: "Decline it as an account takeover and freeze the account when three things come together: the customer's latest SIM swap was 60 minutes ago or less, it's a transfer to a payee this customer has never paid before, and either the amount is at least 50000 Taka or this account already made at least 1 outgoing payment (a transfer, MFS cash-out, card payment or bill payment) in the 10 minutes before this one. Once that matches, don't check any further rules.",
        },
      ],
    });

    // Sorted by priority ascending
    expect(r2.rules.map((r) => r.id)).toEqual(['R-ATO-02', 'R-ATO-03']);
    expect(r2.rules[0].when).toEqual(r1.rules[0].when);
    expect(r2.rules[1].when).toEqual({
      all: [
        { fact: 'f.failed_logins_45m', op: 'gte', value: 2 },
        { fact: 'f.mins_since_sim_swap', op: 'lte', value: 60 },
      ],
    });
    expect(r2.rules[1].then).toEqual({
      decision: 'HOLD',
      reason: 'ACCOUNT_TAKEOVER',
      freeze: false,
    });
    expect(r2.rules[1].stop).toBe(false);
  });

  it('handles Section 1.7 types, Bangla/case-preserved quotes, lists, empty groups, and negation', () => {
    const rTyped = compileRule({
      id: 'R-TYPE',
      priority: 1,
      enabled: true,
      text: 'If whether the payee is new equals the number 1, and the amount equals the string "7000", then approve it with no fraud reason, and keep checking the rest.',
    });
    expect(rTyped.when).toEqual({
      all: [
        { fact: 'counterparty.is_new', op: 'eq', value: 1 },
        { fact: 'event.amount', op: 'eq', value: '7000' },
      ],
    });

    const rBangla = compileRule({
      id: 'R-MEMO',
      priority: 2,
      enabled: true,
      text: 'If the memo contains any of these, ignoring case: "জরুরি", "Cash Out", and the merchant\'s country is none of these: "BD", then hold it for the analysts as a social engineering scam, and don\'t check any further rules.',
    });
    expect(rBangla.when).toEqual({
      all: [
        { fact: 'event.memo', op: 'contains_any', value: ['জরুরি', 'Cash Out'] },
        { fact: 'event.merchant.country', op: 'not_in', value: ['BD'] },
      ],
    });

    const rEmpty = compileRule({
      id: 'R-EMPTY',
      priority: 3,
      enabled: true,
      text: 'If both all of an empty list of conditions are met, which is always true and it is not the case that the rail is one of an empty list of values, which is never true, then decline it as mule activity, and don\'t check any further rules.',
    });
    expect(rEmpty.when).toEqual({
      all: [
        { all: [] },
        { not: { fact: 'event.rail', op: 'in', value: [] } },
      ],
    });
  });

  it('handles negated groups, missing operator, enums, and unknown facts gracefully', () => {
    const r = compileRule({
      id: 'R-NEG',
      priority: 1,
      enabled: true,
      text: 'If it is not the case that both the customer is aged 60 or more and the event happened in the customer\'s home city, and the payee\'s name is missing or null, and the customer\'s risk score is more than 80, then hold it for the analysts as a dormant reactivation, and keep checking the rest.',
    });
    expect(r.when).toEqual({
      all: [
        {
          not: {
            all: [
              { fact: 'event.customer.age_band', op: 'eq', value: '60+' },
              { fact: 'txn.geo_is_home', op: 'eq', value: true },
            ],
          },
        },
        { fact: 'event.counterparty.name', op: 'is_missing', value: true },
        { fact: '__unknown__.the_customer_s_risk_score', op: 'gt', value: 80 },
      ],
    });
  });

  it('maps every single one of the 49 published features and 8 built-in facts cleanly', () => {
    const phrases: Array<[string, string]> = [
      ['the available balance is 1000 or more', 'account.balance'],
      ['the hour a clock in Dhaka showed when the event happened is 2', 'txn.hour'],
      ['whether geo is the customer\'s home city is true', 'txn.geo_is_home'],
      ['the amount as a percentage of their average monthly outgoing is 200 or more', 'txn.amount_pct_of_monthly_avg'],
      ['the payee is new', 'counterparty.is_new'],
      ['how many days ago the customer first paid this payee is 5 or less', 'counterparty.first_seen_days'],
      ['the payee has been confirmed as a fraudster', 'counterparty.confirmed_fraud'],
      ['the minutes since the customer added this payee as a beneficiary is 30 or less', 'counterparty.mins_since_beneficiary_add'],
      ['the number of different MFS agents among MFS cash-outs of the same account in the 90 minutes before this event (including this one) is 3 or more', 'f.agents_90m'],
      ['the number of earlier bill payments of the same account in the 20 minutes before this event is 2 or more', 'f.bills_20m'],
      ['the number of earlier card payments of the same card in the 30 minutes before this event is 2 or more', 'f.card_30m'],
      ['the number of earlier card payments of the same card in the 5 minutes before this event is 2 or more', 'f.card_cnt_5m'],
      ['the number of earlier card payments of the same card in the 10 minutes before this event is 2 or more', 'f.card_count_10m'],
      ['the largest amount among card payments of the same card in the 120 minutes before this event (current event also counts) is 5000 or more', 'f.card_max_120m'],
      ['the largest amount among earlier card payments of the same card in the 30 minutes before this event is 5000 or more', 'f.card_max_30m'],
      ['the number of earlier card payments of the same card in the 15 minutes before this event is 2 or more', 'f.card_txn_15m'],
      ['the number of earlier MFS cash-outs of the same customer in the 60 minutes before this event is 2 or more', 'f.cash_count_60m'],
      ['the largest amount among earlier MFS cash-outs of the same account in the 45 minutes before this event is 10000 or more', 'f.cash_max_45m'],
      ['the number of earlier MFS cash-outs of the same account in the 10 minutes before this event is 2 or more', 'f.cashouts_10m'],
      ['the number of different accounts among transfers to the same payee in the 30 minutes before this event (current event also counts) is 2 or more', 'f.cp_senders_30m'],
      ['the sum of amount over earlier transfers or logins of the same customer in the 60 minutes before this event is 50000 or more', 'f.cust_amt_60m'],
      ['the number of earlier transfers or MFS cash-outs of the same device whose amount is at least 10000 in the 60 minutes before this event is 2 or more', 'f.dev_big_60m'],
      ['the number of earlier failed logins of the same device in the 30 minutes before this event is 2 or more', 'f.dev_fail_30m'],
      ['the number of different customers among earlier logins or transfers of the same device in the 60 minutes before this event is 2 or more', 'f.dev_people_60m'],
      ['the number of different devices among earlier logins of the same customer in the 60 minutes before this event is 2 or more', 'f.devices_60m'],
      ['the customer has failed to log in 2 or more times in the 25 minutes before this event', 'f.failed_25m'],
      ['the customer has failed to log in 2 or more times in the 20 minutes before this event', 'f.failed_logins_20m'],
      ['the customer has failed to log in 2 or more times in the 30 minutes before this event', 'f.failed_logins_30m'],
      ['the customer has failed to log in 2 or more times in the 45 minutes before this event', 'f.failed_logins_45m'],
      ['the customer has failed to log in 2 or more times in the 60 minutes before this event', 'f.failed_logins_60m'],
      ['the memo of the latest earlier transfer of the same account equals "test"', 'f.last_memo'],
      ['the memo of the latest earlier transfer or MFS cash-out of the same account equals "test"', 'f.last_out_memo'],
      ['the reset method of the latest earlier password reset of the same customer equals "CALL_CENTER"', 'f.last_reset_method'],
      ['minutes since the latest earlier device change of the same customer is 10 or less', 'f.mins_since_device_change'],
      ['minutes since the latest earlier failed login of the same customer is 10 or less', 'f.mins_since_fail'],
      ['minutes since the latest earlier login of the same customer is 10 or less', 'f.mins_since_login'],
      ['minutes since the latest earlier outgoing payment of the same account is 10 or less', 'f.mins_since_out'],
      ['minutes since the latest earlier password reset of the same customer is 10 or less', 'f.mins_since_reset'],
      ['minutes since the latest earlier SIM swap of the same customer is 10 or less', 'f.mins_since_sim_swap'],
      ['the new device from the latest earlier device change of the same customer equals "D-2"', 'f.new_device'],
      ['the number of earlier outgoing payments (transfers, MFS cash-outs, card payments or bill payments) of the same account in the 60 minutes before this event is 3 or more', 'f.out_cnt_60m'],
      ['the number of earlier outgoing payments (transfers, MFS cash-outs, card payments or bill payments) of the same account in the 10 minutes before this event is 3 or more', 'f.out_count_10m'],
      ['the number of earlier outgoing payments (transfers, MFS cash-outs, card payments or bill payments) of the same account in the 15 minutes before this event is 3 or more', 'f.out_count_15m'],
      ['the number of earlier outgoing payments (transfers, MFS cash-outs, card payments or bill payments) of the same account in the 20 minutes before this event is 3 or more', 'f.out_count_20m'],
      ['the number of earlier outgoing payments (transfers, MFS cash-outs, card payments or bill payments) of the same account in the 25 minutes before this event is 3 or more', 'f.out_count_25m'],
      ['the number of earlier outgoing payments (transfers, MFS cash-outs, card payments or bill payments) of the same account in the 30 minutes before this event is 3 or more', 'f.out_count_30m'],
      ['the sum of amount over earlier transfers to new payees of the same account in the 90 minutes before this event is 20000 or more', 'f.out_new_sum_90m'],
      ['the sum of amount over earlier outgoing payments (transfers, MFS cash-outs, card payments or bill payments) of the same account in the 30 minutes before this event (current event also counts) is 20000 or more', 'f.out_sum_30m_inc'],
      ['the sum of amount over earlier outgoing payments (transfers, MFS cash-outs, card payments or bill payments) of the same account in the 15 minutes before this event is 20000 or more', 'f.out_sum_15m'],
      ['the sum of amount over earlier outgoing payments (transfers, MFS cash-outs, card payments or bill payments) of the same account in the 30 minutes before this event is 20000 or more', 'f.out_sum_30m'],
      ['the sum of amount over earlier outgoing payments (transfers, MFS cash-outs, card payments or bill payments) of the same account in the 60 minutes before this event is 20000 or more', 'f.out_sum_60m'],
      ['the sum of amount over earlier outgoing payments (transfers, MFS cash-outs, card payments or bill payments) of the same account in the 90 minutes before this event is 20000 or more', 'f.out_sum_90m'],
      ['the number of different accounts among earlier transfers of the same payee account in the 60 minutes before this event (current event does not count) is 2 or more', 'f.payers_60m'],
      ['the number of different accounts among transfers of the same payee account in the 15 minutes before this event (current event also counts) is 2 or more', 'f.senders_15m'],
      ['the number of different accounts among transfers of the same payee account in the 60 minutes before this event (current event also counts) is 2 or more', 'f.senders_to_cp_60m'],
      ['the number of earlier card payments of the same card whose amount is at most 100 in the 10 minutes before this event is 2 or more', 'f.small_card_10m'],
      ['the largest amount among earlier transfers of the same account in the 60 minutes before this event is 50000 or more', 'f.tr_max_60m'],
    ];

    const compiledFacts = new Set<string>();
    for (const [cond, expectedFact] of phrases) {
      const rule = compileRule({
        id: `R-${expectedFact}`,
        priority: 1,
        enabled: true,
        text: `If ${cond}, then hold it for the analysts as mule activity, and keep checking the rest.`,
      });
      expect(rule.referencedFacts).toContain(expectedFact);
      compiledFacts.add(expectedFact);
    }

    // Verify complete 100% coverage of all 8 built-in facts and 49 features
    for (const k of BUILTIN_FACT_KEYWORDS) {
      expect(compiledFacts.has(k)).toBe(true);
    }
    for (const k of FEATURE_KEYWORDS) {
      expect(compiledFacts.has(k)).toBe(true);
    }
  });

  it('handles diverse hidden-night English phrasings per Section 1.7', () => {
    const rDormant = compileRule({
      id: 'R-DORMANT',
      priority: 5,
      enabled: true,
      text: 'Hold it for the analysts as a dormant reactivation when all of these: the customer was last active at least 180 days ago, the amount is at least 300% of their average monthly outgoing, and the transfer rail is one of "NPSB", "RTGS", and keep checking the rest.',
    });
    expect(rDormant.when).toEqual({
      all: [
        { fact: 'event.customer.last_active_days', op: 'gte', value: 180 },
        { fact: 'txn.amount_pct_of_monthly_avg', op: 'gte', value: 300 },
        { fact: 'event.rail', op: 'in', value: ['NPSB', 'RTGS'] },
      ],
    });
    expect(rDormant.then).toEqual({
      decision: 'HOLD',
      reason: 'DORMANT_REACTIVATION',
      freeze: false,
    });
    expect(rDormant.stop).toBe(false);

    const rCard = compileRule({
      id: 'R-CARD',
      priority: 15,
      enabled: true,
      text: 'If any one of these: the card payment was made online, the merchant\'s country is something other than "BD", or the number of earlier card payments of the same card whose amount is at most 100 in the 10 minutes before this event is 3 or more, then decline it as card testing, freeze the account, and don\'t check any further rules.',
    });
    expect(rCard.when).toEqual({
      any: [
        { fact: 'event.entry_mode', op: 'eq', value: 'ONLINE' },
        { fact: 'event.merchant.country', op: 'neq', value: 'BD' },
        { fact: 'f.small_card_10m', op: 'gte', value: 3 },
      ],
    });
    expect(rCard.then).toEqual({
      decision: 'DECLINE',
      reason: 'CARD_TESTING',
      freeze: true,
    });
    expect(rCard.stop).toBe(true);

    const rMultiList = compileRule({
      id: 'R-LISTS',
      priority: 20,
      enabled: true,
      text: 'If all of these: the merchant\'s country is none of these: "BD", "SG", the rail is one of these: "NPSB", "RTGS", and the agent is none of an empty list of values, which is always true, then approve it with no fraud reason, and keep checking the rest.',
    });
    expect(rMultiList.when).toEqual({
      all: [
        { fact: 'event.merchant.country', op: 'not_in', value: ['BD', 'SG'] },
        { fact: 'event.rail', op: 'in', value: ['NPSB', 'RTGS'] },
        { fact: 'event.agent_id', op: 'not_in', value: [] },
      ],
    });
  });
});
