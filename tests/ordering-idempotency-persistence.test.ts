import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import type { FastifyInstance } from 'fastify';

const cust = {
  id: 'C-1',
  segment: 'SALARIED',
  age_band: '26-35',
  account_age_days: 500,
  last_active_days: 2,
  avg_monthly_out: 20000,
  home_geo: 'Dhaka',
};

function makeStart(sessionId: string, gapTimeoutMs: number, balance = 50000) {
  return {
    session_id: sessionId,
    seq: 1,
    type: 'SESSION_START',
    ts: '2026-12-10T22:30:00+06:00',
    received_at: '2026-12-10T22:30:00+06:00',
    config: {
      night_start: '2026-12-10T22:30:00+06:00',
      night_end: '2026-12-11T04:00:00+06:00',
      hold_capacity_per_hour: 2,
      gap_timeout_ms: gapTimeoutMs,
      accounts: [{ account_id: 'A-1', customer_id: 'C-1', balance }],
      rules: {
        version: 'R-1',
        default: { decision: 'APPROVE', reason: 'NONE' },
        rules: [
          {
            id: 'R-HOLD-LARGE',
            priority: 10,
            enabled: true,
            text: 'If the amount is 10000 or more, then hold it for the analysts as an account takeover, and don\'t check any further rules.',
          },
        ],
      },
    },
  };
}

function makeBillPay(sessionId: string, seq: number, ts: string, amount: number, accountId = 'A-1') {
  return {
    session_id: sessionId,
    seq,
    type: 'BILL_PAY',
    ts,
    received_at: ts,
    customer: cust,
    account_id: accountId,
    amount,
    biller_category: 'ELECTRICITY',
  };
}

function makeLogin(sessionId: string, seq: number, ts: string, success = false) {
  return {
    session_id: sessionId,
    seq,
    type: 'LOGIN',
    ts,
    received_at: ts,
    customer: cust,
    device_id: 'D-1',
    geo: 'Dhaka',
    success,
  };
}

