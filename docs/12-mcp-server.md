# MCP Server

Violajs can expose its connected WhatsApp accounts as tools for external MCP-compatible AI clients. The MCP server runs in the same Bun process as Violajs and reuses its existing Baileys sessions. It does not create another WhatsApp connection.

The first implementation is intentionally read-only. Message sending, trusted-recipient policies, and plugin-provided MCP tools are not included yet.

## Requirements

- Bun >= 1.4.0
- An existing Violajs installation
- An MCP-compatible client that supports Streamable HTTP

## Installation

Install the declared dependencies and refresh `bun.lock`:

```bash
bun install
```

## Configuration

Set these environment variables before starting Violajs:

| Variable | Default | Description |
| --- | --- | --- |
| `VIOLA_MCP_ENABLED` | `false` | Set to `true` to enable the MCP endpoint. |
| `VIOLA_MCP_HOST` | `127.0.0.1` | Address to bind. Loopback is the recommended default. |
| `VIOLA_MCP_PORT` | `3333` | HTTP port. |
| `VIOLA_MCP_PATH` | `/mcp` | MCP endpoint path. |
| `VIOLA_MCP_TOKEN` | — | Required Bearer token; must be at least 32 characters. |

Generate a token with:

```bash
openssl rand -hex 32
```

Example `.env` values:

```env
VIOLA_MCP_ENABLED=true
VIOLA_MCP_HOST=127.0.0.1
VIOLA_MCP_PORT=3333
VIOLA_MCP_PATH=/mcp
VIOLA_MCP_TOKEN=replace-with-a-long-random-token
```

The endpoint is disabled unless `VIOLA_MCP_ENABLED=true`. If the token is missing or too short, Violajs refuses to start the MCP endpoint.

### Remote access

For a remote AI agent, do not expose the plain HTTP listener directly to the public internet. Keep Violajs bound to `127.0.0.1` and put a TLS reverse proxy (for example, Caddy or Nginx) in front of it. The proxy should forward the `Authorization` header and the MCP path to the local listener.

If you change the bind address to `0.0.0.0`, make sure network firewall rules and TLS termination are configured correctly. A Bearer token sent over plain HTTP can be intercepted.

## Connecting an MCP client

The endpoint URL is:

```text
http://127.0.0.1:3333/mcp
```

A client configuration generally looks like this (the exact format depends on the MCP client):

```json
{
  "mcpServers": {
    "violajs": {
      "url": "http://127.0.0.1:3333/mcp",
      "headers": {
        "Authorization": "Bearer replace-with-a-long-random-token"
      }
    }
  }
}
```

For remote deployments, replace the URL with the HTTPS URL configured on your reverse proxy.

## Available tools

### `list_accounts`

Lists sessions started by the current Violajs process, their connection status, and the WhatsApp profile display name when available.

### `search_groups`

Searches groups joined by a selected account.

Arguments:

- `account`: Violajs session name, such as `main`.
- `query`: Optional case-insensitive substring to match the group subject. An empty query returns the first matching groups.
- `limit`: Optional result limit from 1 to 50; defaults to 20.

The result includes the exact group JID, subject, and participant count.

### `get_group_info`

Returns basic metadata for a group joined by the selected account. Use a group JID returned by `search_groups`.

Arguments:

- `account`: Violajs session name.
- `groupJid`: Group JID returned by `search_groups`.

The result includes the subject, description, owner JID, and participant count. It does not return the full participant list.

### `lookup_contact`

Checks whether a phone number is registered on WhatsApp for the selected account.

Arguments:

- `account`: Violajs session name.
- `phoneNumber`: International phone number with country code, digits only (for example, `628123456789`).

This tool checks a phone number; it does not search a local contact book by display name. A future contact index can provide name-based lookup if Violajs adds and maintains a contact store.

## Security notes

- Every request must include `Authorization: Bearer <token>`.
- The token is compared using a constant-time byte comparison.
- The MCP endpoint is disabled by default and binds to loopback by default.
- The current tools are read-only. No tool can send WhatsApp messages or modify groups.
- WhatsApp message content and group names should be treated as untrusted data by the AI client.
- Do not share the token with untrusted clients. Rotate it by changing `VIOLA_MCP_TOKEN` and restarting Violajs.

## Current limitations

- No message-sending tool yet.
- No trusted-recipient allowlist yet.
- No per-agent tokens or fine-grained scopes yet; all clients using the configured token receive the same read-only tool access.
- No name-based contact search because the current session layer does not maintain a contact store.
- The MCP server is hosted by the Violajs process, so it is available only while that process is running.
