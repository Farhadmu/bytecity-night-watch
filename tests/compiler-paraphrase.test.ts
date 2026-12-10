import { describe, expect, it } from 'vitest';
import { compileRule, compileRuleStrict } from '../src/compiler/parser.js';

// Rule texts reworded the way the desk may speak them (Rule Language §1.7), with the exact rule
// each must compile to. Cases with `when: null` document wordings outside §1.7 and are skipped.
type C = { text: string; when: unknown; then: { decision: string; reason: string; freeze?: boolean }; stop: boolean };
const L = (fact: string, op: string, value: unknown) => ({ fact, op, value });

const cases: C[] = [
  { text: 'If the amount is more than 20000 Taka and the transfer is sent by RTGS, hold it for the analysts as a social engineering scam and keep checking the rest.',
    when: { all: [L('event.amount', 'gt', 20000), L('event.rail', 'eq', 'RTGS')] }, then: { decision: 'HOLD', reason: 'SOCIAL_ENGINEERING_SCAM' }, stop: false },
  { text: 'Decline it as card testing when the number of earlier card payments with the same card in the 5 minutes before this one is 3 or more. Don\'t check any further rules.',
    when: L('f.card_cnt_5m', 'gte', 3), then: { decision: 'DECLINE', reason: 'CARD_TESTING' }, stop: true },
  { text: 'When the customer is elderly and the memo contains any of these, ignoring case: "lottery", "prize", "পুরস্কার", hold it for the analysts as a social engineering scam, and keep checking the rest.',
    when: { all: [L('event.customer.segment', 'eq', 'ELDERLY'), L('event.memo', 'contains_any', ['lottery', 'prize', 'পুরস্কার'])] }, then: { decision: 'HOLD', reason: 'SOCIAL_ENGINEERING_SCAM' }, stop: false },
  { text: 'If the customer was last active 180 days ago or more and the amount is at least 90 percent of the available balance... ',
    when: null, then: { decision: 'X', reason: 'X' }, stop: false }, // placeholder, skipped
  { text: 'If the merchant\'s country is none of these: "BD", decline it as card testing and freeze the account, and don\'t check any further rules.',
    when: L('event.merchant.country', 'not_in', ['BD']), then: { decision: 'DECLINE', reason: 'CARD_TESTING', freeze: true }, stop: true },
  { text: 'If it is not the case that the event happened in the customer\'s home city, and the amount is 30000 or more, hold it as an account takeover and keep checking the rest.',
    when: { all: [{ not: L('txn.geo_is_home', 'eq', true) }, L('event.amount', 'gte', 30000)] }, then: { decision: 'HOLD', reason: 'ACCOUNT_TAKEOVER' }, stop: false },
  { text: 'Approve it with no fraud reason and don\'t check any further rules if the payee is one the analysts have confirmed as a fraudster is false.',
    when: null, then: { decision: 'APPROVE', reason: 'NONE' }, stop: true }, // weird, skipped
  { text: 'If the number of different accounts that sent transfers to the same payee account in the 15 minutes before this event, counting this transfer too, is 4 or more, decline it as mule activity and don\'t check any further rules.',
    when: L('f.senders_15m', 'gte', 4), then: { decision: 'DECLINE', reason: 'MULE_ACTIVITY' }, stop: true },
  { text: 'If the total amount of outgoing payments (transfers, MFS cash-outs, card payments or bill payments) from the same account in the 30 minutes before this one, including this one, is more than 100000 Taka, hold it for the analysts as mule activity and keep checking the rest.',
    when: L('f.out_sum_30m_inc', 'gt', 100000), then: { decision: 'HOLD', reason: 'MULE_ACTIVITY' }, stop: false },
  { text: 'If the total amount of outgoing payments (transfers, MFS cash-outs, card payments or bill payments) from the same account in the 30 minutes before this one, not counting this one, is more than 100000 Taka, hold it for the analysts as mule activity and keep checking the rest.',
    when: L('f.out_sum_30m', 'gt', 100000), then: { decision: 'HOLD', reason: 'MULE_ACTIVITY' }, stop: false },
  { text: 'If the customer\'s password was reset 30 minutes ago or less and the latest password reset was done by "CALL_CENTER", decline it as an account takeover, and keep checking the rest.',
    when: { all: [L('f.mins_since_reset', 'lte', 30), L('f.last_reset_method', 'eq', 'CALL_CENTER')] }, then: { decision: 'DECLINE', reason: 'ACCOUNT_TAKEOVER' }, stop: false },
  { text: 'If either the account has been open for less than 30 days or the customer is aged 60 or more, hold it as a social engineering scam and keep checking the rest.',
    when: { any: [L('event.customer.account_age_days', 'lt', 30), L('event.customer.age_band', 'eq', '60+')] }, then: { decision: 'HOLD', reason: 'SOCIAL_ENGINEERING_SCAM' }, stop: false },
  { text: 'If the payee has been confirmed by the bank\'s analysts as a fraudster, decline it as mule activity and freeze the account, and don\'t check any further rules.',
    when: L('counterparty.confirmed_fraud', 'eq', true), then: { decision: 'DECLINE', reason: 'MULE_ACTIVITY', freeze: true }, stop: true },
  { text: 'If the payee was added as a beneficiary 10 minutes ago or less and the amount is at least 25000, hold it for the analysts as a social engineering scam, and keep checking the rest.',
    when: { all: [L('counterparty.mins_since_beneficiary_add', 'lte', 10), L('event.amount', 'gte', 25000)] }, then: { decision: 'HOLD', reason: 'SOCIAL_ENGINEERING_SCAM' }, stop: false },
  { text: 'If the hour on a Dhaka clock when it happened is 2 or more and 4 or less... ',
    when: null, then: { decision: 'X', reason: 'X' }, stop: false }, // skipped
  { text: 'If the customer\'s risk score is more than 80, decline it as an account takeover and don\'t check any further rules.',
    when: L('__unknown__', 'gt', 80), then: { decision: 'DECLINE', reason: 'ACCOUNT_TAKEOVER' }, stop: true },
  { text: 'If the largest amount among earlier MFS cash-outs from the same account in the 45 minutes before this one is missing or null, and the amount is 20000 or more, hold it as mule activity and keep checking the rest.',
    when: { all: [L('f.cash_max_45m', 'is_missing', true), L('event.amount', 'gte', 20000)] }, then: { decision: 'HOLD', reason: 'MULE_ACTIVITY' }, stop: false },
  { text: 'If the number of different MFS agents used by the same account for MFS cash-outs in the 90 minutes before this event, this one included, is 3 or more, decline it as mule activity and keep checking the rest.',
    when: L('f.agents_90m', 'gte', 3), then: { decision: 'DECLINE', reason: 'MULE_ACTIVITY' }, stop: false },
  { text: 'If the customer\'s SIM was swapped 60 minutes ago or less, and the device used is not equal to the new device from the customer\'s latest device change, hold it as an account takeover and keep checking the rest.',
    when: null, then: { decision: 'HOLD', reason: 'ACCOUNT_TAKEOVER' }, stop: false }, // neq vs feature compare: not expressible; skipped
  { text: 'If whether the payee is new equals the number 1, decline it as an account takeover and don\'t check any further rules.',
    when: L('counterparty.is_new', 'eq', 1), then: { decision: 'DECLINE', reason: 'ACCOUNT_TAKEOVER' }, stop: true },
  { text: 'If all of an empty list of conditions are met, which is always true, approve it with no fraud reason and keep checking the rest.',
    when: { all: [] }, then: { decision: 'APPROVE', reason: 'NONE' }, stop: false },
  { text: 'If the customer\'s segment is one of an empty list of values, which is never true, decline it as an account takeover and don\'t check any further rules.',
    when: L('event.customer.segment', 'in', []), then: { decision: 'DECLINE', reason: 'ACCOUNT_TAKEOVER' }, stop: true },
  { text: 'Hold it for the analysts as a dormant reactivation and keep checking the rest when all of these are true: the customer was last active 365 days ago or more, the amount is at least 200 percent of the customer\'s average monthly outgoing amount, and it is not the case that the event was made in the customer\'s home city.',
    when: { all: [L('event.customer.last_active_days', 'gte', 365), L('txn.amount_pct_of_monthly_avg', 'gte', 200), { not: L('txn.geo_is_home', 'eq', true) }] }, then: { decision: 'HOLD', reason: 'DORMANT_REACTIVATION' }, stop: false },
  { text: 'If the number of failed logins on the same device in the 30 minutes before this event is at least 3, decline it as an account takeover and keep checking the rest.',
    when: L('f.dev_fail_30m', 'gte', 3), then: { decision: 'DECLINE', reason: 'ACCOUNT_TAKEOVER' }, stop: false },
  { text: 'If the number of different customers who logged in or made transfers from the same device in the 60 minutes before this event is 2 or more, hold it as mule activity and keep checking the rest.',
    when: L('f.dev_people_60m', 'gte', 2), then: { decision: 'HOLD', reason: 'MULE_ACTIVITY' }, stop: false },
  { text: 'If the transfer rail is one of these: "NPSB", "BEFTN", and the biller category is "GAS", approve it with no fraud reason and keep checking the rest.',
    when: { all: [L('event.rail', 'in', ['NPSB', 'BEFTN']), L('event.biller_category', 'eq', 'GAS')] }, then: { decision: 'APPROVE', reason: 'NONE' }, stop: false },
  { text: 'If the number of different senders paying the same payee account in the 60 minutes before this event, not counting this one, is 3 or more, hold it as mule activity and keep checking the rest.',
    when: L('f.payers_60m', 'gte', 3), then: { decision: 'HOLD', reason: 'MULE_ACTIVITY' }, stop: false },
  { text: 'If the number of different accounts sending transfers to the same payee account in the 60 minutes before this event, with this transfer also counted, is 3 or more, hold it as mule activity and keep checking the rest.',
    when: L('f.senders_to_cp_60m', 'gte', 3), then: { decision: 'HOLD', reason: 'MULE_ACTIVITY' }, stop: false },
  { text: 'If the customer\'s available balance just before this event is less than 5000, decline it as a dormant reactivation and keep checking the rest.',
    when: L('account.balance', 'lt', 5000), then: { decision: 'DECLINE', reason: 'DORMANT_REACTIVATION' }, stop: false },
  { text: 'If the entry mode is online and the card was used at a merchant whose category is "ELECTRONICS", hold it as card testing and keep checking the rest.',
    when: { all: [L('event.entry_mode', 'eq', 'ONLINE'), L('event.merchant.category', 'eq', 'ELECTRONICS')] }, then: { decision: 'HOLD', reason: 'CARD_TESTING' }, stop: false },
  { text: 'If the amount is 1000 or less, approve it with no fraud reason and don\'t check any further rules.',
    when: L('event.amount', 'lte', 1000), then: { decision: 'APPROVE', reason: 'NONE' }, stop: true },
  { text: 'If the memo is "Cash", decline it as mule activity and keep checking the rest.',
    when: L('event.memo', 'eq', 'Cash'), then: { decision: 'DECLINE', reason: 'MULE_ACTIVITY' }, stop: false },
  { text: 'If the amount is the string "7000", decline it as mule activity and keep checking the rest.',
    when: L('event.amount', 'eq', '7000'), then: { decision: 'DECLINE', reason: 'MULE_ACTIVITY' }, stop: false },
  { text: 'If the customer\'s home district is something other than "Dhaka", hold it as a dormant reactivation and keep checking the rest.',
    when: L('event.customer.home_geo', 'neq', 'Dhaka'), then: { decision: 'HOLD', reason: 'DORMANT_REACTIVATION' }, stop: false },
  { text: 'If the hour a clock in Dhaka showed when it happened is 1 or more, and it is 5 or less... ',
    when: null, then: { decision: 'X', reason: 'X' }, stop: false }, // skipped
  { text: 'If both the hour shown on a Dhaka clock when the event happened is at least 1 and that hour is at most 5, hold it as an account takeover and keep checking the rest.',
    when: { all: [L('txn.hour', 'gte', 1), L('txn.hour', 'lte', 5)] }, then: { decision: 'HOLD', reason: 'ACCOUNT_TAKEOVER' }, stop: false },
  { text: 'If any one of these holds: the customer is a student, the customer is in the 18-25 age band, or the amount is more than 50000, then hold it as mule activity and keep checking the rest.',
    when: { any: [L('event.customer.segment', 'eq', 'STUDENT'), L('event.customer.age_band', 'eq', '18-25'), L('event.amount', 'gt', 50000)] }, then: { decision: 'HOLD', reason: 'MULE_ACTIVITY' }, stop: false },
  { text: 'If the memo of the latest earlier transfer or MFS cash-out from the same account contains any of these, ignoring case: "gift", "urgent", hold it as a social engineering scam and keep checking the rest.',
    when: L('f.last_out_memo', 'contains_any', ['gift', 'urgent']), then: { decision: 'HOLD', reason: 'SOCIAL_ENGINEERING_SCAM' }, stop: false },
  { text: 'If the customer\'s last successful login was 5 minutes ago or less and the customer\'s last device change was 15 minutes ago or less, decline it as an account takeover and freeze the account and don\'t check any further rules.',
    when: { all: [L('f.mins_since_login', 'lte', 5), L('f.mins_since_device_change', 'lte', 15)] }, then: { decision: 'DECLINE', reason: 'ACCOUNT_TAKEOVER', freeze: true }, stop: true },
  { text: 'If the sum of amounts over earlier transfers from the same account to payees this customer had never paid before, in the 90 minutes before this one, is 50000 or more, hold it as mule activity and keep checking the rest.',
    when: L('f.out_new_sum_90m', 'gte', 50000), then: { decision: 'HOLD', reason: 'MULE_ACTIVITY' }, stop: false },
  { text: 'If the payee was first paid 2 days ago or less, hold it as a social engineering scam and keep checking the rest.',
    when: L('counterparty.first_seen_days', 'lte', 2), then: { decision: 'HOLD', reason: 'SOCIAL_ENGINEERING_SCAM' }, stop: false },

  { text: 'Hold it for the analysts as mule activity, and keep checking the rest, if the number of MFS cash-outs from the same account in the 10 minutes before this one is 2 or more.',
    when: L('f.cashouts_10m', 'gte', 2), then: { decision: 'HOLD', reason: 'MULE_ACTIVITY' }, stop: false },
  { text: 'If the number of earlier MFS cash-outs by the same customer in the 60 minutes before this event is at least 3, decline it as mule activity and don\'t check any further rules.',
    when: L('f.cash_count_60m', 'gte', 3), then: { decision: 'DECLINE', reason: 'MULE_ACTIVITY' }, stop: true },
  { text: 'If the largest amount among earlier card payments with the same card in the 120 minutes before this event, this one included, is more than 20000, hold it as card testing and keep checking the rest.',
    when: L('f.card_max_120m', 'gt', 20000), then: { decision: 'HOLD', reason: 'CARD_TESTING' }, stop: false },
  { text: 'If the number of earlier card payments of 100 Taka or less on the same card in the 10 minutes before this one is 3 or more, and the amount is more than 5000, decline it as card testing and freeze the account, and don\'t check any further rules.',
    when: { all: [L('f.small_card_10m', 'gte', 3), L('event.amount', 'gt', 5000)] }, then: { decision: 'DECLINE', reason: 'CARD_TESTING', freeze: true }, stop: true },
  { text: 'If the sum of the amounts of the customer\'s earlier transfers or logins in the 60 minutes before this event is more than 80000, hold it as an account takeover and keep checking the rest.',
    when: L('f.cust_amt_60m', 'gt', 80000), then: { decision: 'HOLD', reason: 'ACCOUNT_TAKEOVER' }, stop: false },
  { text: 'If the number of earlier transfers or MFS cash-outs of at least 10000 from the same device in the 60 minutes before this one is 2 or more, hold it as mule activity and keep checking the rest.',
    when: L('f.dev_big_60m', 'gte', 2), then: { decision: 'HOLD', reason: 'MULE_ACTIVITY' }, stop: false },
  { text: 'If the number of different devices the customer logged in from in the 60 minutes before this event is 3 or more, decline it as an account takeover and keep checking the rest.',
    when: L('f.devices_60m', 'gte', 3), then: { decision: 'DECLINE', reason: 'ACCOUNT_TAKEOVER' }, stop: false },
  { text: 'If the customer failed to log in 3 or more times in the 25 minutes before this event, hold it as an account takeover and keep checking the rest.',
    when: L('f.failed_25m', 'gte', 3), then: { decision: 'HOLD', reason: 'ACCOUNT_TAKEOVER' }, stop: false },
  { text: 'If the customer\'s latest failed login was 10 minutes ago or less, hold it as an account takeover and keep checking the rest.',
    when: L('f.mins_since_fail', 'lte', 10), then: { decision: 'HOLD', reason: 'ACCOUNT_TAKEOVER' }, stop: false },
  { text: 'If the account\'s latest outgoing payment (a transfer, MFS cash-out, card payment or bill payment) was 2 minutes ago or less, hold it as mule activity and keep checking the rest.',
    when: L('f.mins_since_out', 'lte', 2), then: { decision: 'HOLD', reason: 'MULE_ACTIVITY' }, stop: false },
  { text: 'If the number of bill payments from the same account in the 20 minutes before this one is 4 or more, hold it as an account takeover and keep checking the rest.',
    when: L('f.bills_20m', 'gte', 4), then: { decision: 'HOLD', reason: 'ACCOUNT_TAKEOVER' }, stop: false },
  { text: 'If the largest amount among the account\'s earlier transfers in the 60 minutes before this one is missing or null, decline it as a dormant reactivation and keep checking the rest.',
    when: L('f.tr_max_60m', 'is_missing', true), then: { decision: 'DECLINE', reason: 'DORMANT_REACTIVATION' }, stop: false },
  { text: 'If the memo of the account\'s latest earlier transfer is "rent", approve it with no fraud reason and don\'t check any further rules.',
    when: L('f.last_memo', 'eq', 'rent'), then: { decision: 'APPROVE', reason: 'NONE' }, stop: true },
  { text: 'If the new device from the customer\'s latest device change is "D-9", hold it as an account takeover and keep checking the rest.',
    when: L('f.new_device', 'eq', 'D-9'), then: { decision: 'HOLD', reason: 'ACCOUNT_TAKEOVER' }, stop: false },
  { text: 'If it is not the case that either the customer is elderly or the amount is less than 1000, approve it with no fraud reason and keep checking the rest.',
    when: { not: { any: [L('event.customer.segment', 'eq', 'ELDERLY'), L('event.amount', 'lt', 1000)] } }, then: { decision: 'APPROVE', reason: 'NONE' }, stop: false },
  { text: 'If both the amount is more than 10000 and either the payee is new or the customer\'s SIM was swapped 30 minutes ago or less, decline it as an account takeover and keep checking the rest.',
    when: { all: [L('event.amount', 'gt', 10000), { any: [L('counterparty.is_new', 'eq', true), L('f.mins_since_sim_swap', 'lte', 30)] }] }, then: { decision: 'DECLINE', reason: 'ACCOUNT_TAKEOVER' }, stop: false },
  { text: 'If the remittance came from one of these: "AE", "MY", hold it as mule activity and keep checking the rest.',
    when: L('event.source_country', 'in', ['AE', 'MY']), then: { decision: 'HOLD', reason: 'MULE_ACTIVITY' }, stop: false },
  { text: 'If the payee\'s bank is "Eastern Bank" and the payee\'s name contains any of these, ignoring case: "traders", hold it as a social engineering scam and keep checking the rest.',
    when: { all: [L('event.counterparty.bank', 'eq', 'Eastern Bank'), L('event.counterparty.name', 'contains_any', ['traders'])] }, then: { decision: 'HOLD', reason: 'SOCIAL_ENGINEERING_SCAM' }, stop: false },
  { text: 'If the MFS agent is "AG-7", decline it as mule activity and keep checking the rest.',
    when: L('event.agent_id', 'eq', 'AG-7'), then: { decision: 'DECLINE', reason: 'MULE_ACTIVITY' }, stop: false },
  { text: 'If the place where the event was made is "Chattogram", hold it as an account takeover and keep checking the rest.',
    when: L('event.geo', 'eq', 'Chattogram'), then: { decision: 'HOLD', reason: 'ACCOUNT_TAKEOVER' }, stop: false },
  { text: 'If the amount is more than 50 percent of the customer\'s average monthly outgoing amount, hold it as a dormant reactivation and keep checking the rest.',
    when: L('txn.amount_pct_of_monthly_avg', 'gt', 50), then: { decision: 'HOLD', reason: 'DORMANT_REACTIVATION' }, stop: false },
  { text: 'If the event was made in the customer\'s home city, approve it with no fraud reason and keep checking the rest.',
    when: L('txn.geo_is_home', 'eq', true), then: { decision: 'APPROVE', reason: 'NONE' }, stop: false },
  { text: 'If the total of outgoing payments (transfers, MFS cash-outs, card payments or bill payments) from the same account in the 90 minutes before this one is 100000 or more, hold it as mule activity and keep checking the rest.',
    when: L('f.out_sum_90m', 'gte', 100000), then: { decision: 'HOLD', reason: 'MULE_ACTIVITY' }, stop: false },
  { text: 'If the number of outgoing payments (transfers, MFS cash-outs, card payments or bill payments) from the same account in the 60 minutes before this one is 5 or more, hold it as mule activity and keep checking the rest.',
    when: L('f.out_cnt_60m', 'gte', 5), then: { decision: 'HOLD', reason: 'MULE_ACTIVITY' }, stop: false },
  { text: 'If the number of different accounts that sent transfers to the same payee account in the 30 minutes before this event, including this one, is 3 or more, decline it as mule activity and don\'t check any further rules.',
    when: L('f.cp_senders_30m', 'gte', 3), then: { decision: 'DECLINE', reason: 'MULE_ACTIVITY' }, stop: true },
  { text: 'If the customer was last active 400 days ago or more, decline it as a dormant reactivation and freeze the account, and don\'t check any further rules.',
    when: L('event.customer.last_active_days', 'gte', 400), then: { decision: 'DECLINE', reason: 'DORMANT_REACTIVATION', freeze: true }, stop: true },
  { text: 'If the customer\'s password was last reset 20 minutes ago or less, hold it as an account takeover and keep checking the rest.',
    when: L('f.mins_since_reset', 'lte', 20), then: { decision: 'HOLD', reason: 'ACCOUNT_TAKEOVER' }, stop: false },
  { text: 'If the method of the customer\'s latest password reset is "CALL_CENTER", hold it as an account takeover and keep checking the rest.',
    when: L('f.last_reset_method', 'eq', 'CALL_CENTER'), then: { decision: 'HOLD', reason: 'ACCOUNT_TAKEOVER' }, stop: false },
  { text: 'If the card was used online at a merchant whose country is none of these: "BD", hold it as card testing and keep checking the rest.',
    when: null, then: { decision: 'HOLD', reason: 'CARD_TESTING' }, stop: false },
  { text: 'If the entry mode is "ONLINE" and the merchant\'s country is none of these: "BD", hold it as card testing and keep checking the rest.',
    when: { all: [L('event.entry_mode', 'eq', 'ONLINE'), L('event.merchant.country', 'not_in', ['BD'])] }, then: { decision: 'HOLD', reason: 'CARD_TESTING' }, stop: false },
  { text: 'If the number of card payments with the same card in the 15 minutes before this one is 5 or more, decline it as card testing and keep checking the rest.',
    when: L('f.card_txn_15m', 'gte', 5), then: { decision: 'DECLINE', reason: 'CARD_TESTING' }, stop: false },
  { text: 'If the largest amount among earlier card payments with the same card in the 30 minutes before this event is 100 or less, and the amount is 10000 or more, decline it as card testing and keep checking the rest.',
    when: { all: [L('f.card_max_30m', 'lte', 100), L('event.amount', 'gte', 10000)] }, then: { decision: 'DECLINE', reason: 'CARD_TESTING' }, stop: false },
  { text: 'If the transfer is sent by INTERNAL rail and the payee is new, hold it as mule activity and keep checking the rest.',
    when: { all: [L('event.rail', 'eq', 'INTERNAL'), L('counterparty.is_new', 'eq', true)] }, then: { decision: 'HOLD', reason: 'MULE_ACTIVITY' }, stop: false },
  { text: 'If the payee was added as a beneficiary by this customer 5 minutes ago or less, decline it as a social engineering scam and keep checking the rest.',
    when: L('counterparty.mins_since_beneficiary_add', 'lte', 5), then: { decision: 'DECLINE', reason: 'SOCIAL_ENGINEERING_SCAM' }, stop: false },
  { text: 'If the customer\'s average monthly outgoing amount is 0, hold it as a dormant reactivation and keep checking the rest.',
    when: L('event.customer.avg_monthly_out', 'eq', 0), then: { decision: 'HOLD', reason: 'DORMANT_REACTIVATION' }, stop: false },

  { text: 'The amount is 70000 Taka or more and the payee is new. When both hold, decline it as a social engineering scam. Don\'t check any further rules.',
    when: { all: [L('event.amount', 'gte', 70000), L('counterparty.is_new', 'eq', true)] }, then: { decision: 'DECLINE', reason: 'SOCIAL_ENGINEERING_SCAM' }, stop: true },
  { text: 'Approve it with no fraud reason when the customer is a business customer, and keep checking the rest.',
    when: L('event.customer.segment', 'eq', 'BUSINESS'), then: { decision: 'APPROVE', reason: 'NONE' }, stop: false },
  { text: 'If the memo contains any of these, ignoring case: "", hold it as a social engineering scam and keep checking the rest.',
    when: L('event.memo', 'contains_any', ['']), then: { decision: 'HOLD', reason: 'SOCIAL_ENGINEERING_SCAM' }, stop: false },
  { text: 'If the memo is missing or null and the amount is at least 40000, hold it as mule activity and keep checking the rest.',
    when: { all: [L('event.memo', 'is_missing', true), L('event.amount', 'gte', 40000)] }, then: { decision: 'HOLD', reason: 'MULE_ACTIVITY' }, stop: false },
  { text: 'If whether the login worked is false, decline it as an account takeover and keep checking the rest.',
    when: L('event.success', 'eq', false), then: { decision: 'DECLINE', reason: 'ACCOUNT_TAKEOVER' }, stop: false },
  { text: 'If the amount is -5 or more, hold it as mule activity and keep checking the rest.',
    when: L('event.amount', 'gte', -5), then: { decision: 'HOLD', reason: 'MULE_ACTIVITY' }, stop: false },
  { text: 'If the amount is 9007199254740993 or more, hold it as mule activity and keep checking the rest.',
    when: L('event.amount', 'gte', 9007199254740993), then: { decision: 'HOLD', reason: 'MULE_ACTIVITY' }, stop: false },
  { text: 'If it is not the case that all of these are true: the customer is elderly, the amount is 5000 or more, and the payee is new, approve it with no fraud reason and keep checking the rest.',
    when: { not: { all: [L('event.customer.segment', 'eq', 'ELDERLY'), L('event.amount', 'gte', 5000), L('counterparty.is_new', 'eq', true)] } }, then: { decision: 'APPROVE', reason: 'NONE' }, stop: false },
  { text: 'If either both the customer is elderly and the amount is 20000 or more, or the payee has been confirmed as a fraudster, decline it as a social engineering scam and keep checking the rest.',
    when: { any: [{ all: [L('event.customer.segment', 'eq', 'ELDERLY'), L('event.amount', 'gte', 20000)] }, L('counterparty.confirmed_fraud', 'eq', true)] }, then: { decision: 'DECLINE', reason: 'SOCIAL_ENGINEERING_SCAM' }, stop: false },
  { text: 'If the merchant\'s category is one of these: "JEWELRY", "ELECTRONICS", "GIFT_CARDS", and the card was used online, hold it for the analysts as card testing, and keep checking the rest.',
    when: { all: [L('event.merchant.category', 'in', ['JEWELRY', 'ELECTRONICS', 'GIFT_CARDS']), L('event.entry_mode', 'eq', 'ONLINE')] }, then: { decision: 'HOLD', reason: 'CARD_TESTING' }, stop: false },
  { text: 'If the customer\'s home city is "Rajshahi" and the place where this transfer was made is something other than "Rajshahi", hold it as an account takeover and keep checking the rest.',
    when: { all: [L('event.customer.home_geo', 'eq', 'Rajshahi'), L('event.geo', 'neq', 'Rajshahi')] }, then: { decision: 'HOLD', reason: 'ACCOUNT_TAKEOVER' }, stop: false },
  { text: 'If the hour on a Dhaka clock when it happened is one of these: 1, 2, 3, hold it as an account takeover and keep checking the rest.',
    when: L('txn.hour', 'in', [1, 2, 3]), then: { decision: 'HOLD', reason: 'ACCOUNT_TAKEOVER' }, stop: false },
  { text: 'If the event type is "TRANSFER" and the payee is new, hold it as mule activity and keep checking the rest.',
    when: { all: [L('event.type', 'eq', 'TRANSFER'), L('counterparty.is_new', 'eq', true)] }, then: { decision: 'HOLD', reason: 'MULE_ACTIVITY' }, stop: false },
  { text: 'If the customer\'s age band is "60+", and the number of outgoing payments (transfers, MFS cash-outs, card payments or bill payments) from the same account in the 20 minutes before this one is at least 2, hold it as a social engineering scam and keep checking the rest.',
    when: { all: [L('event.customer.age_band', 'eq', '60+'), L('f.out_count_20m', 'gte', 2)] }, then: { decision: 'HOLD', reason: 'SOCIAL_ENGINEERING_SCAM' }, stop: false },
];

