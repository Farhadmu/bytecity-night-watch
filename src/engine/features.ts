import { isMoneyOutType, type EventType, type NightWatchEvent } from '../types/events.js';
import type { FactValue } from '../types/responses.js';
import type { ProcessedEventRecord } from '../types/session.js';
import {
  getDhakaCalendarDaysDiff,
  getDhakaHour,
  wholeMinutesBetween,
} from '../utils/time.js';

export interface EvaluationContext {
  event: NightWatchEvent;
  tsEpochSec: number;
  availableBalance: number;
  confirmedFraudPayees: Set<string>;
  history: ProcessedEventRecord[];
}

/**
 * Reads an `event.<path>` field safely. Returns undefined if absent, null if null,
 * or the primitive value. Array elements cannot be addressed.
 */
export function getEventField(event: NightWatchEvent, dottedPath: string): unknown {
  if (!dottedPath.startsWith('event.')) return undefined;
  const parts = dottedPath.slice('event.'.length).split('.');
  let cur: unknown = event;
  for (const p of parts) {
    if (cur === null || cur === undefined || typeof cur !== 'object' || Array.isArray(cur)) {
      return undefined;
    }
    if (!Object.hasOwn(cur, p)) {
      return undefined;
    }
    cur = (cur as Record<string, unknown>)[p];
  }
  return cur;
}

type KeyKind = 'account_id' | 'customer.id' | 'card_id' | 'device_id' | 'counterparty.account_id';

function extractKey(event: NightWatchEvent, key: KeyKind): string | null {
  const raw = event as Record<string, unknown>;
  switch (key) {
    case 'account_id':
      return typeof raw.account_id === 'string' ? raw.account_id : null;
    case 'customer.id': {
      const c = raw.customer as Record<string, unknown> | undefined;
      return c && typeof c.id === 'string' ? c.id : null;
    }
    case 'card_id':
      return typeof raw.card_id === 'string' ? raw.card_id : null;
    case 'device_id':
      return typeof raw.device_id === 'string' ? raw.device_id : null;
    case 'counterparty.account_id': {
      const cp = raw.counterparty as Record<string, unknown> | undefined;
      return cp && typeof cp.account_id === 'string' ? cp.account_id : null;
    }
  }
}

export function computeBuiltinFact(keyword: string, ctx: EvaluationContext): FactValue {
  const { event, tsEpochSec, availableBalance, confirmedFraudPayees, history } = ctx;
  const raw = event as Record<string, unknown>;

  switch (keyword) {
    case 'account.balance':
      return isMoneyOutType(event.type) ? availableBalance : null;

    case 'txn.hour':
      return isMoneyOutType(event.type) ? getDhakaHour(event.ts) : null;

    case 'txn.geo_is_home': {
      if (!isMoneyOutType(event.type)) return null;
      if (typeof raw.geo !== 'string') return null;
      const cust = raw.customer as Record<string, unknown> | undefined;
      if (!cust || typeof cust.home_geo !== 'string') return null;
      return raw.geo === cust.home_geo;
    }

    case 'txn.amount_pct_of_monthly_avg': {
      if (!isMoneyOutType(event.type)) return null;
      if (typeof raw.amount !== 'number') return null;
      const cust = raw.customer as Record<string, unknown> | undefined;
      if (!cust || typeof cust.avg_monthly_out !== 'number') return null;
      const denom = BigInt(Math.max(1, cust.avg_monthly_out));
      const pct = (BigInt(raw.amount) * 100n) / denom;
      return Number(pct);
    }

    case 'counterparty.is_new': {
      if (event.type !== 'TRANSFER') return null;
      return event.counterparty.first_seen === null;
    }

    case 'counterparty.first_seen_days': {
      if (event.type !== 'TRANSFER') return null;
      if (event.counterparty.first_seen === null) return null;
      return getDhakaCalendarDaysDiff(event.ts, event.counterparty.first_seen);
    }

    case 'counterparty.confirmed_fraud': {
      if (event.type !== 'TRANSFER') return null;
      return confirmedFraudPayees.has(event.counterparty.account_id);
    }

    case 'counterparty.mins_since_beneficiary_add': {
      if (event.type !== 'TRANSFER') return null;
      const custId = event.customer.id;
      const cpAcc = event.counterparty.account_id;
      for (let i = history.length - 1; i >= 0; i--) {
        const rec = history[i];
        if (
          rec.event.type === 'BENEFICIARY_ADD' &&
          rec.event.customer.id === custId &&
          rec.event.beneficiary.account_id === cpAcc
        ) {
          return wholeMinutesBetween(rec.tsEpochSec, tsEpochSec);
        }
      }
      return null;
    }

    default:
      return null;
  }
}

