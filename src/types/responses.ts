export type Decision = 'APPROVE' | 'HOLD' | 'DECLINE' | 'ACK';

export const FRAUD_REASONS = [
  'ACCOUNT_TAKEOVER',
  'MULE_ACTIVITY',
  'SOCIAL_ENGINEERING_SCAM',
  'CARD_TESTING',
  'DORMANT_REACTIVATION',
  'NONE',
] as const;

export type FraudReason = (typeof FRAUD_REASONS)[number];

export const SYSTEM_REASONS = [
  'ACCOUNT_FROZEN',
  'INSUFFICIENT_FUNDS',
  'HOLD_CAPACITY_EXCEEDED',
] as const;

export type SystemReason = (typeof SYSTEM_REASONS)[number];

export interface FreezeAction {
  type: 'FREEZE';
  account_id: string;
}

export type FactValue = string | number | boolean | null;

export interface DecisionResponse {
  decision: Decision;
  reason_codes: string[];
  matched_rules: string[];
  actions: FreezeAction[];
  balance_after?: number;
  facts?: Record<string, FactValue>;
  explanation?: string;
}

export type ErrorCode =
  | 'MALFORMED_JSON'
  | 'MISSING_FIELD'
  | 'INVALID_FIELD'
  | 'UNKNOWN_TYPE'
  | 'UNKNOWN_SESSION'
  | 'UNKNOWN_ACCOUNT'
  | 'PAYLOAD_MISMATCH'
  | 'STALE_SEQ'
  | 'COMPILATION_FAILED';

export interface ErrorResponse {
  error: ErrorCode;
}

export function ackResponse(): DecisionResponse {
  return {
    decision: 'ACK',
    reason_codes: ['NONE'],
    matched_rules: [],
    actions: [],
  };
}
