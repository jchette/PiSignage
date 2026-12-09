import { randomUUID } from 'node:crypto';
import { and, eq, lt } from 'drizzle-orm';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { verifyPassword } from '../auth.js';
import { config } from '../config.js';
import { db, schema } from '../db/index.js';
import { requireAuth } from '../middleware.js';
import { renderAuthorizePage, renderErrorPage } from '../oauth/page.js';
import {
  ACCESS_TOKEN_TTL_SEC,
  AUTH_CODE_TTL_MS,
  ISSUER,
  MCP_RESOURCE,
  REFRESH_TOKEN_TTL_MS,
  SCOPE_CONTROL,
  SCOPE_READ,
  SUPPORTED_SCOPES,
  hashesEqual,
  parseScopes,
  pkceChallenge,
  randomToken,
  sha256Hex,
  signAccessToken,
} from '../oauth/tokens.js';

/**
 * OAuth 2.1 authorization server for the MCP endpoint, following the MCP
 * authorization spec: protected-resource metadata (RFC 9728), server metadata
 * (RFC 8414), dynamic client registration (RFC 7591), authorization code + PKCE
 * (S256 only), rotating refresh tokens, and revocation (RFC 7009).
 *
 * Users sign in on a server-rendered page with their normal dashboard
 * email/password. Redirects only go back to known AI-app hosts (or localhost
 * for CLI clients) so a stranger can't register a client that ships your
 * authorization code to their own site.
 */

/** Hosts a connector may redirect back to (plus subdomains), on top of loopback. */
const BUILTIN_REDIRECT_HOSTS = ['claude.ai', 'claude.com', 'chatgpt.com', 'chat.openai.com'];
const AUTH_METHODS = ['none', 'client_secret_post', 'client_secret_basic'] as const;

const PRM_PATH = '/.well-known/oauth-protected-resource';
/** Where /mcp's 401 points clients (RFC 9728 path-suffixed form for /mcp). */
export const PROTECTED_RESOURCE_METADATA_URL = `${config.publicBaseUrl}${PRM_PATH}/mcp`;

function isLoopback(host: string): boolean {
  return host === 'localhost' || host === '127.0.0.1' || host === '[::1]';
}

export function isAllowedRedirectUri(uri: string): boolean {
  let u: URL;
  try {
    u = new URL(uri);
  } catch {
    return false;
  }
  if (u.hash) return false;
  const host = u.hostname.toLowerCase();
  if (isLoopback(host)) return u.protocol === 'http:' || u.protocol === 'https:';
  if (u.protocol !== 'https:') return false;
  return [...BUILTIN_REDIRECT_HOSTS, ...config.mcpExtraRedirectHosts].some(
    (h) => host === h || host.endsWith(`.${h}`),
  );
}

type Params = Record<string, string | undefined>;

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

function oauthError(reply: FastifyReply, status: number, error: string, description?: string) {
  return reply
    .code(status)
    .header('Cache-Control', 'no-store')
    .send({ error, ...(description ? { error_description: description } : {}) });
}

function sendHtml(reply: FastifyReply, status: number, html: string) {
  return (
    reply
      .code(status)
      .header('Content-Type', 'text/html; charset=utf-8')
      .header('Cache-Control', 'no-store')
      // The sign-in page must never be framed (clickjacking).
      .header('X-Frame-Options', 'DENY')
      .header(
        'Content-Security-Policy',
        "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' https: http://localhost:* http://127.0.0.1:*; frame-ancestors 'none'",
      )
      .send(html)
  );
}

/** The validated authorization request (GET query or POSTed hidden fields). */
interface AuthorizeRequest {
  client: typeof schema.oauthClients.$inferSelect;
  redirectUri: string;
  state?: string;
  codeChallenge: string;
  scopes: string[];
}

/**
 * Validate an authorization request. Errors that make the redirect target
 * untrustworthy (bad client / redirect_uri) are shown on our own page; the
 * rest are reported back to the client's redirect_uri, per RFC 6749 §4.1.2.1.
 */
async function validateAuthorizeRequest(
  p: Params,
): Promise<
  | { ok: true; req: AuthorizeRequest }
  | { ok: false; page: string }
  | { ok: false; redirect: string }
