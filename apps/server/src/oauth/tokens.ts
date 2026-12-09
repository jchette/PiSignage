import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { SignJWT, jwtVerify } from 'jose';
import { config } from '../config.js';

/**
 * Token primitives for the MCP OAuth server (see routes/oauth.ts).
 *
 * Access tokens are short-lived JWTs signed with a key *derived* from
 * JWT_SECRET rather than JWT_SECRET itself, so an MCP access token is never
 * accepted by the dashboard API (and a dashboard login token is never accepted
 * at /mcp). Refresh tokens and auth codes are opaque random strings, stored
 * only as sha256 hashes.
 */

export const SCOPE_READ = 'pisignage.read';
export const SCOPE_CONTROL = 'pisignage.control';
export const SUPPORTED_SCOPES = [SCOPE_READ, SCOPE_CONTROL] as const;

/** The protected resource (RFC 8707/9728): the MCP endpoint itself. */
export const MCP_RESOURCE = `${config.publicBaseUrl}/mcp`;
export const ISSUER = config.publicBaseUrl;

export const ACCESS_TOKEN_TTL_SEC = 60 * 60; // 1 hour
export const REFRESH_TOKEN_TTL_MS = 60 * 24 * 60 * 60 * 1000; // 60 days, sliding
export const AUTH_CODE_TTL_MS = 10 * 60 * 1000; // 10 minutes

const accessKey = createHash('sha256').update(`${config.jwtSecret}:mcp-access-token`).digest();

export interface McpAuth {
  userId: string;
  orgId: string;
  email: string;
  clientId: string;
  grantId: string;
  scopes: string[];
}

export function randomToken(prefix: string): string {
  return `${prefix}_${randomBytes(32).toString('base64url')}`;
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

/** Constant-time comparison of two hex digests. */
export function hashesEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, 'hex');
  const bb = Buffer.from(b, 'hex');
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

/** PKCE S256: BASE64URL(SHA256(code_verifier)). */
export function pkceChallenge(verifier: string): string {
  return createHash('sha256').update(verifier).digest('base64url');
}

/** Requested scope string -> the supported subset. Read is always included;
 *  no/unknown scope means "everything" (the consent screen still lets the user
 *  withhold control). */
export function parseScopes(requested: string | undefined): string[] {
  const asked = (requested ?? '').split(/\s+/).filter(Boolean);
  const known = asked.filter((s) => (SUPPORTED_SCOPES as readonly string[]).includes(s));
  if (known.length === 0) return [...SUPPORTED_SCOPES];
  return Array.from(new Set([SCOPE_READ, ...known]));
}

export async function signAccessToken(auth: McpAuth): Promise<string> {
  return new SignJWT({
    org: auth.orgId,
    email: auth.email,
    cid: auth.clientId,
    gid: auth.grantId,
    scope: auth.scopes.join(' '),
  })
    .setProtectedHeader({ alg: 'HS256', typ: 'at+jwt' })
    .setSubject(auth.userId)
    .setIssuer(ISSUER)
    .setAudience(MCP_RESOURCE)
    .setIssuedAt()
    .setExpirationTime(`${ACCESS_TOKEN_TTL_SEC}s`)
    .sign(accessKey);
}

export async function verifyAccessToken(token: string): Promise<McpAuth | null> {
  try {
    const { payload } = await jwtVerify(token, accessKey, {
      issuer: ISSUER,
      audience: MCP_RESOURCE,
      typ: 'at+jwt',
    });
    if (
      typeof payload.sub !== 'string' ||
      typeof payload.org !== 'string' ||
      typeof payload.cid !== 'string' ||
      typeof payload.gid !== 'string'
    ) {
      return null;
    }
    return {
      userId: payload.sub,
      orgId: payload.org,
      email: typeof payload.email === 'string' ? payload.email : '',
      clientId: payload.cid,
      grantId: payload.gid,
      scopes: typeof payload.scope === 'string' ? payload.scope.split(' ').filter(Boolean) : [],
    };
  } catch {
    return null;
  }
}
