#!/usr/bin/env node

/**
 * gws-mcp-server — MCP server for Google Workspace CLI
 *
 * Exposes curated Google Workspace tools via Model Context Protocol,
 * wrapping the gws CLI (https://github.com/googleworkspace/cli).
 *
 * Usage:
 *   gws-mcp-server [--services drive,sheets,calendar,docs,slides,gmail,tasks] [--gws-path /path/to/gws]
 *   gws-mcp-server auth login --services people   # add scopes to the saved gws credential
 *   gws-mcp-server feedback list [--calls]         # read local agent feedback (GWS_MCP_AGENT_FEEDBACK=1)
 *
 * In .mcp.json:
 *   {
 *     "mcpServers": {
 *       "google-workspace": {
 *         "command": "node",
 *         "args": ["path/to/gws-mcp-server/build/index.js", "--services", "drive,sheets,calendar,docs,slides,gmail,tasks"]
 *       }
 *     }
 *   }
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { execFileSync } from "node:child_process";
import { readFileSync, unlinkSync, existsSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { getToolsForServices, ALL_SERVICES, DEFAULT_SERVICES, buildAnnotations, type ToolDef } from "./services.js";
import { TRANSFER_TIMEOUT_MS, executeGws, gwsNotFoundMessage, isInsideRoot, resolveFileRoot, resolveSavePath, spawnGwsRaw, writeSaveFile } from "./executor.js";
import { resolveGwsCommand } from "./windows-binary.js";
import { buildRfc2822, base64url } from "./mime.js";
import { runAuthCli } from "./auth.js";

// ── Package metadata ───────────────────────────────────────────────────

/**
 * The version advertised to MCP clients, read from package.json at runtime.
 *
 * Read rather than imported. `import pkg from "../package.json"` needs
 * `resolveJsonModule`, and package.json sits outside `rootDir: ./src` — tsc
 * would widen the output root to include it and emit `build/src/index.js`,
 * breaking the `bin` path in package.json. Resolving from `import.meta.url`
 * keeps the emit layout intact and works in both trees: `src/../package.json`
 * when running from source, `build/../package.json` once installed, since npm
 * always ships package.json at the tarball root.
 */
export const SERVER_VERSION: string = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf-8"),
).version;

// ── CLI argument parsing ───────────────────────────────────────────────