async function post(baseUrl: string, body: unknown, rawString?: string) {
  const res = await fetch(`${baseUrl}/decide`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: rawString ?? JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

describe('Out-of-order, Gap Timeout, Idempotency, Validation & Restart Persistence', () => {
  const apps: FastifyInstance[] = [];

  afterEach(async () => {
    while (apps.length > 0) {
      const a = apps.pop()!;
      await a.close();
    }
  });

  it('uses config.gap_timeout_ms (never hardcoded 1500ms) and cancels/drains cleanly when missing event arrives early', async () => {
    const { app } = buildApp({ dbPath: ':memory:', logger: false });
    apps.push(app);
    const baseUrl = await app.listen({ port: 0, host: '127.0.0.1' });

    // Custom gap timeout = 600ms (proves not hardcoded to 1500ms, with clean CI margin)
    await post(baseUrl, makeStart('S-FAST', 600));

    // Send seq 3 first (while seq 2 is missing)
    const t0 = Date.now();
    const p3 = post(baseUrl, makeBillPay('S-FAST', 3, '2026-12-10T22:32:00+06:00', 5000));

    // Wait 50ms, then send seq 2 DURING active gap timeout
    await new Promise((r) => setTimeout(r, 50));
    const r2 = await post(baseUrl, makeBillPay('S-FAST', 2, '2026-12-10T22:31:00+06:00', 10000));
    const r3 = await p3;
    const elapsed = Date.now() - t0;

    expect(r2.status).toBe(200);
    expect(r2.body.decision).toBe('HOLD');
    expect(r2.body.balance_after).toBe(40000);

    expect(r3.status).toBe(200);
    expect(r3.body.decision).toBe('APPROVE');
    expect(r3.body.balance_after).toBe(35000);
    // Drained immediately when seq 2 arrived, well below 600ms and 1500ms
    expect(elapsed).toBeLessThan(450);

    // Now test a truly dropped event (seq 4 dropped, seq 5 arrives -> waits ~600ms, NOT 1500ms!)
    const t1 = Date.now();
    const r5 = await post(baseUrl, makeBillPay('S-FAST', 5, '2026-12-10T22:35:00+06:00', 2000));
    const dropElapsed = Date.now() - t1;
    expect(r5.status).toBe(200);
    expect(r5.body.balance_after).toBe(33000);
    expect(dropElapsed).toBeGreaterThanOrEqual(550);
    expect(dropElapsed).toBeLessThan(1200);

    // Late arrival of dropped seq 4 -> 409 STALE_SEQ
    const r4Late = await post(baseUrl, makeBillPay('S-FAST', 4, '2026-12-10T22:34:00+06:00', 1000));
    expect(r4Late.status).toBe(409);
    expect(r4Late.body).toEqual({ error: 'STALE_SEQ' });
  });

  it('handles idempotency across ruleset updates, concurrent duplicates, PAYLOAD_MISMATCH, 400 non-turn errors, and 422', async () => {
    const { app } = buildApp({ dbPath: ':memory:', logger: false });
    apps.push(app);
    const baseUrl = await app.listen({ port: 0, host: '127.0.0.1' });

    // Malformed JSON -> 400 MALFORMED_JSON
    const badJson = await post(baseUrl, null, '{broken json');
    expect(badJson.status).toBe(400);
    expect(badJson.body).toEqual({ error: 'MALFORMED_JSON' });

    // Unknown session -> 400 UNKNOWN_SESSION
    const unkSess = await post(baseUrl, makeLogin('NO-SUCH', 2, '2026-12-10T22:31:00+06:00'));
    expect(unkSess.status).toBe(400);
    expect(unkSess.body).toEqual({ error: 'UNKNOWN_SESSION' });

    await post(baseUrl, makeStart('S-IDEM', 300));

    // Invalid event at seq 2 (UNKNOWN_ACCOUNT) does NOT take seq 2's turn!
    const badAcc = await post(
      baseUrl,
      makeBillPay('S-IDEM', 2, '2026-12-10T22:31:00+06:00', 1000, 'A-999')
    );
    expect(badAcc.status).toBe(400);
    expect(badAcc.body).toEqual({ error: 'UNKNOWN_ACCOUNT' });

    // Valid event at seq 2 succeeds!
    const ok2 = await post(baseUrl, makeBillPay('S-IDEM', 2, '2026-12-10T22:31:00+06:00', 10000));
    expect(ok2.status).toBe(200);
    expect(ok2.body.decision).toBe('HOLD');
    expect(ok2.body.balance_after).toBe(40000);

    // Payload mismatch at seq 2 -> 409 PAYLOAD_MISMATCH
    const mismatch2 = await post(baseUrl, makeBillPay('S-IDEM', 2, '2026-12-10T22:31:00+06:00', 9000));
    expect(mismatch2.status).toBe(409);
    expect(mismatch2.body).toEqual({ error: 'PAYLOAD_MISMATCH' });

    // Rules update at seq 3 changes rules to APPROVE 10000
    const upd3 = await post(baseUrl, {
      session_id: 'S-IDEM',
      seq: 3,
      type: 'RULES_UPDATE',
      ts: '2026-12-10T22:32:00+06:00',
      received_at: '2026-12-10T22:32:00+06:00',
      rules: {
        version: 'R-2',
        default: { decision: 'APPROVE', reason: 'NONE' },
        rules: [],
      },
    });
    expect(upd3.status).toBe(200);

    // Duplicate of seq 2 AFTER ruleset change MUST return original HOLD response!
    const dup2 = await post(baseUrl, makeBillPay('S-IDEM', 2, '2026-12-10T22:31:00+06:00', 10000));
    expect(dup2.status).toBe(200);
    expect(dup2.body).toEqual(ok2.body);

    // Failed compilation at seq 4 -> 422 takes seq 4's turn and replays 422 on duplicate
    const badRules4 = {
      session_id: 'S-IDEM',
      seq: 4,
      type: 'RULES_UPDATE',
      ts: '2026-12-10T22:33:00+06:00',
      received_at: '2026-12-10T22:33:00+06:00',
      rules: {
        version: 'R-BAD',
        default: { decision: 'APPROVE', reason: 'NONE' },
        rules: [{ id: 'X', priority: 1, enabled: true, text: 'completely unparseable gibberish' }],
      },
    };
    const res422 = await post(baseUrl, badRules4);
    expect(res422.status).toBe(422);
    expect(res422.body).toEqual({ error: 'COMPILATION_FAILED' });

    const res422Dup = await post(baseUrl, badRules4);
    expect(res422Dup.status).toBe(422);
    expect(res422Dup.body).toEqual({ error: 'COMPILATION_FAILED' });

    // Concurrent duplicate of buffered OOO seq 6 while seq 5 is missing
    const ev6 = makeBillPay('S-IDEM', 6, '2026-12-10T22:35:00+06:00', 2000);
    const p6a = post(baseUrl, ev6);
    await new Promise((r) => setTimeout(r, 20));
    const p6b = post(baseUrl, ev6);
    const p6Mismatch = await post(baseUrl, makeBillPay('S-IDEM', 6, '2026-12-10T22:35:00+06:00', 2500));
    expect(p6Mismatch.status).toBe(409);
    expect(p6Mismatch.body).toEqual({ error: 'PAYLOAD_MISMATCH' });

    const res5 = await post(baseUrl, makeBillPay('S-IDEM', 5, '2026-12-10T22:34:00+06:00', 1000));
    const [r6a, r6b] = await Promise.all([p6a, p6b]);
    expect(res5.status).toBe(200);
    expect(r6a.status).toBe(200);
    expect(r6b).toEqual(r6a);
    expect(r6a.body.balance_after).toBe(37000);
  });

  it('recovers full session state, balances, skipped seqs, idempotency, and unresolved holds after server restart', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nw-persist-'));
    const dbPath = path.join(tmpDir, 'state.db');

    try {
      // Phase 1: Server Instance 1
      const srv1 = buildApp({ dbPath, logger: false });
      const url1 = await srv1.app.listen({ port: 0, host: '127.0.0.1' });

      await post(url1, makeStart('S-RESTART', 150, 50000));
      const holdEv = makeBillPay('S-RESTART', 2, '2026-12-10T22:31:00+06:00', 12000);
      const r2 = await post(url1, holdEv);
      expect(r2.body.decision).toBe('HOLD');
      expect(r2.body.balance_after).toBe(38000);

      // Skip seq 3 via gap timeout by sending seq 4
      const r4 = await post(url1, makeLogin('S-RESTART', 4, '2026-12-10T22:33:00+06:00', false));
      expect(r4.status).toBe(200);

      // Shut down Instance 1 completely
      await srv1.app.close();

      // Phase 2: Brand-new Server Instance 2 on the same SQLite DB
      const srv2 = buildApp({ dbPath, logger: false });
      apps.push(srv2.app);
      const url2 = await srv2.app.listen({ port: 0, host: '127.0.0.1' });

      // 1. Idempotency check on seq 2 after restart
      const r2Replay = await post(url2, holdEv);
      expect(r2Replay.status).toBe(200);
      expect(r2Replay.body).toEqual(r2.body);

      // 2. Stale check on seq 3 (skipped before restart)
      const r3Stale = await post(url2, makeLogin('S-RESTART', 3, '2026-12-10T22:32:00+06:00', false));
      expect(r3Stale.status).toBe(409);
      expect(r3Stale.body).toEqual({ error: 'STALE_SEQ' });

      // 3. Unresolved HOLD from before restart released via ANALYST_VERDICT FRAUD -> restores 12000
      const r5 = await post(url2, {
        session_id: 'S-RESTART',
        seq: 5,
        type: 'ANALYST_VERDICT',
        ts: '2026-12-10T22:34:00+06:00',
        received_at: '2026-12-10T22:34:00+06:00',
        ref_seq: 2,
        verdict: 'FRAUD',
      });
      expect(r5.status).toBe(200);

      // 4. Subsequent transaction sees restored balance (50000 - 3000 = 47000)
      const r6 = await post(url2, makeBillPay('S-RESTART', 6, '2026-12-10T22:35:00+06:00', 3000));
      expect(r6.status).toBe(200);
      expect(r6.body.balance_after).toBe(47000);
    } finally {
      await Promise.all(apps.map((a) => a.close()));
      apps.length = 0;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
