import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { config } from "@/config";
import { log } from "@lib/logger";
import type { Session } from "@core/session";
import { isAuthorized } from "./auth";

type SessionMap = ReadonlyMap<string, Session>;

function result(value: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }],
  };
}

function failure(error: unknown) {
  return {
    content: [
      {
        type: "text" as const,
        text: error instanceof Error ? error.message : "Unknown MCP error",
      },
    ],
    isError: true,
  };
}

function requireConnectedSession(
  sessions: SessionMap,
  account: string,
): Session {
  const session = sessions.get(account);
  if (!session) throw new Error(`Unknown Violajs account: ${account}`);
  if (!session.isConnected)
    throw new Error(`WhatsApp account "${account}" is not connected.`);
  return session;
}

function createViolajsMcpServer(sessions: SessionMap): McpServer {
  const server = new McpServer({
    name: "violajs",
    version: "0.1.0",
  });

  server.registerTool(
    "list_accounts",
    {
      description:
        "List WhatsApp accounts managed by this Violajs process and their connection status.",
      inputSchema: z.object({}),
    },
    async () => {
      const accounts = [...sessions.values()].map((session) => {
        const user = session.sock?.user;
        return {
          account: session.name,
          connected: session.isConnected,
          displayName: user?.name ?? null,
        };
      });

      return result(accounts);
    },
  );

  server.registerTool(
    "search_groups",
    {
      description:
        "Search groups that the selected WhatsApp account belongs to. Returns the exact group JID and subject; use that JID with get_group_info.",
      inputSchema: z.object({
        account: z.string().min(1).max(32),
        query: z.string().trim().max(100).default(""),
        limit: z.number().int().min(1).max(50).default(20),
      }),
    },
    async ({ account, query, limit }) => {
      try {
        const session = requireConnectedSession(sessions, account);
        const groups = await session.sock.groupFetchAllParticipating();
        const normalizedQuery = query.toLocaleLowerCase();

        const matches = Object.values(groups)
          .filter((group) =>
            (group.subject ?? "")
              .toLocaleLowerCase()
              .includes(normalizedQuery),
          )
          .slice(0, limit)
          .map((group) => ({
            jid: group.id,
            subject: group.subject ?? "",
            participantCount: group.participants?.length ?? 0,
          }));

        return result({
          account,
          count: matches.length,
          groups: matches,
        });
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    "get_group_info",
    {
      description:
        "Get basic metadata for a group the selected WhatsApp account belongs to. The group JID must come from search_groups.",
      inputSchema: z.object({
        account: z.string().min(1).max(32),
        groupJid: z.string().regex(/^[0-9]+-[0-9]+@g\.us$/),
      }),
    },
    async ({ account, groupJid }) => {
      try {
        const session = requireConnectedSession(sessions, account);
        const groups = await session.sock.groupFetchAllParticipating();
        if (!Object.hasOwn(groups, groupJid))
          throw new Error(
            "The requested group is not in this account's participating groups. Search groups first.",
          );

        const group = await session.sock.groupMetadata(groupJid);
        return result({
          account,
          jid: group.id,
          subject: group.subject,
          description: group.desc ?? null,
          owner: group.owner ?? null,
          participantCount: group.participants?.length ?? 0,
        });
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    "lookup_contact",
    {
      description:
        "Check whether an international phone number is registered on WhatsApp for the selected account. Input must contain digits only, including the country code. This does not search contacts by display name.",
      inputSchema: z.object({
        account: z.string().min(1).max(32),
        phoneNumber: z.string().regex(/^[0-9]{7,15}$/),
      }),
    },
    async ({ account, phoneNumber }) => {
      try {
        const session = requireConnectedSession(sessions, account);
        const matches = await session.sock.onWhatsApp(phoneNumber);
        const contact = matches?.find((item) => item?.exists);

        return result({
          account,
          phoneNumber,
          exists: Boolean(contact?.exists),
          jid: contact?.jid ?? null,
        });
      } catch (error) {
        return failure(error);
      }
    },
  );

  return server;
}

/**
 * Start the authenticated MCP endpoint inside the existing Violajs process.
 * The default configuration binds only to loopback and is disabled by default.
 */
export function startMcpServer(
  sessions: SessionMap,
): ReturnType<typeof Bun.serve> | undefined {
  const options = config.mcp;
  if (!options?.enabled) return;

  if (!options.token || options.token.length < 32) {
    log.error(
      "MCP Server is enabled but VIOLA_MCP_TOKEN is missing or shorter than 32 characters. MCP Server was not started.",
    );
    return;
  }

  if (
    !Number.isInteger(options.port) ||
    options.port < 1 ||
    options.port > 65_535
  ) {
    log.error("Invalid MCP port. Expected an integer between 1 and 65535.");
    return;
  }

  if (
    !options.path.startsWith("/") ||
    options.path.includes("?") ||
    options.path.includes("#")
  ) {
    log.error('Invalid MCP path. It must start with "/" and contain no query or fragment.');
    return;
  }

  const endpoint = options.path.replace(/\/+$/, "") || "/";
  const handler = createMcpHandler(() => createViolajsMcpServer(sessions));

  try {
    const httpServer = Bun.serve({
      hostname: options.host,
      port: options.port,
      fetch: async (request) => {
        const url = new URL(request.url);
        if (url.pathname !== endpoint)
          return new Response("Not Found", { status: 404 });

        if (!isAuthorized(request.headers.get("authorization"), options.token!)) {
          return new Response("Unauthorized", {
            status: 401,
            headers: {
              "WWW-Authenticate": 'Bearer realm="violajs-mcp"',
              "Cache-Control": "no-store",
            },
          });
        }

        return handler.fetch(request);
      },
    });

    log.info(
      `MCP Server listening at http://${options.host}:${httpServer.port}${endpoint}`,
    );
    return httpServer;
  } catch (error) {
    log.error("Failed to start MCP Server:", error);
    return;
  }
}
