import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { serviceTokenResolver } from '../src/auth.js';
import { FileTicketRepository } from '../src/file-tickets.js';
import { createSupportHandler, type LogRecord } from '../src/mcp.js';
import { SupportService, type TicketRepository } from '../src/support.js';

const context = { customerId: 'demo-customer' };
const input = { idempotencyKey: 'issue-1', subject: 'Missing audio', description: 'There is no audio during calls.', priority: 'normal' as const };

async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'support-test-'));
  const path = join(directory, 'tickets.json');
  const service = new SupportService(new FileTicketRepository(path));
  const logs: LogRecord[] = [];
  const token = randomBytes(32).toString('hex');
  const handler = createSupportHandler(service, serviceTokenResolver(token, context), record => logs.push(record));
  const client = new Client({ name: 'tests', version: '1.0.0' }, { versionNegotiation: { mode: 'auto' } });
  t.after(async () => { await client.close(); await handler.close(); await rm(directory, { recursive: true, force: true }); });
  await client.connect(new StreamableHTTPClientTransport(new URL('http://test.local/mcp'), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
    fetch: (url, init) => handler.fetch(new Request(url, init))
  }));
  return { client, service, logs, path, handler, token };
}

test('MCP lists exactly three tools and searches relevant demo articles', async t => {
  const { client } = await fixture(t);
  const tools = (await client.listTools()).tools;
  assert.deepEqual(tools.map(tool => tool.name).sort(), ['create_support_ticket', 'get_ticket_status', 'search_knowledge_base']);
  for (const tool of tools) assert.ok(!Object.keys(tool.inputSchema.properties ?? {}).includes('customerId'));
  const result = await client.callTool({ name: 'search_knowledge_base', arguments: { query: 'password', limit: 1 } });
  assert.equal(result.isError, undefined);
  assert.equal((result.structuredContent as { articles: { id: string }[] }).articles[0]?.id, 'kb-password');
  const empty = await client.callTool({ name: 'search_knowledge_base', arguments: { query: 'zzzzzz' } });
  assert.deepEqual(empty.structuredContent, { articles: [] });
});

test('create and status use trusted context and persist across repository restarts', async t => {
  const { client, path, logs, token } = await fixture(t);
  const created = await client.callTool({ name: 'create_support_ticket', arguments: input });
  const data = created.structuredContent as { ticket: { id: string; status: string }; duplicate: boolean };
  assert.equal(data.duplicate, false);
  assert.equal(data.ticket.status, 'open');
  assert.deepEqual(Object.keys(data.ticket).sort(), ['createdAt', 'id', 'priority', 'status', 'subject']);
  assert.deepEqual(JSON.parse((created.content[0] as { text: string }).text), data);
  const status = await client.callTool({ name: 'get_ticket_status', arguments: { ticketId: data.ticket.id } });
  assert.deepEqual(status.structuredContent, { ticket: data.ticket });
  assert.deepEqual(JSON.parse((status.content[0] as { text: string }).text), status.structuredContent);
  const restarted = new SupportService(new FileTicketRepository(path));
  assert.deepEqual(await restarted.status({ ticketId: data.ticket.id }, context), { ticket: data.ticket });
  assert.equal((await restarted.create(input, context)).duplicate, true);
  assert.equal(logs.filter(log => log.component === 'mcp').length, 2);
  const creationTrace = logs.find(log => log.operation === 'create_support_ticket')!.correlationId;
  assert.ok(logs.some(log => log.component === 'file_repository' && log.operation === 'create' && log.correlationId === creationTrace));
  assert.ok(logs.every(log => log.durationMs >= 0 && log.requestId && log.outcome === 'success'));
  for (const secret of [input.description, context.customerId, token]) assert.ok(!JSON.stringify(logs).includes(secret));
});

test('concurrent retries create one ticket; changed details conflict; other customers are isolated', async t => {
  const { service, path, client } = await fixture(t);
  const results = await Promise.all(Array.from({ length: 15 }, () => service.create(input, context)));
  assert.equal(new Set(results.map(result => result.ticket.id)).size, 1);
  assert.equal(results.filter(result => !result.duplicate).length, 1);
  assert.equal(JSON.parse(await readFile(path, 'utf8')).length, 1);
  const conflict = await client.callTool({ name: 'create_support_ticket', arguments: { ...input, subject: 'Different issue' } });
  assert.equal(conflict.isError, true);
  assert.match(JSON.stringify(conflict.content), /IDEMPOTENCY_CONFLICT/);
  const other = await service.create(input, { customerId: 'other' });
  assert.notEqual(other.ticket.id, results[0]!.ticket.id);
  const denied = await client.callTool({ name: 'get_ticket_status', arguments: { ticketId: other.ticket.id } });
  assert.equal(denied.isError, true);
  assert.match(JSON.stringify(denied.content), /NOT_FOUND/);
});

