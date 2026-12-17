import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult, ToolAnnotations } from '@modelcontextprotocol/sdk/types.js';
import type { z } from 'zod';
import { APP_NAME } from '../brand.js';
import { fail, NameResolver, ToolError } from '../format.js';
import type { SlidingWindowLimiter } from '../rate-limit.js';
import type { Config, MessageStore, WhatsAppClient } from '../types.js';

export interface ToolContext {
  config: Config;
  store: MessageStore;
  client: WhatsAppClient;
  limiter: SlidingWindowLimiter;
}

export function names(ctx: ToolContext): NameResolver {
  return new NameResolver(ctx.store, ctx.client.status());
}

/** Live and write tools need a connected account. Reads fall back to the local database instead. */
export function requireOpen(ctx: ToolContext): void {
  const { state } = ctx.client.status();
  if (state !== 'open') {
    throw new ToolError(
      `not linked: WhatsApp is not connected (state: ${state}). Run \`npx ${APP_NAME} link\` to link your account, then restart the server.`,
    );
  }
}

export const READ: ToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};
export const LIVE: ToolAnnotations = { ...READ, openWorldHint: true };
export const MEDIA: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
};
export const WRITE: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
};
export const MARK_READ: ToolAnnotations = MEDIA;

export interface ToolSpec<I extends z.ZodRawShape> {
  name: string;
  title: string;
  description: string;
  inputSchema: I;
  outputSchema: z.ZodRawShape;
  annotations: ToolAnnotations;
  handler: (args: z.infer<z.ZodObject<I>>) => Promise<CallToolResult>;
}

/** Registers a tool and turns thrown `ToolError`s into `isError` results the model can act on. */
export function defineTool<I extends z.ZodRawShape>(server: McpServer, spec: ToolSpec<I>): void {
  server.registerTool(
    spec.name,
    {
      title: spec.title,
      description: spec.description,
      inputSchema: spec.inputSchema,
      outputSchema: spec.outputSchema,
      annotations: spec.annotations,
    },
    (async (args: z.infer<z.ZodObject<I>>) => {
      try {
        return await spec.handler(args);
      } catch (error) {
        if (error instanceof ToolError) return fail(error.message);
        const detail = error instanceof Error ? error.message : String(error);
        return fail(`${spec.name} failed: ${detail}`);
      }
    }) as never,
  );
}
