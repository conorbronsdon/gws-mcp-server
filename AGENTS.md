# gws-mcp-server

The repository contract for every agent runtime. Codex and other runtimes read this file directly; Claude Code reads it through `CLAUDE.md`, which imports it.

MCP server that exposes Google Workspace CLI (gws) as Model Context Protocol tools.

## Architecture
- `src/index.ts` — MCP server bootstrap, Zod schema generation, tool registration. Also hosts custom tools that don't fit the declarative ToolDef pattern (listed in `CUSTOM_TOOLS`: `drive_files_download`, `gmail_drafts_create`, `drive_permissions_transferOwnership`, `drive_permissions_proposeOwnershipTransfer`).
- `src/services.ts` — Declarative tool definitions across 8 services (drive, sheets, calendar, docs, slides, gmail, tasks, people). Each entry maps to a `gws` CLI command + params/body. `DEFAULT_SERVICES` is the no-flag set; `people` is supported but opt-in because it needs an extra OAuth scope.
- `src/executor.ts` — Command builder and runner with security hardening (shell injection prevention, path validation).
- `src/errors.ts` — Typed error hierarchy; `mapGwsErrorToTyped()` recovers a status code from gws's plain-text stderr.
- `src/auth.ts` — `gws-mcp-server auth login -s <services>`: reads the saved credential's scopes from `gws auth status`, merges in the services' scopes and runs `gws auth login --scopes <union>` (gws's own `-s` replaces the credential, #68). Dispatched from `main()` when argv[2] is `auth`.
- `src/agent-feedback.ts` — Opt-in (`GWS_MCP_AGENT_FEEDBACK=1`, read in `main()`) `send_feedback` tool plus an optional `intent` on every other tool (each call to those is logged; `send_feedback` writes only its report), via a `registerTool` wrapper passed to `createServer` as `beforeRegistration`. Writes only to `~/.gws-mcp-server/feedback`; `gws-mcp-server feedback list` reads it. See `docs/agent-feedback.md`.
- `src/mime.ts` — RFC 2822 builder + base64url encoding for `gmail_drafts_create`. Includes CRLF-injection guard on header values.
- `src/gmail-body.ts` — Decodes base64url text bodies in Gmail message/thread responses (`decodeMailBodies` on a ToolDef) and drops HTML that has a plain-text alternative when the result is over the output limit.
- `src/__tests__/` — Vitest tests: one file per source module, plus an in-memory MCP client suite, a Windows-only npm-shim argument round-trip, and a publish-workflow check.

## Key constraints
- `gws` is always spawned without a shell; on Windows `src/windows-binary.ts` resolves npm's `gws.cmd` to its JS entry point and runs it with Node
- Custom tools (`CUSTOM_TOOLS` in `index.ts`) are registered by hand because they do work the declarative `ToolDef` shape can't express (file type detection, MIME building, request-body fields the caller must not be able to set)
- All tools delegate to the `gws` CLI binary — no direct Google API calls
- Every tool's input schema is strict (`z.strictObject`), so an unknown argument is an error instead of being dropped
- Gmail draft creation accepts user-controlled header values; `src/mime.ts` rejects CR/LF in any header input to prevent email header injection

## Development
```bash
npm ci
npm run lint    # tsc --noEmit (type-check)
npm run build   # tsc
npm test        # vitest run
```

## Testing
Most tests are unit tests mocking the executor layer. No test hits the real gws CLI or Google.
- `executor.test.ts` — Arg building, path validation, spawn options
- `index.test.ts` — Zod schema generation, uploadPath conditional inclusion, server flag parsing (unknown flags exit)
- `services.test.ts` — Tool registry integrity, tool uniqueness, param validation
- `mime.test.ts` — base64url, RFC 2047 header encoding, RFC 2822 message construction, CRLF-injection guard
- `errors.test.ts` — Typed error hierarchy, gws error-detail extraction, status mapping
- `auth.test.ts` — Incremental `auth login` against an in-memory fake token store, plus one run through real child processes with `fixtures/fake-gws.cjs` (a file-backed stand-in for `gws auth status/login`)
- `annotations.e2e.test.ts` — Real MCP client over an in-memory transport: annotation hints on every tool, `--read-only`, default vs opt-in services, README/server.json counts
- `upload-root.e2e.test.ts` — `uploadPath` through a real MCP client: the `--file-root` policy reaches the executor, and an out-of-root file never reaches gws
- `drive-download.e2e.test.ts` — `drive_files_download` through a real MCP client and `fixtures/fake-gws-drive.cjs`: text vs. binary handling follows the downloaded (export) MIME type; `savePath` stays inside `--file-root`
- `gmail-body.e2e.test.ts` — Gmail message/thread bodies through a real MCP client: decoding, charset fallback, output limit
- `unknown-arguments.e2e.test.ts` — Unknown arguments are refused before gws runs, on registry and custom tools, with agent feedback on and off
- `executor.windows.test.ts` — Windows-only: round-trips argument values through an npm-style `.cmd` shim (`fixtures/argv-dump.cmd`) with `shell: false`
- `agent-feedback.test.ts` — Opt-in agent feedback through a real MCP client: flag-off catalog unchanged, `intent` on every tool except `send_feedback` and stripped before any handler, call log keys, owner-only feedback file, corrupt-line skip
- `publish-workflow.test.ts` — Registry gate in `.github/workflows/publish.yml`
- `workflow-pinning.test.ts` — Every workflow action pinned to a full commit SHA; Dependabot watches `github-actions`

## Agent workflow
- Always work on a branch. Never push directly to main.
- Create PRs targeting main. CI must pass (lint + build + test on Node 20 and 22, Ubuntu and Windows).
- Keep changes focused — one feature or fix per PR.
- Run `npm test` locally before pushing.
