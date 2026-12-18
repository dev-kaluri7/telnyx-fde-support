import { createServer } from 'node:http';
import { localhostHostValidation, localhostOriginValidation, toNodeHandler } from '@modelcontextprotocol/node';
import type { createSupportHandler } from './mcp.js';
import { dynamicVariablesPath, type createDynamicVariablesHandler } from './dynamic-variables.js';
import { correlationId, telemetry, withTrace, type Telemetry } from './observability.js';

export function createLocalServer(handler: ReturnType<typeof createSupportHandler>, webhook?: ReturnType<typeof createDynamicVariablesHandler>, meter: Telemetry = telemetry) {
  const nodeHandler = toNodeHandler(handler);
  const webhookHandler = webhook ? toNodeHandler(webhook) : undefined;
  const validateHost = localhostHostValidation();
  const validateOrigin = localhostOriginValidation();
  return createServer((req, res) => withTrace({ correlationId: correlationId(typeof req.headers['x-correlation-id'] === 'string' ? req.headers['x-correlation-id'] : undefined) }, () => {
    if (!validateHost(req, res) || !validateOrigin(req, res)) { meter.record('http', 'request', 'VALIDATION_ERROR', 0); return; }
    if (req.url === '/metrics' || req.url === '/health') {
      if (req.method !== 'GET') { res.writeHead(405, { Allow: 'GET' }).end(); return; }
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(req.url === '/metrics' ? meter.snapshot() : { status: 'ok' }));
      return;
    }
    const route = req.url === '/mcp' ? nodeHandler : req.url === dynamicVariablesPath ? webhookHandler : undefined;
    if (!route) { res.writeHead(404).end(); return; }
    void route(req, res).catch(() => {
      meter.record('http', 'request', 'INTERNAL_ERROR', 0);
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  }, meter));
}
