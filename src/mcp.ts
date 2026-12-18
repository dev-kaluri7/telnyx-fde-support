import { createMcpHandler, McpServer } from '@modelcontextprotocol/server';
import { createInput, searchInput, statusInput, SupportError, SupportService } from './support.js';
import { customerContextSchema, type CustomerContextResolver } from './auth.js';
import { Telemetry, telemetry, jsonLogger, tracedRequest, observe, responseOutcome, type Logger, type Operation, type Outcome } from './observability.js';
export { jsonLogger, type LogRecord, type Logger } from './observability.js';

async function toolOutcome(response: Response): Promise<Outcome> {
  try {
    const text = await response.clone().text();
    const messages = response.headers.get('content-type')?.includes('text/event-stream')
      ? text.split('\n').filter(line => line.startsWith('data:')).map(line => JSON.parse(line.slice(5)))
      : [JSON.parse(text)];
    const body = messages.find(value => value && (value.result || value.error)) as { error?: { code: number }; result?: { isError?: boolean; content?: { text?: string }[] } } | undefined;
    if (!body) return response.status >= 400 ? responseOutcome(response) : 'INTERNAL_ERROR';
    if (body.error) return body.error.code === -32602 ? 'VALIDATION_ERROR' : 'INTERNAL_ERROR';
    if (body.result?.isError) {
      let code: unknown;
      try { code = JSON.parse(body.result.content?.[0]?.text ?? '{}').error?.code; }
      catch { return 'VALIDATION_ERROR'; }
      return code === 'NOT_FOUND' || code === 'IDEMPOTENCY_CONFLICT' ? code : 'INTERNAL_ERROR';
    }
  } catch { return 'INTERNAL_ERROR'; }
  return responseOutcome(response);
}

export function createSupportHandler(service: SupportService, resolveContext: CustomerContextResolver, logger: Logger | Telemetry = jsonLogger) {
  const meter = logger instanceof Telemetry ? logger : logger === jsonLogger ? telemetry : new Telemetry(logger);
  const handler = createMcpHandler(({ authInfo }) => {
    const context = Object.freeze(customerContextSchema.parse({ customerId: authInfo?.clientId }));
    const server = new McpServer({ name: 'local-support-assistant', version: '0.1.0' });
    async function run(action: () => unknown | Promise<unknown>) {
      try {
        const result = await action();
        return { content: [{ type: 'text' as const, text: JSON.stringify(result) }], structuredContent: result as Record<string, unknown> };
      } catch (error) {
        const outcome = error instanceof SupportError ? error.code : 'INTERNAL_ERROR';
        const message = error instanceof SupportError ? error.message : 'Support storage is unavailable. Please retry later.';
        return { isError: true, content: [{ type: 'text' as const, text: JSON.stringify({ error: { code: outcome, message } }) }] };
      }
    }
    server.registerTool('search_knowledge_base', {
      description: 'Search the local demo knowledge base for troubleshooting guidance.', inputSchema: searchInput
    }, input => run(() => service.search(input)));
    server.registerTool('create_support_ticket', {
      description: 'Create a demo ticket after customer confirmation. Reuse the same idempotencyKey for retries of one confirmed issue. Customer identity is supplied by the authenticated server context.', inputSchema: createInput
    }, input => run(() => service.create(input, context)));
    server.registerTool('get_ticket_status', {
      description: 'Get a local demo ticket by ID within the authenticated customer context.', inputSchema: statusInput
    }, input => run(() => service.status(input, context)));
    return server;
  }, { responseMode: 'json' });
  return {
    close: () => handler.close(),
    async fetch(request: Request): Promise<Response> {
      return tracedRequest(request, async () => {
        const start = performance.now();
        let context;
        try {
          const resolved = await resolveContext(request);
          context = resolved ? customerContextSchema.parse(resolved) : null;
        } catch { context = null; }
        if (!context) {
          meter.record('mcp', 'authenticate', 'UNAUTHORIZED', performance.now() - start);
          return Response.json({ error: 'Unauthorized' }, { status: 401, headers: { 'WWW-Authenticate': 'Bearer realm="support-mcp"', 'Cache-Control': 'no-store' } });
        }
        let operation: Operation | undefined;
        if (request.method === 'POST') {
          try {
            const body = await request.clone().json() as { method?: string; params?: { name?: string } };
            if (body.method === 'tools/call') operation = ['search_knowledge_base', 'create_support_ticket', 'get_ticket_status'].includes(body.params?.name ?? '') ? body.params!.name as Operation : 'request';
          } catch {}
        }
        const dispatch = () => handler.fetch(request, { authInfo: { token: '', clientId: context.customerId, scopes: ['support'] } });
        return operation ? observe('mcp', operation, dispatch, toolOutcome) : dispatch();
      }, meter);
    }
  };
}
