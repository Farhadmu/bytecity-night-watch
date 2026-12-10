import type { NightWatchEvent } from './events.js';
import type { CompiledRuleset } from './rules.js';

export interface AccountState {
  account_id: string;
  customer_id: string;
  /** Current available balance (opening + credits - approved debits - open holds) */
  available_balance: number;
  /** Total currently reserved in open holds */
  reserved: number;
  frozen: boolean;
}

export interface HoldRecord {
  seq: number;
  event_type: string;
  account_id: string;
  counterparty_account_id: string | null;
  rail: string | null;
  amount: number;
  status: 'OPEN' | 'RELEASED' | 'CAPTURED';
}

export interface StoredSeqRecord {
  seq: number;
  payloadCanonical: string;
  status: number;
  body: Record<string, unknown>;
}

export interface ProcessedEventRecord {
  seq: number;
  tsEpochSec: number;
  event: NightWatchEvent;
  decision: string;
}

export interface SessionSnapshot {
  session_id: string;
  night_start: string;
  night_end: string;
  hold_capacity_per_hour: number;
  gap_timeout_ms: number;
  next_seq: number;
  accounts: Record<string, AccountState>;
  customer_to_account: Record<string, string>;
  active_ruleset: CompiledRuleset;
  /** Map from Dhaka hour key ("YYYY-MM-DD HH") to holds consumed in that hour */
  holds_by_hour: Record<string, number>;
  /** Map from seq (as string) to HoldRecord */
  holds: Record<string, HoldRecord>;
  /** Confirmed fraud payee account_ids */
  confirmed_fraud_payees: string[];
  /** History of valid, non-duplicate processed events in ascending seq order */
  history: ProcessedEventRecord[];
  /** Stored responses (both 200 and 422) keyed by seq */
  responses: Record<string, StoredSeqRecord>;
  /** Seqs that timed out / were skipped */
  skipped_seqs: number[];
  /** Wall-clock ms of the last processed event (for idle eviction). Optional for older snapshots. */
  last_activity_ms?: number;
  /** Wall-clock ms when SESSION_END was processed, or null/absent while the night is open. */
  ended_at_ms?: number | null;
}
