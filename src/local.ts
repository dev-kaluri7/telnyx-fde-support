import { resolve } from 'node:path';
import { serviceTokenResolver } from './auth.js';
import { FileTicketRepository } from './file-tickets.js';
import { createLocalServer } from './http.js';
import { createSupportHandler } from './mcp.js';
import { SupportService } from './support.js';
import { createDynamicVariablesHandler } from './dynamic-variables.js';
import { telemetry } from './observability.js';

const resolveContext = serviceTokenResolver(process.env.MCP_SERVICE_TOKEN, { customerId: 'local-demo' });
const handler = createSupportHandler(new SupportService(new FileTicketRepository(resolve('.data/tickets.json'))), resolveContext);
const webhook = createDynamicVariablesHandler({ publicKey: process.env.TELNYX_PUBLIC_KEY, testContexts: process.env.TELNYX_WEBHOOK_TEST_CONTEXTS });
const server = createLocalServer(handler, webhook);
server.on('error', () => {
  telemetry.record('http', 'startup', 'INTERNAL_ERROR', 0);
  process.exitCode = 1;
});
server.listen(3000, '127.0.0.1', () => {
  telemetry.record('http', 'startup', 'success', 0);
});
async function shutdown() {
  server.close();
  await handler.close();
  server.closeAllConnections();
}
process.once('SIGINT', () => { void shutdown(); });
process.once('SIGTERM', () => { void shutdown(); });