export function parseArgs(
  args: string[] = process.argv.slice(2),
): { services: string[]; gwsBinary: string; readOnly: boolean; fileRoot: string } {
  let services = [...DEFAULT_SERVICES];
  let gwsBinary = process.env.GWS_BINARY || "gws";
  let readOnly = false;
  let fileRoot = ".";
  let explicitFileRoot = false;

  const fail = (message: string): never => {
    console.error(`[gws-mcp] ${message}`);
    process.exit(1);
  };

  const pathValue = (flag: string, value: string | undefined): string => {
    if (!value || value.startsWith("-")) return fail(`${flag} needs a path (use ./ for names beginning with -)`);
    return value;
  };

  // Accept --flag=value as well as --flag value.
  args = args.flatMap((arg) => {
    const eq = arg.indexOf("=");
    if (!arg.startsWith("--") || eq < 0) return [arg];
    const flag = arg.slice(0, eq);
    if (!["--services", "--gws-path", "--file-root"].includes(flag)) {
      fail(`Unknown option or unexpected value: ${arg}. See --help.`);
    }
    return [flag, arg.slice(eq + 1)];
  });

  for (let i = 0; i < args.length; i++) {
    // --readonly is how gws and this package's own `auth login` spell it.
    if (args[i] === "--read-only" || args[i] === "--readonly") {
      readOnly = true;
    } else if (args[i] === "--file-root") {
      fileRoot = pathValue(args[i], args[++i]);
      explicitFileRoot = true;
    } else if (args[i] === "--services" || args[i] === "-s") {
      const flag = args[i];
      const requested = [...new Set((args[++i] ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean))];
      if (requested.length === 0) fail(`${flag} needs a comma-separated list of services`);
      const invalid = requested.filter((s) => !ALL_SERVICES.includes(s));
      if (invalid.length > 0) {
        fail(`Unknown service(s): ${invalid.join(", ")}. Available: ${ALL_SERVICES.join(", ")}`);
      }
      services = requested;
    } else if (args[i] === "--gws-path") {
      gwsBinary = pathValue(args[i], args[++i]);
    } else if (args[i] === "--help" || args[i] === "-h") {
      console.error(`
gws-mcp-server — MCP server for Google Workspace CLI

OPTIONS:
  --services, -s <list>   Comma-separated services to expose
                          Default: ${DEFAULT_SERVICES.join(", ")}
                          Available: ${ALL_SERVICES.join(", ")}
  --gws-path <path>       Path to gws binary (default: GWS_BINARY or "gws")
  --read-only             Register only the read-only tools. No tool that
                          writes to Google is exposed at all.
  --file-root <dir>       Directory that local file paths (uploadPath,
                          savePath) must resolve inside. An uploadPath
                          symlink is followed; a savePath symlink is
                          refused (default: the working directory). Current gws
                          builds also confine --upload to the working
                          directory, so start the server from this directory
                          too
  --help, -h              Show this help

COMMANDS:
  auth login -s <list>    Add services' scopes to the saved gws credential
                          without dropping the ones it already has
                          (see: gws-mcp-server auth --help)
  feedback list [--calls] [--limit <1-500>]
                          Print local agent feedback reports, or the
                          tool-call log, recorded while the server ran with
                          GWS_MCP_AGENT_FEEDBACK=1 (see docs/agent-feedback.md)

EXAMPLE:
  gws-mcp-server --services drive,sheets,calendar
  gws-mcp-server --read-only
  gws-mcp-server auth login -s people
`);
      process.exit(0);
    } else {
      // Refuse rather than ignore: a mistyped --read-only or --services would
      // otherwise start the server with more tools than the user asked for.
      fail(`Unknown option: ${args[i]}. See --help.`);
    }
  }

  try {
    fileRoot = resolveFileRoot(fileRoot);
  } catch (err) {
    // A bad --file-root is fatal. An unreadable working directory is not:
    // tools that never touch a local file still work, and each uploadPath
    // or savePath call fails on its own when it resolves the root.
    if (explicitFileRoot) {
      console.error(`[gws-mcp] Invalid --file-root ${JSON.stringify(fileRoot)}: ${JSON.stringify((err as Error).message)}`);
      process.exit(1);
    }
  }
  if (explicitFileRoot) warnIfOutsideWorkingDirectory(fileRoot);

  return { services, gwsBinary, readOnly, fileRoot };
}

// gws itself only accepts --upload paths under its working directory, which is
// the server's, so uploads from a root outside it are refused by gws.
function warnIfOutsideWorkingDirectory(root: string): void {
  let cwd: string;
  try { cwd = resolveFileRoot(process.cwd()); } catch { return; }
  if (root !== cwd && !isInsideRoot(root, cwd)) {
    console.error(
      `[gws-mcp] --file-root ${JSON.stringify(root)} is outside the working directory ${JSON.stringify(cwd)}; ` +
        "gws refuses uploads from outside its working directory, so start the server from the file root.",
    );
  }
}

/**
 * Validate that the gws binary exists and is reachable.
 * On Windows, resolves a directly runnable command. On Unix, uses `which`.
 * Returns true if valid, false if not found (server continues but tools will error).
 */
