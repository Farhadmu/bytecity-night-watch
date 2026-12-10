import { compileRuleset } from '../compiler/parser.js';
import { isMoneyInType, isMoneyOutType, type NightWatchEvent } from '../types/events.js';
import { ackResponse, type DecisionResponse, type FactValue, type FreezeAction } from '../types/responses.js';
import type { SessionSnapshot } from '../types/session.js';
import { getDhakaHourKey, parseDhakaTimestamp } from '../utils/time.js';
import { evaluateRuleset } from './ruleset.js';

export interface ProcessOutcome {
  status: number;
  body: DecisionResponse | { error: string };
}

function formatFactsSummary(facts: Record<string, FactValue>): string {
  const entries = Object.entries(facts);
  if (entries.length === 0) return 'none';
  return entries.map(([k, v]) => `${k}=${v === null ? 'null' : String(v)}`).join(', ');
}

export function processEventOnSession(
  session: SessionSnapshot,
  event: NightWatchEvent
): ProcessOutcome {
  const tsEpochSec = parseDhakaTimestamp(event.ts)!;

  // Non-money control / state events
  if (event.type === 'SESSION_END') {
    session.history.push({
      seq: event.seq,
      tsEpochSec,
      event,
      decision: 'ACK',
    });
    return { status: 200, body: ackResponse() };
  }

  if (event.type === 'RULES_UPDATE') {
    try {
      const compiled = compileRuleset(event.rules);
      session.active_ruleset = compiled;
      session.history.push({
        seq: event.seq,
        tsEpochSec,
        event,
        decision: 'ACK',
      });
      return { status: 200, body: ackResponse() };
    } catch {
      // Section 1.8: 422 takes its seq turn, previous ruleset stays in force
      return { status: 422, body: { error: 'COMPILATION_FAILED' } };
    }
  }

  if (
    event.type === 'LOGIN' ||
    event.type === 'DEVICE_CHANGE' ||
    event.type === 'SIM_SWAP' ||
    event.type === 'PASSWORD_RESET' ||
    event.type === 'BENEFICIARY_ADD'
  ) {
    session.history.push({
      seq: event.seq,
      tsEpochSec,
      event,
      decision: 'ACK',
    });
    return { status: 200, body: ackResponse() };
  }

  if (event.type === 'ANALYST_VERDICT') {
    // 1. Confirmed fraudster tracking on any TRANSFER regardless of original decision
    if (event.verdict === 'FRAUD') {
      const refRec = session.history.find((h) => h.seq === event.ref_seq);
      if (refRec && refRec.event.type === 'TRANSFER') {
        const cpAcc = refRec.event.counterparty.account_id;
        if (!session.confirmed_fraud_payees.includes(cpAcc)) {
          session.confirmed_fraud_payees.push(cpAcc);
        }
      }
    }

    // 2. Open HOLD resolution
    const holdKey = String(event.ref_seq);
    const hold = session.holds[holdKey];
    if (hold && hold.status === 'OPEN') {
      const sender = session.accounts[hold.account_id];
      if (event.verdict === 'FRAUD') {
        hold.status = 'RELEASED';
        if (sender) {
          sender.reserved -= hold.amount;
          sender.available_balance += hold.amount;
        }
      } else {
        // LEGIT
        hold.status = 'CAPTURED';
        if (sender) {
          sender.reserved -= hold.amount;
        }
        if (hold.event_type === 'TRANSFER' && hold.rail === 'INTERNAL' && hold.counterparty_account_id) {
          const receiver = session.accounts[hold.counterparty_account_id];
          if (receiver) {
            receiver.available_balance += hold.amount;
          }
        }
      }
    }

    session.history.push({
      seq: event.seq,
      tsEpochSec,
      event,
      decision: 'ACK',
    });
    return { status: 200, body: ackResponse() };
  }

  // Step 1: Money coming in (SALARY_CREDIT, REMITTANCE_IN)
  if (isMoneyInType(event.type)) {
    const accId = (event as { account_id: string }).account_id;
    const amt = (event as { amount: number }).amount;
    const acc = session.accounts[accId];
    acc.available_balance += amt;

    session.history.push({
      seq: event.seq,
      tsEpochSec,
      event,
      decision: 'APPROVE',
    });

    return {
      status: 200,
      body: {
        decision: 'APPROVE',
        reason_codes: ['NONE'],
        matched_rules: [],
        actions: [],
        balance_after: acc.available_balance,
        explanation: `APPROVE incoming ${event.type} of ${amt} Taka to ${accId}; available balance is ${acc.available_balance}.`,
      },
    };
  }

  // Money-out events (TRANSFER, MFS_CASHOUT, CARD_TXN, BILL_PAY)
  if (isMoneyOutType(event.type)) {
    const accId = (event as { account_id: string }).account_id;
    const amt = (event as { amount: number }).amount;
    const acc = session.accounts[accId];

    // Step 2: Frozen account
    if (acc.frozen) {
      session.history.push({
        seq: event.seq,
        tsEpochSec,
        event,
        decision: 'DECLINE',
      });
      return {
        status: 200,
        body: {
          decision: 'DECLINE',
          reason_codes: ['ACCOUNT_FROZEN'],
          matched_rules: [],
          actions: [],
          balance_after: acc.available_balance,
          explanation: `DECLINE ${event.type} of ${amt} Taka: account ${accId} is frozen (ACCOUNT_FROZEN).`,
        },
      };
    }

    // Step 3: Funds check
    if (acc.available_balance < amt) {
      session.history.push({
        seq: event.seq,
        tsEpochSec,
        event,
        decision: 'DECLINE',
      });
      return {
        status: 200,
        body: {
          decision: 'DECLINE',
          reason_codes: ['INSUFFICIENT_FUNDS'],
          matched_rules: [],
          actions: [],
          balance_after: acc.available_balance,
          explanation: `DECLINE ${event.type} of ${amt} Taka: available balance ${acc.available_balance} is lower than ${amt} (INSUFFICIENT_FUNDS).`,
        },
      };
    }

    // Step 4: Rule engine
    const evalRes = evaluateRuleset(session.active_ruleset, {
      event,
      tsEpochSec,
      availableBalance: acc.available_balance,
      confirmedFraudPayees: new Set(session.confirmed_fraud_payees),
      history: session.history,
    });

    let finalDecision = evalRes.decision;
    let finalReasons = evalRes.reason_codes;
    const matchedRules = evalRes.matched_rules;

    // Step 5: Hold capacity
    const hourKey = getDhakaHourKey(event.ts);
    if (finalDecision === 'HOLD') {
      const used = session.holds_by_hour[hourKey] ?? 0;
      if (used >= session.hold_capacity_per_hour) {
        finalDecision = 'APPROVE';
        finalReasons = ['HOLD_CAPACITY_EXCEEDED'];
      }
    }

    // Step 6: Freeze
    const actions: FreezeAction[] = [];
    if (finalDecision === 'DECLINE' && evalRes.freezeCandidate) {
      actions.push({ type: 'FREEZE', account_id: accId });
      acc.frozen = true;
    }

    // Step 7: Apply and store
    if (finalDecision === 'APPROVE') {
      acc.available_balance -= amt;
      if (event.type === 'TRANSFER' && event.rail === 'INTERNAL') {
        const rx = session.accounts[event.counterparty.account_id];
        if (rx) {
          rx.available_balance += amt;
        }
      }
    } else if (finalDecision === 'HOLD') {
      acc.available_balance -= amt;
      acc.reserved += amt;
      session.holds_by_hour[hourKey] = (session.holds_by_hour[hourKey] ?? 0) + 1;
      session.holds[String(event.seq)] = {
        seq: event.seq,
        event_type: event.type,
        account_id: accId,
        counterparty_account_id:
          event.type === 'TRANSFER' ? event.counterparty.account_id : null,
        rail: event.type === 'TRANSFER' ? event.rail : null,
        amount: amt,
        status: 'OPEN',
      };
    }

    session.history.push({
      seq: event.seq,
      tsEpochSec,
      event,
      decision: finalDecision,
    });

    const rulePart =
      matchedRules.length > 0 ? `by ${matchedRules.join(', ')}` : 'by default rule';
    const explanation = `${finalDecision} ${rulePart} (${finalReasons.join(', ')}); facts: ${formatFactsSummary(evalRes.facts)}.`;

    return {
      status: 200,
      body: {
        decision: finalDecision,
        reason_codes: finalReasons,
        matched_rules: matchedRules,
        actions,
        balance_after: acc.available_balance,
        facts: evalRes.facts,
        explanation,
      },
    };
  }

  throw new Error(`Unhandled event type: ${(event as { type: string }).type}`);
}
