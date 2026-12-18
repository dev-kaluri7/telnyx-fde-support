import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';

export type Component = 'cache' | 'webhook' | 'mcp' | 'service' | 'actor' | 'actor_repository' | 'file_repository' | 'http';
export type Operation = 'request' | 'authenticate' | 'search_knowledge_base' | 'create_support_ticket' | 'get_ticket_status' | 'create' | 'find' | 'transaction' | 'read' | 'write' | 'startup';
export type Outcome = 'hit' | 'miss' | 'success' | 'duplicate' | 'UNAUTHORIZED' | 'VALIDATION_ERROR' | 'NOT_FOUND' | 'IDEMPOTENCY_CONFLICT' | 'REPLAY' | 'CONFIGURATION_ERROR' | 'INTERNAL_ERROR';
export type ErrorCategory = 'authentication' | 'validation' | 'domain' | 'replay' | 'configuration' | 'storage' | 'internal';
export type TraceContext = { correlationId: string };
export type LogRecord = TraceContext & { timestamp: string; component: Component; operation: Operation; outcome: Outcome; durationMs: number; errorCategory?: ErrorCategory; event: 'operation.completed'; requestId: string; tool: Operation };
export type Logger = (record: LogRecord) => void;
const outcomes = new Set<Outcome>(['success', 'miss', 'hit', 'duplicate', 'UNAUTHORIZED', 'VALIDATION_ERROR', 'NOT_FOUND', 'IDEMPOTENCY_CONFLICT', 'REPLAY', 'CONFIGURATION_ERROR', 'INTERNAL_ERROR']);
const components = new Set<Component>(['webhook', 'cache', 'mcp', 'service', 'actor', 'actor_repository', 'file_repository', 'http']);
const operations = new Set<Operation>(['request', 'write', 'read', 'authenticate', 'search_knowledge_base', 'create_support_ticket', 'get_ticket_status', 'create', 'find', 'transaction', 'startup']);
const categories = new Set<ErrorCategory>(['authentication', 'validation', 'domain', 'replay', 'configuration', 'storage', 'internal']);
const traces = new AsyncLocalStorage<TraceContext & { telemetry: Telemetry }>();
export const jsonLogger: Logger = record => { process.stderr.write(`${JSON.stringify(record)}\n`); };
export function correlationId(value?: string | null): string {
  if (value && /^trace-[a-f0-9]{64}$/.test(value)) return value;
  const seed = value && /^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(value) ? value : randomUUID();
  return `trace-${createHash('sha256').update(`support-trace-v1\0${seed}`).digest('hex')}`;
}
export function currentTrace(): TraceContext { return { correlationId: traces.getStore()?.correlationId ?? correlationId() }; }
export function errorOutcome(error: unknown): Outcome {
  const code = (error as { code?: unknown } | null)?.code;
  if (code === 'NOT_FOUND' || code === 'IDEMPOTENCY_CONFLICT') return code;
  return error instanceof Error && error.name === 'ZodError' ? 'VALIDATION_ERROR' : 'INTERNAL_ERROR';
}
function category(outcome: Outcome, component: Component): ErrorCategory | undefined {
  if (outcome === 'UNAUTHORIZED') return 'authentication';
  if (outcome === 'VALIDATION_ERROR') return 'validation';
  if (outcome === 'NOT_FOUND' || outcome === 'IDEMPOTENCY_CONFLICT') return 'domain';
  if (outcome === 'REPLAY') return 'replay';
  if (outcome === 'CONFIGURATION_ERROR') return 'configuration';
  if (outcome === 'INTERNAL_ERROR') return ['actor', 'actor_repository', 'file_repository', 'cache'].includes(component) ? 'storage' : 'internal';
}
export function responseOutcome(response: Response): Outcome {
  if (response.status < 400) return 'success';
  if (response.status === 401) return 'UNAUTHORIZED';
  if (response.status === 409) return 'REPLAY';
  if (response.status === 503) return 'CONFIGURATION_ERROR';
  return response.status < 500 ? 'VALIDATION_ERROR' : 'INTERNAL_ERROR';
}
export class Telemetry {
  private readonly startedAt = new Date().toISOString();
  private readonly series = new Map<string, { component: Component; operation: Operation; outcome: Outcome; errorCategory?: ErrorCategory; count: number; durationMsSum: number; durationMsMax: number; lastTimestamp: string }>();
  constructor(private readonly sink: Logger = jsonLogger) {}
  record(component: Component, operation: Operation, outcome: Outcome, durationMs: number): void {
    component = components.has(component) ? component : 'http';
    operation = operations.has(operation) ? operation : 'request';
    outcome = outcomes.has(outcome) ? outcome : 'INTERNAL_ERROR';
    const timestamp = new Date().toISOString();
    const errorCategory = category(outcome, component);
    const duration = Number.isFinite(durationMs) ? Math.max(0, durationMs) : 0;
    const id = correlationId(traces.getStore()?.correlationId);
    const record: LogRecord = { timestamp, correlationId: id, component, operation, outcome, durationMs: duration,
      event: 'operation.completed', requestId: id, tool: operation, ...(errorCategory && categories.has(errorCategory) ? { errorCategory } : {}) };
    const key = `${component}/${operation}/${outcome}`;
    const metric = this.series.get(key) ?? { component, operation, outcome, ...(errorCategory ? { errorCategory } : {}), count: 0, durationMsSum: 0, durationMsMax: 0, lastTimestamp: timestamp };
    metric.count++;
    metric.durationMsSum += duration;
    metric.durationMsMax = Math.max(metric.durationMsMax, duration);
    metric.lastTimestamp = timestamp;
    this.series.set(key, metric);
    try { this.sink(record); } catch {}
  }
  snapshot() { return { startedAt: this.startedAt, scope: 'process-local', series: [...this.series.values()].map(value => ({ ...value })) }; }
}
export const telemetry = new Telemetry();
export function withTrace<T>(trace: TraceContext | undefined, action: () => T, meter = traces.getStore()?.telemetry ?? telemetry): T {
  return traces.run({ correlationId: correlationId(trace?.correlationId ?? traces.getStore()?.correlationId), telemetry: meter }, action);
}
export async function observe<T>(component: Component, operation: Operation, action: () => Promise<T>, resultOutcome: (result: T) => Outcome | Promise<Outcome> = () => 'success'): Promise<T> {
  if (!traces.getStore()) return withTrace(undefined, () => observe(component, operation, action, resultOutcome));
  const meter = traces.getStore()!.telemetry;
  const start = performance.now();
  let outcome: Outcome = 'INTERNAL_ERROR';
  try { const result = await action(); outcome = await resultOutcome(result); return result; }
  catch (error) { outcome = errorOutcome(error); throw error; }
  finally { meter.record(component, operation, outcome, performance.now() - start); }
}
export function tracedRequest(request: Request, action: () => Promise<Response>, meter?: Telemetry): Promise<Response> {
  return withTrace({ correlationId: traces.getStore()?.correlationId ?? correlationId(request.headers.get('x-correlation-id')) }, async () => {
    const response = await action();
    response.headers.set('x-correlation-id', currentTrace().correlationId);
    return response;
  }, meter);
}
