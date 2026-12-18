import type { KvNamespace } from '@telnyx/edge-runtime';
import { ActorTicketRepository, type SupportSessionNamespace } from './actor-tickets.js';
import { serviceTokenResolver } from './auth.js';
import { KvKnowledgeCache } from './knowledge-cache.js';
import { createDynamicVariablesHandler, dynamicVariablesPath } from './dynamic-variables.js';
import { createSupportHandler } from './mcp.js';
import { SupportService } from './support.js';
import { telemetry } from './observability.js';
export { SupportSession } from './support-session.js';

export interface SupportEdgeEnv {
  SUPPORT_SESSION: SupportSessionNamespace;
  KNOWLEDGE_CACHE?: KvNamespace;
}
const handlers = new WeakMap<SupportEdgeEnv, ReturnType<typeof createSupportHandler>>();
const webhooks = new WeakMap<SupportEdgeEnv, ReturnType<typeof createDynamicVariablesHandler>>();
const loopback = new Set(['localhost', '127.0.0.1', '[::1]']);

export default {
  async fetch(request: Request, env: SupportEdgeEnv): Promise<Response> {
    const url = new URL(request.url);
    if (!loopback.has(url.hostname)) return new Response('Forbidden', { status: 403 });
    const origin = request.headers.get('origin');
    if (origin) {
      try {
        if (!loopback.has(new URL(origin).hostname)) return new Response('Forbidden', { status: 403 });
      } catch { return new Response('Forbidden', { status: 403 }); }
    }
    if (url.pathname === '/metrics') return request.method === 'GET'
      ? Response.json(telemetry.snapshot(), { headers: { 'Cache-Control': 'no-store' } })
      : new Response('Method not allowed', { status: 405, headers: { Allow: 'GET' } });
    if (url.pathname === '/health' || url.pathname.startsWith('/health/')) return new Response('ok');
    if (url.pathname === dynamicVariablesPath) {
      let webhook = webhooks.get(env);
      if (!webhook) {
        webhook = createDynamicVariablesHandler({ publicKey: process.env.TELNYX_PUBLIC_KEY, testContexts: process.env.TELNYX_WEBHOOK_TEST_CONTEXTS });
        webhooks.set(env, webhook);
      }
      return webhook.fetch(request);
    }
    if (url.pathname !== '/mcp') return new Response('Not found', { status: 404 });
    let handler = handlers.get(env);
    if (!handler) {
      try {
        const resolveContext = serviceTokenResolver(process.env.MCP_SERVICE_TOKEN, { customerId: 'local-demo' });
        const cache = env.KNOWLEDGE_CACHE ? new KvKnowledgeCache(env.KNOWLEDGE_CACHE) : undefined;
        handler = createSupportHandler(new SupportService(new ActorTicketRepository(env.SUPPORT_SESSION), cache), resolveContext);
        handlers.set(env, handler);
      } catch { return Response.json({ error: 'Service unavailable' }, { status: 503 }); }
    }
    return handler.fetch(request);
  }
};
