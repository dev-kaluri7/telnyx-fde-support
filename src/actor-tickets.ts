import { createHash, randomUUID } from 'node:crypto';
import type { ActorNamespace, ActorStorage, ActorStub, IdFromNameOptions } from '@telnyx/edge-runtime';
import { storedCreateInput, ticketSchema, SupportError, type CreateTicket, type Ticket, type TicketRepository, type TicketResult } from './support.js';
import { customerContextSchema } from './auth.js';
import { currentTrace, observe, type TraceContext } from './observability.js';

export function supportActorName(customerId: string): string {
  customerContextSchema.parse({ customerId });
  return `support-v1-${createHash('sha256').update(`support-customer-v1\0${customerId}`).digest('hex')}`;
}
export type ActorCreateResult = { ok: true; result: TicketResult } | { ok: false; code: 'IDEMPOTENCY_CONFLICT' };
export type SupportSessionMethods = {
  createTicket(input: CreateTicket, trace?: TraceContext): Promise<ActorCreateResult>;
  findTicket(customerId: string, ticketId: string, trace?: TraceContext): Promise<Ticket | null>;
};
export interface SupportSessionNamespace extends ActorNamespace {
  idFromName(name: string, options?: IdFromNameOptions): ActorStub & SupportSessionMethods;
}

export class TicketState {
  constructor(private readonly storage: Pick<ActorStorage, 'get' | 'put'>, private readonly actorId: string) {}
  async create(raw: CreateTicket): Promise<ActorCreateResult> {
    const input = storedCreateInput.parse(raw);
    if (supportActorName(input.customerId) !== this.actorId) throw new Error('Actor ownership mismatch.');
    const key = `idempotency/${input.idempotencyKey}`;
    const existingId = await this.storage.get<string>(key);
    if (existingId) {
      const existing = ticketSchema.parse(await this.storage.get(`tickets/${existingId}`));
      if (existing.customerId !== input.customerId) throw new Error('Actor ownership mismatch.');
      if (existing.subject !== input.subject || existing.description !== input.description || existing.priority !== input.priority)
        return { ok: false, code: 'IDEMPOTENCY_CONFLICT' };
      return { ok: true, result: { ticket: existing, duplicate: true } };
    }
    const ticket: Ticket = { ...input, id: randomUUID(), status: 'open', createdAt: new Date().toISOString() };
    await this.storage.put(`tickets/${ticket.id}`, ticket);
    await this.storage.put(key, ticket.id);
    return { ok: true, result: { ticket, duplicate: false } };
  }
  async find(customerId: string, ticketId: string): Promise<Ticket | null> {
    ticketSchema.shape.id.parse(ticketId);
    if (supportActorName(customerId) !== this.actorId) return null;
    const stored = await this.storage.get(`tickets/${ticketId}`);
    if (stored === undefined) return null;
    const ticket = ticketSchema.parse(stored);
    return ticket.customerId === customerId ? ticket : null;
  }
}

export class ActorTicketRepository implements TicketRepository {
  constructor(private readonly namespace: SupportSessionNamespace) {}
  async create(input: CreateTicket): Promise<TicketResult> {
    return observe('actor_repository', 'create', async () => {
      const parsed = storedCreateInput.parse(input);
      const result = await this.namespace.idFromName(supportActorName(parsed.customerId)).createTicket(parsed, currentTrace());
      if (!result.ok) throw new SupportError('IDEMPOTENCY_CONFLICT', 'This idempotency key was already used with different ticket details.');
      return result.result;
    }, result => result.duplicate ? 'duplicate' : 'success');
  }
  async find(customerId: string, ticketId: string): Promise<Ticket | undefined> {
    return observe('actor_repository', 'find', async () => (await this.namespace.idFromName(supportActorName(customerId)).findTicket(customerId, ticketId, currentTrace())) ?? undefined);
  }
}
