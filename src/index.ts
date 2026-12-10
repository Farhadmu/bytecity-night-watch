import type { FastifyBaseLogger } from 'fastify';
import path from 'node:path';
import { buildApp } from './app.js';

const PORT = Number(process.env.PORT ?? 3000);
const HOST = process.env.HOST ?? '0.0.0.0';
const DB_PATH = process.env.DB_PATH ?? path.resolve(process.cwd(), 'data', 'night-watch.db');
const LOG_LEVEL = process.env.LOG_LEVEL ?? 'info';
const minutes = (name: string, fallback: number): number => {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v >= 0 ? v * 60 * 1000 : fallback * 60 * 1000;
};

const { app } = buildApp({
  dbPath: DB_PATH,
  logger: LOG_LEVEL === 'silent' ? false : { level: LOG_LEVEL as FastifyBaseLogger['level'] },
  cleanup: {
    endedTtlMs: minutes('SESSION_ENDED_TTL_MIN', 30),
    idleTtlMs: minutes('SESSION_IDLE_TTL_MIN', 180),
    sweepIntervalMs: minutes('SESSION_SWEEP_INTERVAL_MIN', 5),
  },
});

async function start() {
  try {
    await app.listen({ port: PORT, host: HOST });
  } catch (err) {
    app.log.error(err);
    process.exit(1);
  }
}

const shutdown = async () => {
  await app.close();
  process.exit(0);
};

process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());

void start();
