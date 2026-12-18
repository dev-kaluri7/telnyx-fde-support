import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto';
import { once } from 'node:events';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import type { ActorContext, ActorStorage } from '@telnyx/edge-runtime';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { Telemetry, correlationId, withTrace, observe, type LogRecord, type Component, type Operation, type Outcome } from '../src/observability.js';
import { createDynamicVariablesHandler, dynamicVariablesPath } from '../src/dynamic-variables.js';
import { createSupportHandler } from '../src/mcp.js';
import { serviceTokenResolver } from '../src/auth.js';
import { ActorTicketRepository, supportActorName, type SupportSessionNamespace } from '../src/actor-tickets.js';
import { SupportSession } from '../src/support-session.js';
import { SupportService } from '../src/support.js';
import { createLocalServer } from '../src/http.js';
import edge from '../src/edge.js';

const sensitive = 'Bearer PRIVATE_API_KEY customer-secret sensitive ticket description';
const input = { subject: 'Private subject', description: sensitive, idempotencyKey: 'private-key' };
function simulatedActor() {
  let committed = new Map<string, unknown>();
  let fail = false;
  const storage = {
    async get<T>(key: string): Promise<T | undefined> { return committed.get(key) as T | undefined; },
    async transaction<T>(callback: (txn: Pick<ActorStorage, 'get' | 'put'>) => Promise<T>): Promise<T> {
      const pending = new Map(committed);
      const value = await callback({
        async get<V>(key: string): Promise<V | undefined> { return pending.get(key) as V | undefined; },
        async put(key: string, value: unknown) { if (fail && key.startsWith('idempotency/')) throw new Error(sensitive); pending.set(key, value); }
      });
      committed = pending;
      return value;
    }
  } as ActorStorage;
  const actor = new SupportSession({ id: supportActorName('secret-customer'), storage } as ActorContext, {} as ConstructorParameters<typeof SupportSession>[1]);
  const namespace = { idFromName: () => ({ createTicket: actor.createTicket.bind(actor), findTicket: actor.findTicket.bind(actor) }) } as unknown as SupportSessionNamespace;
  return { service: new SupportService(new ActorTicketRepository(namespace)), fail: () => { fail = true; } };
}
async function connect(handler: ReturnType<typeof createSupportHandler>, token: string, id: string) {
  const client = new Client({ name: 'telemetry-test', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL('http://localhost/mcp'), {
    requestInit: { headers: { Authorization: `Bearer ${token}`, 'x-correlation-id': id } }, fetch: (url, init) => handler.fetch(new Request(url, init))
  }));
  return client;
}

