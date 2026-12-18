import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { serviceTokenResolver } from '../src/auth.js';
import { FileTicketRepository } from '../src/file-tickets.js';
import { createLocalServer } from '../src/http.js';
import { createSupportHandler } from '../src/mcp.js';
import { SupportService } from '../src/support.js';

const directory = await mkdtemp(join(tmpdir(), 'support-http-'));
const token = randomBytes(32).toString('hex');
const service = new SupportService(new FileTicketRepository(join(directory, 'tickets.json')));
const handler = createSupportHandler(service, serviceTokenResolver(token, { customerId: 'smoke-demo' }));
const server = createLocalServer(handler);
const client = new Client({ name: 'local-smoke', version: '0.1.0' }, { versionNegotiation: { mode: 'auto' } });
try {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  assert.equal(address.address, '127.0.0.1');
  const url = new URL(`http://127.0.0.1:${address.port}/mcp`);
  for (const authorization of ['', 'Bearer invalid']) {
    const response = await fetch(url, { method: 'POST', headers: { Authorization: authorization } });
    assert.equal(response.status, 401);
    assert.match(response.headers.get('www-authenticate') ?? '', /^Bearer/);
    await response.body?.cancel();
  }
  const origin = await fetch(url, { method: 'POST', headers: { Origin: 'https://untrusted.example' } });
  assert.equal(origin.status, 403);
  await origin.body?.cancel();
  await new Promise<void>((resolve, reject) => {
    const req = request(url, { method: 'POST', headers: { Host: 'untrusted.example' } }, response => {
      response.resume();
      try { assert.equal(response.statusCode, 403); resolve(); } catch (error) { reject(error); }
    });
    req.on('error', reject);
    req.end();
  });
  await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  assert.equal((await client.listTools()).tools.length, 3);
  assert.ok(!(await client.callTool({ name: 'search_knowledge_base', arguments: { query: 'audio' } })).isError);
  const input = { idempotencyKey: 'smoke-audio-1', subject: 'Missing audio', description: 'Demo caller cannot hear call audio.' };
  const created = await client.callTool({ name: 'create_support_ticket', arguments: input });
  assert.ok(!created.isError);
  const ticket = (created.structuredContent as { ticket: { id: string } }).ticket;
  assert.ok(!('customerId' in ticket) && !('idempotencyKey' in ticket));
  const retry = await client.callTool({ name: 'create_support_ticket', arguments: input });
  assert.equal((retry.structuredContent as { duplicate: boolean }).duplicate, true);
  assert.ok(!(await client.callTool({ name: 'get_ticket_status', arguments: { ticketId: ticket.id } })).isError);
  const other = await service.create(input, { customerId: 'other' });
  assert.equal((await client.callTool({ name: 'get_ticket_status', arguments: { ticketId: other.ticket.id } })).isError, true);
  for (const [name, args] of [
    ['create_support_ticket', { ...input, customerId: 'other' }],
    ['get_ticket_status', { ticketId: other.ticket.id, customerId: 'other' }]
  ] as const) assert.equal((await client.callTool({ name, arguments: args })).isError, true);
  const unauthenticated = await fetch(url, { method: 'POST' });
  assert.equal(unauthenticated.status, 401);
  await unauthenticated.body?.cancel();
  console.log('PASS: real localhost HTTP: missing/invalid credentials, authenticated tools, trusted scoping, cross-customer denial, duplicate prevention, and Host/Origin guards.');
} finally {
  await client.close();
  await handler.close();
  await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); });
  await rm(directory, { recursive: true, force: true });
}
