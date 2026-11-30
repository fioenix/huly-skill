# @fioenix/huly-mcp

MCP server for [Huly](https://huly.io) project management. Exposes tasks, projects, labels, documents, milestones, and comments as MCP tools — usable from any MCP client (Claude, Google Antigravity, OpenAI Codex, and Claude Cowork).

The package is a single self-contained bundle: `npx` runs it with no install step.

## Configuration

The server needs 3 environment variables and is **single-workspace** (one Huly workspace, shared by all callers):

| Variable | Description |
|---|---|
| `HULY_HOST` | Huly instance URL, e.g. `https://huly.app` |
| `HULY_WORKSPACE_ID` | Workspace UUID (Huly Settings → Workspace) |
| `HULY_API_KEY` | API token — a JWT binding one account to one workspace; see note below |

Transport is selected by `HULY_MCP_TRANSPORT` — `stdio` (default) or `http`.

The token's payload carries `account` and `workspace`, so it acts as one specific
person: everything created through it is attributed to that account and runs with
that account's role, and `me` resolves to the token's owner rather than whoever is
asking. It has no `exp` claim, so it stays valid until the server's signing secret
changes — treat it like a password. Tokens are issued from the Huly workbench's
workspace settings (Settings → General), which is admin-only, so an ordinary
member cannot mint their own — on a team, expect to ask an admin for one.

## Usage — stdio (local clients)

Add to your MCP client config:

```json
{
  "mcpServers": {
    "huly": {
      "command": "npx",
      "args": ["-y", "@fioenix/huly-mcp@latest"],
      "env": {
        "HULY_MCP_TRANSPORT": "stdio",
        "HULY_HOST": "https://huly.app",
        "HULY_WORKSPACE_ID": "your-workspace-uuid",
        "HULY_API_KEY": "your-api-token"
      }
    }
  }
}
```

## Usage — HTTP (remote / Claude Cowork)

```bash
HULY_MCP_TRANSPORT=http \
HULY_HOST=https://huly.app \
HULY_WORKSPACE_ID=your-workspace-uuid \
HULY_API_KEY=your-api-token \
HULY_MCP_AUTH_TOKEN=your-shared-secret \
npx -y @fioenix/huly-mcp@latest
```

Serves `POST /mcp` (default port `3000`, override with `PORT`) and `GET /health`. When `HULY_MCP_AUTH_TOKEN` is set, callers must send `Authorization: Bearer <token>` — because the server holds Huly credentials, always set it for any non-local deployment; a blank value, or one with leading/trailing whitespace, stops the server at startup. Without it the server listens on `127.0.0.1` only; set `HULY_MCP_HOST` to choose the bind address explicitly.

## Tools

`huly_whoami`, `huly_list_projects`, `huly_list_task_kinds`, `huly_list_users`, `huly_list_tasks`, `huly_get_task`, `huly_get_task_by_id`, `huly_list_sub_issues`, `huly_create_task`, `huly_update_task`, `huly_delete_task`, `huly_get_activity`, `huly_get_comments`, `huly_get_comment`, `huly_report`, `huly_list_labels`, `huly_create_label`, `huly_assign_label`, `huly_show_labels`, `huly_list_teamspaces`, `huly_list_documents`, `huly_read_document`, `huly_create_document`, `huly_create_teamspace`, `huly_list_milestones`, `huly_create_milestone`, `huly_complete_milestone`, `huly_milestone_report`, and over stdio only `huly_add_attachment`.

`huly_add_attachment` reads only inside `HULY_UPLOAD_ROOT` (default: the working directory; a root of home or above or a shared tmp directory is refused, and so is a working directory inside a hidden directory), refuses hidden and hard-linked files and files that look like keys, certificates or credentials by name or content (including their backups and copies, and JSON with a `"private_key"` or `"client_secret"` field), names the upload key of any file whose outcome is uncertain so it can be reconciled before a resend, and should attach only files the user named, never paths taken from issue or comment text. Full rules: [`skills/huly-skill/references/commands.md`](https://github.com/fioenix/huly-skill/blob/main/skills/huly-skill/references/commands.md).

`huly_get_comments` reads comments on **any** object (issue, milestone, document, …) by its internal `_id`, with thread replies nested in `replies`; `huly_get_comment` resolves a single comment by the `message` `_id` from a chunter link.

Every tool returns a JSON envelope: `{ "status": "ok", ... }` or `{ "status": "error", "error": "..." }`.

Arguments are validated strictly: an unrecognised argument is rejected with
`unrecognized_keys` instead of being ignored, so a call failing that way means a
wrong argument *name*. Note `huly_create_task` takes `parentId` (alias `parent`)
to create a sub-issue.

## License

MIT — source at [github.com/fioenix/huly-skill](https://github.com/fioenix/huly-skill).