test('all three tools reject invalid arguments and model-supplied customer identity', async t => {
  const { client, service, path } = await fixture(t);
  const other = await service.create(input, { customerId: 'other' });
  for (const [name, args] of [
    ['search_knowledge_base', { query: ' ' }],
    ['search_knowledge_base', { query: 'audio', limit: 100 }],
    ['create_support_ticket', { ...input, description: 'short' }],
    ['create_support_ticket', { ...input, idempotencyKey: '' }],
    ['create_support_ticket', { ...input, priority: 'urgent' }],
    ['create_support_ticket', { ...input, customerId: 'other' }],
    ['get_ticket_status', { customerId: 'other', ticketId: other.ticket.id }],
    ['get_ticket_status', { ticketId: '../secret' }]
  ] as const) {
    const result = await client.callTool({ name, arguments: args });
    assert.equal(result.isError, true, name);
  }
  assert.equal(JSON.parse(await readFile(path, 'utf8')).length, 1);
});

test('missing tickets return a safe error', async t => {
  const { client } = await fixture(t);
  const result = await client.callTool({ name: 'get_ticket_status', arguments: { ticketId: '00000000-0000-4000-8000-000000000000' } });
  assert.equal(result.isError, true);
  assert.match(JSON.stringify(result.content), /NOT_FOUND/);
});

test('corrupt storage is not overwritten and failed writes do not poison the queue', async t => {
  const { service, path } = await fixture(t);
  await writeFile(path, 'corrupt');
  await assert.rejects(service.create(input, context));
  assert.equal(await readFile(path, 'utf8'), 'corrupt');
  await writeFile(path, '[]');
  assert.equal((await service.create(input, context)).duplicate, false);
});

test('unexpected storage errors are sanitized and logged without error details', async () => {
  const repository: TicketRepository = {
    async create() { throw new Error('sensitive internal detail'); },
    async find() { throw new Error('sensitive internal detail'); }
  };
  const logs: LogRecord[] = [];
  const token = randomBytes(32).toString('hex');
  const handler = createSupportHandler(new SupportService(repository), serviceTokenResolver(token, context), record => logs.push(record));
  const client = new Client({ name: 'failure-tests', version: '1.0.0' });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL('http://test.local/mcp'), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
      fetch: (url, init) => handler.fetch(new Request(url, init))
    }));
    for (const name of ['create_support_ticket', 'get_ticket_status']) {
      const result = await client.callTool({ name, arguments: name === 'create_support_ticket' ? input : { ticketId: '00000000-0000-4000-8000-000000000000' } });
      assert.equal(result.isError, true);
      assert.ok(!JSON.stringify(result).includes('sensitive'));
    }
    assert.ok(logs.every(log => log.outcome === 'INTERNAL_ERROR'));
    assert.ok(!JSON.stringify(logs).includes('sensitive'));
    assert.ok(!JSON.stringify(logs).includes(token));
  } finally { await client.close(); await handler.close(); }
});

test('authentication rejects missing, invalid and malformed credentials even after an authenticated connection', async t => {
  const { handler, token, logs } = await fixture(t);
  for (const method of ['GET', 'POST', 'DELETE']) {
    for (const authorization of ['', 'Bearer invalid-token', `Basic ${token}`, `Bearer ${token}, Bearer ${token}`]) {
      const response = await handler.fetch(new Request('http://test.local/mcp', { method, headers: { Authorization: authorization, 'X-Customer-Id': context.customerId } }));
      assert.equal(response.status, 401);
      assert.match(response.headers.get('www-authenticate') ?? '', /^Bearer/);
      assert.equal(await response.text(), '{"error":"Unauthorized"}');
    }
  }
  assert.equal(logs.length, 12);
  assert.ok(logs.every(log => log.component === 'mcp' && log.operation === 'authenticate' && log.errorCategory === 'authentication'));
});