test('observability: signed webhook to MCP to simulated production Actor shares correlation; metrics count outcomes once and omit secrets', async () => {
  const logs: LogRecord[] = [];
  const meter = new Telemetry(record => logs.push(record));
  const keys = generateKeyPairSync('ed25519');
  const publicKey = Buffer.from(keys.publicKey.export({ format: 'jwk' }).x!, 'base64url').toString('base64');
  const webhook = createDynamicVariablesHandler({ publicKey, telemetry: meter });
  const body = JSON.stringify({ data: { record_type: 'event', id: randomUUID(), event_type: 'assistant.initialization', occurred_at: new Date().toISOString(), payload: { assistant_id: 'synthetic' } } });
  const timestamp = String(Math.floor(Date.now() / 1000));
  const response = await webhook.fetch(new Request(`http://localhost${dynamicVariablesPath}`, { method: 'POST', body, headers: {
    'Content-Type': 'application/json', 'telnyx-timestamp': timestamp, 'telnyx-signature-ed25519': sign(null, Buffer.from(`${timestamp}|${body}`), keys.privateKey).toString('base64')
  } }));
  assert.equal(response.status, 200);
  const id = response.headers.get('x-correlation-id')!;
  assert.match(id, /^trace-[a-f0-9]{64}$/);
  assert.equal((await webhook.fetch(new Request(`http://localhost${dynamicVariablesPath}`, {
    method: 'POST', body: '{}', headers: { 'Content-Type': 'application/json', 'x-correlation-id': id }
  }))).status, 401);
  const simulated = simulatedActor();
  const token = randomBytes(32).toString('hex');
  const mcp = createSupportHandler(simulated.service, serviceTokenResolver(token, { customerId: 'secret-customer' }), meter);
  const client = await connect(mcp, token, id);
  try {
    assert.ok(!(await client.callTool({ name: 'create_support_ticket', arguments: input })).isError);
    assert.ok(!(await client.callTool({ name: 'create_support_ticket', arguments: input })).isError);
    assert.equal((await client.callTool({ name: 'create_support_ticket', arguments: { ...input, description: 'x' } })).isError, true);
    simulated.fail();
    assert.equal((await client.callTool({ name: 'create_support_ticket', arguments: { ...input, idempotencyKey: 'another' } })).isError, true);
    assert.equal((await mcp.fetch(new Request('http://localhost/mcp', { headers: { 'x-correlation-id': id } }))).status, 401);
    assert.ok(logs.every(log => log.correlationId === id));
    for (const component of ['webhook', 'mcp', 'service', 'actor_repository', 'actor']) assert.ok(logs.some(log => log.component === component));
    const metrics = meter.snapshot().series;
    const count = (component: Component, operation: Operation, outcome: Outcome) => metrics.find(metric => metric.component === component && metric.operation === operation && metric.outcome === outcome)?.count ?? 0;
    assert.equal(count('webhook', 'request', 'success'), 1);
    assert.equal(count('webhook', 'request', 'UNAUTHORIZED'), 1);
    assert.equal(count('mcp', 'create_support_ticket', 'success'), 2);
    assert.equal(count('mcp', 'create_support_ticket', 'VALIDATION_ERROR'), 1);
    assert.equal(count('mcp', 'create_support_ticket', 'INTERNAL_ERROR'), 1);
    assert.equal(count('service', 'create', 'success'), 1);
    assert.equal(count('service', 'create', 'duplicate'), 1);
    assert.equal(count('service', 'create', 'INTERNAL_ERROR'), 1);
    assert.equal(count('actor', 'transaction', 'INTERNAL_ERROR'), 1);
    assert.equal(count('mcp', 'authenticate', 'UNAUTHORIZED'), 1);
    for (const log of logs) {
      assert.ok(Number.isFinite(Date.parse(log.timestamp)) && log.durationMs >= 0);
      if (log.outcome === 'INTERNAL_ERROR' || log.outcome === 'UNAUTHORIZED') assert.ok(log.errorCategory);
    }
    const serialized = JSON.stringify({ logs, metrics });
    for (const secret of [sensitive, token, 'secret-customer', input.subject, input.idempotencyKey, publicKey]) assert.ok(!serialized.includes(secret));
    assert.ok(metrics.every(metric => metric.durationMsSum >= metric.durationMsMax && metric.durationMsMax >= 0));
  } finally { await client.close(); await mcp.close(); }
});

test('observability: concurrent MCP requests keep independent IDs and unsafe correlation headers are not echoed', async () => {
  const logs: LogRecord[] = [];
  const meter = new Telemetry(record => logs.push(record));
  const token = randomBytes(32).toString('hex');
  const mcp = createSupportHandler(simulatedActor().service, async request => {
    await new Promise(resolve => setTimeout(resolve, 5));
    return serviceTokenResolver(token, { customerId: 'secret-customer' })(request);
  }, meter);
  const ids = [correlationId(), correlationId()];
  const clients = await Promise.all(ids.map(id => connect(mcp, token, id)));
  try {
    await Promise.all(clients.map(client => client.callTool({ name: 'search_knowledge_base', arguments: { query: 'audio' } })));
    assert.deepEqual(logs.map(log => log.correlationId).sort(), [...ids].sort());
    const response = await mcp.fetch(new Request('http://localhost/mcp', { headers: { 'x-correlation-id': sensitive } }));
    assert.match(response.headers.get('x-correlation-id')!, /^trace-[a-f0-9]{64}$/);
    assert.ok(!JSON.stringify(logs).includes(sensitive));
  } finally { await Promise.all(clients.map(client => client.close())); await mcp.close(); }
});

