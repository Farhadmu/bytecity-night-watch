import {
  AGE_BANDS,
  ENTRY_MODES,
  EVENT_TYPES,
  RAILS,
  SEGMENTS,
  VERDICTS,
  type EventType,
  type NightWatchEvent,
} from '../types/events.js';
import type { ErrorCode } from '../types/responses.js';
import { FRAUD_REASONS } from '../types/responses.js';
import { parseCalendarDateDays, parseDhakaTimestamp } from '../utils/time.js';

export class ValidationError extends Error {
  public readonly status: number;
  public readonly code: ErrorCode;

  constructor(status: number, code: ErrorCode, message?: string) {
    super(message ?? code);
    this.status = status;
    this.code = code;
  }
}

const EVENT_TYPE_SET = new Set<string>(EVENT_TYPES);
const RAIL_SET = new Set<string>(RAILS);
const ENTRY_MODE_SET = new Set<string>(ENTRY_MODES);
const VERDICT_SET = new Set<string>(VERDICTS);
const SEGMENT_SET = new Set<string>(SEGMENTS);
const AGE_BAND_SET = new Set<string>(AGE_BANDS);
const DECISION_SET = new Set<string>(['APPROVE', 'HOLD', 'DECLINE']);
const REASON_SET = new Set<string>(FRAUD_REASONS);

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

function isInt(val: unknown): val is number {
  return typeof val === 'number' && Number.isInteger(val) && Number.isFinite(val);
}

function requireKey(obj: Record<string, unknown>, key: string, allowNull = false): unknown {
  if (!Object.hasOwn(obj, key) || obj[key] === undefined) {
    throw new ValidationError(400, 'MISSING_FIELD', `Missing field: ${key}`);
  }
  if (!allowNull && obj[key] === null) {
    throw new ValidationError(400, 'MISSING_FIELD', `Null required field: ${key}`);
  }
  return obj[key];
}

function requireString(obj: Record<string, unknown>, key: string, nonEmpty = true): string {
  const val = requireKey(obj, key);
  if (typeof val !== 'string') {
    throw new ValidationError(400, 'INVALID_FIELD', `Expected string for ${key}`);
  }
  if (nonEmpty && val.length === 0) {
    throw new ValidationError(400, 'INVALID_FIELD', `Empty string for ${key}`);
  }
  return val;
}

function requireInt(obj: Record<string, unknown>, key: string, min?: number): number {
  const val = requireKey(obj, key);
  if (!isInt(val)) {
    throw new ValidationError(400, 'INVALID_FIELD', `Expected integer for ${key}`);
  }
  if (min !== undefined && val < min) {
    throw new ValidationError(400, 'INVALID_FIELD', `Value out of range for ${key}`);
  }
  return val;
}

function requireBool(obj: Record<string, unknown>, key: string): boolean {
  const val = requireKey(obj, key);
  if (typeof val !== 'boolean') {
    throw new ValidationError(400, 'INVALID_FIELD', `Expected boolean for ${key}`);
  }
  return val;
}

function requireTimestamp(obj: Record<string, unknown>, key: string): string {
  const val = requireString(obj, key);
  if (parseDhakaTimestamp(val) === null) {
    throw new ValidationError(400, 'INVALID_FIELD', `Invalid timestamp for ${key}`);
  }
  return val;
}

function requireObject(obj: Record<string, unknown>, key: string): Record<string, unknown> {
  const val = requireKey(obj, key);
  if (!isPlainObject(val)) {
    throw new ValidationError(400, 'INVALID_FIELD', `Expected object for ${key}`);
  }
  return val;
}