interface FeatureSpec {
  agg: 'count' | 'sum_amount' | 'max_amount' | 'distinct' | 'mins_since' | 'latest_field';
  types: EventType[];
  key: KeyKind;
  windowMinutes?: number;
  includeCurrent?: boolean;
  filter?: (ev: NightWatchEvent) => boolean;
  distinctField?: (ev: NightWatchEvent) => unknown;
  latestField?: (ev: NightWatchEvent) => unknown;
}

const OUTGOING_TYPES: EventType[] = ['TRANSFER', 'MFS_CASHOUT', 'CARD_TXN', 'BILL_PAY'];

const isFailedLogin = (ev: NightWatchEvent): boolean =>
  ev.type === 'LOGIN' && ev.success === false;
const isSuccessLogin = (ev: NightWatchEvent): boolean =>
  ev.type === 'LOGIN' && ev.success === true;
const isBigDevOut = (ev: NightWatchEvent): boolean =>
  (ev.type === 'TRANSFER' || ev.type === 'MFS_CASHOUT') && ev.amount >= 10000;
const isSmallCard = (ev: NightWatchEvent): boolean =>
  ev.type === 'CARD_TXN' && ev.amount <= 100;
const isNewPayeeTransfer = (ev: NightWatchEvent): boolean =>
  ev.type === 'TRANSFER' && ev.counterparty.first_seen === null;

