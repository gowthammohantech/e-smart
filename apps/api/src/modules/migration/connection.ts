import { createHash, createHmac } from 'node:crypto';
import { safeEqual } from '../../lib/crypto';
import { unauthorized } from '../../http/errors';
import type { Scope } from './connectors/types';

/** How long a connection stays usable: long enough to look the data over, short enough not to linger. */
export const CONNECTION_TTL_MS = 30 * 60_000;

type Payload = { src: string; ref: string; email: string; co: string; u: string; exp: number };

const keyOf = (secret: string) => createHash('sha256').update(`migration-connection:${secret}`).digest();
const b64 = (s: string | Buffer) => Buffer.from(s).toString('base64url');

/**
 * A signed, self-contained pass for one account of another platform, tied to the person and the business that
 * asked. Nothing is stored for it: an altered, expired or borrowed pass simply fails to open.
 * `ref` is whatever the connector needs to find the data again (for Elixir Books, the tenant's database name).
 */
export function sealConnection(secret: string, args: { source: string; ref: string; email: string; scope: Scope; now: Date }): string {
  const payload: Payload = { src: args.source, ref: args.ref, email: args.email, co: args.scope.companyId, u: args.scope.userId, exp: args.now.getTime() + CONNECTION_TTL_MS };
  const body = b64(JSON.stringify(payload));
  return `${body}.${b64(createHmac('sha256', keyOf(secret)).update(body).digest())}`;
}

const expired = () => unauthorized('CONNECTION_EXPIRED', 'The connection has expired. Go back and connect again.');

export function openConnection(secret: string, token: string, args: { source: string; scope: Scope; now: Date }): { ref: string; email: string } {
  const [body, sig, extra] = token.split('.');
  if (!body || !sig || extra !== undefined) throw expired();
  const expected = b64(createHmac('sha256', keyOf(secret)).update(body).digest());
  if (!safeEqual(sig, expected)) throw expired();
  let p: Payload;
  try {
    p = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as Payload;
  } catch {
    throw expired();
  }
  if (p.src !== args.source || p.co !== args.scope.companyId || p.u !== args.scope.userId || !(p.exp > args.now.getTime())) throw expired();
  return { ref: p.ref, email: p.email };
}
