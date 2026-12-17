import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { connectionField, isoUtc, ok, ToolError } from '../format.js';
import type { GroupInfo } from '../types.js';
import { defineTool, LIVE, names, requireOpen, type ToolContext } from './shared.js';

function fold(value: string): string {
  return value.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
}

const groupSummary = z.object({
  jid: z.string(),
  name: z.string().describe('Group subject'),
  participant_count: z.number(),
});

export function registerLiveTools(server: McpServer, ctx: ToolContext): void {
  const { client } = ctx;

  defineTool(server, {
    name: 'list_groups',
    title: 'List groups',
    description:
      'List the WhatsApp groups you belong to, fetched live from WhatsApp (needs a linked, connected account). Optionally filter by name. Use get_group for members and admins.',
    inputSchema: {
      query: z.string().optional().describe('Only groups whose name contains this text'),
      limit: z.number().int().min(1).max(200).default(50).describe('At most 200'),
    },
    outputSchema: {
      groups: z.array(groupSummary),
      count: z.number(),
      total: z.number().describe('Groups matching the filter before the limit'),
      connection: connectionField,
    },
    annotations: LIVE,
    handler: async ({ query, limit }) => {
      requireOpen(ctx);
      const all = await client.listGroups();
      const needle = query ? fold(query) : null;
      const matching = all
        .filter((g) => !needle || fold(g.subject).includes(needle))
        .sort((a, b) => a.subject.localeCompare(b.subject));
      const groups = matching.slice(0, limit).map((g) => ({
        jid: g.jid,
        name: g.subject,
        participant_count: g.participants.length,
      }));
      return ok({ groups, count: groups.length, total: matching.length, connection: client.status().state });
    },
  });

  defineTool(server, {
    name: 'get_group',
    title: 'Get group details',
    description:
      'Get a group by name or JID, fetched live: subject, description, owner, creation time, and every participant with admin flags. Needs a linked, connected account.',
    inputSchema: {
      group: z.string().min(1).describe('Group name or JID (ends with @g.us)'),
    },
    outputSchema: {
      group: z.object({
        jid: z.string(),
        name: z.string(),
        description: z.string().nullable(),
        owner: z.object({ jid: z.string(), name: z.string().nullable() }).nullable(),
        created_at: z.string().nullable().describe('ISO 8601, UTC'),
        created_at_ms: z.number().nullable(),
        participant_count: z.number(),
        participants: z.array(
          z.object({
            jid: z.string(),
            name: z.string().nullable(),
            is_admin: z.boolean(),
            is_super_admin: z.boolean(),
          }),
        ),
      }),
      connection: connectionField,
    },
    annotations: LIVE,
    handler: async ({ group }) => {
      requireOpen(ctx);
      const query = group.trim();
      let info: GroupInfo | null;
      if (/@g\.us$/i.test(query)) {
        info = await client.getGroup(query);
        if (!info) throw new ToolError(`No group with JID ${query}. Use list_groups to see your groups.`);
      } else {
        const needle = fold(query);
        const matches = (await client.listGroups()).filter((g) => fold(g.subject).includes(needle));
        if (matches.length === 0) throw new ToolError(`No group matches "${query}". Use list_groups to see your groups.`);
        if (matches.length > 1) {
          const list = matches
            .slice(0, 10)
            .map((g, i) => `${i + 1}. ${g.subject} (${g.jid})`)
            .join('\n');
          throw new ToolError(
            `Several groups match "${query}":\n${list}\nAsk the user which one they mean, then call again with the exact JID.`,
          );
        }
        info = matches[0] ?? null;
      }
      if (!info) throw new ToolError(`No group matches "${query}".`);
      const names_ = names(ctx);
      return ok({
        group: {
          jid: info.jid,
          name: info.subject,
          description: info.description,
          owner: info.ownerJid ? { jid: info.ownerJid, name: names_.name(info.ownerJid) } : null,
          created_at: isoUtc(info.createdAt),
          created_at_ms: info.createdAt,
          participant_count: info.participants.length,
          participants: info.participants.map((p) => ({
            jid: p.jid,
            name: names_.name(p.jid),
            is_admin: p.isAdmin || p.isSuperAdmin,
            is_super_admin: p.isSuperAdmin,
          })),
        },
        connection: client.status().state,
      });
    },
  });
}