test('verified contexts remain isolated across concurrent customers', async t => {
  const { service } = await fixture(t);
  const tokenA = randomBytes(32).toString('hex');
  const tokenB = randomBytes(32).toString('hex');
  const resolveA = serviceTokenResolver(tokenA, { customerId: 'alice' });
  const resolveB = serviceTokenResolver(tokenB, { customerId: 'bob' });
  const handler = createSupportHandler(service, async request => (await resolveA(request)) ?? resolveB(request), () => undefined);
  const clients = [tokenA, tokenB].map(() => new Client({ name: 'scoping-tests', version: '1.0.0' }));
  try {
    await Promise.all(clients.map((client, index) => client.connect(new StreamableHTTPClientTransport(new URL('http://test.local/mcp'), {
      requestInit: { headers: { Authorization: `Bearer ${[tokenA, tokenB][index]}` } },
      fetch: (url, init) => handler.fetch(new Request(url, init))
    }))));
    const results = await Promise.all(clients.map(client => client.callTool({ name: 'create_support_ticket', arguments: input })));
    const tickets = results.map(result => (result.structuredContent as { ticket: { id: string } }).ticket);
    for (const [index, ticket] of tickets.entries()) {
      assert.ok(!('customerId' in ticket));
      const owned = await service.status({ ticketId: ticket.id }, { customerId: index === 0 ? 'alice' : 'bob' });
      assert.equal(owned.ticket.id, ticket.id);
    }
    assert.notEqual(tickets[0]!.id, tickets[1]!.id);
    for (let index = 0; index < clients.length; index++) {
      const result = await clients[index]!.callTool({ name: 'get_ticket_status', arguments: { ticketId: tickets[1 - index]!.id } });
      assert.equal(result.isError, true);
      assert.match(JSON.stringify(result.content), /NOT_FOUND/);
    }
  } finally { await Promise.all(clients.map(client => client.close())); await handler.close(); }
});

test('service token configuration and context resolution fail closed', async () => {
  for (const token of [undefined, '', 'short', 'contains whitespace '.repeat(3)])
    assert.throws(() => serviceTokenResolver(token, context), /MCP_SERVICE_TOKEN/);
  const repository: TicketRepository = { async create() { throw new Error('not reached'); }, async find() { throw new Error('not reached'); } };
  const handler = createSupportHandler(new SupportService(repository), async () => { throw new Error('private token detail'); });
  try {
    const response = await handler.fetch(new Request('http://test.local/mcp'));
    assert.equal(response.status, 401);
    assert.ok(!(await response.text()).includes('private'));
  } finally { await handler.close(); }
});

test('FAQ suppresses generic matches and ranks supported topics', async t => {
  const { service } = await fixture(t);
  for (const query of ['Can I change my address on the account?', 'How do I update my name?', 'the account']) {
    assert.deepEqual((await service.search({ query })).articles, []);
  }
  for (const [query, expected] of [
    ['I cannot hear sound on my call', 'kb-audio'], ['Please reset my password', 'kb-password'],
    ['Unexpected invoice charge', 'kb-billing'], ['Network outage', 'kb-outage']
  ]) assert.equal((await service.search({ query })).articles[0]?.id, expected);
});

test('assistant template uses webhook context and has reachable fallback routes', async () => {
  const assistant = JSON.parse(await readFile('config/assistant.json', 'utf8'));
  const flow: { start_node_id: string; nodes: { id: string; type: string }[];
    edges: { id: string; start_node_id: string; target: { node_id: string }; condition: { type: string } }[] } =
    JSON.parse(await readFile('config/conversation-flow.json', 'utf8'));
  assert.ok(!assistant.greeting);
  for (const variable of ['customer_name', 'test_customer_context_available'])
    assert.ok(assistant.instructions.includes('{{' + variable + '}}'));
  const ids = new Set(flow.nodes.map(node => node.id));
  assert.equal(ids.size, flow.nodes.length);
  assert.equal(new Set(flow.edges.map(edge => edge.id)).size, flow.edges.length);
  for (const edge of flow.edges) assert.ok(ids.has(edge.start_node_id) && ids.has(edge.target.node_id));
  const from = (id: string) => flow.edges.filter(edge => edge.start_node_id === id);
  const reachable = new Set([flow.start_node_id]);
  for (const id of reachable) for (const edge of from(id)) reachable.add(edge.target.node_id);
  assert.deepEqual(reachable, ids);
  for (const node of flow.nodes.filter(n => n.type === 'speak'))
    assert.deepEqual(from(node.id).map(edge => edge.condition.type), ['default']);
  for (const id of ['n_lookup', 'n_escalate'])
    assert.ok(from(id).some(edge => edge.target.node_id === 'n_ticket_intake'));
  for (const id of ['n_create_ticket', 'n_ticket_intake', 'n_faq', 'n_lookup', 'n_escalate'])
    for (const dest of ['n_close', 'n_intake']) assert.ok(from(id).some(edge => edge.target.node_id === dest));
});