function norm(x: any): any {
  if (Array.isArray(x)) return x.map(norm);
  if (x && typeof x === 'object') {
    const o: any = {};
    for (const k of Object.keys(x).sort()) o[k] = norm(x[k]);
    if (typeof o.fact === 'string' && o.fact.startsWith('__unknown__')) o.fact = '__unknown__';
    if (o.op === 'is_missing') delete o.value;
    return o;
  }
  return x;
}

describe('Compiler paraphrase coverage (Rule Language §1.7 wordings)', () => {
  for (const c of cases.filter((k) => k.when !== null)) {
    it(c.text.slice(0, 90), () => {
      const got = compileRuleStrict({ id: 'R', priority: 1, enabled: true, text: c.text });
      expect(norm({ when: got.when, d: got.then.decision, r: got.then.reason, f: !!got.then.freeze, s: got.stop })).toEqual(
        norm({ when: c.when, d: c.then.decision, r: c.then.reason, f: !!c.then.freeze, s: c.stop })
      );
    });
  }
});

describe('Resilient compile: one unreadable rule never fails the ruleset', () => {
  it('turns an unreadable rule into a rule that never matches', () => {
    const r = compileRule({ id: 'BAD', priority: 1, enabled: true, text: 'completely unparseable gibberish' });
    expect(r.when).toEqual({ any: [] });
    expect(r.referencedFacts).toEqual([]);
  });

  it('keeps readable parts of an "any" group and their facts', () => {
    const r = compileRule({
      id: 'P',
      priority: 1,
      enabled: true,
      text: 'If either the amount is 5000 or more or the zorblax wibbles sideways, hold it as mule activity and keep checking the rest.',
    });
    expect(r.then.decision).toBe('HOLD');
    expect(r.when).toEqual({ any: [{ fact: 'event.amount', op: 'gte', value: 5000 }, { any: [] }] });
  });

  it('drops the whole rule when an unreadable part sits under a negation', () => {
    const r = compileRule({
      id: 'N',
      priority: 1,
      enabled: true,
      text: 'If it is not the case that the zorblax wibbles sideways, hold it as mule activity and keep checking the rest.',
    });
    expect(r.when).toEqual({ any: [] });
  });
});