function validateCustomer(obj: Record<string, unknown>): void {
  const cust = requireObject(obj, 'customer');
  requireString(cust, 'id');
  const segment = requireString(cust, 'segment');
  if (!SEGMENT_SET.has(segment)) {
    throw new ValidationError(400, 'INVALID_FIELD', 'Invalid customer.segment');
  }
  const ageBand = requireString(cust, 'age_band');
  if (!AGE_BAND_SET.has(ageBand)) {
    throw new ValidationError(400, 'INVALID_FIELD', 'Invalid customer.age_band');
  }
  requireInt(cust, 'account_age_days', 0);
  requireInt(cust, 'last_active_days', 0);
  requireInt(cust, 'avg_monthly_out', 0);
  requireString(cust, 'home_geo');
}

function validateOptionalMemo(obj: Record<string, unknown>): void {
  if (Object.hasOwn(obj, 'memo') && obj.memo !== undefined && obj.memo !== null) {
    if (typeof obj.memo !== 'string') {
      throw new ValidationError(400, 'INVALID_FIELD', 'Invalid memo type');
    }
  }
}

function validateCounterparty(obj: Record<string, unknown>): void {
  const cp = requireObject(obj, 'counterparty');
  requireString(cp, 'account_id');
  requireString(cp, 'bank');
  requireString(cp, 'name');
  const firstSeen = requireKey(cp, 'first_seen', true);
  if (firstSeen !== null) {
    if (typeof firstSeen !== 'string' || parseCalendarDateDays(firstSeen) === null) {
      throw new ValidationError(400, 'INVALID_FIELD', 'Invalid counterparty.first_seen');
    }
  }
}

function validateBeneficiary(obj: Record<string, unknown>): void {
  const ben = requireObject(obj, 'beneficiary');
  requireString(ben, 'account_id');
  requireString(ben, 'bank');
  requireString(ben, 'name');
}

function validateMerchant(obj: Record<string, unknown>): void {
  const merch = requireObject(obj, 'merchant');
  requireString(merch, 'id');
  requireString(merch, 'category');
  requireString(merch, 'country');
}

function validateRulesetObject(rulesObj: Record<string, unknown>): void {
  requireString(rulesObj, 'version');
  const def = requireObject(rulesObj, 'default');
  const defDecision = requireString(def, 'decision');
  if (!DECISION_SET.has(defDecision)) {
    throw new ValidationError(400, 'INVALID_FIELD', 'Invalid rules.default.decision');
  }
  const defReason = requireString(def, 'reason');
  if (!REASON_SET.has(defReason)) {
    throw new ValidationError(400, 'INVALID_FIELD', 'Invalid rules.default.reason');
  }
  const rulesArr = requireKey(rulesObj, 'rules');
  if (!Array.isArray(rulesArr)) {
    throw new ValidationError(400, 'INVALID_FIELD', 'rules.rules must be an array');
  }
  for (const r of rulesArr) {
    if (!isPlainObject(r)) {
      throw new ValidationError(400, 'INVALID_FIELD', 'Each rule must be an object');
    }
    requireString(r, 'id');
    requireInt(r, 'priority');
    requireBool(r, 'enabled');
    requireString(r, 'text');
  }
}

function validateConfig(obj: Record<string, unknown>): void {
  const cfg = requireObject(obj, 'config');
  requireTimestamp(cfg, 'night_start');
  requireTimestamp(cfg, 'night_end');
  requireInt(cfg, 'hold_capacity_per_hour', 0);
  requireInt(cfg, 'gap_timeout_ms', 1);
  const accounts = requireKey(cfg, 'accounts');
  if (!Array.isArray(accounts)) {
    throw new ValidationError(400, 'INVALID_FIELD', 'config.accounts must be an array');
  }
  for (const acc of accounts) {
    if (!isPlainObject(acc)) {
      throw new ValidationError(400, 'INVALID_FIELD', 'Each account must be an object');
    }
    requireString(acc, 'account_id');
    requireString(acc, 'customer_id');
    requireInt(acc, 'balance', 0);
  }
  const rules = requireObject(cfg, 'rules');
  validateRulesetObject(rules);
}

/**
 * Validates raw parsed JSON body against the official Night Watch Request Schema (Section 7).
 * Throws ValidationError with exact HTTP status & official error code on failure.
 */