> {
  const clientId = p.client_id;
  if (!clientId) return { ok: false, page: 'Missing client_id.' };
  const client = await db.query.oauthClients.findFirst({
    where: eq(schema.oauthClients.id, clientId),
  });
  if (!client) return { ok: false, page: 'Unknown client. Remove and re-add the connector.' };

  const redirectUri =
    p.redirect_uri ?? (client.redirectUris.length === 1 ? client.redirectUris[0] : undefined);
  if (!redirectUri || !client.redirectUris.includes(redirectUri)) {
    return { ok: false, page: 'The redirect URI does not match this client’s registration.' };
  }

  const back = (error: string, description: string) => {
    const u = new URL(redirectUri);
    u.searchParams.set('error', error);
    u.searchParams.set('error_description', description);
    if (p.state) u.searchParams.set('state', p.state);
    u.searchParams.set('iss', ISSUER);
    return { ok: false as const, redirect: u.toString() };
  };

  if (p.response_type !== 'code') {
    return back('unsupported_response_type', 'Only response_type=code is supported.');
  }
  if (!p.code_challenge || p.code_challenge_method !== 'S256') {
    return back('invalid_request', 'PKCE with code_challenge_method=S256 is required.');
  }
  if (p.resource && p.resource.replace(/\/+$/, '') !== MCP_RESOURCE) {
    return back('invalid_target', `Unknown resource; expected ${MCP_RESOURCE}.`);
  }
  return {
    ok: true,
    req: {
      client,
      redirectUri,
      state: p.state,
      codeChallenge: p.code_challenge,
      scopes: parseScopes(p.scope),
    },
  };
}

/** Echo the authorize parameters through the sign-in form. */
function hiddenFields(p: Params): Record<string, string> {
  const keys = [
    'response_type',
    'client_id',
    'redirect_uri',
    'state',
    'code_challenge',
    'code_challenge_method',
    'scope',
    'resource',
  ];
  const out: Record<string, string> = {};
  for (const k of keys) if (p[k]) out[k] = p[k]!;
  return out;
}

/** Client authentication at the token/revocation endpoints. */
async function authenticateClient(
  req: FastifyRequest,
  body: Params,
): Promise<typeof schema.oauthClients.$inferSelect | null> {
  let clientId = body.client_id;
  let secret = body.client_secret;
  const header = req.headers.authorization;
  if (header?.startsWith('Basic ')) {
    const decoded = Buffer.from(header.slice(6), 'base64').toString('utf8');
    const sep = decoded.indexOf(':');
    if (sep > 0) {
      clientId = decodeURIComponent(decoded.slice(0, sep));
      secret = decodeURIComponent(decoded.slice(sep + 1));
    }
  }
  if (!clientId) return null;
  const client = await db.query.oauthClients.findFirst({
    where: eq(schema.oauthClients.id, clientId),
  });
  if (!client) return null;
  if (client.tokenEndpointAuthMethod === 'none') return client;
  if (!secret || !client.secretHash) return null;
  return hashesEqual(sha256Hex(secret), client.secretHash) ? client : null;
}

async function issueTokens(
  grant: {
    id: string;
    userId: string;
    orgId: string;
    clientId: string;
    scope: string;
  },
  refreshToken: string,
) {
  const user = await db.query.users.findFirst({ where: eq(schema.users.id, grant.userId) });
  const accessToken = await signAccessToken({
    userId: grant.userId,
    orgId: grant.orgId,
    email: user?.email ?? '',
    clientId: grant.clientId,
    grantId: grant.id,
    scopes: grant.scope.split(' '),
  });
  return {
    access_token: accessToken,
    token_type: 'Bearer',
    expires_in: ACCESS_TOKEN_TTL_SEC,
    refresh_token: refreshToken,
    scope: grant.scope,
  };
}

