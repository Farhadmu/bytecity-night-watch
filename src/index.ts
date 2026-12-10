import type { FastifyBaseLogger } from 'fastify';
import path from 'node:path';
import { buildApp } from './app.js';

const PORT = Number(process.env.PORT ?? 3000);
const HOST = process.env.HOST ?? '0.0.0.0';
const DB_PATH = process.env.DB_PATH ?? path.resolve(process.cwd(), 'data', 'night-watch.db');
const LOG_LEVEL = process.env.LOG_LEVEL ?? 'info';

const { app } = buildApp({
  dbPath: DB_PATH,
  logger: LOG_LEVEL === 'silent' ? false : { level: LOG_LEVEL as FastifyBaseLogger['level'] },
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
