import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { request as httpRequest } from 'node:http';
import { mkdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { correlationId } from '../src/observability.js';

const tokens = [randomBytes(32).toString('hex'), randomBytes(32).toString('hex')];
const customers = [`test-a-${randomUUID()}`, `test-b-${randomUUID()}`];
const correlationIds = [correlationId(), correlationId()];
const environment = {
  ...process.env, ACTOR_RUNTIME_TEST_ONLY: '1', ACTOR_TEST_TOKEN_A: tokens[0]!, ACTOR_TEST_TOKEN_B: tokens[1]!,
  ACTOR_TEST_CUSTOMER_A: customers[0]!, ACTOR_TEST_CUSTOMER_B: customers[1]!
};
const transactions = process.argv.includes('--transactions');
const variant = transactions ? 'explicit-transactions' : 'baseline-direct-writes';
const port = transactions ? 8789 : 8788;
const imageTag = 'sha-d9144b8';
const directory = resolve(transactions ? '.telnyx/transaction-runtime-tests' : '.telnyx/runtime-tests');
const composeFile = join(directory, '.telnyx/dev/compose.yaml');
const overrideFile = join(directory, '.telnyx/dev/test.override.yaml');
const envFile = join(directory, 'empty.env');
let useOverride = false;
let generated = false;
let stage = 'generate-isolated-test-stack';
const clients: Client[] = [];
const failures: string[] = [];
const observations: { label: string; expectedTickets: number; actualTickets: number; expectedIndexes: number; actualIndexes: number; passed: boolean }[] = [];
function unchanged(actual: Snapshot, expected: Snapshot, label: string) {
  const passed = isDeepStrictEqual(actual, expected);
  observations.push({ label, expectedTickets: expected.tickets.length, actualTickets: actual.tickets.length, expectedIndexes: expected.idempotency.length, actualIndexes: actual.idempotency.length, passed });
  if (passed) return true;
  failures.push(label);
  console.error(`FAIL (actual Telnyx Docker runtime): ${label}; expected ticket/index counts ${expected.tickets.length}/${expected.idempotency.length}, observed ${actual.tickets.length}/${actual.idempotency.length}`);
  return false;
}
const endpoint = `http://127.0.0.1:${port}`;
function compose(args: string[]) {
  const files = ['--env-file', envFile, '-f', composeFile, ...(useOverride ? ['-f', overrideFile] : [])];
  return execFileSync('docker', ['compose', ...files, ...args], {
    env: environment, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 240000
  });
}
function pass(name: string) { console.log(`PASS (actual Telnyx Docker runtime, ${variant}): ${name}`); }
async function connect(index: number) {
  const client = new Client({ name: 'actual-actor-smoke', version: '1.0.0' });
  clients.push(client);
  await client.connect(new StreamableHTTPClientTransport(new URL(`${endpoint}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${tokens[index]}`, 'x-correlation-id': correlationIds[index]! } }
  }));
  return client;
}
async function ready() {
  for (let attempt = 0; attempt < 90; attempt++) {
    try {
      const response = await fetch(`${endpoint}/health`, { signal: AbortSignal.timeout(2000) });
      await response.body?.cancel();
      if (response.ok) return;
    } catch {}
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
  throw new Error('Local runtime readiness timed out.');
}
type Snapshot = { tickets: string[]; idempotency: string[] };
async function state(index: number): Promise<Snapshot> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(`${endpoint}/test/state`, { agent: false, headers: { Authorization: `Bearer ${tokens[index]}` }, timeout: 10_000 }, response => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => chunks.push(chunk));
      response.on('error', reject);
      response.on('end', () => {
        try { assert.equal(response.statusCode, 200); resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) as Snapshot); }
        catch (error) { reject(error); }
      });
    });
    req.on('timeout', () => req.destroy(new Error('Diagnostic request timed out.')));
    req.on('error', reject);
    req.end();
  });
}
async function failure(index: number, enabled: boolean) {
  const response = await fetch(`${endpoint}/test/failure`, {
    method: 'POST', headers: { Authorization: `Bearer ${tokens[index]}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled })
  });
  assert.equal(response.status, 204);
}
function created(result: Awaited<ReturnType<Client['callTool']>>) {
  assert.ok(!result.isError);
  const record = result.structuredContent as { ticket: { id: string; customerId: string }; duplicate: boolean };
  assert.ok(record.ticket.id);
  return record;
}
function errorCode(result: Awaited<ReturnType<Client['callTool']>>): string {
  assert.equal(result.isError, true);
  const content = result.content as { type: string; text: string }[];
  return (JSON.parse(content[0]!.text) as { error: { code: string } }).error.code;
}
try {
  await mkdir(directory, { recursive: true });
  await writeFile(envFile, '');
  const fixture = transactions ? 'transaction-entry' : 'entry';
  await writeFile(join(directory, 'entry.ts'), `export { default, SupportSession } from '../../test/runtime/${fixture}.ts';\n`);
  const name = transactions ? 'support-transaction-tests' : 'support-actor-tests';
  await writeFile(join(directory, 'telnyx.toml'), `name = "${name}"\nmain = "entry.ts"\ncompatibility_date = "2026-05-01"\n\n[[actors]]\nbinding = "SUPPORT_SESSION"\ntype = "SupportSession"\n`);
  let cli: string | undefined;
  for (const candidate of [process.env.TELNYX_EDGE_CLI, 'telnyx-edge', join(homedir(), 'Downloads', 'telnyx-edge.exe')]) {
    if (!candidate) continue;
    try { execFileSync(candidate, ['--version'], { stdio: 'pipe' }); cli = candidate; break; } catch {}
  }
  assert.ok(cli, 'Set TELNYX_EDGE_CLI to an installed CLI.');
  execFileSync(cli, ['dev', '--generate-only', '--port', String(port), '--from-dir', directory,
    '--actor-image', `ghcr.io/team-telnyx/edge-compute/actor-runtime:${imageTag}`,
    '--function-image', `ghcr.io/team-telnyx/edge-compute/function-runtime:${imageTag}`
  ], { encoding: 'utf8', stdio: 'pipe', timeout: 120000 });
  generated = true;
  const services = compose(['config', '--services']).trim().split(/\r?\n/);
  const actorRuntime = services.find(service => /^actor-rt-.*-runtime$/.test(service));
  assert.ok(actorRuntime);
  const variables = ['ACTOR_RUNTIME_TEST_ONLY', 'ACTOR_TEST_TOKEN_A', 'ACTOR_TEST_TOKEN_B', 'ACTOR_TEST_CUSTOMER_A', 'ACTOR_TEST_CUSTOMER_B'];
  const overlay = ['function-runtime', actorRuntime].map(service => {
    const names = service === 'function-runtime' ? variables : ['ACTOR_RUNTIME_TEST_ONLY'];
    return `  ${service}:\n    environment:\n${names.map(name => `      ${name}: \${${name}:?Test environment required}`).join('\n')}`;
  }).join('\n');
  await writeFile(overrideFile, `services:\n${overlay}\n`);
  useOverride = true;
  stage = 'startup-and-security';
  compose(['up', '-d', '--wait', '--wait-timeout', '180']);
  await ready();
  for (const path of ['/mcp', '/test/state', '/test/failure']) {
    for (const authorization of ['', 'Bearer invalid-token']) {
      const response = await fetch(`${endpoint}${path}`, { headers: { Authorization: authorization } });
      assert.equal(response.status, 401);
      await response.body?.cancel();
    }
  }
  const blocked = await fetch(`${endpoint}/mcp`, { headers: { Origin: 'https://untrusted.example' } });
  assert.equal(blocked.status, 403);
  await blocked.body?.cancel();
  pass('missing/invalid tokens rejected on MCP and test controls; untrusted Origin rejected');
  let a = await connect(0);
  let b = await connect(1);
  stage = 'independent-idempotency-and-isolation';
  const input = { idempotencyKey: randomUUID(), subject: 'Runtime persistence test', description: 'Synthetic local runtime test ticket.' };
  const runs = await Promise.all([a, b].map(client => Promise.all(Array.from({ length: 12 }, () => client.callTool({ name: 'create_support_ticket', arguments: input })))));
  const records = runs.map((results, index) => {
    const values = results.map(created);
    assert.equal(new Set(values.map(value => value.ticket.id)).size, 1);
    assert.equal(values.filter(value => !value.duplicate).length, 1);
    assert.ok(values.every(value => value.ticket.customerId === customers[index]));
    return values[0]!;
  });
  assert.notEqual(records[0]!.ticket.id, records[1]!.ticket.id);
  for (const [index, client] of [a, b].entries()) {
    assert.equal(errorCode(await client.callTool({ name: 'get_ticket_status', arguments: { ticketId: records[1 - index]!.ticket.id } })), 'NOT_FOUND');
    assert.equal(errorCode(await client.callTool({ name: 'create_support_ticket', arguments: { ...input, subject: 'Changed details' } })), 'IDEMPOTENCY_CONFLICT');
    assert.equal((await client.callTool({ name: 'create_support_ticket', arguments: { ...input, customerId: customers[1 - index] } })).isError, true);
    assert.ok(!(await client.callTool({ name: 'get_ticket_status', arguments: { ticketId: records[index]!.ticket.id } })).isError);
  }
  const before = await Promise.all([state(0), state(1)]);
  for (const snapshot of before) { assert.equal(snapshot.tickets.length, 1); assert.equal(snapshot.idempotency.length, 1); }
  pass('two authenticated test contexts; concurrent same-key retries deduplicate per customer; cross-customer reads denied');
  stage = 'injected-second-write-failure';
  await failure(0, true);
  const failedInput = { ...input, idempotencyKey: randomUUID() };
  assert.equal(errorCode(await a.callTool({ name: 'create_support_ticket', arguments: failedInput })), 'INTERNAL_ERROR');
  const actorLogs = compose(['logs', '--no-color', '--tail', '300', actorRuntime]);
  assert.ok(actorLogs.includes('"event":"test.storage_failure_injected","ticketWriteCompleted":true'));
  assert.ok(actorLogs.includes('"event":"test.storage_write_rejected","codecFailure":true'));
  if (transactions) {
    const parseRecords = (logs: string) => logs.split(/\r?\n/).flatMap(line => {
      try { return [JSON.parse(line.slice(line.indexOf('{'))) as { component?: string; operation?: string; correlationId?: string; outcome?: string; errorCategory?: string }]; }
      catch { return []; }
    });
    const actorRecords = parseRecords(actorLogs);
    const functionRecords = parseRecords(compose(['logs', '--no-color', '--tail', '300', 'function-runtime']));
    assert.ok(actorRecords.some(record => record.component === 'actor' && record.operation === 'transaction' && record.correlationId === correlationIds[0] && record.outcome === 'INTERNAL_ERROR' && record.errorCategory === 'storage'));
    assert.ok(functionRecords.some(record => record.component === 'mcp' && record.correlationId === correlationIds[0] && record.outcome === 'INTERNAL_ERROR'));
    assert.ok(actorRecords.some(record => record.component === 'actor' && record.correlationId === correlationIds[1]));
    for (const secret of [...tokens, ...customers, input.description, input.subject]) {
      assert.ok(!JSON.stringify([...actorRecords, ...functionRecords]).includes(secret));
    }
    pass('shared correlation survives real Actor RPC, transaction failures join MCP errors, and telemetry omits test secrets');
  }
  stage = 'inspect-customer-a-after-failure';
  const rolledBack = unchanged(await state(0), before[0]!, 'rollback immediately after failed Actor turn');
  stage = 'inspect-customer-b-after-failure';
  assert.deepEqual(await state(1), before[1]);
  if (rolledBack) pass('real storage codec failure after awaited ticket put; no ticket or idempotency record committed');
  stage = 'restart-and-durable-rollback';
  await Promise.all([a.close(), b.close()]);
  compose(['restart', actorRuntime, 'function-runtime']);
  compose(['up', '-d', '--wait', '--wait-timeout', '180']);
  await ready();
  a = await connect(0);
  b = await connect(1);
  const durableRollback = unchanged(await state(0), before[0]!, 'rollback after Actor/function restart');
  assert.deepEqual(await state(1), before[1]);
  for (const [index, client] of [a, b].entries()) {
    const status = await client.callTool({ name: 'get_ticket_status', arguments: { ticketId: records[index]!.ticket.id } });
    assert.ok(!status.isError);
    const retry = created(await client.callTool({ name: 'create_support_ticket', arguments: input }));
    assert.equal(retry.duplicate, true);
    assert.equal(retry.ticket.id, records[index]!.ticket.id);
    assert.equal(errorCode(await client.callTool({ name: 'get_ticket_status', arguments: { ticketId: records[1 - index]!.ticket.id } })), 'NOT_FOUND');
    assert.ok(!(await client.callTool({ name: 'search_knowledge_base', arguments: { query: 'audio' } })).isError);
  }
  pass('both customers retain committed tickets/idempotency/isolation after Actor/function restart');
  if (durableRollback) pass('failed-turn records remain absent after restart');
  stage = 'retry-after-disarming-fault';
  await failure(0, false);
  const recovered = created(await a.callTool({ name: 'create_support_ticket', arguments: failedInput }));
  assert.equal(recovered.duplicate, false);
  assert.equal(created(await a.callTool({ name: 'create_support_ticket', arguments: failedInput })).duplicate, true);
  const expectedRecovery = { tickets: [...before[0]!.tickets, `tickets/${recovered.ticket.id}`].sort(), idempotency: [...before[0]!.idempotency, `idempotency/${failedInput.idempotencyKey}`].sort() };
  const recoveredCleanly = unchanged(await state(0), expectedRecovery, 'retry leaves no orphan records');
  assert.deepEqual(await state(1), before[1]);
  if (recoveredCleanly) pass('failed key can be retried successfully without orphan records; other customer remains unchanged');
  if (failures.length) process.exitCode = 1;
} catch (error) {
  failures.push(stage);
  const code = (error as { cause?: { code?: unknown } } | null)?.cause?.code;
  const transport = typeof code === 'string' && ['UND_ERR_SOCKET', 'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT'].includes(code) ? ` Transport ${code}.` : '';
  const status = error instanceof assert.AssertionError && typeof error.actual === 'number' && error.expected === 200 ? ` HTTP status ${error.actual}.` : transport;
  console.error(`FAIL (actual Telnyx Docker runtime, ${variant}) at ${stage}.${status} Inspect local service status and sanitized runtime logs.`);
  process.exitCode = 1;
} finally {
  await Promise.allSettled(clients.map(client => client.close()));
  if (generated) {
    try { compose(['stop']); console.log('STOPPED: isolated Actor test Docker stack; persistent test volumes retained.'); }
    catch { failures.push('stop-services'); console.error('FAIL: local test stack could not be stopped; stop it manually.'); process.exitCode = 1; }
    await writeFile(join(directory, `result-${Date.now()}.json`), JSON.stringify({
      variant, imageTag, failures, observations, passed: failures.length === 0, timestamp: new Date().toISOString()
    }, null, 2));
  }
}