const FEATURE_SPECS: Record<string, FeatureSpec> = {
  'f.agents_90m': {
    agg: 'distinct',
    types: ['MFS_CASHOUT'],
    key: 'account_id',
    windowMinutes: 90,
    includeCurrent: true,
    distinctField: (ev) => (ev.type === 'MFS_CASHOUT' ? ev.agent_id : undefined),
  },
  'f.bills_20m': {
    agg: 'count',
    types: ['BILL_PAY'],
    key: 'account_id',
    windowMinutes: 20,
  },
  'f.card_30m': {
    agg: 'count',
    types: ['CARD_TXN'],
    key: 'card_id',
    windowMinutes: 30,
  },
  'f.card_cnt_5m': {
    agg: 'count',
    types: ['CARD_TXN'],
    key: 'card_id',
    windowMinutes: 5,
  },
  'f.card_count_10m': {
    agg: 'count',
    types: ['CARD_TXN'],
    key: 'card_id',
    windowMinutes: 10,
  },
  'f.card_max_120m': {
    agg: 'max_amount',
    types: ['CARD_TXN'],
    key: 'card_id',
    windowMinutes: 120,
    includeCurrent: true,
  },
  'f.card_max_30m': {
    agg: 'max_amount',
    types: ['CARD_TXN'],
    key: 'card_id',
    windowMinutes: 30,
  },
  'f.card_txn_15m': {
    agg: 'count',
    types: ['CARD_TXN'],
    key: 'card_id',
    windowMinutes: 15,
  },
  'f.cash_count_60m': {
    agg: 'count',
    types: ['MFS_CASHOUT'],
    key: 'customer.id',
    windowMinutes: 60,
  },
  'f.cash_max_45m': {
    agg: 'max_amount',
    types: ['MFS_CASHOUT'],
    key: 'account_id',
    windowMinutes: 45,
  },
  'f.cashouts_10m': {
    agg: 'count',
    types: ['MFS_CASHOUT'],
    key: 'account_id',
    windowMinutes: 10,
  },
  'f.cp_senders_30m': {
    agg: 'distinct',
    types: ['TRANSFER'],
    key: 'counterparty.account_id',
    windowMinutes: 30,
    includeCurrent: true,
    distinctField: (ev) => (ev.type === 'TRANSFER' ? ev.account_id : undefined),
  },
  'f.cust_amt_60m': {
    agg: 'sum_amount',
    types: ['TRANSFER', 'LOGIN'],
    key: 'customer.id',
    windowMinutes: 60,
  },
  'f.dev_big_60m': {
    agg: 'count',
    types: ['TRANSFER', 'MFS_CASHOUT'],
    key: 'device_id',
    windowMinutes: 60,
    filter: isBigDevOut,
  },
  'f.dev_fail_30m': {
    agg: 'count',
    types: ['LOGIN'],
    key: 'device_id',
    windowMinutes: 30,
    filter: isFailedLogin,
  },
  'f.dev_people_60m': {
    agg: 'distinct',
    types: ['LOGIN', 'TRANSFER'],
    key: 'device_id',
    windowMinutes: 60,
    distinctField: (ev) =>
      ev.type === 'LOGIN' || ev.type === 'TRANSFER' ? ev.customer.id : undefined,
  },
  'f.devices_60m': {
    agg: 'distinct',
    types: ['LOGIN'],
    key: 'customer.id',
    windowMinutes: 60,
    distinctField: (ev) => (ev.type === 'LOGIN' ? ev.device_id : undefined),
  },
  'f.failed_25m': {
    agg: 'count',
    types: ['LOGIN'],
    key: 'customer.id',
    windowMinutes: 25,
    filter: isFailedLogin,
  },
  'f.failed_logins_20m': {
    agg: 'count',
    types: ['LOGIN'],
    key: 'customer.id',
    windowMinutes: 20,
    filter: isFailedLogin,
  },
  'f.failed_logins_30m': {
    agg: 'count',
    types: ['LOGIN'],
    key: 'customer.id',
    windowMinutes: 30,
    filter: isFailedLogin,
  },
  'f.failed_logins_45m': {
    agg: 'count',
    types: ['LOGIN'],
    key: 'customer.id',
    windowMinutes: 45,
    filter: isFailedLogin,
  },
  'f.failed_logins_60m': {
    agg: 'count',
    types: ['LOGIN'],
    key: 'customer.id',
    windowMinutes: 60,
    filter: isFailedLogin,
  },
  'f.last_memo': {
    agg: 'latest_field',
    types: ['TRANSFER'],
    key: 'account_id',
    latestField: (ev) => (ev.type === 'TRANSFER' ? ev.memo : undefined),
  },
  'f.last_out_memo': {
    agg: 'latest_field',
    types: ['TRANSFER', 'MFS_CASHOUT'],
    key: 'account_id',
    latestField: (ev) =>
      ev.type === 'TRANSFER' || ev.type === 'MFS_CASHOUT' ? ev.memo : undefined,
  },
  'f.last_reset_method': {
    agg: 'latest_field',
    types: ['PASSWORD_RESET'],
    key: 'customer.id',
    latestField: (ev) => (ev.type === 'PASSWORD_RESET' ? ev.method : undefined),
  },
  'f.mins_since_device_change': {
    agg: 'mins_since',
    types: ['DEVICE_CHANGE'],
    key: 'customer.id',
  },
  'f.mins_since_fail': {
    agg: 'mins_since',
    types: ['LOGIN'],
    key: 'customer.id',
    filter: isFailedLogin,
  },
  'f.mins_since_login': {
    agg: 'mins_since',
    types: ['LOGIN'],
    key: 'customer.id',
    filter: isSuccessLogin,
  },
  'f.mins_since_out': {
    agg: 'mins_since',
    types: OUTGOING_TYPES,
    key: 'account_id',
  },
  'f.mins_since_reset': {
    agg: 'mins_since',
    types: ['PASSWORD_RESET'],
    key: 'customer.id',
  },
  'f.mins_since_sim_swap': {
    agg: 'mins_since',
    types: ['SIM_SWAP'],
    key: 'customer.id',
  },
  'f.new_device': {
    agg: 'latest_field',
    types: ['DEVICE_CHANGE'],
    key: 'customer.id',
    latestField: (ev) => (ev.type === 'DEVICE_CHANGE' ? ev.new_device_id : undefined),
  },
  'f.out_cnt_60m': {
    agg: 'count',
    types: OUTGOING_TYPES,
    key: 'account_id',
    windowMinutes: 60,
  },
  'f.out_count_10m': {
    agg: 'count',
    types: OUTGOING_TYPES,
    key: 'account_id',
    windowMinutes: 10,
  },
  'f.out_count_15m': {
    agg: 'count',
    types: OUTGOING_TYPES,
    key: 'account_id',
    windowMinutes: 15,
  },
  'f.out_count_20m': {
    agg: 'count',
    types: OUTGOING_TYPES,
    key: 'account_id',
    windowMinutes: 20,
  },
  'f.out_count_25m': {
    agg: 'count',
    types: OUTGOING_TYPES,
    key: 'account_id',
    windowMinutes: 25,
  },
  'f.out_count_30m': {
    agg: 'count',
    types: OUTGOING_TYPES,
    key: 'account_id',
    windowMinutes: 30,
  },
  'f.out_new_sum_90m': {
    agg: 'sum_amount',
    types: ['TRANSFER'],
    key: 'account_id',
    windowMinutes: 90,
    filter: isNewPayeeTransfer,
  },
  'f.out_sum_30m_inc': {
    agg: 'sum_amount',
    types: OUTGOING_TYPES,
    key: 'account_id',
    windowMinutes: 30,
    includeCurrent: true,
  },
  'f.out_sum_15m': {
    agg: 'sum_amount',
    types: OUTGOING_TYPES,
    key: 'account_id',
    windowMinutes: 15,
  },
  'f.out_sum_30m': {
    agg: 'sum_amount',
    types: OUTGOING_TYPES,
    key: 'account_id',
    windowMinutes: 30,
  },
  'f.out_sum_60m': {
    agg: 'sum_amount',
    types: OUTGOING_TYPES,
    key: 'account_id',
    windowMinutes: 60,
  },
  'f.out_sum_90m': {
    agg: 'sum_amount',
    types: OUTGOING_TYPES,
    key: 'account_id',
    windowMinutes: 90,
  },
  'f.payers_60m': {
    agg: 'distinct',
    types: ['TRANSFER'],
    key: 'counterparty.account_id',
    windowMinutes: 60,
    distinctField: (ev) => (ev.type === 'TRANSFER' ? ev.account_id : undefined),
  },
  'f.senders_15m': {
    agg: 'distinct',
    types: ['TRANSFER'],
    key: 'counterparty.account_id',
    windowMinutes: 15,
    includeCurrent: true,
    distinctField: (ev) => (ev.type === 'TRANSFER' ? ev.account_id : undefined),
  },
  'f.senders_to_cp_60m': {
    agg: 'distinct',
    types: ['TRANSFER'],
    key: 'counterparty.account_id',
    windowMinutes: 60,
    includeCurrent: true,
    distinctField: (ev) => (ev.type === 'TRANSFER' ? ev.account_id : undefined),
  },
  'f.small_card_10m': {
    agg: 'count',
    types: ['CARD_TXN'],
    key: 'card_id',
    windowMinutes: 10,
    filter: isSmallCard,
  },
  'f.tr_max_60m': {
    agg: 'max_amount',
    types: ['TRANSFER'],
    key: 'account_id',
    windowMinutes: 60,
  },
};