function validateGwsBinary(gwsBinary: string): boolean {
  if (process.platform !== "win32" && /[&|<>^%();`$!]/.test(gwsBinary)) {
    console.error(`[gws-mcp] FATAL: --gws-path contains disallowed characters: ${gwsBinary}`);
    process.exit(1);
  }

  try {
    if (process.platform === "win32") {
      resolveGwsCommand(gwsBinary);
    } else {
      try {
        execFileSync("which", [gwsBinary], { stdio: "ignore" });
      } catch (error) {
        // `which` exits non-zero when the binary is not on PATH. If `which` itself
        // is missing (ENOENT), keep that error rather than blaming gws.
        if ((error as NodeJS.ErrnoException).code === "ENOENT") throw error;
        throw new Error(gwsNotFoundMessage(gwsBinary));
      }
    }
    return true;
  } catch (error) {
    console.error(`[gws-mcp] Warning: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}

// ── Zod schema generation ──────────────────────────────────────────────

export function buildZodSchema(tool: ToolDef): Record<string, z.ZodTypeAny> {
  const shape: Record<string, z.ZodTypeAny> = {};

  const allParams = [...tool.params, ...(tool.bodyParams || [])];

  for (const p of allParams) {
    let field: z.ZodTypeAny;
    switch (p.type) {
      case "number":
        field = z.number().describe(p.description);
        break;
      case "boolean":
        field = z.boolean().describe(p.description);
        break;
      default:
        field = p.enum
          ? z.enum(p.enum as [string, ...string[]]).describe(p.description)
          : z.string().describe(p.description);
    }

    if (!p.required) {
      field = field.optional();
    }

    shape[p.name] = field;
  }

  // Add optional uploadPath for tools that support file upload
  if (tool.supportsUpload) {
    shape.uploadPath = z.string().describe("Local file path to upload").optional();
  }

  return shape;
}

// ── Tool counting ──────────────────────────────────────────────────────

/**
 * The tools `createServer` registers by hand, and the service that gates each.
 *
 * These are not in the `services.ts` registry, so `getToolsForServices()` does
 * not count them. `main()` logged `tools.length` before the server was built
 * and reported 37 while a client listing tools saw 39.
 */
export const CUSTOM_TOOLS: ReadonlyArray<{ name: string; service: string; readOnly: boolean }> = [
  // drive_files_download reads Drive; savePath writes a local file, not Drive.
  { name: "drive_files_download", service: "drive", readOnly: true },
  // gmail_drafts_create is a write even though it never sends.
  { name: "gmail_drafts_create", service: "gmail", readOnly: false },
  { name: "drive_permissions_transferOwnership", service: "drive", readOnly: false },
  { name: "drive_permissions_proposeOwnershipTransfer", service: "drive", readOnly: false },
];

// ── Ownership transfer request builders ────────────────────────────────

/**
 * Pure builders for the two Drive ownership-transfer flows Google documents
 * separately (developers.google.com/workspace/drive/api/guides/transfer-file):
 * same-organization Workspace transfer (immediate) vs. propose-and-accept
 * (consumer accounts). role/type/pendingOwner/
 * transferOwnership are protocol constants, not tool inputs — there is no
 * `fileId`/`emailAddress`/`opts` path that can reach them. This is the fix
 * for the #60 review finding: the first version declared `pendingOwner` as
 * an ordinary boolean ToolDef param, and a caller passing `pendingOwner:
 * false` got silently granted plain writer access instead of an ownership
 * proposal, despite the tool's name. Declarative ToolDef params/bodyParams
 * can only express caller-supplied fields — there's no way to hardcode a
 * body field without exposing it to the caller — so these two tools are
 * hand-written, the same escape hatch drive_files_download and
 * gmail_drafts_create already use for shapes the standard ToolDef can't
 * express.
 */
export function buildTransferOwnershipRequest(
  fileId: string,
  emailAddress: string,
  opts: { moveToNewOwnersRoot?: boolean; fields?: string } = {},
): { params: Record<string, unknown>; body: Record<string, unknown> } {
  const params: Record<string, unknown> = { fileId, supportsAllDrives: true, transferOwnership: true };
  if (opts.moveToNewOwnersRoot !== undefined) params.moveToNewOwnersRoot = opts.moveToNewOwnersRoot;
  if (opts.fields !== undefined) params.fields = opts.fields;
  return { params, body: { role: "owner", type: "user", emailAddress } };
}

export function buildProposeOwnershipTransferRequest(
  fileId: string,
  emailAddress: string,
  opts: { fields?: string } = {},
): { params: Record<string, unknown>; body: Record<string, unknown> } {
  const params: Record<string, unknown> = { fileId, supportsAllDrives: true };
  if (opts.fields !== undefined) params.fields = opts.fields;
  return { params, body: { role: "writer", type: "user", pendingOwner: true, emailAddress } };
}

/**
 * How many tools a client will actually see: registry tools plus whichever
 * custom tools have their gating service enabled.
 *
 * This still restates the guards inside `createServer` rather than driving
 * them, so the binding constraint is the e2e test that compares this against a
 * real `tools/list` for several service subsets. A count derived from the same
 * data it is meant to check would agree with itself and prove nothing.
 */
export function countRegisteredTools(tools: ToolDef[], services: readonly string[], readOnly = false): number {
  return (
    selectTools(tools, readOnly).length +
    CUSTOM_TOOLS.filter((t) => services.includes(t.service) && (!readOnly || t.readOnly)).length
  );
}

/**
 * The registry tools to register, narrowed to reads under `--read-only`.
 *
 * Enforced here, at the server boundary, rather than in the README's prose:
 * under `--read-only` a write tool is never registered, so it is not in
 * `tools/list` and there is nothing for a client to call. This constrains the
 * agent, not the credential — the token on disk can still write. For an MCP
 * server the agent is the threat model, but that is the limit of the claim.
 */
export function selectTools(tools: ToolDef[], readOnly: boolean): ToolDef[] {
  return readOnly ? tools.filter((t) => t.readOnly === true) : tools;
}

// ── Temp file helper ───────────────────────────────────────────────────

/**
 * Generate a CWD-relative temp file name for gws CLI output.
 *
 * Must be relative: the gws CLI rejects --output paths that resolve outside
 * the current working directory. On macOS, os.tmpdir() returns /var/folders/...
 * which canonicalizes to /private/var/... (kernel symlink) and fails the
 * CLI's validate_safe_file_path() check. A bare relative name stays in CWD
 * on every platform. See issue #3.
 */
export function makeTmpFileName(prefix: string): string {
  return `.${prefix}-${randomBytes(8).toString("hex")}`;
}

// ── Main ───────────────────────────────────────────────────────────────

async function main() {
  if (process.argv[2] === "auth") {
    process.exitCode = await runAuthCli(process.argv.slice(3));
    return;
  }
  if (process.argv[2] === "feedback") {
    const { runFeedback } = await import("./agent-feedback.js");
    process.exitCode = await runFeedback(process.argv.slice(3));
    return;
  }

  const { services, gwsBinary, readOnly, fileRoot } = parseArgs();

  const gwsAvailable = validateGwsBinary(gwsBinary);

  const tools = getToolsForServices(services);

  if (countRegisteredTools(tools, services, readOnly) === 0) {
    console.error("[gws-mcp] FATAL: No tools registered. Check --services flag.");
    process.exit(1);
  }

  console.error(
    `[gws-mcp] Starting with ${countRegisteredTools(tools, services, readOnly)} tools from services: ${services.join(", ")}${readOnly ? " (read-only)" : ""}`,
  );
  console.error(`[gws-mcp] Using gws binary: ${gwsBinary}`);

  // Opt-in local agent feedback. Read once here, at stdio startup, and imported
  // only when on, so createServer never loads the file-writing module.
  let beforeRegistration: ((server: McpServer) => void) | undefined;
  if (process.env.GWS_MCP_AGENT_FEEDBACK === "1") {
    const { enableAgentFeedback, FeedbackLog, feedbackDir } = await import("./agent-feedback.js");
    const log = new FeedbackLog(feedbackDir());
    beforeRegistration = (s) => enableAgentFeedback(s, log);
    console.error("[gws-mcp] Agent feedback on: send_feedback and intent, logged locally");
  }

  const server = createServer(tools, services, gwsBinary, gwsAvailable, readOnly, fileRoot, { beforeRegistration });

  // Connect via stdio
  const transport = new StdioServerTransport();
  await server.connect(transport);

  console.error("[gws-mcp] Server running on stdio");
}

export interface ServerOptions {
  /** Opt-in local agent feedback (stdio only). Runs before any tool registers; see agent-feedback.ts. */
  beforeRegistration?: (server: McpServer) => void;
}

/**
 * Build the MCP server and register every tool on it.
 *
 * Split out of `main()` so tests can inspect what a client actually sees.
 * The registry tools and the two hand-written tools are registered by
 * different code paths, and only an assertion against the assembled server
 * covers both — a unit test over `buildAnnotations` misses the custom ones,
 * which is how `gmail_drafts_create` shipped without a `destructiveHint`.
 */
export function createServer(
  tools: ToolDef[],
  services: readonly string[],
  gwsBinary: string,
  gwsAvailable: boolean,
  readOnly = false,
  fileRoot: string = process.cwd(),
  options: ServerOptions = {},
): McpServer {
  const server = new McpServer({
    name: "gws-mcp-server",
    version: SERVER_VERSION,
  });

  // Before any registration, so every tool, including the hand-written ones, gains `intent`.
  options.beforeRegistration?.(server);

  // Under --read-only nothing that writes is registered at all.
  tools = selectTools(tools, readOnly);

  // Register each tool, attaching MCP annotations derived from the ToolDef's
  // declarative readOnly/destructive flags so clients can reason about side
  // effects and surface clearer consent UI.
  for (const tool of tools) {
    // Strict: refuse an argument the tool doesn't have. Zod's default drops it,
    // so a write would report success without doing part of what was asked.
    const schema = z.strictObject(buildZodSchema(tool));

    server.registerTool(
      tool.name,
      {
        description: tool.description,
        inputSchema: schema,
        annotations: buildAnnotations(tool),
      },
      async (args) => {
        const result = await executeGws(tool, args as Record<string, unknown>, gwsBinary, fileRoot);

        if (result.success) {
          return {
            content: [{ type: "text" as const, text: result.output || "(empty response)" }],
          };
        } else {
          return {
            content: [{ type: "text" as const, text: `Error: ${result.error}` }],
            isError: true,
          };
        }
      },
    );
  }

  // ── Custom tool: drive_files_download ─────────────────────────────────
  // Downloads actual file content (not just metadata) from Google Drive.
  // Uses alt=media for binary/text files, or export for Google-native files.
  if (services.includes("drive")) {
    const GOOGLE_NATIVE_TYPES = new Set([
      "application/vnd.google-apps.document",
      "application/vnd.google-apps.spreadsheet",
      "application/vnd.google-apps.presentation",
      "application/vnd.google-apps.drawing",
    ]);

    const EXPORT_DEFAULTS: Record<string, string> = {
      "application/vnd.google-apps.document": "text/plain",
      "application/vnd.google-apps.spreadsheet": "text/csv",
      "application/vnd.google-apps.presentation": "text/plain",
      "application/vnd.google-apps.drawing": "image/png",
    };

    server.registerTool(
      "drive_files_download",
      {
        description: "Download a file's content from Google Drive. Text files are returned inline (the first 100,000 characters); binary files are saved to a local file and the path is returned. Pass savePath to save any file, text included, in full. Google Docs/Sheets/Slides are exported to a readable format (plain text by default).",
        inputSchema: z.strictObject({
          fileId: z.string().describe("The file ID to download"),
          exportMimeType: z.string().optional().describe("For Google-native files (Docs/Sheets/Slides): export format. Defaults to text/plain for Docs, text/csv for Sheets. Examples: text/plain, text/csv, application/pdf"),
          savePath: z.string().optional().describe("Save the file to this local path instead of returning its content. Must be inside the server's file root (--file-root, default its working directory); a relative path resolves against the root. The file path is returned in the response."),
        }),
        // Read-only: fetches content, never mutates Drive. (savePath writes a
        // local file, not the user's Drive data.) openWorldHint because Drive
        // changes independently of this server. idempotentHint is omitted on
        // reads, matching buildAnnotations.
        annotations: { readOnlyHint: true, openWorldHint: true },
      },
      async (args) => {
        const tmpFile = makeTmpFileName("gws-dl");
        let keepTmpFile = false;

        try {
          // Check savePath before anything is downloaded.
          const saveTo = args.savePath ? resolveSavePath(String(args.savePath), fileRoot) : undefined;

          // First, get metadata to determine file type
          const metaParams: Record<string, unknown> = {
            fileId: args.fileId,
            fields: "mimeType,name,size",
            supportsAllDrives: true,
          };

          const metaParamsJson = JSON.stringify(metaParams);

          const metaResult = await spawnGwsRaw(gwsBinary, [
            "drive", "files", "get", "--params", metaParamsJson,
          ]);
          const meta = JSON.parse(metaResult.stdout);
          const fileMimeType: string = meta.mimeType || "";
          const fileName: string = meta.name || "unknown";
          const isGoogleNative = GOOGLE_NATIVE_TYPES.has(fileMimeType);

          let cliArgs: string[];
          // The MIME type of the bytes we actually download: the export format
          // for Google-native files (a Drawing exports to PNG, a Doc can be
          // exported to PDF), the stored type otherwise.
          let contentMimeType = fileMimeType;

          if (isGoogleNative) {
            // Use export endpoint for Google-native files
            const exportMime = args.exportMimeType || EXPORT_DEFAULTS[fileMimeType] || "text/plain";
            contentMimeType = exportMime;
            const exportParams: Record<string, unknown> = {
              fileId: args.fileId,
              mimeType: exportMime,
            };
            const paramsJson = JSON.stringify(exportParams);
            cliArgs = ["drive", "files", "export", "--params", paramsJson, "-o", tmpFile];
          } else {
            // Use alt=media for regular files
            const dlParams: Record<string, unknown> = {
              fileId: args.fileId,
              alt: "media",
              supportsAllDrives: true,
            };

            const paramsJson = JSON.stringify(dlParams);
            cliArgs = ["drive", "files", "get", "--params", paramsJson, "-o", tmpFile];
          }

          console.error(`[gws-mcp] Downloading ${fileName} (${fileMimeType}) to ${tmpFile}`);
          await spawnGwsRaw(gwsBinary, cliArgs, TRANSFER_TIMEOUT_MS);

          if (!existsSync(tmpFile)) {
            return {
              content: [{ type: "text" as const, text: "Error: Download produced no output file" }],
              isError: true,
            };
          }

          // Determine if content is text or binary
          // Match XML/JSON by subtype, not substring: Office Open XML types
          // (application/vnd.openxmlformats-...) contain "xml" but are zip
          // archives.
          const subtype = contentMimeType.split(";")[0].trim().toLowerCase().split("/")[1] ?? "";
          const isText = contentMimeType.startsWith("text/")
            || ["json", "xml", "yaml", "x-yaml", "csv"].includes(subtype)
            || subtype.endsWith("+json")
            || subtype.endsWith("+xml");

          let content: string;
          if (saveTo) {
            // Save the bytes, text or not, to the checked path under the file root
            const buf = readFileSync(tmpFile);
            writeSaveFile(saveTo, buf);
            content = `[File saved: ${saveTo}]\nName: ${fileName}\nType: ${contentMimeType}\nSize: ${buf.length} bytes`;
          } else if (isText) {
            content = readFileSync(tmpFile, "utf-8");
            // Truncate if too large
            if (content.length > 100_000) {
              content = content.slice(0, 100_000) + "\n\n[Content truncated at 100,000 characters. Call again with savePath to save the whole file.]";
            }
          } else {
            // Binary file without savePath — keep temp file so caller can access it
            keepTmpFile = true;
            const buf = readFileSync(tmpFile);
            content = `[Binary file: ${fileName} (${contentMimeType}, ${buf.length} bytes)]\nSaved to: ${tmpFile}\n\nTo save to a specific path, call again with the savePath parameter.`;
          }

          return {
            content: [{ type: "text" as const, text: content }],
          };
        } catch (err: unknown) {
          const error = err as { message?: string };
          return {
            content: [{ type: "text" as const, text: `Error downloading file: ${error.message || "Unknown error"}` }],
            isError: true,
          };
        } finally {
          // Clean up temp file (unless it's a binary file the caller needs)
          if (!keepTmpFile) {
            try { if (existsSync(tmpFile)) unlinkSync(tmpFile); } catch { /* ignore */ }
          }
        }
      },
    );

    console.error("[gws-mcp] Registered custom tool: drive_files_download");
  }

  // ── Custom tool: gmail_drafts_create ──────────────────────────────────
  // Creates a Gmail draft. The standard ToolDef pattern can't express the
  // Draft body (a base64url-encoded RFC 2822 message wrapped in
  // {message: {raw, threadId}}), so this is registered separately.
  // Skipped under --read-only: creating a draft is a write, even though it
  // never sends. drive_files_download below has no such guard — it reads.
  if (services.includes("gmail") && !readOnly) {
    server.registerTool(
      "gmail_drafts_create",
      {
        description: "Create a Gmail draft. Pass threadId to attach the draft to an existing conversation (it will appear as a reply within that thread). The draft is NOT sent — open Gmail to review and send.",
        inputSchema: z.strictObject({
          to: z.string().describe("Recipient(s). Comma-separated for multiple, e.g. \"a@x.com, b@y.com\""),
          cc: z.string().optional().describe("CC recipient(s), comma-separated"),
          bcc: z.string().optional().describe("BCC recipient(s), comma-separated"),
          subject: z.string().optional().describe("Subject line. When attaching to a thread via threadId, Gmail expects the subject to match the thread (typically \"Re: <original>\")."),
          body: z.string().optional().describe("Plain-text body"),
          htmlBody: z.string().optional().describe("HTML body. If both body and htmlBody are provided, the draft is multipart/alternative."),
          threadId: z.string().optional().describe("Thread ID to attach this draft to. Get it from gmail_threads_list / gmail_messages_get."),
          inReplyTo: z.string().optional().describe("Message-ID header value of the message being replied to. Improves threading robustness alongside threadId."),
          references: z.string().optional().describe("References header value (space-separated Message-IDs of ancestor messages)."),
        }),
        // Additive write: creates a draft (never sends). Reversible, non-destructive.
        // destructiveHint must be stated: the MCP default is true, and this is
        // the tool the README leans on for "drafts are never auto-sent".
        // idempotentHint is false because each call creates another draft. This
        // tool is hand-registered and bypasses buildAnnotations entirely, which
        // is exactly how it shipped without a destructiveHint in #24 — so the
        // e2e test asserts all four hints from a real tools/list, not from the
        // builder.
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: true,
        },
      },
      async (args) => {
        try {
          const raw = base64url(buildRfc2822({
            to: args.to,
            cc: args.cc,
            bcc: args.bcc,
            subject: args.subject,
            body: args.body,
            htmlBody: args.htmlBody,
            inReplyTo: args.inReplyTo,
            references: args.references,
          }));

          const message: { raw: string; threadId?: string } = { raw };
          if (args.threadId) message.threadId = args.threadId;

          const params = JSON.stringify({ userId: "me" });
          const json = JSON.stringify({ message });

          const { stdout } = await spawnGwsRaw(gwsBinary, [
            "gmail", "users", "drafts", "create",
            "--params", params,
            "--json", json,
          ], 30_000);

          return { content: [{ type: "text" as const, text: stdout || "(empty response)" }] };
        } catch (err: unknown) {
          const error = err as { message?: string };
          return {
            content: [{ type: "text" as const, text: `Error creating draft: ${error.message || "Unknown error"}` }],
            isError: true,
          };
        }
      },
    );

    console.error("[gws-mcp] Registered custom tool: gmail_drafts_create");
  }

  // ── Custom tool: drive_permissions_transferOwnership ──────────────────
  // Immediate ownership transfer between two Google Workspace accounts in
  // the SAME organization (developers.google.com/workspace/drive/api/
  // guides/transfer-file, "Transfer file ownership to another Google
  // Workspace account in the same organization"). role/type/
  // transferOwnership are fixed via buildTransferOwnershipRequest, not
  // caller inputs. Not supported for shared drive files: the organization
  // owns those, not an individual, so there's no owner to transfer from.
  if (services.includes("drive") && !readOnly) {
    server.registerTool(
      "drive_permissions_transferOwnership",
      {
        description: "Immediately transfer ownership of a file to another Google Workspace account in the SAME organization. The current owner is downgraded to writer as soon as this call succeeds — there is no separate acceptance step — and Google sends the new owner a notification email that cannot be disabled. Only works for files in \"My Drive\"; not supported for files in a shared drive, since the organization owns those, not an individual. For a transfer between personal/consumer Google accounts, use drive_permissions_proposeOwnershipTransfer instead, which requires the recipient's separate acceptance and does not transfer ownership immediately. Google Workspace ownership cannot be transferred to an account outside the organization.",
        inputSchema: z.strictObject({
          fileId: z.string().describe("The file to transfer (must be in \"My Drive\", not a shared drive)"),
          emailAddress: z.string().describe("Email address of the new owner, in the same Workspace organization"),
          moveToNewOwnersRoot: z.boolean().optional().describe("If true, moves the file to the new owner's My Drive root and removes prior parents"),
          fields: z.string().optional().describe("Fields to return (e.g. \"id,role,type,emailAddress\")"),
        }),
        // Destructive: unlike the propose tool, this single call immediately
        // downgrades the current owner to writer — no separate acceptance.
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      },
      async (args) => {
        try {
          const { params, body } = buildTransferOwnershipRequest(
            String(args.fileId),
            String(args.emailAddress),
            { moveToNewOwnersRoot: args.moveToNewOwnersRoot as boolean | undefined, fields: args.fields as string | undefined },
          );

          const { stdout } = await spawnGwsRaw(gwsBinary, [
            "drive", "permissions", "create",
            "--params", JSON.stringify(params),
            "--json", JSON.stringify(body),
          ], 30_000);

          return { content: [{ type: "text" as const, text: stdout || "(empty response)" }] };
        } catch (err: unknown) {
          const error = err as { message?: string };
          return {
            content: [{ type: "text" as const, text: `Error transferring ownership: ${error.message || "Unknown error"}` }],
            isError: true,
          };
        }
      },
    );

    console.error("[gws-mcp] Registered custom tool: drive_permissions_transferOwnership");
  }

  // ── Custom tool: drive_permissions_proposeOwnershipTransfer ───────────
  // Ownership transfer between consumer accounts
  // (same guide, "Transfer file ownership from one consumer account to
  // another"): a two-step handshake, not a single call. This tool performs
  // only the current owner's half (role=writer + pendingOwner=true, fixed
  // via buildProposeOwnershipTransferRequest) — the prospective owner must
  // separately accept by setting role=owner + transferOwnership=true on
  // their OWN permission, under their OWN credentials, which this server
  // (authenticated as a single account) can never do on their behalf.
  if (services.includes("drive") && !readOnly) {
    server.registerTool(
      "drive_permissions_proposeOwnershipTransfer",
      {
        description: "Propose transferring ownership of a file between personal/consumer Google accounts (use drive_permissions_transferOwnership instead for a same-organization Workspace transfer, which completes immediately). Google Workspace ownership cannot be transferred to an account outside the organization. This does NOT transfer ownership by itself: it sets role=writer + pendingOwner=true, and the prospective owner must separately accept by setting role=owner + transferOwnership=true on their own permission, under their own credentials. Google sends the recipient a notification email that cannot be disabled; nothing changes for the current owner unless and until they accept. Only individual users can be proposed — not groups, domains, or service accounts (service accounts have no Drive storage quota and the transfer will fail). Ownership transfers are not supported for files in shared drives.",
        inputSchema: z.strictObject({
          fileId: z.string().describe("The file to propose transferring"),
          emailAddress: z.string().describe("Email address of the prospective new owner (an individual user)"),
          fields: z.string().optional().describe("Fields to return (e.g. \"id,role,type,pendingOwner\")"),
        }),
        // Additive: only grants the recipient writer access plus a pending
        // flag. Does not itself change the current owner's role — that only
        // happens later, via the recipient's own separate accept call.
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      },
      async (args) => {
        try {
          const { params, body } = buildProposeOwnershipTransferRequest(
            String(args.fileId),
            String(args.emailAddress),
            { fields: args.fields as string | undefined },
          );

          const { stdout } = await spawnGwsRaw(gwsBinary, [
            "drive", "permissions", "create",
            "--params", JSON.stringify(params),
            "--json", JSON.stringify(body),
          ], 30_000);

          return { content: [{ type: "text" as const, text: stdout || "(empty response)" }] };
        } catch (err: unknown) {
          const error = err as { message?: string };
          return {
            content: [{ type: "text" as const, text: `Error proposing ownership transfer: ${error.message || "Unknown error"}` }],
            isError: true,
          };
        }
      },
    );

    console.error("[gws-mcp] Registered custom tool: drive_permissions_proposeOwnershipTransfer");
  }

  return server;
}

main().catch((err) => {
  console.error("[gws-mcp] Fatal error:", err);
  process.exit(1);
});
