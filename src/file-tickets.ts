import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { z } from 'zod';
import { SupportError, ticketSchema, type CreateTicket, type Ticket, type TicketRepository, type TicketResult } from './support.js';
import { observe } from './observability.js';

export class FileTicketRepository implements TicketRepository {
  private queue: Promise<unknown> = Promise.resolve();
  constructor(private readonly path: string) {}
  private async read(): Promise<Ticket[]> {
    try { return z.array(ticketSchema).parse(JSON.parse(await readFile(this.path, 'utf8'))); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
  }
  create(input: CreateTicket): Promise<TicketResult> {
    return observe('file_repository', 'create', () => this.createQueued(input), result => result.duplicate ? 'duplicate' : 'success');
  }
  private createQueued(input: CreateTicket): Promise<TicketResult> {
    const operation = this.queue.then(async () => {
      const tickets = await this.read();
      const existing = tickets.find(ticket => ticket.customerId === input.customerId && ticket.idempotencyKey === input.idempotencyKey);
      if (existing) {
        if (existing.subject !== input.subject || existing.description !== input.description || existing.priority !== input.priority)
          throw new SupportError('IDEMPOTENCY_CONFLICT', 'This idempotency key was already used with different ticket details.');
        return { ticket: existing, duplicate: true };
      }
      const ticket: Ticket = { ...input, id: randomUUID(), status: 'open', createdAt: new Date().toISOString() };
      await mkdir(dirname(this.path), { recursive: true });
      const temporary = `${this.path}.tmp`;
      await writeFile(temporary, JSON.stringify([...tickets, ticket]), { mode: 0o600 });
      await rename(temporary, this.path);
      return { ticket, duplicate: false };
    });
    this.queue = operation.catch(() => undefined);
    return operation;
  }
  async find(customerId: string, ticketId: string): Promise<Ticket | undefined> {
    return observe('file_repository', 'find', async () => {
      await this.queue;
      return (await this.read()).find(ticket => ticket.id === ticketId && ticket.customerId === customerId);
    });
  }
}