test('observability: bounded labels and failed logger cannot leak arbitrary values or change business outcomes', async () => {
  const logs: LogRecord[] = [];
  const meter = new Telemetry(record => logs.push(record));
  withTrace(undefined, () => meter.record(sensitive as Component, sensitive as Operation, sensitive as Outcome, NaN), meter);
  assert.ok(!JSON.stringify({ logs, metrics: meter.snapshot() }).includes(sensitive));
  const brokenLogger = new Telemetry(() => { throw new Error(sensitive); });
  assert.equal(await withTrace(undefined, () => observe('service', 'create', async () => 7), brokenLogger), 7);
  assert.equal(brokenLogger.snapshot().series[0]?.count, 1);
  const snapshot = meter.snapshot();
  snapshot.series[0]!.count = 100;
  assert.equal(meter.snapshot().series[0]!.count, 1);
});

test('HTTP metrics: local-only, GET-only, non-sensitive and process-local; health is separate from tool readiness', async () => {
  const meter = new Telemetry(() => undefined);
  const token = randomBytes(32).toString('hex');
  const mcp = createSupportHandler(simulatedActor().service, serviceTokenResolver(token, { customerId: 'secret-customer' }), meter);
  const server = createLocalServer(mcp, undefined, meter);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const denied = await fetch(endpoint + '/mcp');
    assert.equal(denied.status, 401); await denied.body?.cancel();
    const response = await fetch(endpoint + '/metrics');
    assert.equal(response.status, 200);
    const snapshot = await response.json() as ReturnType<Telemetry['snapshot']>;
    assert.equal(snapshot.scope, 'process-local');
    assert.equal(snapshot.series[0]?.count, 1);
    assert.equal((await fetch(endpoint + '/metrics', { method: 'POST' })).status, 405);
    assert.equal((await fetch(endpoint + '/metrics', { headers: { Origin: 'https://untrusted.example' } })).status, 403);
    assert.equal(await new Promise<number | undefined>((resolve, reject) => {
      const req = httpRequest(endpoint + '/metrics', { headers: { Host: 'untrusted.example' } }, res => { res.resume(); resolve(res.statusCode); });
      req.on('error', reject); req.end();
    }), 403);
    assert.equal((await fetch(endpoint + '/health')).status, 200);
    const probe = await promisify(execFile)(process.execPath, ['dist/scripts/probe.js'], {
      env: { ...process.env, MCP_SERVICE_TOKEN: token, SUPPORT_PROBE_URL: endpoint + '/mcp' }, timeout: 45_000
    });
    assert.ok(probe.stdout.includes('"outcome":"success"'));
    assert.ok(!probe.stdout.includes(token) && !probe.stderr.includes(token));
    const wrongToken = randomBytes(32).toString('hex');
    await assert.rejects(promisify(execFile)(process.execPath, ['dist/scripts/probe.js'], {
      env: { ...process.env, MCP_SERVICE_TOKEN: wrongToken, SUPPORT_PROBE_URL: endpoint + '/mcp' }, timeout: 45_000
    }), (error: Error & { code: number; stdout: string; stderr: string }) => {
      assert.equal(error.code, 1);
      const report = JSON.parse(error.stderr);
      assert.equal(report.outcome, 'FAILED');
      assert.equal(report.stage, 'mcp_connect');
      assert.equal(report.reason, 'UNAUTHORIZED');
      for (const secret of [token, wrongToken]) assert.ok(!(error.stdout + error.stderr).includes(secret));
      return true;
    });
    assert.equal((await edge.fetch(new Request('https://public.example/metrics'), {} as Parameters<typeof edge.fetch>[1])).status, 403);
    assert.ok(!JSON.stringify(snapshot).includes(token));
  } finally {
    await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); });
    await mcp.close();
  }
});
