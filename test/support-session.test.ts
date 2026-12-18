import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ActorContext, ActorStorage, StorageTransaction } from '@telnyx/edge-runtime';
import { SupportSession } from '../src/support-session.js';
import { supportActorName } from '../src/actor-tickets.js';
import type { CreateTicket } from '../src/support.js';

const input: CreateTicket = { customerId: 'alice', idempotencyKey: 'transaction-test', subject: 'Audio problem', description: 'The caller cannot hear audio.', priority: 'normal' };

class SimulatedTransactions {
  committed = new Map<string, unknown>();
  transactions = 0;
  outsideReads = 0;
  failSecondWrite = false;
  readonly failure = new Error('simulated index write failure');
  actor(customerId = 'alice') {
    const storage: Pick<ActorStorage, 'get' | 'put' | 'transaction'> = {
      get: async <T>(key: string): Promise<T | undefined> => {
        this.outsideReads++;
        return structuredClone(this.committed.get(key)) as T | undefined;
      },
      async put() { throw new Error('Ticket writes must use the transaction handle.'); },
      transaction: async <T>(callback: (txn: StorageTransaction) => Promise<T>): Promise<T> => {
        this.transactions++;
        const pending = structuredClone(this.committed);
        let writes = 0;
        const txn = {
          async get<V>(key: string): Promise<V | undefined> { return structuredClone(pending.get(key)) as V | undefined; },
          put: async (key: string, value: unknown) => {
            if (++writes === 2 && this.failSecondWrite) throw this.failure;
            pending.set(key, structuredClone(value));
          }
        } as StorageTransaction;
        const result = await callback(txn);
        this.committed = pending;
        return result;
      }
    };
    const context = { id: supportActorName(customerId), storage } as ActorContext;
    return new SupportSession(context, {} as ConstructorParameters<typeof SupportSession>[1]);
  }
}

test('simulated production Actor: all creation reads/writes use one transaction; committed records survive reconstruction', async () => {
  const storage = new SimulatedTransactions();
  const created = await storage.actor().createTicket(input);
  assert.equal(created.ok, true);
  assert.equal(storage.transactions, 1);
  assert.equal(storage.outsideReads, 0);
  assert.equal(storage.committed.size, 2);
  if (!created.ok) assert.fail('Expected creation.');
  assert.deepEqual(await storage.actor().findTicket('alice', created.result.ticket.id), created.result.ticket);
  const retried = await storage.actor().createTicket(input);
  assert.ok(retried.ok && retried.result.duplicate);
  assert.equal(storage.committed.size, 2);
});

test('simulated production Actor: failed transaction rejects unchanged error and leaves no partial ticket/index', async () => {
  const storage = new SimulatedTransactions();
  await storage.actor().createTicket({ ...input, idempotencyKey: 'existing' });
  const before = structuredClone(storage.committed);
  storage.failSecondWrite = true;
  await assert.rejects(storage.actor().createTicket(input), error => error === storage.failure);
  assert.deepEqual(storage.committed, before);
  assert.equal(storage.outsideReads, 0);
  storage.failSecondWrite = false;
  const retried = await storage.actor().createTicket(input);
  assert.ok(retried.ok && !retried.result.duplicate);
  assert.equal(storage.committed.size, 4);
});

test('simulated production Actor: customer ownership validation still rejects inside transaction', async () => {
  const storage = new SimulatedTransactions();
  await assert.rejects(storage.actor('bob').createTicket(input), /ownership mismatch/);
  assert.equal(storage.transactions, 1);
  assert.equal(storage.committed.size, 0);
  assert.equal(storage.outsideReads, 0);
});