export function validateEvent(body: unknown): NightWatchEvent {
  if (!isPlainObject(body)) {
    throw new ValidationError(400, 'MALFORMED_JSON', 'Body must be a JSON object');
  }

  requireString(body, 'session_id');
  const seq = requireInt(body, 'seq', 1);
  const rawType = requireKey(body, 'type');
  if (typeof rawType !== 'string') {
    throw new ValidationError(400, 'INVALID_FIELD', 'type must be a string');
  }
  if (!EVENT_TYPE_SET.has(rawType)) {
    throw new ValidationError(400, 'UNKNOWN_TYPE', `Unknown event type: ${rawType}`);
  }
  const eventType = rawType as EventType;

  requireTimestamp(body, 'ts');
  requireTimestamp(body, 'received_at');

  switch (eventType) {
    case 'SESSION_START':
      if (seq !== 1) {
        throw new ValidationError(400, 'INVALID_FIELD', 'SESSION_START must have seq=1');
      }
      validateConfig(body);
      break;

    case 'SESSION_END':
      break;

    case 'RULES_UPDATE': {
      const rules = requireObject(body, 'rules');
      validateRulesetObject(rules);
      break;
    }

    case 'LOGIN':
      validateCustomer(body);
      requireString(body, 'device_id');
      requireString(body, 'geo');
      requireBool(body, 'success');
      break;

    case 'DEVICE_CHANGE':
      validateCustomer(body);
      requireString(body, 'old_device_id');
      requireString(body, 'new_device_id');
      break;

    case 'SIM_SWAP':
      validateCustomer(body);
      break;

    case 'PASSWORD_RESET':
      validateCustomer(body);
      requireString(body, 'device_id');
      requireString(body, 'method');
      break;

    case 'BENEFICIARY_ADD':
      validateCustomer(body);
      validateBeneficiary(body);
      break;

    case 'TRANSFER': {
      validateCustomer(body);
      requireString(body, 'account_id');
      requireInt(body, 'amount', 1);
      const rail = requireString(body, 'rail');
      if (!RAIL_SET.has(rail)) {
        throw new ValidationError(400, 'INVALID_FIELD', `Invalid rail: ${rail}`);
      }
      requireString(body, 'device_id');
      requireString(body, 'geo');
      validateCounterparty(body);
      validateOptionalMemo(body);
      break;
    }

    case 'MFS_CASHOUT':
      validateCustomer(body);
      requireString(body, 'account_id');
      requireInt(body, 'amount', 1);
      requireString(body, 'agent_id');
      requireString(body, 'geo');
      validateOptionalMemo(body);
      break;

    case 'CARD_TXN': {
      validateCustomer(body);
      requireString(body, 'account_id');
      requireInt(body, 'amount', 1);
      requireString(body, 'card_id');
      validateMerchant(body);
      const entryMode = requireString(body, 'entry_mode');
      if (!ENTRY_MODE_SET.has(entryMode)) {
        throw new ValidationError(400, 'INVALID_FIELD', `Invalid entry_mode: ${entryMode}`);
      }
      break;
    }

    case 'BILL_PAY':
      validateCustomer(body);
      requireString(body, 'account_id');
      requireInt(body, 'amount', 1);
      requireString(body, 'biller_category');
      break;

    case 'SALARY_CREDIT':
      validateCustomer(body);
      requireString(body, 'account_id');
      requireInt(body, 'amount', 1);
      requireString(body, 'source');
      break;

    case 'REMITTANCE_IN':
      validateCustomer(body);
      requireString(body, 'account_id');
      requireInt(body, 'amount', 1);
      requireString(body, 'source_country');
      break;

    case 'ANALYST_VERDICT': {
      requireInt(body, 'ref_seq', 1);
      const verdict = requireString(body, 'verdict');
      if (!VERDICT_SET.has(verdict)) {
        throw new ValidationError(400, 'INVALID_FIELD', `Invalid verdict: ${verdict}`);
      }
      break;
    }
  }

  return body as NightWatchEvent;
}
