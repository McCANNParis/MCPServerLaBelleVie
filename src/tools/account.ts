import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { deleteConnection, getConnection } from '../connections';
import { hasCredKey } from '../crypto';
import { LINK_CODE_TTL_SECONDS } from '../lbv/config';
import { createLinkCode } from '../links';
import { getSessionStore, sessionKeyFor } from '../session';
import { outputSchemas } from './schemas';
import { fail, identityOf, ok, originOf, runTool } from './shared';

/** Connecting a La Belle Vie account to this caller. */
export function registerAccountTools(server: McpServer): void {
  server.registerTool(
    'connect_account',
    {
      title: 'Connect your La Belle Vie account',
      description:
        'Get a one-time secure link to a login page where you enter your La Belle Vie email and password yourself — credentials never pass through this chat. The link expires after 10 minutes, works once, and is destroyed after 5 failed logins. Returns the link URL and its expiry time. Use it when a tool reports the account is not connected; check connection_status first to avoid replacing an account, since completing the link replaces any previously connected one.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      outputSchema: outputSchemas.connect_account,
      inputSchema: z.object({}),
    },
    async (_args, ctx) => {
      const identity = identityOf(ctx);
      return runTool(false, identity, async () => {
        if (!hasCredKey()) {
          return fail(
            'The server cannot store account connections: LBV_CRED_KEY is not configured. Ask the server operator to set it (generate with: openssl rand -hex 32) and redeploy.',
          );
        }
        const existing = await getConnection(identity);
        const { code, expiresAt } = await createLinkCode(identity);
        const url = `${originOf(ctx)}/connect/${code}`;
        const lines = [
          'Open this link to connect your La Belle Vie account:',
          '',
          url,
          '',
          `It expires in ${Math.round(LINK_CODE_TTL_SECONDS / 60)} minutes and works once. Your password is entered on that page directly — it is never sent through this chat.`,
        ];
        if (existing) {
          lines.push(`Note: completing it will replace the currently connected account (${existing.lbvEmail}).`);
        }
        return ok(lines.join('\n'), { url, expiresAt });
      });
    },
  );

  server.registerTool(
    'connection_status',
    {
      title: 'Connection status',
      description:
        'Show whether a La Belle Vie account is connected for this caller. Returns connected (true/false) and, when connected, the account email, when it was connected and when it was last used. Use it before connect_account or disconnect_account, or when an account-only tool says the account is not connected.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      outputSchema: outputSchemas.connection_status,
      inputSchema: z.object({}),
    },
    async (_args, ctx) => {
      const identity = identityOf(ctx);
      return runTool(false, identity, async () => {
        const connection = await getConnection(identity);
        if (!connection) {
          return ok(
            'No La Belle Vie account is connected. Call connect_account to get a one-time secure link.',
            { connected: false },
          );
        }
        const since = new Date(connection.connectedAt).toISOString().slice(0, 10);
        return ok(`Connected as ${connection.lbvEmail} since ${since}.`, {
          connected: true,
          lbvEmail: connection.lbvEmail,
          connectedAt: connection.connectedAt,
          lastUsedAt: connection.lastUsedAt,
        });
      });
    },
  );

  server.registerTool(
    'disconnect_account',
    {
      title: 'Disconnect account',
      description:
        'Disconnect the La Belle Vie account for this caller and delete its stored (encrypted) credentials and session. Irreversible: reconnecting needs a new connect_account link and the password again. Use it only when the user asks to disconnect or switch accounts. Returns disconnected (true when an account was connected).',
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      outputSchema: outputSchemas.disconnect_account,
      inputSchema: z.object({}),
    },
    async (_args, ctx) => {
      const identity = identityOf(ctx);
      return runTool(false, identity, async () => {
        const existed = await deleteConnection(identity);
        await getSessionStore().clear(sessionKeyFor(identity));
        return ok(
          existed
            ? 'Your La Belle Vie account has been disconnected and its stored credentials deleted.'
            : 'No La Belle Vie account was connected.',
          { disconnected: existed },
        );
      });
    },
  );
}
