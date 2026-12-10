import { compileRuleset } from '../compiler/parser.js';
import { processEventOnSession } from '../engine/ledger.js';
import { isMoneyType, type NightWatchEvent, type SessionStartEvent } from '../types/events.js';
import { ackResponse } from '../types/responses.js';
import type { CompiledRuleset } from '../types/rules.js';
import type { AccountState, SessionSnapshot } from '../types/session.js';
import { canonicalJson } from '../utils/canonical.js';
import { parseDhakaTimestamp } from '../utils/time.js';
import { ValidationError } from '../validation/validator.js';
import { SqliteSessionStore } from './store.js';

export interface HttpResult {
  status: number;
  body: Record<string, unknown>;
}

interface BufferedEntry {
  seq: number;
  event: NightWatchEvent;
  payloadCanonical: string;
  promise: Promise<HttpResult>;
  resolve: (res: HttpResult) => void;
  reject: (err: unknown) => void;
}

class SessionCoordinator {
  public snapshot: SessionSnapshot;
  private readonly pending = new Map<number, BufferedEntry>();
  private readonly gapDeadlines = new Map<number, number>();
  private gapTimer: NodeJS.Timeout | null = null;
  private processingQueue: Promise<void> = Promise.resolve();
  private readonly store: SqliteSessionStore;
  private readonly loadedAtMs = Date.now();

  constructor(snapshot: SessionSnapshot, store: SqliteSessionStore) {
    this.snapshot = snapshot;
    this.store = store;
  }

