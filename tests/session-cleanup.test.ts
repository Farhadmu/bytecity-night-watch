import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SessionManager } from '../src/session/manager.js';
import { validateEvent } from '../src/validation/validator.js';

const MIN = 60 * 1000;

function startEvent(sid: string) {
  return {
    session_id: sid,
    seq: 1,
    type: 'SESSION_START',
    ts: '2026-12-10T22:00:00+06:00',
    received_at: '2026-12-10T22:00:00+06:00',
    config: {
      night_start: '2026-12-10T22:00:00+06:00',
      night_end: '2026-12-11T04:00:00+06:00',
      hold_capacity_per_hour: 1,
      gap_timeout_ms: 1500,
      accounts: [{ account_id: 'A-1', customer_id: 'C-1', balance: 1000 }],
      rules: { version: 'R', default: { decision: 'APPROVE', reason: 'NONE' }, rules: [] },
    },
  };
}

function endEvent(sid: string, seq: number) {
  return {
    session_id: sid,
    seq,
    type: 'SESSION_END',
    ts: '2026-12-10T23:00:00+06:00',
    received_at: '2026-12-10T23:00:00+06:00',
  };
}

const send = (m: SessionManager, body: Record<string, unknown>) => m.handleEvent(body, validateEvent(body));

describe('Session cleanup', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });
  const tmpDb = () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'nw-clean-'));
    dirs.push(d);
    return path.join(d, 'db.sqlite');
  };

  it('keeps an ended night for the TTL (duplicates replay), then removes it from memory and disk', async () => {
    const db = tmpDb();
    const m = new SessionManager(db, { endedTtlMs: 30 * MIN, idleTtlMs: 180 * MIN, sweepIntervalMs: 0 });
    await send(m, startEvent('S-END'));
    const end = await send(m, endEvent('S-END', 2));
    expect(end.status).toBe(200);

    expect(await m.sweep(Date.now() + 29 * MIN)).toBe(0);
    expect(await send(m, endEvent('S-END', 2))).toEqual(end);

    expect(await m.sweep(Date.now() + 31 * MIN)).toBe(1);
    expect(m.sessionCount).toBe(0);
    await expect(send(m, endEvent('S-END', 2))).rejects.toMatchObject({ code: 'UNKNOWN_SESSION' });
    m.close();

    const reopened = new SessionManager(db, { sweepIntervalMs: 0 });
    expect(reopened.sessionCount).toBe(0);
    reopened.close();
  });

  it('removes an idle night whose SESSION_END never arrived, but not an active one', async () => {
    const m = new SessionManager(tmpDb(), { endedTtlMs: 30 * MIN, idleTtlMs: 180 * MIN, sweepIntervalMs: 0 });
    await send(m, startEvent('S-IDLE'));
    expect(await m.sweep(Date.now() + 60 * MIN)).toBe(0);
    expect(await m.sweep(Date.now() + 181 * MIN)).toBe(1);
    m.close();
  });

  it('never removes a night with events waiting in the out-of-order buffer', async () => {
    const m = new SessionManager(tmpDb(), { endedTtlMs: 0, idleTtlMs: 0, sweepIntervalMs: 0 });
    await send(m, startEvent('S-BUF'));
    const waiting = send(m, endEvent('S-BUF', 3)); // seq 2 missing: buffered
    await new Promise((r) => setTimeout(r, 20));
    expect(await m.sweep(Date.now())).toBe(0);
    const res = await waiting; // released after the gap timeout
    expect(res.status).toBe(200);
    expect(await m.sweep(Date.now())).toBe(1);
    m.close();
  });
});
