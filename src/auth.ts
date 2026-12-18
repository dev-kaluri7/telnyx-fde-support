import { createHash, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';

export const customerContextSchema = z.object({ customerId: z.string().min(1).max(100).regex(/^[a-zA-Z0-9_-]+$/) }).strict();
export type TrustedCustomerContext = Readonly<z.infer<typeof customerContextSchema>>;
export type CustomerContextResolver = (request: Request) => Promise<TrustedCustomerContext | null>;

export function serviceTokenResolver(token: string | undefined, context: TrustedCustomerContext): CustomerContextResolver {
  if (!token || !/^[A-Za-z0-9._~+/-]{32,}={0,}$/.test(token))
    throw new Error('MCP_SERVICE_TOKEN must be a bearer token of at least 32 characters.');
  const trusted = Object.freeze(customerContextSchema.parse(context));
  const expected = createHash('sha256').update(token).digest();
  return async request => {
    const match = /^Bearer ([A-Za-z0-9._~+/-]+={0,})$/i.exec(request.headers.get('authorization') ?? '');
    if (!match?.[1]) return null;
    const candidate = createHash('sha256').update(match[1]).digest();
    return timingSafeEqual(expected, candidate) ? trusted : null;
  };
}
