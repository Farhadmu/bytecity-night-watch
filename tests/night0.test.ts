import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import type { FastifyInstance } from 'fastify';

interface Night0Delivery {
  event: Record<string, unknown> & { seq: number; type: string };
  wave: string;
  block?: number;
  status: number;
  body: Record<string, unknown>;
}

interface Night0File {
  night: string;
  waves: Array<{ kind: string; order: number[] }>;
  deliveries: Night0Delivery[];
}

describe('Official Night 0 (P-03) End-to-End Validation', () => {
  let app: FastifyInstance;
  let baseUrl: string;

  beforeAll(async () => {
    const built = buildApp({ dbPath: ':memory:', logger: false });
    app = built.app;
    baseUrl = await app.listen({ port: 0, host: '127.0.0.1' });
  });

  afterAll(async () => {
    await app.close();
  });

  it('GET /health returns 200 {"status":"ok"}', async () => {
    const res = await fetch(`${baseUrl}/health`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'ok' });
  });

  it('matches every status and graded response field of Night_Watch_Night_0.json with OOO wave', async () => {
    const night0Path = fileURLToPath(new URL('./fixtures/Night_Watch_Night_0.json', import.meta.url));
    const night0 = JSON.parse(fs.readFileSync(night0Path, 'utf8')) as Night0File;

    const sendEvent = async (ev: Record<string, unknown>) => {
      const res = await fetch(`${baseUrl}/decide`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(ev),
      });
      return { status: res.status, body: (await res.json()) as Record<string, unknown> };
    };

    const bySeq = new Map<number, Night0Delivery>();
    for (const d of night0.deliveries) {
      bySeq.set(d.event.seq, d);
    }

    // Play deliveries honoring waves: send sequential items in order, and when encountering block 0 OOO wave, send in wave order [4, 3] concurrently!
    const processedSeqs = new Set<number>();
    const results = new Map<number, { status: number; body: Record<string, unknown> }>();

    for (const d of night0.deliveries) {
      if (processedSeqs.has(d.event.seq)) continue;

      if (d.wave === 'ooo') {
        const wave = night0.waves[d.block ?? 0];
        const waveDeliveries = wave.order.map((seq) => bySeq.get(seq)!);
        const promises = waveDeliveries.map((wd, idx) => {
          processedSeqs.add(wd.event.seq);
          return new Promise<void>((resolve, reject) => {
            setTimeout(() => {
              sendEvent(wd.event)
                .then((res) => {
                  results.set(wd.event.seq, res);
                  resolve();
                })
                .catch(reject);
            }, idx * 25); // stagger inside OOO wave (< 100ms)
          });
        });
        await Promise.all(promises);
      } else {
        processedSeqs.add(d.event.seq);
        const res = await sendEvent(d.event);
        results.set(d.event.seq, res);
      }
    }

    for (const expected of night0.deliveries) {
      const actual = results.get(expected.event.seq);
      expect(actual).toBeDefined();
      expect(actual!.status).toBe(expected.status);
      expect(actual!.body.decision).toBe(expected.body.decision);
      expect(actual!.body.reason_codes).toEqual(expected.body.reason_codes);
      expect(actual!.body.matched_rules).toEqual(expected.body.matched_rules);
      expect(actual!.body.actions).toEqual(expected.body.actions);

      if ('balance_after' in expected.body) {
        expect(actual!.body.balance_after).toBe(expected.body.balance_after);
      } else {
        expect(actual!.body.balance_after).toBeUndefined();
      }

      if ('facts' in expected.body) {
        expect(actual!.body.facts).toEqual(expected.body.facts);
      } else {
        expect(actual!.body.facts).toBeUndefined();
      }

      if ('explanation' in expected.body) {
        expect(typeof actual!.body.explanation).toBe('string');
        expect((actual!.body.explanation as string).length).toBeGreaterThan(0);
      }
    }
  });
});