  /**
   * Serializes state-mutating operations strictly within this session without blocking other sessions.
   */
  private enqueue<T>(fn: () => T): Promise<T> {
    const run = this.processingQueue.then(() => fn());
    this.processingQueue = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  public async handleEvent(event: NightWatchEvent, payloadCanonical: string): Promise<HttpResult> {
    const step = await this.enqueue(() => this.handleEventLocked(event, payloadCanonical));
    if (step.kind === 'done') {
      return step.result;
    }
    return step.promise;
  }

  private handleEventLocked(
    event: NightWatchEvent,
    payloadCanonical: string
  ): { kind: 'done'; result: HttpResult } | { kind: 'wait'; promise: Promise<HttpResult> } {
    const seq = event.seq;
    const seqKey = String(seq);

    // 1. Account membership check (400 UNKNOWN_ACCOUNT) — does not take seq turn
    if (isMoneyType(event.type)) {
      const accId = (event as { account_id: string }).account_id;
      if (!Object.hasOwn(this.snapshot.accounts, accId)) {
        throw new ValidationError(400, 'UNKNOWN_ACCOUNT', `Unknown account: ${accId}`);
      }
      if (event.type === 'TRANSFER' && event.rail === 'INTERNAL') {
        const cpAccId = event.counterparty.account_id;
        if (!Object.hasOwn(this.snapshot.accounts, cpAccId)) {
          throw new ValidationError(400, 'UNKNOWN_ACCOUNT', `Unknown INTERNAL counterparty: ${cpAccId}`);
        }
      }
    }

    // 2. Duplicate / PAYLOAD_MISMATCH check against already-processed responses
    if (Object.hasOwn(this.snapshot.responses, seqKey)) {
      const stored = this.snapshot.responses[seqKey];
      if (stored.payloadCanonical !== payloadCanonical) {
        throw new ValidationError(409, 'PAYLOAD_MISMATCH', `Payload mismatch for seq ${seq}`);
      }
      return { kind: 'done', result: { status: stored.status, body: stored.body } };
    }

    // 3. Stale check (already skipped due to gap timeout)
    if (seq < this.snapshot.next_seq) {
      throw new ValidationError(409, 'STALE_SEQ', `Stale seq ${seq}, cursor at ${this.snapshot.next_seq}`);
    }

    // 4. Duplicate / PAYLOAD_MISMATCH check against currently buffered in-flight events
    const existingPending = this.pending.get(seq);
    if (existingPending) {
      if (existingPending.payloadCanonical !== payloadCanonical) {
        throw new ValidationError(409, 'PAYLOAD_MISMATCH', `Payload mismatch for buffered seq ${seq}`);
      }
      return { kind: 'wait', promise: existingPending.promise };
    }

    // 5. In-order arrival: process immediately and drain contiguous buffered events
    if (seq === this.snapshot.next_seq) {
      this.gapDeadlines.delete(seq);
      const result = this.executeAndPersist(event, payloadCanonical);
      this.snapshot.next_seq++;
      this.drainContiguousLocked();
      this.rescheduleGapTimerLocked();
      return { kind: 'done', result };
    }

    // 6. Out-of-order arrival (seq > next_seq): buffer and track gap deadlines using config.gap_timeout_ms
    let resolveFn!: (res: HttpResult) => void;
    let rejectFn!: (err: unknown) => void;
    const promise = new Promise<HttpResult>((resolve, reject) => {
      resolveFn = resolve;
      rejectFn = reject;
    });

    this.pending.set(seq, {
      seq,
      event,
      payloadCanonical,
      promise,
      resolve: resolveFn,
      reject: rejectFn,
    });

    const now = Date.now();
    const timeoutMs = this.snapshot.gap_timeout_ms;
    for (let k = this.snapshot.next_seq; k < seq; k++) {
      if (!this.pending.has(k) && !this.gapDeadlines.has(k)) {
        this.gapDeadlines.set(k, now + timeoutMs);
      }
    }
    this.gapDeadlines.delete(seq);
    this.rescheduleGapTimerLocked();

    return { kind: 'wait', promise };
  }

  private executeAndPersist(event: NightWatchEvent, payloadCanonical: string): HttpResult {
    const outcome = processEventOnSession(this.snapshot, event);
    this.snapshot.last_activity_ms = Date.now();
    if (event.type === 'SESSION_END') {
      this.snapshot.ended_at_ms = this.snapshot.last_activity_ms;
    }
    const bodyObj = outcome.body as unknown as Record<string, unknown>;
    this.snapshot.responses[String(event.seq)] = {
      seq: event.seq,
      payloadCanonical,
      status: outcome.status,
      body: bodyObj,
    };
    this.store.saveSession(this.snapshot);
    return { status: outcome.status, body: bodyObj };
  }

  private drainContiguousLocked(): void {
    while (this.pending.has(this.snapshot.next_seq)) {
      const nextEntry = this.pending.get(this.snapshot.next_seq)!;
      this.pending.delete(this.snapshot.next_seq);
      this.gapDeadlines.delete(this.snapshot.next_seq);
      try {
        const res = this.executeAndPersist(nextEntry.event, nextEntry.payloadCanonical);
        this.snapshot.next_seq++;
        nextEntry.resolve(res);
      } catch (err) {
        this.snapshot.next_seq++;
        nextEntry.reject(err);
      }
    }
  }

  private rescheduleGapTimerLocked(): void {
    if (this.gapTimer) {
      clearTimeout(this.gapTimer);
      this.gapTimer = null;
    }

    if (this.pending.size === 0) {
      this.gapDeadlines.clear();
      return;
    }

    // Find earliest buffered seq and earliest deadline among gaps before it
    let earliestDeadline = Infinity;
    for (const [gapSeq, deadline] of this.gapDeadlines.entries()) {
      if (gapSeq >= this.snapshot.next_seq && !this.pending.has(gapSeq)) {
        if (deadline < earliestDeadline) {
          earliestDeadline = deadline;
        }
      } else {
        this.gapDeadlines.delete(gapSeq);
      }
    }

    if (!Number.isFinite(earliestDeadline)) {
      return;
    }

    const delayMs = Math.max(0, earliestDeadline - Date.now());
    this.gapTimer = setTimeout(() => {
      void this.enqueue(() => this.onGapTimeoutLocked());
    }, delayMs);
  }

  private onGapTimeoutLocked(): void {
    this.gapTimer = null;
    const now = Date.now();

    // Advance past any missing seq whose gap deadline has elapsed (with 2ms jitter margin)
    let skippedAny = false;
    while (
      !this.pending.has(this.snapshot.next_seq) &&
      this.pending.size > 0
    ) {
      const deadline = this.gapDeadlines.get(this.snapshot.next_seq);
      if (deadline !== undefined && deadline <= now + 2) {
        this.snapshot.skipped_seqs.push(this.snapshot.next_seq);
        this.gapDeadlines.delete(this.snapshot.next_seq);
        this.snapshot.next_seq++;
        skippedAny = true;
      } else {
        break;
      }
    }

    if (skippedAny) {
      this.store.saveSession(this.snapshot);
    }

    this.drainContiguousLocked();
    this.rescheduleGapTimerLocked();
  }

  /**
   * Whether this night can be dropped: nothing buffered, and either SESSION_END was processed
   * more than endedTtlMs ago, or nothing has happened for idleTtlMs (SESSION_END may be lost).
   * Snapshots from before this field existed count their load time as their last activity.
   */
  public isEvictable(now: number, endedTtlMs: number, idleTtlMs: number): boolean {
    if (this.pending.size > 0) return false;
    const lastActivity = this.snapshot.last_activity_ms ?? this.loadedAtMs;
    if (this.snapshot.ended_at_ms != null && now - this.snapshot.ended_at_ms >= endedTtlMs) return true;
    return now - lastActivity >= idleTtlMs;
  }

  /** Runs fn inside this session's queue so eviction never races an in-flight event. */
  public runExclusive<T>(fn: () => T): Promise<T> {
    return this.enqueue(fn);
  }

  public dispose(): void {
    if (this.gapTimer) {
      clearTimeout(this.gapTimer);
      this.gapTimer = null;
    }
    for (const entry of this.pending.values()) {
      entry.reject(new Error('Session disposed'));
    }
    this.pending.clear();
  }
}

export interface SessionCleanupOptions {
  /** Keep a night this long after its SESSION_END, so late duplicates still replay. */
  endedTtlMs: number;
  /** Drop a night with no activity for this long (covers a lost SESSION_END). */
  idleTtlMs: number;
  /** How often to sweep. 0 disables the timer (sweep() can still be called directly). */
  sweepIntervalMs: number;
}

export const DEFAULT_CLEANUP: SessionCleanupOptions = {
  endedTtlMs: 30 * 60 * 1000,
  idleTtlMs: 3 * 60 * 60 * 1000,
  sweepIntervalMs: 5 * 60 * 1000,
};

export class SessionManager {
  private readonly store: SqliteSessionStore;
  private readonly sessions = new Map<string, SessionCoordinator>();
  private startQueue: Promise<void> = Promise.resolve();
  private readonly cleanup: SessionCleanupOptions;
  private sweepTimer: NodeJS.Timeout | null = null;

