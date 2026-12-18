import { createHash } from 'node:crypto';
import type { KvNamespace } from '@telnyx/edge-runtime';
import { z } from 'zod';

export const searchResultSchema = z.object({ articles: z.array(z.object({
  id: z.string(), title: z.string(), body: z.string(), tags: z.array(z.string()), score: z.number().int().positive()
}).strict()).max(5) }).strict();
export type SearchResult = z.infer<typeof searchResultSchema>;
export interface KnowledgeCache {
  get(query: string, limit: number): Promise<SearchResult | null>;
  put(query: string, limit: number, result: SearchResult): Promise<void>;
}
export class KvKnowledgeCache implements KnowledgeCache {
  constructor(private readonly namespace: Pick<KvNamespace, 'get' | 'put'>, private readonly ttlSeconds = 300) {
    z.number().int().min(1).max(86400).parse(ttlSeconds);
  }
  private key(query: string, limit: number) {
    const words = [...new Set(query.toLowerCase().match(/[a-z0-9]+/g) ?? [])].sort();
    return `knowledge/v2/${createHash('sha256').update(JSON.stringify([words, limit])).digest('hex')}`;
  }
  async get(query: string, limit: number): Promise<SearchResult | null> {
    const raw = await this.namespace.get(this.key(query, limit));
    return raw === null ? null : searchResultSchema.parse(JSON.parse(raw));
  }
  async put(query: string, limit: number, result: SearchResult): Promise<void> {
    await this.namespace.put(this.key(query, limit), JSON.stringify(searchResultSchema.parse(result)), { expirationTtl: this.ttlSeconds });
  }
}
