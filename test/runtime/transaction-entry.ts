import type { ActorStorage, StorageTransaction } from '@telnyx/edge-runtime';
import { SupportSession as BaselineSupportSession } from './entry.js';
import { SupportSession as ProductionSupportSession } from '../../src/support-session.js';
import type { ActorCreateResult } from '../../src/actor-tickets.js';
import type { CreateTicket } from '../../src/support.js';
import type { TraceContext } from '../../src/observability.js';
export { default } from './entry.js';

export class SupportSession extends BaselineSupportSession {
  async createTicket(input: CreateTicket, trace?: TraceContext): Promise<ActorCreateResult> {
    if (process.env.ACTOR_RUNTIME_TEST_ONLY !== '1') throw new Error('Test runtime is disabled.');
    const failIndexWrite = await this.ctx.storage.get<boolean>('test/fail-index-write');
    if (!failIndexWrite) return ProductionSupportSession.prototype.createTicket.call(this, input, trace);
    const realStorage = this.ctx.storage;
    const storage = new Proxy(realStorage, {
      get(target, property) {
        if (property === 'transaction') return <T>(callback: (txn: StorageTransaction) => Promise<T>) => target.transaction(async txn => {
          const intercepted = new Proxy(txn, {
            get(handle, key) {
              if (key === 'put') return async <V>(name: string, value: V): Promise<void> => {
                if (name.startsWith('idempotency/')) {
                  process.stderr.write('{"event":"test.storage_failure_injected","ticketWriteCompleted":true}\n');
                  await handle.put(name, () => undefined);
                } else await handle.put(name, value);
              };
              const value = Reflect.get(handle, key, handle);
              return typeof value === 'function' ? value.bind(handle) : value;
            }
          });
          return callback(intercepted);
        });
        const value = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      }
    }) satisfies ActorStorage;
    const context = new Proxy(this.ctx, { get: (target, key) => key === 'storage' ? storage : Reflect.get(target, key, target) });
    const actor = new Proxy(this, { get: (target, key) => key === 'ctx' ? context : Reflect.get(target, key, target) });
    try {
      return await ProductionSupportSession.prototype.createTicket.call(actor, input, trace);
    } catch (error) {
      process.stderr.write(`${JSON.stringify({ event: 'test.storage_write_rejected', codecFailure: error instanceof Error && error.name === 'CodecError' })}\n`);
      throw error;
    }
  }
}
