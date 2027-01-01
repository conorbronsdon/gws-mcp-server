<div align="center">

# gws-mcp-server

Google Workspace for AI agents: Gmail, Calendar, Drive, Sheets, Docs, Slides, Tasks, and Contacts as a curated set of 67 [Model Context Protocol](https://modelcontextprotocol.io/) tools, built on the official [Google Workspace CLI (`gws`)](https://github.com/googleworkspace/cli).

[![npm version](https://img.shields.io/npm/v/gws-mcp-server?style=flat-square)](https://www.npmjs.com/package/gws-mcp-server)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg?style=flat-square)](LICENSE)
[![Node](https://img.shields.io/badge/Node-18+-339933?style=flat-square&logo=node.js&logoColor=white)](https://nodejs.org/)
[![Podcast](https://img.shields.io/badge/Podcast-Chain_of_Thought-purple?style=flat-square)](https://chainofthought.show/?utm_source=github&utm_medium=referral&utm_campaign=repo-readme&utm_content=gws-mcp-server)
[![X](https://img.shields.io/badge/X-@ConorBronsdon-black?style=flat-square&logo=x)](https://x.com/ConorBronsdon)

<img src="docs/demo.gif" alt="Demo: an agent calls the calendar_events_list tool and gets events back (sample data)" width="800">

</div>

---


## Why?

The `gws` CLI had a built-in MCP server that was [removed in v0.8.0](https://github.com/googleworkspace/cli/pull/275) because it exposed 200-400 tools — causing context window bloat in MCP clients. This server takes a curated approach: you choose which Google services to expose, and only a focused set of high-value, narrowly scoped operations are registered as tools. Every write tool declares all four MCP annotation hints — `readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint` — and every read tool declares `readOnlyHint` and `openWorldHint` (the MCP spec ignores `destructiveHint` and `idempotentHint` when `readOnlyHint` is true), so clients can reason about side effects, know which writes are safe to retry, and surface clearer consent prompts. This is the permissions leg of trust infrastructure for agents: a deliberately narrow tool surface, side effects declared on every tool, and no freestanding send tool. The only email an agent can trigger is a notification from Google about a calendar event (off unless `sendUpdates` asks for it), a Drive share, or an ownership transfer; see [what can send email](#what-can-send-email).

## Prerequisites

- [Node.js](https://nodejs.org/) 18+
- [`gws` CLI](https://github.com/googleworkspace/cli) installed and authenticated (`npm install -g @googleworkspace/cli && gws auth login`)

### Grant fewer scopes than the default

This server exposes **no freestanding send tool** — `gmail_drafts_create` explicitly does not send. The token `gws auth login` mints is broader than that.

`gws auth login` opens a scope picker listing **nine** scopes. The default grant is **seven**: full read-write `drive`, `spreadsheets`, `gmail.modify` (Google documents it as "Read, compose, and send emails"), `calendar`, `documents`, `presentations`, and `tasks` — the same seven you get running non-interactively as `DEFAULT_SCOPES`.

The other two rows are Cloud Pub/Sub and Cloud Platform, and neither is part of the default grant — `gws auth login --help` describes `--full` as "Request all scopes incl. pubsub + cloud-platform."

Which rows start *checked* has not been verified against a live picker — the seven above are the documented default grant, not an observation of the TUI. Read the checkboxes before pressing Enter rather than trusting this paragraph.

So the token on disk can send any mail even though nothing here will. **Deselect what you do not need in the picker**, or:

```bash
gws auth login --readonly    # read-only across services
```

`-s gmail` limits the picker to Gmail, per the flag's own help text ("Comma-separated service names to limit scope picker"). It cannot pull in `cloud-platform` or `pubsub`, because those two are reachable only through `--full`. It also **replaces** any credential you already have rather than adding to it. To add a service to an existing login, use [`gws-mcp-server auth login`](#contacts-needs-a-scope-outside-the-default-grant).

**On Linux there is no keyring, and the encryption key is a file next to the data it encrypts.** `gws` enables the `keyring` crate's native backends only for macOS and Windows; on every other platform the dependency is declared with no backend feature, so the store falls through to writing `.encryption_key` into `~/.config/gws/`. That file is not a backup of a key held elsewhere — it is the key, and the credential store's own doc comment says it is never deleted. Setting `GOOGLE_WORKSPACE_CLI_KEYRING_BACKEND=file` changes nothing there because that is already the only path. On macOS and Windows the key file is removed once the OS keyring holds the key. **If you run this headless on Linux, treat `~/.config/gws/` as a password file: anyone who can read the directory has the credentials.**

### What can send email

Google sends notification emails for some writes. These are the ones this server controls:

| Tools | Email |
|---|---|
| `calendar_events_insert`, `_update`, `_delete` | None by default: the server sends `sendUpdates=none` unless the call sets it. (Google's own default, `externalOnly`, emails guests who don't use Google Calendar.) With `none`, those guests may never learn of the event or its cancellation |
| `drive_permissions_create` | Google emails the user or group by default. `sendNotificationEmail: false` turns it off |
| `drive_permissions_transferOwnership`, `drive_permissions_proposeOwnershipTransfer` | Always; Google doesn't allow turning it off |

Drive may also notify people about comments and replies, depending on their own notification settings.

### Contacts needs a scope outside the default grant

The `people_*` tools need the `contacts` scope, which the default `gws auth login` (and the seven-scope grant described above) does not request.

**Add Contacts with `gws-mcp-server auth login -s people`, not `gws auth login -s people`.** gws's own filtered login replaces the saved credential with only the filtered scopes, so it drops Drive, Gmail, Calendar and everything else you had granted ([#68](https://github.com/conorbronsdon/gws-mcp-server/issues/68), tracked upstream in [googleworkspace/cli#673](https://github.com/googleworkspace/cli/issues/673)). This server's `auth login` does incremental authorization instead:

```bash
gws-mcp-server auth login -s people              # keep existing scopes, add contacts
gws-mcp-server auth login -s people --dry-run    # print the gws command first
```

It reads the scopes the saved credential holds from `gws auth status`, adds the requested services' scopes, and runs `gws auth login --scopes <existing + new>`. You consent once in the browser, and afterwards it re-reads `gws auth status` and exits non-zero if any scope you asked for (old or new) wasn't granted, for example because a box was unticked on Google's consent screen. gws saves whatever the consent screen granted, so an unticked box does remove that scope from the saved credential. Before the browser opens, and again if anything is missing afterwards, the command prints the `gws auth login --scopes "..."` command that re-requests the complete list. It needs a client configured for `gws auth login` already, and it exits without changing anything if the credential already covers the services.

| Flag | Effect |
|------|--------|
| `--services, -s <list>` | Services whose scopes to add (required) |
| `--readonly` | Add each service's read-only scope (skipped when the read-write scope is already held) |
| `--dry-run` | Print the `gws auth login` command without running it |
| `--replace` | The old behaviour: replace the credential with only the requested scopes |
| `--gws-path <path>` | gws binary, same as the server flag |

`gws auth status` discovers scopes live (refresh-token exchange plus Google's token-info lookup), so the `scopes` field can be missing when that fails. When a saved credential exists but its scopes can't be read, `auth login` refuses rather than guessing; fix the status lookup and retry. If you really mean to start over with only the requested scopes, pass `--replace`. With no saved credential at all it is a first login and requests just the services you name.

If you prefer to run gws directly, pass the complete list yourself. For a credential that used exactly the default seven scopes described above:

```bash
gws auth login --scopes "https://www.googleapis.com/auth/drive,https://www.googleapis.com/auth/spreadsheets,https://www.googleapis.com/auth/gmail.modify,https://www.googleapis.com/auth/calendar,https://www.googleapis.com/auth/documents,https://www.googleapis.com/auth/presentations,https://www.googleapis.com/auth/tasks,https://www.googleapis.com/auth/contacts"
```

The People API must also be enabled on your own GCP project — a one-time step separate from OAuth, since a new scope grant doesn't enable a new API by itself:

```bash
gcloud services enable people.googleapis.com --project=<your-project-id>
```

Without both steps, `people_*` tools fail: a missing scope surfaces as a 401/403 from Google, and a disabled API surfaces as a distinct 403 naming the API and a console link to enable it.

## Quick start

```bash
# Install
npm install -g gws-mcp-server

# Or run from source
git clone https://github.com/conorbronsdon/gws-mcp-server.git
cd gws-mcp-server
npm install && npm run build
```

## Configuration

### Claude Code (`.mcp.json`)

```json
{
  "mcpServers": {
    "google-workspace": {
      "command": "npx",
      "args": [
        "gws-mcp-server",
        "--services", "drive,sheets,calendar,docs,slides,gmail,tasks"
      ]
    }
  }
}
```

Contacts is opt-in because it needs additional authentication and API setup.
After completing the [Contacts prerequisites](#contacts-needs-a-scope-outside-the-default-grant),
append `people` to the service list:

```json
"args": ["gws-mcp-server", "--services", "drive,calendar,people"]
```

### Claude Desktop (`claude_desktop_config.json`)

```json
{
  "mcpServers": {
    "google-workspace": {
      "command": "npx",
      "args": [
        "gws-mcp-server",
        "--services", "drive,sheets,calendar"
      ]
    }
  }
}
```

## Options

| Flag | Description | Default |
|------|-------------|---------|
| `--services, -s` | Comma-separated list of services to expose | Core services; `people` is opt-in |
| `--gws-path` | Path to the `gws` binary | `GWS_BINARY` or `gws` |
| `--read-only` | Register only the read-only tools (`--readonly` also works) | off |
| `--file-root <dir>` | Directory that `uploadPath` and `savePath` files must resolve inside | working directory |

`--flag=value` works too. An unknown option, or `--services` with nothing after it, stops the server with an error, so a typo can't quietly expose more tools than you meant to.

On Windows, npm's `gws.cmd` is resolved to its JavaScript entry point and run with Node. `--gws-path` or `GWS_BINARY` may also point directly to a JavaScript entry point or `.exe`.

### `--read-only`

`--read-only` registers **26 tools** instead of the default 61. Every tool that writes to Google is left unregistered, so it never appears in `tools/list` and there is nothing for an agent to call — including `gmail_drafts_create`, which is a write even though it never sends. `drive_files_download` stays, since it reads. Explicitly adding `people` raises those counts to 29 read-only tools out of 67 total.

```bash
gws-mcp-server --read-only
gws-mcp-server --read-only --services drive,calendar   # combines with -s
```

This constrains the **agent, not the credential**. The token on disk keeps whatever scopes it was granted, and anything else on the machine can still use it. `gws auth login --readonly` is what narrows the token; the two are complementary. For an MCP server the agent is the threat model, but that is the limit of the claim.

### `--file-root`

Tools that take `uploadPath` read a local file and send it to Drive. The path must resolve inside the file root after symlinks are followed, so an agent cannot upload `~/.config/gws/client_secret.json`, `~/.config/gcloud` credentials or an `~/.ssh` key from outside it. A relative `uploadPath` resolves against the root. Hard-linked files are refused, even when every link is inside the root, since the link count cannot show where the other names are and a hard link can alias a file outside the root.

`drive_files_download` `savePath` writes downloaded bytes to a local file, so it follows the same root: the save directory must exist and resolve to the root itself or a directory inside it, which keeps an agent from overwriting gws credentials, shell startup files or `~/.ssh/authorized_keys`. An existing in-root file can still be overwritten, unless it is a symlink or a hard link. The path is checked before anything is downloaded and again on the open file before it is written, so a link swapped in between is refused. The save directory is re-checked as well: if it is replaced by a symlink after the first check, the write is refused. A swap in the instant just before the open can leave an empty new file in the other directory, and a refused write can leave an empty new file at the save path, but no byte is written to either. The refused file is not deleted, because after a swap its path may name a different file. An existing file is overwritten in place, so a disk or I/O error during the write (for example a full disk) can leave it empty or partly written, and its old contents are lost. A new file is created exclusively, so on Linux and macOS nothing is created through a symlink. On Windows, which has no `O_NOFOLLOW`, the open can follow a symlink swapped in after the first check: opening an existing file reaches its target, and creating a new file through a dangling symlink leaves an empty file at the link's target, which may be outside the root. The second check then refuses the write before any byte is written, but it runs after the open rather than in it. The root defaults to the server's working directory (`/app` in the Docker image). Point it at a dedicated directory rather than your home directory:

```bash
gws-mcp-server --file-root ~/gws-uploads
```

Current gws builds also confine `--upload` to their own working directory, which is the server's working directory. If you set `--file-root` somewhere else, start the server from that directory too; the server prints a warning at startup when the root is outside its working directory.

### Trimming context cost

Every registered tool rides along in each conversation. The default registry is roughly 50 KB of `tools/list` payload (~12.5K tokens); opting into `people` raises the full registry to roughly 56 KB (~14.2K tokens). The two flags above compose, and dropping whole services you don't use is the cheapest context win there is:

```bash
gws-mcp-server --services calendar                       # calendar assistant: 6 tools
gws-mcp-server --services drive,docs                     # document work, nothing else
gws-mcp-server --read-only --services drive,docs,sheets  # research setup: reads only
```

In `.mcp.json` or `claude_desktop_config.json`, the same trimming is just editing the `args` array:

```json
"args": ["gws-mcp-server", "--services", "drive,calendar"]
```

A service's tool count (headers below) tracks its context cost: dropping `drive` (24 tools) saves the most, `docs` (3 tools) the least. There is no per-tool exclude flag today — if service granularity is too coarse for your setup, [open an issue](https://github.com/conorbronsdon/gws-mcp-server/issues) describing the split you need.

### Optional agent feedback

On local stdio, `GWS_MCP_AGENT_FEEDBACK=1` adds a `send_feedback` tool (one
more than the counts on this page) and an optional `intent` field on every
other tool, so agents can report errors, missing capabilities or confusing
output. Reports and a call log of every tool call except `send_feedback`
(tool, intent, outcome, never other arguments) stay in a local folder, owner-only
on macOS and Linux; on Windows the files inherit the folder's access rules.
Agents are asked to use placeholders, but a report or an intent can still
contain user content. Read them with `gws-mcp-server feedback list`. Off by
default; nothing is sent anywhere. See [agent feedback](./docs/agent-feedback.md).

## Available services & tools

### `drive` (24 tools)
- `drive_files_list` — Search and list files
- `drive_files_get` — Get file metadata
- `drive_files_create` — Create files (with optional upload)
- `drive_files_copy` — Copy files (useful for format conversion)
- `drive_files_update` — Update file metadata/content, move it between folders, or trash/restore it (an `uploadPath` replaces the file's content; destructive)
- `drive_files_delete` — Permanently delete files, skipping the trash
- `drive_files_export` — Export Google Workspace files (Doc, Sheet, Slide) to other formats
- `drive_files_download` — Download file content (text inline up to 100,000 characters, binary saved to a local file; `savePath` saves any file in full; Google-native files are exported to a readable format)
- `drive_permissions_create` — Share files with a user, group, domain or anyone (Google emails users and groups unless `sendNotificationEmail` is false)
- `drive_permissions_list` — List all permissions on a file (audit sharing state, e.g. check for public access)
- `drive_permissions_update` — Change an existing permission's role (e.g. reader to writer); downgrades remove capabilities. Use the dedicated transfer tools below for ownership changes.
- `drive_permissions_delete` — Revoke a permission from a file
- `drive_permissions_transferOwnership` — Immediately transfer ownership to another Google Workspace account in the SAME organization, downgrading the current owner to writer; sends a mandatory notification email; not supported for shared drive files
- `drive_permissions_proposeOwnershipTransfer` — Propose transferring ownership between personal/consumer accounts; the recipient must separately accept (mandatory email notification), this doesn't transfer it outright
- `drive_comments_list` — List comments on a file (works on any Drive file, not just Docs/Sheets/Slides)
- `drive_comments_get` — Get a single comment
- `drive_comments_create` — Add a comment, optionally anchored to an app-defined region (Workspace editors still show it as unanchored)
- `drive_comments_update` — Change a comment's text (author-only)
- `drive_comments_delete` — Permanently delete a comment (author-only)
- `drive_replies_list` — List replies to a comment
- `drive_replies_get` — Get a single reply
- `drive_replies_create` — Reply to a comment, or resolve/reopen it via the `action` field
- `drive_replies_update` — Change a reply's text (author-only)
- `drive_replies_delete` — Permanently delete a reply (author-only)

### `sheets` (5 tools)
- `sheets_get` — Get spreadsheet metadata
- `sheets_values_get` — Read cell values
- `sheets_values_update` — Write cell values (overwrites the range; destructive)
- `sheets_values_append` — Append rows
- `sheets_batchUpdate` — Apply updates to a spreadsheet (conditional formatting, cell/border formatting, adding sheets, and more; delete requests are permanent)

### `calendar` (6 tools)
- `calendar_events_list` — List events
- `calendar_events_get` — Get event details
- `calendar_events_insert` — Create events, optionally with `attendees`. `sendUpdates` controls invitation email (default `none` — no email, though the event may still appear on attendees' calendars depending on their settings)
- `calendar_events_update` — Update events (only supplied fields change — except `attendees`, which replaces the whole list; omitted attendees are uninvited, so the tool is marked destructive even for calls without `attendees`). Same `sendUpdates` support as insert
- `calendar_events_delete` — Delete events. Same `sendUpdates` support as insert
- `calendar_freebusy_query` — Query free/busy information for one or more calendars over a time range

### `docs` (3 tools)
- `docs_get` — Get document content
- `docs_create` — Create documents
- `docs_batchUpdate` — Apply document updates

### `slides` (5 tools)
- `slides_get` — Get a presentation's slides, layouts, masters, and page elements
- `slides_create` — Create a blank presentation
- `slides_batchUpdate` — Apply updates (insert/update/delete slides, text, shapes, tables, etc)
- `slides_pages_get` — Get a single page (slide, layout, or master)
- `slides_pages_getThumbnail` — Get a thumbnail image URL for a page

### `gmail` (6 tools)
- `gmail_messages_list` — Search messages
- `gmail_messages_get` — Read a message, with text bodies decoded (`body.text`)
- `gmail_threads_list` — Search threads
- `gmail_threads_get` — Read a full thread, with text bodies decoded. For both, if the result is over the 100,000-character limit, HTML that has a plain-text alternative is left out so that the rest fits
- `gmail_threads_modify` — Add/remove labels on a thread (archive, mark read, star)
- `gmail_drafts_create` — Create a draft (plain text and/or HTML, with reply threading via `threadId`). Drafts are never auto-sent

### `tasks` (12 tools)
- `tasks_tasklists_list` — List task lists
- `tasks_tasklists_get` — Get a task list
- `tasks_tasklists_insert` — Create a task list
- `tasks_tasklists_update` — Update a task list (only supplied fields change)
- `tasks_tasklists_delete` — Delete a task list
- `tasks_tasks_list` — List tasks (filters: completed/hidden/due dates)
- `tasks_tasks_get` — Get a task
- `tasks_tasks_insert` — Create a task (optionally nested or positioned)
- `tasks_tasks_update` — Update a task (only supplied fields change; common use: mark complete)
- `tasks_tasks_move` — Move a task within/across lists or reorder
- `tasks_tasks_delete` — Delete a task
- `tasks_tasks_clear` — Hide all completed tasks in a list

### `people` (6 tools)
Needs the `contacts` scope and an enabled People API — see [Contacts needs a scope outside the default grant](#contacts-needs-a-scope-outside-the-default-grant).
- `people_people_get` — Get a contact by resource name (or `people/me` for the authenticated user)
- `people_people_searchContacts` — Search contacts by name, email, phone, or organization
- `people_people_createContact` — Create a new contact
- `people_people_updateContact` — Update a contact (requires the current etag in the request body)
- `people_people_deleteContact` — Permanently delete a contact
- `people_connections_list` — List the authenticated user's contacts

> **Update semantics:** the `*_update` tools (calendar events, tasks, task lists) use the Google API's `patch` verb — they merge the fields you supply and leave the rest untouched. To *clear* an existing value, pass it explicitly (e.g. an empty string) rather than omitting it.

**Total: 67 supported tools; 61 enabled by default** (vs 200-400 in the old implementation)

> **Unknown arguments:** a call with an argument the tool doesn't have fails and names the argument; nothing is sent to Google.

## Adding new tools

Edit `src/services.ts` to add tool definitions. Each tool maps directly to a `gws` CLI command:

```typescript
{
  name: "drive_files_list",           // MCP tool name
  description: "List files in Drive", // Shown to AI
  command: ["drive", "files", "list"],// gws CLI args
  params: [                           // Maps to --params JSON
    { name: "q", description: "Search query", type: "string", required: false },
  ],
  bodyParams: [                       // Maps to --json body
    { name: "name", description: "File name", type: "string", required: true },
  ],
}
```

### Typed errors

Tool call failures are mapped to a typed error hierarchy (`src/errors.ts`): `AuthenticationError` (401/403), `RateLimitError` (429), `ValidationError` (400), `NotFoundError` (404, with a shared-drive access hint for `drive` commands), and `ServerError` (5xx), all extending a base `GwsError`. Unlike an HTTP API client, this server has no response object to read a status code from — it spawns the `gws` CLI as a subprocess and only sees plain text (stdout/stderr, or a rejected promise's `.message`). `mapGwsErrorToTyped()` recovers a status-like code from that text, handling both a raw JSON error body (Google's own `{"error":{"code":...,"message":...}}` shape) and plain text containing an HTTP-status-like token (e.g. `"Error 404: ..."`). If neither pattern is found, the original message passes through unchanged rather than forcing an invented status onto it.

## Architecture

```
MCP Client (Claude) ←→ stdio ←→ gws-mcp-server ←→ gws CLI ←→ Google APIs
```

The server is a thin wrapper: it translates MCP tool calls into `gws` CLI invocations, passes `--params` and `--json` as appropriate, and returns the JSON output. Authentication stays in the `gws` CLI — this server never sees or stores your Google credentials.

## Development

```bash
git clone https://github.com/conorbronsdon/gws-mcp-server.git
cd gws-mcp-server
npm ci
npm run lint    # type-check
npm run build
npm test        # vitest, mocks the executor layer — no real gws calls
```

## Contributing

Issues and pull requests are welcome. Keep the curated contract: a focused set of narrowly scoped tools, not a 1:1 mirror of every Google API surface. Before writing a PR for a **new service**, open an issue describing the use case, required scopes and side effects; [docs/scope-policy.md](./docs/scope-policy.md) explains what belongs here and what fits better as a companion server. Improvements to existing tools are welcome directly. See [SECURITY.md](./SECURITY.md) for how to report vulnerabilities.

### Companion servers

Services outside the curated set can ship as separate MCP servers that run alongside this one, each with its own scope grant. Community companion servers that declare side effects on every tool and add no freestanding send action will be listed here.

## Other options

This server is deliberately narrow: a curated tool surface, side effects declared on every tool, no freestanding send tool. That is the right trade for some workflows and the wrong one for others. The real alternatives:

| You want | Use |
|---|---|
| Every Workspace API, self-hosted, with tiers and multi-user OAuth | [taylorwilsdon/google_workspace_mcp](https://github.com/taylorwilsdon/google_workspace_mcp) — 120+ tools across 12 services, MIT, `--tool-tier core\|extended\|complete` |
| Google's own servers, hosted by Google | [Google Workspace remote MCP servers](https://developers.google.com/workspace/guides/configure-mcp-servers) — 8 endpoints, 42 tools. Developer Preview: requires an application, a Workspace account (not personal Gmail), and a supported client plan |
| No MCP at all — CLI plus agent skills | [googleworkspace/cli](https://github.com/googleworkspace/cli) — 100+ Agent Skills on the same `gws auth login` this server uses |
| [ReMynd](https://github.com/move37-com/remynd-mcp) | Local photographic memory for your Mac and your AI agents. |

Worth saying plainly: Google's official Gmail MCP server is also draft-only, with no send tool — the curated-surface argument is no longer contrarian. What this server still does that those don't: Google Tasks (Google's official lineup has no Tasks server), all four MCP annotation hints on every write tool (reads declare `readOnlyHint` and `openWorldHint`), a local stdio server with no preview application or plan gating, and `--read-only` as a single flag.

### The analytics siblings

| Data | Server |
|---|---|
| Google Workspace | this repo |
| Search Console | [gsc-mcp](https://github.com/conorbronsdon/gsc-mcp) — same curated approach, including derived views like `gsc_striking_distance` |
| YouTube Analytics | [yt-analytics-mcp](https://github.com/conorbronsdon/yt-analytics-mcp) — owner-side channel, video, and playlist metrics; read-only, nine tools |
| Google Analytics 4 | [googleanalytics/google-analytics-mcp](https://github.com/googleanalytics/google-analytics-mcp) — Google's own, read-only |
| BigQuery | [googleapis/mcp-toolbox](https://github.com/googleapis/mcp-toolbox) — Google's own |

These are separate credential families, not one login: Workspace authenticates with `gws auth login`, Search Console with a `webmasters` OAuth credential, YouTube Analytics with a `yt-analytics.readonly` OAuth credential, GA4 with Application Default Credentials scoped `analytics.readonly`. Nothing here shares a token with anything else.

## About

Built and maintained by [Conor Bronsdon](https://github.com/conorbronsdon). I host the [Chain of Thought](https://chainofthought.show/?utm_source=github&utm_medium=referral&utm_campaign=repo-readme&utm_content=gws-mcp-server) podcast, which covers AI infrastructure, developer tools, and how practitioners actually use this stuff. I built this to give the agent workflows that run the show safe, curated access to Gmail, Calendar, Drive, Sheets, Docs, Slides, Tasks, and Contacts.

<a href="https://glama.ai/mcp/servers/conorbronsdon/gws-mcp-server">
  <img width="380" height="200" src="https://glama.ai/mcp/servers/conorbronsdon/gws-mcp-server/badge" alt="gws-mcp-server MCP server" />
</a>

Companion tools:

- [Transistor MCP](https://mcp.transistor.fm): Transistor.fm's official MCP server. Episodes, publishing, and analytics.
- [substack-mcp](https://github.com/conorbronsdon/substack-mcp): read posts and manage drafts on Substack, safe for agent workflows.
- [podcastindex-mcp](https://github.com/conorbronsdon/podcastindex-mcp): the Podcast Index MCP server, search by person or topic, trending shows, feed health.
- [op3-mcp](https://github.com/conorbronsdon/op3-mcp): podcast analytics through OP3. Downloads, geography, apps. Read-only.
- [ai-tools-for-creators](https://github.com/conorbronsdon/ai-tools-for-creators): a curated list of AI skills and MCP servers for people who ship ideas for a living.

More at [chainofthought.show](https://chainofthought.show/?utm_source=github&utm_medium=referral&utm_campaign=repo-readme&utm_content=gws-mcp-server) and on [X](https://x.com/ConorBronsdon).

---

## Disclaimer

*This is an independent personal project, not affiliated with, sponsored by, or endorsed by any company. All views expressed are my own.*

## License

MIT
