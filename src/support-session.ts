import { StatefulActor } from '@telnyx/edge-runtime';
import { TicketState, type ActorCreateResult } from './actor-tickets.js';
import type { CreateTicket, Ticket } from './support.js';
import { observe, withTrace, type TraceContext } from './observability.js';

export class SupportSession extends StatefulActor {
  async createTicket(input: CreateTicket, trace?: TraceContext): Promise<ActorCreateResult> {
    return withTrace(trace, () => observe('actor', 'transaction', () => this.ctx.storage.transaction(async txn => new TicketState(txn, this.ctx.id).create(input)),
      result => !result.ok ? 'IDEMPOTENCY_CONFLICT' : result.result.duplicate ? 'duplicate' : 'success'));
  }
  async findTicket(customerId: string, ticketId: string, trace?: TraceContext): Promise<Ticket | null> {
    return withTrace(trace, () => observe('actor', 'find', () => new TicketState(this.ctx.storage, this.ctx.id).find(customerId, ticketId)));
  }
}