export function computeFeature(keyword: string, ctx: EvaluationContext): FactValue {
  const spec = FEATURE_SPECS[keyword];
  if (!spec) return null;

  const { event, tsEpochSec, history } = ctx;
  const currentKey = extractKey(event, spec.key);
  if (currentKey === null) {
    // Section 1.6 item 3: If current event has no value at the feature's key, feature is missing
    return null;
  }

  const typeSet = new Set<EventType>(spec.types);
  const matchesEvent = (ev: NightWatchEvent): boolean => {
    if (!typeSet.has(ev.type)) return false;
    const evKey = extractKey(ev, spec.key);
    if (evKey === null || evKey !== currentKey) return false;
    if (spec.filter && !spec.filter(ev)) return false;
    return true;
  };

  if (spec.agg === 'mins_since') {
    for (let i = history.length - 1; i >= 0; i--) {
      const rec = history[i];
      if (matchesEvent(rec.event)) {
        return wholeMinutesBetween(rec.tsEpochSec, tsEpochSec);
      }
    }
    return null;
  }

  if (spec.agg === 'latest_field') {
    for (let i = history.length - 1; i >= 0; i--) {
      const rec = history[i];
      if (matchesEvent(rec.event)) {
        const val = spec.latestField!(rec.event);
        if (val === undefined || val === null) return null;
        if (typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean') {
          return val;
        }
        return null;
      }
    }
    return null;
  }

  const windowSec = (spec.windowMinutes ?? 0) * 60;
  const minTs = tsEpochSec - windowSec;

  const qualifyingEvents: NightWatchEvent[] = [];
  for (let i = 0; i < history.length; i++) {
    const rec = history[i];
    if (rec.tsEpochSec >= minTs && rec.tsEpochSec <= tsEpochSec && matchesEvent(rec.event)) {
      qualifyingEvents.push(rec.event);
    }
  }
  if (spec.includeCurrent && matchesEvent(event)) {
    qualifyingEvents.push(event);
  }

  switch (spec.agg) {
    case 'count':
      return qualifyingEvents.length;

    case 'sum_amount': {
      let total = 0n;
      for (const ev of qualifyingEvents) {
        const amt = (ev as Record<string, unknown>).amount;
        if (typeof amt === 'number' && Number.isInteger(amt)) {
          total += BigInt(amt);
        }
      }
      return Number(total);
    }

    case 'max_amount': {
      let maxVal: number | null = null;
      for (const ev of qualifyingEvents) {
        const amt = (ev as Record<string, unknown>).amount;
        if (typeof amt === 'number') {
          if (maxVal === null || amt > maxVal) maxVal = amt;
        }
      }
      return maxVal;
    }

    case 'distinct': {
      const seen = new Set<string>();
      for (const ev of qualifyingEvents) {
        const v = spec.distinctField!(ev);
        if (v !== undefined && v !== null) {
          seen.add(`${typeof v}:${String(v)}`);
        }
      }
      return seen.size;
    }
  }
}

export function computeFactsForRuleset(
  enabledFacts: string[],
  ctx: EvaluationContext
): Record<string, FactValue> {
  const result: Record<string, FactValue> = {};
  for (const key of enabledFacts) {
    if (key.startsWith('f.')) {
      result[key] = computeFeature(key, ctx);
    } else {
      result[key] = computeBuiltinFact(key, ctx);
    }
  }
  return result;
}
