import Fastify, { type FastifyInstance } from 'fastify';
import { SessionManager, type SessionCleanupOptions } from './session/manager.js';
import { validateEvent, ValidationError } from './validation/validator.js';

export interface AppOptions {
  dbPath: string;
  logger?: boolean | { level: string };
  cleanup?: Partial<SessionCleanupOptions>;
}

export function buildApp(options: AppOptions): { app: FastifyInstance; manager: SessionManager } {
  const app = Fastify({
    logger: options.logger ?? false,
    bodyLimit: 5 * 1024 * 1024,
  });

  const manager = new SessionManager(options.dbPath, options.cleanup);

  // Parse every body as JSON whatever its Content-Type (a client may send text/plain or none),
  // so malformed JSON or an empty body always yields exact 400 MALFORMED_JSON.
  const parseJsonBody = (
    _req: unknown,
    body: string | Buffer,
    done: (err: Error | null, value?: unknown) => void
  ): void => {
    const text = typeof body === 'string' ? body : body.toString('utf8');
    if (text.trim().length === 0) {
      done(new ValidationError(400, 'MALFORMED_JSON', 'Empty JSON body'));
      return;
    }
    try {
      done(null, JSON.parse(text));
    } catch {
      done(new ValidationError(400, 'MALFORMED_JSON', 'Invalid JSON'));
    }
  };
  app.removeAllContentTypeParsers();
  app.addContentTypeParser('application/json', { parseAs: 'string' }, parseJsonBody);
  app.addContentTypeParser('*', { parseAs: 'string' }, parseJsonBody);

  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof ValidationError) {
      return reply.code(err.status).send({ error: err.code });
    }
    const statusCode = (err as { statusCode?: number }).statusCode;
    if (statusCode === 400 || statusCode === 415) {
      return reply.code(400).send({ error: 'MALFORMED_JSON' });
    }
    app.log.error(err);
    return reply.code(500).send({ error: 'INTERNAL_ERROR' });
  });

  app.get('/health', async (_req, reply) => {
    return reply.code(200).send({ status: 'ok' });
  });

  app.post('/decide', async (req, reply) => {
    const rawBody = req.body;
    const event = validateEvent(rawBody);
    const result = await manager.handleEvent(rawBody, event);
    return reply.code(result.status).send(result.body);
  });

  app.addHook('onClose', async () => {
    manager.close();
  });

  return { app, manager };
}
