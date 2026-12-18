import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { randomBytes } from 'node:crypto';
import { ActorTicketRepository, supportActorName, TicketState, type SupportSessionNamespace } from '../src/actor-tickets.js';
import { serviceTokenResolver } from '../src/auth.js';
import { createSupportHandler } from '../src/mcp.js';
import { SupportService, type CreateTicket } from '../src/support.js';
import edge from '../src/edge.js';

const input: CreateTicket = { customerId: 'alice', idempotencyKey: 'issue-1', subject: 'Call audio', description: 'The caller cannot hear audio.', priority: 'normal' };

class SimulatedTurns {
  readonly snapshots = new Map<string, Map<string, unknown>>();
  private readonly queues = new Map<string, Promise<unknown>>();
  failSecondWrite = false;
  namespace(): SupportSessionNamespace {
    return { idFromName: (id: string) => ({
      id,
      createTicket: (value: CreateTicket) => this.turn(id, state => state.create(value)),
      findTicket: (customer: string, ticket: string) => this.turn(id, state => state.find(customer, ticket))
    }) } as unknown as SupportSessionNamespace;
  }
  turn<T>(id: string, action: (state: TicketState) => Promise<T>): Promise<T> {
    const operation = (this.queues.get(id) ?? Promise.resolve()).then(async () => {
      const pending = structuredClone(this.snapshots.get(id) ?? new Map<string, unknown>());
      let writes = 0;
      const storage = {
        async get<V>(key: string): Promise<V | undefined> { return structuredClone(pending.get(key)) as V | undefined; },
        put: async (key: string, value: unknown) => {
          if (++writes === 2 && this.failSecondWrite) throw new Error('simulated storage failure');
          pending.set(key, structuredClone(value));
        }
      };
      const result = await action(new TicketState(storage, id));
      this.snapshots.set(id, pending);
      return result;
    });
    this.queues.set(id, operation.catch(() => undefined));
    return operation;
  }
}

test('simulated: actor names are stable domain-separated hashes without raw identity', () => {
  const id = supportActorName('alice');
  assert.match(id, /^support-v1-[0-9a-f]{64}$/);
  assert.equal(id, supportActorName('alice'));
  assert.notEqual(id, supportActorName('bob'));
  assert.ok(!id.includes('alice'));
});

test('simulated: concurrent retries, reconstructed state, and cross-customer isolation', async () => {
  const runtime = new SimulatedTurns();
  const repo = new ActorTicketRepository(runtime.namespace());
  const results = await Promise.all(Array.from({ length: 20 }, () => repo.create(input)));
  assert.equal(new Set(results.map(result => result.ticket.id)).size, 1);
  assert.equal(results.filter(result => !result.duplicate).length, 1);
  const restored = new ActorTicketRepository(runtime.namespace());
  const first = results[0]!.ticket;
  assert.deepEqual(await restored.find('alice', first.id), first);
  assert.equal((await restored.create(input)).duplicate, true);
  await assert.rejects(restored.create({ ...input, subject: 'Changed details' }), /different ticket details/);
  const bob = await restored.create({ ...input, customerId: 'bob' });
  assert.notEqual(bob.ticket.id, first.id);
  assert.equal(await restored.find('bob', first.id), undefined);
  assert.equal(await restored.find('alice', bob.ticket.id), undefined);
  const alice = runtime.snapshots.get(supportActorName('alice'))!;
  assert.equal(alice.size, 2);
});

test('simulated: failed turn rolls back both records and retry recovers', async () => {
  const runtime = new SimulatedTurns();
  const repo = new ActorTicketRepository(runtime.namespace());
  runtime.failSecondWrite = true;
  await assert.rejects(repo.create(input), /storage failure/);
  assert.equal(runtime.snapshots.get(supportActorName('alice')), undefined);
  runtime.failSecondWrite = false;
  assert.equal((await repo.create(input)).duplicate, false);
  assert.equal(runtime.snapshots.get(supportActorName('alice'))!.size, 2);
});

test('simulated: actor rejects direct ownership mismatch without writes', async () => {
  const runtime = new SimulatedTurns();
  const alice = runtime.namespace().idFromName(supportActorName('alice'));
  await assert.rejects(alice.createTicket({ ...input, customerId: 'bob' }), /ownership mismatch/);
  assert.equal(await alice.findTicket('bob', '00000000-0000-4000-8000-000000000000'), null);
  assert.equal(runtime.snapshots.get(supportActorName('alice'))!.size, 0);
});

test('simulated: all MCP tools and authentication work through Actor repository', async () => {
  const runtime = new SimulatedTurns();
  const service = new SupportService(new ActorTicketRepository(runtime.namespace()));
  const token = randomBytes(32).toString('hex');
  const handler = createSupportHandler(service, serviceTokenResolver(token, { customerId: 'alice' }), () => undefined);
  const client = new Client({ name: 'actor-tests', version: '1.0.0' });
  try {
    assert.equal((await handler.fetch(new Request('http://test.local/mcp'))).status, 401);
    await client.connect(new StreamableHTTPClientTransport(new URL('http://test.local/mcp'), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } }, fetch: (url, init) => handler.fetch(new Request(url, init))
    }));
    const { customerId: _customer, ...args } = input;
    assert.equal((await client.listTools()).tools.length, 3);
    const created = await client.callTool({ name: 'create_support_ticket', arguments: args });
    assert.ok(!created.isError);
    const id = (created.structuredContent as { ticket: { id: string } }).ticket.id;
    assert.ok(!(await client.callTool({ name: 'get_ticket_status', arguments: { ticketId: id } })).isError);
    assert.ok(!(await client.callTool({ name: 'search_knowledge_base', arguments: { query: 'audio' } })).isError);
    assert.equal((await client.callTool({ name: 'create_support_ticket', arguments: { ...args, subject: 'Changed details' } })).isError, true);
  } finally { await client.close(); await handler.close(); }
});

test('simulated: Edge entrypoint preserves local-only access and health routing', async () => {
  const env = { SUPPORT_SESSION: new SimulatedTurns().namespace() };
  assert.equal((await edge.fetch(new Request('http://untrusted.example/mcp'), env)).status, 403);
  assert.equal((await edge.fetch(new Request('http://localhost/mcp', { headers: { Origin: 'https://untrusted.example' } }), env)).status, 403);
  assert.equal((await edge.fetch(new Request('http://localhost/health'), env)).status, 200);
  assert.equal((await edge.fetch(new Request('http://localhost/not-found'), env)).status, 404);
});