  constructor(dbPath: string, cleanup: Partial<SessionCleanupOptions> = {}) {
    this.cleanup = { ...DEFAULT_CLEANUP, ...cleanup };
    this.store = new SqliteSessionStore(dbPath);
    for (const snap of this.store.loadAllSessions()) {
      this.sessions.set(snap.session_id, new SessionCoordinator(snap, this.store));
    }
    if (this.cleanup.sweepIntervalMs > 0) {
      this.sweepTimer = setInterval(() => void this.sweep(), this.cleanup.sweepIntervalMs);
      this.sweepTimer.unref();
    }
  }

  public get sessionCount(): number {
    return this.sessions.size;
  }

  /** Removes finished or abandoned nights from memory and from the database. Returns how many. */
  public async sweep(now: number = Date.now()): Promise<number> {
    let removed = 0;
    for (const [id, coord] of [...this.sessions.entries()]) {
      if (!coord.isEvictable(now, this.cleanup.endedTtlMs, this.cleanup.idleTtlMs)) continue;
      const evicted = await coord.runExclusive(() => {
        if (this.sessions.get(id) !== coord) return false;
        if (!coord.isEvictable(now, this.cleanup.endedTtlMs, this.cleanup.idleTtlMs)) return false;
        this.sessions.delete(id);
        this.store.deleteSession(id);
        coord.dispose();
        return true;
      });
      if (evicted) removed++;
    }
    return removed;
  }