export async function oauthRoutes(fastify: FastifyInstance): Promise<void> {
  // Token/authorize/revoke requests are form-encoded. Scoped to this plugin.
  fastify.addContentTypeParser(
    'application/x-www-form-urlencoded',
    { parseAs: 'string' },
    (_req, body, done) => {
      done(null, Object.fromEntries(new URLSearchParams(body as string)));
    },
  );

  // --- Discovery -----------------------------------------------------------

  const protectedResource = {
    resource: MCP_RESOURCE,
    authorization_servers: [ISSUER],
    scopes_supported: SUPPORTED_SCOPES,
    bearer_methods_supported: ['header'],
    resource_name: 'PiSignage',
  };
  fastify.get(PRM_PATH, async () => protectedResource);
  fastify.get(`${PRM_PATH}/mcp`, async () => protectedResource);

  const serverMetadata = {
    issuer: ISSUER,
    authorization_endpoint: `${ISSUER}/oauth/authorize`,
    token_endpoint: `${ISSUER}/oauth/token`,
    registration_endpoint: `${ISSUER}/oauth/register`,
    revocation_endpoint: `${ISSUER}/oauth/revoke`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: AUTH_METHODS,
    revocation_endpoint_auth_methods_supported: AUTH_METHODS,
    scopes_supported: SUPPORTED_SCOPES,
    authorization_response_iss_parameter_supported: true,
  };
  fastify.get('/.well-known/oauth-authorization-server', async () => serverMetadata);

  // --- Dynamic client registration (RFC 7591) ------------------------------

  fastify.post(
    '/oauth/register',
    { config: { rateLimit: { max: 20, timeWindow: '1 hour' } } },
    async (req, reply) => {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const redirectUris = Array.isArray(body.redirect_uris)
        ? body.redirect_uris.filter((u): u is string => typeof u === 'string')
        : [];
      if (redirectUris.length === 0) {
        return oauthError(reply, 400, 'invalid_redirect_uri', 'redirect_uris is required.');
      }
      const bad = redirectUris.find((u) => !isAllowedRedirectUri(u));
      if (bad) {
        return oauthError(
          reply,
          400,
          'invalid_redirect_uri',
          `Redirect URI not allowed: ${bad}. Only Claude, ChatGPT and localhost callbacks are accepted (see MCP_OAUTH_REDIRECT_HOSTS).`,
        );
      }
      const requestedMethod = str(body.token_endpoint_auth_method) ?? 'none';
      if (!(AUTH_METHODS as readonly string[]).includes(requestedMethod)) {
        return oauthError(
          reply,
          400,
          'invalid_client_metadata',
          'Unsupported token_endpoint_auth_method.',
        );
      }
      const name = (str(body.client_name) ?? 'AI app').slice(0, 100);
      const clientId = `mcp_${randomUUID()}`;
      const secret = requestedMethod === 'none' ? undefined : randomToken('mcs');
      await db.insert(schema.oauthClients).values({
        id: clientId,
        name,
        redirectUris,
        tokenEndpointAuthMethod: requestedMethod,
        secretHash: secret ? sha256Hex(secret) : null,
      });
      req.log.info({ clientId, name, redirectUris }, '[mcp] oauth client registered');
      return reply
        .code(201)
        .header('Cache-Control', 'no-store')
        .send({
          client_id: clientId,
          client_id_issued_at: Math.floor(Date.now() / 1000),
          ...(secret ? { client_secret: secret, client_secret_expires_at: 0 } : {}),
          client_name: name,
          redirect_uris: redirectUris,
          token_endpoint_auth_method: requestedMethod,
          grant_types: ['authorization_code', 'refresh_token'],
          response_types: ['code'],
          scope: SUPPORTED_SCOPES.join(' '),
        });
    },
  );

  // --- Authorization endpoint ----------------------------------------------

  fastify.get('/oauth/authorize', async (req, reply) => {
    const p = req.query as Params;
    const v = await validateAuthorizeRequest(p);
    if (!v.ok) {
      return 'page' in v
        ? sendHtml(reply, 400, renderErrorPage(v.page))
        : reply.redirect(v.redirect);
    }
    return sendHtml(
      reply,
      200,
      renderAuthorizePage({
        clientName: v.req.client.name,
        redirectHost: new URL(v.req.redirectUri).host,
        hidden: hiddenFields({ ...p, redirect_uri: v.req.redirectUri }),
        offerControl: v.req.scopes.includes(SCOPE_CONTROL),
      }),
    );
  });

  fastify.post(
    '/oauth/authorize',
    // Brute-force throttle, same as the dashboard login.
    { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } },
    async (req, reply) => {
      const p = (req.body ?? {}) as Params;
      const v = await validateAuthorizeRequest(p);
      if (!v.ok) {
        return 'page' in v
          ? sendHtml(reply, 400, renderErrorPage(v.page))
          : reply.redirect(v.redirect, 303);
      }
      const { client, redirectUri, state, codeChallenge, scopes } = v.req;
      const back = new URL(redirectUri);
      if (state) back.searchParams.set('state', state);
      back.searchParams.set('iss', ISSUER);

      if (p.action !== 'approve') {
        back.searchParams.set('error', 'access_denied');
        back.searchParams.set('error_description', 'The user denied the request.');
        return reply.redirect(back.toString(), 303);
      }

      const email = (p.email ?? '').trim().toLowerCase();
      const user = email
        ? await db.query.users.findFirst({ where: eq(schema.users.email, email) })
        : undefined;
      if (!user || !(await verifyPassword(p.password ?? '', user.passwordHash))) {
        return sendHtml(
          reply,
          401,
          renderAuthorizePage({
            clientName: client.name,
            redirectHost: back.host,
            hidden: hiddenFields({ ...p, redirect_uri: redirectUri }),
            offerControl: scopes.includes(SCOPE_CONTROL),
            email,
            error: 'Incorrect email or password.',
          }),
        );
      }

      const granted = scopes.filter((s) => s !== SCOPE_CONTROL || p.allow_control === '1');
      if (!granted.includes(SCOPE_READ)) granted.unshift(SCOPE_READ);

      const code = randomToken('mcc');
      // Opportunistic cleanup of expired codes.
      await db.delete(schema.oauthCodes).where(lt(schema.oauthCodes.expiresAt, new Date()));
      await db.insert(schema.oauthCodes).values({
        codeHash: sha256Hex(code),
        clientId: client.id,
        userId: user.id,
        orgId: user.orgId,
        redirectUri,
        codeChallenge,
        scope: granted.join(' '),
        expiresAt: new Date(Date.now() + AUTH_CODE_TTL_MS),
      });
      req.log.info(
        { clientId: client.id, client: client.name, user: user.email, scope: granted.join(' ') },
        '[mcp] oauth authorization approved',
      );
      back.searchParams.set('code', code);
      return reply.redirect(back.toString(), 303);
    },
  );

  // --- Token endpoint ------------------------------------------------------

  fastify.post(
    '/oauth/token',
    { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } },
    async (req, reply) => {
      const body = (req.body ?? {}) as Params;
      const client = await authenticateClient(req, body);
      if (!client) return oauthError(reply, 401, 'invalid_client', 'Client authentication failed.');
      reply.header('Cache-Control', 'no-store').header('Pragma', 'no-cache');

      if (body.grant_type === 'authorization_code') {
        if (!body.code || !body.code_verifier) {
          return oauthError(reply, 400, 'invalid_request', 'code and code_verifier are required.');
        }
        const codeHash = sha256Hex(body.code);
        const row = await db.query.oauthCodes.findFirst({
          where: eq(schema.oauthCodes.codeHash, codeHash),
        });
        // Single use: burn it whatever happens next.
        if (row) await db.delete(schema.oauthCodes).where(eq(schema.oauthCodes.codeHash, codeHash));
        if (
          !row ||
          row.expiresAt.getTime() < Date.now() ||
          row.clientId !== client.id ||
          (body.redirect_uri !== undefined && body.redirect_uri !== row.redirectUri) ||
          pkceChallenge(body.code_verifier) !== row.codeChallenge
        ) {
          return oauthError(reply, 400, 'invalid_grant', 'Invalid, expired or already-used code.');
        }
        // One grant per (client, user): re-authorizing replaces the old one.
        await db
          .delete(schema.oauthGrants)
          .where(
            and(
              eq(schema.oauthGrants.clientId, client.id),
              eq(schema.oauthGrants.userId, row.userId),
            ),
          );
        const refreshToken = randomToken('mcr');
        const [grant] = await db
          .insert(schema.oauthGrants)
          .values({
            clientId: client.id,
            userId: row.userId,
            orgId: row.orgId,
            scope: row.scope,
            refreshTokenHash: sha256Hex(refreshToken),
            refreshExpiresAt: new Date(Date.now() + REFRESH_TOKEN_TTL_MS),
            lastUsedAt: new Date(),
          })
          .returning();
        return issueTokens(grant, refreshToken);
      }

      if (body.grant_type === 'refresh_token') {
        if (!body.refresh_token) {
          return oauthError(reply, 400, 'invalid_request', 'refresh_token is required.');
        }
        const grant = await db.query.oauthGrants.findFirst({
          where: eq(schema.oauthGrants.refreshTokenHash, sha256Hex(body.refresh_token)),
        });
        if (
          !grant ||
          grant.clientId !== client.id ||
          grant.refreshExpiresAt.getTime() < Date.now()
        ) {
          return oauthError(reply, 400, 'invalid_grant', 'Invalid or expired refresh token.');
        }
        // Rotate the refresh token and slide its expiry.
        const refreshToken = randomToken('mcr');
        await db
          .update(schema.oauthGrants)
          .set({
            refreshTokenHash: sha256Hex(refreshToken),
            refreshExpiresAt: new Date(Date.now() + REFRESH_TOKEN_TTL_MS),
            lastUsedAt: new Date(),
          })
          .where(eq(schema.oauthGrants.id, grant.id));
        return issueTokens(grant, refreshToken);
      }

      return oauthError(reply, 400, 'unsupported_grant_type');
    },
  );

  // --- Revocation (RFC 7009) -----------------------------------------------

  fastify.post('/oauth/revoke', async (req, reply) => {
    const body = (req.body ?? {}) as Params;
    const client = await authenticateClient(req, body);
    if (!client) return oauthError(reply, 401, 'invalid_client');
    if (body.token) {
      // Refresh tokens are revocable here; access tokens expire within the hour
      // (and die with their grant).
      await db
        .delete(schema.oauthGrants)
        .where(
          and(
            eq(schema.oauthGrants.refreshTokenHash, sha256Hex(body.token)),
            eq(schema.oauthGrants.clientId, client.id),
          ),
        );
    }
    return reply.code(200).send({});
  });

  // --- Dashboard: list / revoke connected AI apps --------------------------

  fastify.get('/api/oauth/grants', { preHandler: requireAuth }, async (req) => {
    const rows = await db
      .select({
        id: schema.oauthGrants.id,
        clientName: schema.oauthClients.name,
        userEmail: schema.users.email,
        scope: schema.oauthGrants.scope,
        createdAt: schema.oauthGrants.createdAt,
        lastUsedAt: schema.oauthGrants.lastUsedAt,
      })
      .from(schema.oauthGrants)
      .innerJoin(schema.oauthClients, eq(schema.oauthClients.id, schema.oauthGrants.clientId))
      .innerJoin(schema.users, eq(schema.users.id, schema.oauthGrants.userId))
      .where(eq(schema.oauthGrants.orgId, req.auth!.orgId));
    return {
      mcpUrl: MCP_RESOURCE,
      grants: rows.map((r) => ({
        id: r.id,
        clientName: r.clientName,
        userEmail: r.userEmail,
        canControl: r.scope.split(' ').includes(SCOPE_CONTROL),
        createdAt: r.createdAt.toISOString(),
        lastUsedAt: r.lastUsedAt?.toISOString() ?? null,
      })),
    };
  });

  fastify.delete('/api/oauth/grants/:id', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const deleted = await db
      .delete(schema.oauthGrants)
      .where(and(eq(schema.oauthGrants.id, id), eq(schema.oauthGrants.orgId, req.auth!.orgId)))
      .returning({ id: schema.oauthGrants.id });
    if (deleted.length === 0) return reply.code(404).send({ error: 'not_found' });
    req.log.info({ grantId: id, by: req.auth!.email }, '[mcp] connected app revoked');
    return { ok: true };
  });
}
