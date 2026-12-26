# Flowsery MCP Server

MCP server for Flowsery Analytics.

## Hosted server

Flowsery runs this server at `https://mcp.flowsery.com/mcp`. Point your MCP client at the URL and sign in when the browser opens. No API key to paste.

Claude Code one-liner:

```bash
claude mcp add --transport http flowsery https://mcp.flowsery.com/mcp
```

Full config for any MCP client (Claude Desktop connectors, ChatGPT, Cursor, Windsurf):

```json
{
  "mcpServers": {
    "flowsery": {
      "type": "http",
      "url": "https://mcp.flowsery.com/mcp"
    }
  }
}
```

An unauthenticated request gets a 401 with a `WWW-Authenticate` challenge, which is how OAuth-capable clients know to open the login screen.

Prefer a key? Add a header with an API token from [flowsery.com/api-tokens](https://flowsery.com/api-tokens). Use that for headless agents and clients without OAuth:

```json
"headers": { "Authorization": "Bearer flow_ws_your_key" }
```

Start with `list_websites` either way.

## Several accounts

An OAuth sign-in reaches every Flowsery account the user belongs to, each with its own websites. The API's name for an account is `workspace`. `list_workspaces` returns the accounts, and every other tool takes an optional `workspaceId`, the id of an account, that the server sends as the `X-Workspace-Id` header. Without it a tool works in the default account and looks a `domain` up there only. A `workspaceId` the sign-in cannot reach returns 403 with `code: workspace_access_denied`. An API token belongs to one account, so `list_workspaces` shows only that one; a website key (`flow_`) answers 400 there.

## Local setup

```bash
pnpm install
export FLOWSERY_API_KEY="flow_ws_xxxxx"
```

Use an API token (`flow_ws_`) for MCP/OpenClaw. It can list and query every website in the account; tools should call `list_websites` first and then pass `websiteId` or `domain`. Website-scoped keys (`flow_`) still work, but only for one website.

## Run

Stdio mode:

```bash
bun run src/index.ts
```

HTTP mode:

```bash
bun run src/index.ts --http
```

Environment variables:

- `FLOWSERY_API_KEY`: Flowsery API token or website-scoped key
- `FLOWSERY_API_URL`: optional API base override, defaults to `https://analytics.flowsery.com/analytics/api/v1`
- `PORT`: HTTP port in `--http` mode, defaults to `3100`
