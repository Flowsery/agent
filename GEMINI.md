# Flowsery

Flowsery is privacy-first web analytics, revenue tracking and AI-detected session issues. This extension connects Gemini CLI to your Flowsery account
over MCP.

## Signing in

The server is at `https://mcp.flowsery.com/mcp`. It answers an unauthenticated call with a 401 and
points at its OAuth metadata, so Gemini CLI opens a browser the first time a tool
runs. Sign in with the email you use on Flowsery. Nothing needs to be
configured by hand, and no API token is stored in this extension.

## What to ask for

- "how much traffic did we get last week, broken down by referrer?"
- "which AI-detected issues are still open on acme.com?"
- "what is converting on the pricing page?"

## Notes

- In tool names, fields and error messages, "workspace" means a Flowsery account, and
  `workspaceId` is the id of that account. Say "account" to the user, never
  "workspace", and name a website by its domain.
- A sign-in can reach several accounts. Tools act in the default account unless
  you pass `workspaceId`, and look a domain up in that one account only. Call
  `list_workspaces` when the user names an account, client or organization, or when
  data they expect is missing.
- Ask before anything that writes. Deletes cannot be undone.
- Read the tool descriptions for the filters each one accepts rather than guessing
  parameter names.

https://flowsery.com
