import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { eq } from 'drizzle-orm';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { db, schema } from '../db/index.js';
import { buildMcpServer } from '../mcp/server.js';
import { type McpAuth, verifyAccessToken } from '../oauth/tokens.js';
import { PROTECTED_RESOURCE_METADATA_URL } from './oauth.js';

/** Only bump a grant's lastUsedAt this often (avoids a DB write per call). */
const LAST_USED_RESOLUTION_MS = 5 * 60_000;

/**
 * MCP endpoint (Streamable HTTP, stateless: a fresh server + transport per
 * POST, so it survives the daily restart and needs no session store).
 * Authenticated with an OAuth access token from routes/oauth.ts; a missing or
 * bad token gets a 401 pointing at the protected-resource metadata, which is
 * how Claude/ChatGPT discover where to sign in.
 */
async function authenticate(req: FastifyRequest, reply: FastifyReply): Promise<McpAuth | null> {
  const header = req.headers.authorization;
  const token = header?.startsWith('Bearer ') ? header.slice(7) : undefined;
  const auth = token ? await verifyAccessToken(token) : null;
  // The grant must still exist: deleting it in the dashboard revokes at once.
  const grant = auth
    ? await db.query.oauthGrants.findFirst({ where: eq(schema.oauthGrants.id, auth.grantId) })
    : undefined;
  if (!auth || !grant) {
    await reply
      .code(401)
      .header(
        'WWW-Authenticate',
        `Bearer resource_metadata="${PROTECTED_RESOURCE_METADATA_URL}"${token ? ', error="invalid_token"' : ''}`,
      )
      .send({ error: token ? 'invalid_token' : 'missing_token' });
    return null;
  }
  if (!grant.lastUsedAt || Date.now() - grant.lastUsedAt.getTime() > LAST_USED_RESOLUTION_MS) {
    await db
      .update(schema.oauthGrants)
      .set({ lastUsedAt: new Date() })
      .where(eq(schema.oauthGrants.id, grant.id));
  }
  return auth;
}

export async function mcpRoutes(fastify: FastifyInstance): Promise<void> {
  fastify.post('/mcp', async (req, reply) => {
    const auth = await authenticate(req, reply);
    if (!auth) return reply;

    const server = buildMcpServer(auth, req.log);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined, // stateless
      enableJsonResponse: true,
    });
    // The transport writes the response itself.
    reply.hijack();
    reply.raw.on('close', () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req.raw, reply.raw, req.body);
    } catch (err) {
      req.log.error(err, '[mcp] request failed');
      if (!reply.raw.headersSent) {
        reply.raw.writeHead(500, { 'Content-Type': 'application/json' });
        reply.raw.end(
          JSON.stringify({
            jsonrpc: '2.0',
            error: { code: -32603, message: 'Internal error' },
            id: null,
          }),
        );
      }
    }
  });

  // Stateless server: no SSE stream to resume, no session to delete.
  const notAllowed = async (_req: FastifyRequest, reply: FastifyReply) =>
    reply
      .code(405)
      .header('Allow', 'POST')
      .send({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed.' }, id: null });
  fastify.get('/mcp', notAllowed);
  fastify.delete('/mcp', notAllowed);
}