  public async handleEvent(rawBody: unknown, event: NightWatchEvent): Promise<HttpResult> {
    const payloadCanonical = canonicalJson(rawBody);

    if (event.type === 'SESSION_START') {
      return this.handleSessionStart(event, payloadCanonical);
    }

    const coord = this.sessions.get(event.session_id);
    if (!coord) {
      throw new ValidationError(400, 'UNKNOWN_SESSION', `Unknown session: ${event.session_id}`);
    }

    return coord.handleEvent(event, payloadCanonical);
  }

  private async handleSessionStart(event: SessionStartEvent, payloadCanonical: string): Promise<HttpResult> {
    // Serialize concurrent SESSION_START calls for creation safety without holding lock across duplicate waits
    const step = await ((): Promise<{ kind: 'done'; result: HttpResult } | { kind: 'delegate'; coord: SessionCoordinator }> => {
      const run = this.startQueue.then(() => {
        const existing = this.sessions.get(event.session_id);
        if (existing) {
          return { kind: 'delegate' as const, coord: existing };
        }

        const cfg = event.config;
        const accounts: Record<string, AccountState> = {};
        const customerToAccount: Record<string, string> = {};
        for (const acc of cfg.accounts) {
          accounts[acc.account_id] = {
            account_id: acc.account_id,
            customer_id: acc.customer_id,
            available_balance: acc.balance,
            reserved: 0,
            frozen: false,
          };
          customerToAccount[acc.customer_id] = acc.account_id;
        }

        let compiledRules: CompiledRuleset;
        let status = 200;
        let body: Record<string, unknown>;
        try {
          compiledRules = compileRuleset(cfg.rules);
          body = ackResponse() as unknown as Record<string, unknown>;
        } catch {
          // Rule Language Section 1.8: on 422, night still exists with config/accounts & default-only rules
          compiledRules = {
            version: cfg.rules.version,
            default: {
              decision: cfg.rules.default.decision,
              reason: cfg.rules.default.reason,
            },
            rules: [],
            enabledFacts: [],
          };
          status = 422;
          body = { error: 'COMPILATION_FAILED' };
        }

        const tsEpochSec = parseDhakaTimestamp(event.ts)!;
        const snapshot: SessionSnapshot = {
          session_id: event.session_id,
          night_start: cfg.night_start,
          night_end: cfg.night_end,
          hold_capacity_per_hour: cfg.hold_capacity_per_hour,
          gap_timeout_ms: cfg.gap_timeout_ms,
          next_seq: 2,
          accounts,
          customer_to_account: customerToAccount,
          active_ruleset: compiledRules,
          holds_by_hour: {},
          holds: {},
          confirmed_fraud_payees: [],
          history: status === 200 ? [{ seq: 1, tsEpochSec, event, decision: 'ACK' }] : [],
          responses: {
            '1': {
              seq: 1,
              payloadCanonical,
              status,
              body,
            },
          },
          skipped_seqs: [],
          last_activity_ms: Date.now(),
          ended_at_ms: null,
        };

        this.store.saveSession(snapshot);
        this.sessions.set(event.session_id, new SessionCoordinator(snapshot, this.store));
        return { kind: 'done' as const, result: { status, body } };
      });

      this.startQueue = run.then(
        () => undefined,
        () => undefined
      );
      return run;
    })();

    if (step.kind === 'done') {
      return step.result;
    }
    return step.coord.handleEvent(event, payloadCanonical);
  }

  public close(): void {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
    for (const coord of this.sessions.values()) {
      coord.dispose();
    }
    this.store.close();
  }
}
