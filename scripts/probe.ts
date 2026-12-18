import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { correlationId } from '../src/observability.js';

const id = correlationId();
let stage = 'configuration';
let unauthorized = false;
const deadline = setTimeout(() => {
  console.error(JSON.stringify({ probe: 'local-assistant', correlationId: id, outcome: 'TIMEOUT', stage }));
  process.exit(1);
}, 45_000);
const client = new Client({ name: 'local-health-probe', version: '1.0.0' });
try {
  const url = new URL(process.env.SUPPORT_PROBE_URL ?? 'http://127.0.0.1:3000/mcp');
  if (url.protocol !== 'http:' || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) || url.username || url.password || url.pathname !== '/mcp' || url.search || url.hash) throw new Error('Local URL required.');
  const token = process.env.MCP_SERVICE_TOKEN;
  if (!token) throw new Error('Missing service credential.');
  stage = 'health';
  const health = await fetch(new URL('/health', url), { redirect: 'error', signal: AbortSignal.timeout(5_000) });
  await health.body?.cancel();
  if (!health.ok) throw new Error('Health check failed.');
  stage = 'mcp_connect';
  await client.connect(new StreamableHTTPClientTransport(url, {
    fetch: async (input, init) => {
      const response = await fetch(input, init);
      if (response.status === 401) unauthorized = true;
      return response;
    },
    requestInit: { headers: { Authorization: `Bearer ${token}`, 'x-correlation-id': id }, redirect: 'error', signal: AbortSignal.timeout(30_000) }
  }));
  stage = 'tool_discovery';
  const tools = await client.listTools();
  const names = tools.tools.map(tool => tool.name).sort();
  const expected = ['create_support_ticket', 'get_ticket_status', 'search_knowledge_base'];
  if (names.length !== expected.length || names.some((name, index) => name !== expected[index])) throw new Error('Tool discovery failed.');
  stage = 'knowledge_search';
  const result = await client.callTool({ name: 'search_knowledge_base', arguments: { query: 'audio', limit: 1 } });
  if (result.isError || (result.structuredContent as { articles?: { id: string }[] })?.articles?.[0]?.id !== 'kb-audio') throw new Error('Search probe failed.');
  console.log(JSON.stringify({ probe: 'local-assistant', correlationId: id, outcome: 'success' }));
} catch {
  console.error(JSON.stringify({ probe: 'local-assistant', correlationId: id, outcome: 'FAILED', stage, reason: unauthorized ? 'UNAUTHORIZED' : 'CHECK_FAILED' }));
  process.exitCode = 1;
} finally { await client.close(); clearTimeout(deadline); }
