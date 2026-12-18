import { z } from 'zod';
import { customerContextSchema, type TrustedCustomerContext } from './auth.js';
import type { KnowledgeCache, SearchResult } from './knowledge-cache.js';
import { observe } from './observability.js';

const identifier = z.string().trim().min(1).max(100).regex(/^[a-zA-Z0-9_-]+$/);
export const searchInput = z.object({ query: z.string().trim().min(2).max(300), limit: z.number().int().min(1).max(5).default(3) }).strict();
export const createInput = z.object({
  idempotencyKey: identifier,
  subject: z.string().trim().min(3).max(160),
  description: z.string().trim().min(10).max(4000),
  priority: z.enum(['low', 'normal', 'high']).default('normal')
}).strict();
export const statusInput = z.object({ ticketId: z.string().uuid() }).strict();
export const storedCreateInput = createInput.extend({ customerId: identifier });
export const ticketSchema = storedCreateInput.extend({ id: z.string().uuid(), status: z.enum(['open', 'resolved']), createdAt: z.string().datetime() });
export type CreateTicket = z.infer<typeof storedCreateInput>;
export type Ticket = z.infer<typeof ticketSchema>;
export type TicketResult = { ticket: Ticket; duplicate: boolean };
export interface TicketRepository {
  create(input: CreateTicket): Promise<TicketResult>;
  find(customerId: string, ticketId: string): Promise<Ticket | undefined>;
}
export class SupportError extends Error {
  constructor(public readonly code: 'NOT_FOUND' | 'IDEMPOTENCY_CONFLICT', message: string) { super(message); }
}

export const knowledgeBase = [
  { id: 'kb-password', title: 'Reset your password', body: 'Use Forgot password on the sign-in page. Follow the reset email link, which expires after 30 minutes. Never share your password or reset link.', tags: ['login', 'password', 'signin', 'reset'] },
  { id: 'kb-billing', title: 'Unexpected invoice charge', body: 'Check the billing history and invoice period in your account. Collect the invoice reference before contacting support. Do not provide full payment card details.', tags: ['billing', 'invoice', 'charge', 'charged', 'bill'] },
  { id: 'kb-audio', title: 'Troubleshoot missing call audio', body: 'Check microphone permission and your selected audio device. Try another network and disable VPN temporarily if permitted by your organization.', tags: ['voice', 'audio', 'microphone', 'call', 'sound', 'hear'] },
  { id: 'kb-outage', title: 'Service connection problems', body: 'Check the service status page and retry after a short delay. If the problem continues, provide the error code and time to support.', tags: ['connection', 'network', 'outage', 'error', 'connect', 'offline'] }
];

export class SupportService {
  constructor(private readonly tickets: TicketRepository, private readonly cache?: KnowledgeCache) {}
  async search(raw: unknown): Promise<SearchResult> {
    const { query, limit } = searchInput.parse(raw);
    const cache = this.cache;
    if (cache) {
      try {
        const cached = await observe('cache', 'read', () => cache.get(query, limit), value => value ? 'hit' : 'miss');
        if (cached) return cached;
      } catch { /* observe records the failure. Continue with bundled articles. */ }
    }
    // Require a topic match before ranking. Generic words in article bodies are too noisy.
    const words = new Set(query.toLowerCase().match(/[a-z0-9]+/g) ?? []);
    const result = { articles: knowledgeBase.map(article => {
      const title = new Set(article.title.toLowerCase().match(/[a-z0-9]+/g));
      const matches = article.tags.filter(tag => words.has(tag));
      return { ...article, score: matches.reduce((sum, tag) => sum + (title.has(tag) ? 2 : 1), 0) };
    }).filter(article => article.score > 0).sort((a, b) => b.score - a.score || a.id.localeCompare(b.id)).slice(0, limit) };
    if (cache) {
      try { await observe('cache', 'write', () => cache.put(query, limit, result)); }
      catch { /* A cache write failure should not discard a valid answer. */ }
    }
    return result;
  }
  async create(raw: unknown, context: TrustedCustomerContext) {
    return observe('service', 'create', async () => {
      const { customerId } = customerContextSchema.parse(context);
      const result = await this.tickets.create({ ...createInput.parse(raw), customerId });
      return { ticket: this.publicTicket(result.ticket), duplicate: result.duplicate };
    }, result => result.duplicate ? 'duplicate' : 'success');
  }
  async status(raw: unknown, context: TrustedCustomerContext) {
    const { customerId } = customerContextSchema.parse(context);
    const { ticketId } = statusInput.parse(raw);
    const ticket = await this.tickets.find(customerId, ticketId);
    if (!ticket) throw new SupportError('NOT_FOUND', 'Ticket not found for this customer.');
    return { ticket: this.publicTicket(ticket) };
  }
  private publicTicket(ticket: Ticket) {
    const { id, subject, status, priority, createdAt } = ticket;
    return { id, subject, status, priority, createdAt };
  }
}
