import { z } from 'zod';
import type { ActorStub } from '@telnyx/edge-runtime';
import { SupportSession as BaseSupportSession } from '../../src/support-session.js';
import { ActorTicketRepository, supportActorName, TicketState, type ActorCreateResult } from '../../src/actor-tickets.js';
import { serviceTokenResolver, type CustomerContextResolver } from '../../src/auth.js';
import { createSupportHandler } from '../../src/mcp.js';
import { SupportService, type CreateTicket } from '../../src/support.js';
import type { SupportEdgeEnv } from '../../src/edge.js';

function requireTestRuntime() {
  if (process.env.ACTOR_RUNTIME_TEST_ONLY !== '1') throw new Error('Test runtime is disabled.');
}
export class SupportSession extends BaseSupportSession {
  async createTicket(input: CreateTicket): Promise<ActorCreateResult> {
    requireTestRuntime();
    if (!(await this.ctx.storage.get<boolean>('test/fail-index-write'))) return new TicketState(this.ctx.storage, this.ctx.id).create(input);
    const storage = this.ctx.storage;
    const intercepted = {
      get: storage.get.bind(storage),
      put: async <T>(key: string, value: T): Promise<void> => {
        if (key.startsWith('idempotency/')) {
          process.stderr.write('{"event":"test.storage_failure_injected","ticketWriteCompleted":true}\n');
          try { await storage.put(key, () => undefined); }
          catch (error) {
            process.stderr.write(`${JSON.stringify({ event: 'test.storage_write_rejected', codecFailure: error instanceof Error && error.name === 'CodecError' })}\n`);
            throw error;
          }
          throw new Error('Invalid storage value unexpectedly accepted.');
        }
        await storage.put(key, value);
      }
    };
    return new TicketState(intercepted, this.ctx.id).create(input);
  }
  async setTestFailure(enabled: boolean): Promise<void> {
    requireTestRuntime();
    await this.ctx.storage.put('test/fail-index-write', z.boolean().parse(enabled));
  }
  async inspectTestStorage(): Promise<{ tickets: string[]; idempotency: string[] }> {
    requireTestRuntime();
    const tickets = await this.ctx.storage.list({ prefix: 'tickets/', limit: 1000 });
    const idempotency = await this.ctx.storage.list({ prefix: 'idempotency/', limit: 1000 });
    return { tickets: [...tickets.keys()].sort(), idempotency: [...idempotency.keys()].sort() };
  }
}

type TestStub = ActorStub & Pick<SupportSession, 'setTestFailure' | 'inspectTestStorage'>;
const handlers = new WeakMap<SupportEdgeEnv, { resolve: CustomerContextResolver; mcp: ReturnType<typeof createSupportHandler> }>();
const loopback = new Set(['localhost', '127.0.0.1', '[::1]']);

export default {
  async fetch(request: Request, env: SupportEdgeEnv): Promise<Response> {
    if (process.env.ACTOR_RUNTIME_TEST_ONLY !== '1') return new Response('Not found', { status: 404 });
    const url = new URL(request.url);
    if (!loopback.has(url.hostname)) return new Response('Forbidden', { status: 403 });
    const origin = request.headers.get('origin');
    if (origin) {
      try { if (!loopback.has(new URL(origin).hostname)) return new Response('Forbidden', { status: 403 }); }
      catch { return new Response('Forbidden', { status: 403 }); }
    }
    if (url.pathname === '/health') return new Response('ok');
    let fixture = handlers.get(env);
    if (!fixture) {
      try {
        const a = serviceTokenResolver(process.env.ACTOR_TEST_TOKEN_A, { customerId: process.env.ACTOR_TEST_CUSTOMER_A! });
        const b = serviceTokenResolver(process.env.ACTOR_TEST_TOKEN_B, { customerId: process.env.ACTOR_TEST_CUSTOMER_B! });
        const resolve: CustomerContextResolver = async req => (await a(req)) ?? b(req);
        fixture = { resolve, mcp: createSupportHandler(new SupportService(new ActorTicketRepository(env.SUPPORT_SESSION)), resolve) };
        handlers.set(env, fixture);
      } catch { return new Response('Test configuration unavailable', { status: 503 }); }
    }
    const context = await fixture.resolve(request);
    if (!context) return Response.json({ error: 'Unauthorized' }, { status: 401, headers: { 'WWW-Authenticate': 'Bearer', 'Cache-Control': 'no-store' } });
    if (url.pathname === '/mcp') return fixture.mcp.fetch(request);
    const stub = env.SUPPORT_SESSION.idFromName(supportActorName(context.customerId)) as unknown as TestStub;
    if (url.pathname === '/test/state' && request.method === 'GET') return Response.json(await stub.inspectTestStorage());
    if (url.pathname === '/test/failure' && request.method === 'POST') {
      const parsed = z.object({ enabled: z.boolean() }).strict().safeParse(await request.json().catch(() => null));
      if (!parsed.success) return new Response('Invalid test request', { status: 400 });
      await stub.setTestFailure(parsed.data.enabled);
      return new Response(null, { status: 204 });
    }
    return new Response('Not found', { status: 404 });
  }
};
