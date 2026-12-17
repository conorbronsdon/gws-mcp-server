/**
 * Opt-in agent feedback (GWS_MCP_AGENT_FEEDBACK=1): send_feedback and an
 * optional `intent` on every tool, through a real MCP client. Tests pass the
 * hook and a temp directory to createServer directly and never set the env
 * flag, so nothing is written under the real home directory. Tools run a fake
 * gws that echoes its argv; nothing reaches Google.
 */

import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { appendFileSync, chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { createServer } from "../index.js";
import { ALL_SERVICES, getToolsForServices } from "../services.js";
import { CALLS_FILE, enableAgentFeedback, FEEDBACK_FILE, FeedbackLog, runFeedback } from "../agent-feedback.js";

let base: string;
let bin: string;
const dirs: string[] = [];

beforeAll(() => {
  base = mkdtempSync(join(tmpdir(), "gws-feedback-bin-"));
  // A fake gws that prints its argv, so a tool's output is exactly what it would send to gws.
  bin = join(base, "gws.cjs");
  writeFileSync(bin, "#!/usr/bin/env node\n" +
    readFileSync(fileURLToPath(new URL("./fixtures/argv-dump.cjs", import.meta.url)), "utf-8"));
  chmodSync(bin, 0o755);
});
afterAll(() => rmSync(base, { recursive: true, force: true }));
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

function tempDir() { const d = mkdtempSync(join(tmpdir(), "example-feedback-")); dirs.push(d); return join(d, "feedback"); }

async function connected(opts: {
  feedbackDirectory?: string; services?: readonly string[]; readOnly?: boolean; extra?: (server: McpServer) => void;
} = {}) {
  const services = opts.services ?? ALL_SERVICES;
  const log = opts.feedbackDirectory ? new FeedbackLog(opts.feedbackDirectory) : undefined;
  const server = createServer(getToolsForServices(services), services, bin, true, opts.readOnly ?? false, base,
    log ? { beforeRegistration: (s) => enableAgentFeedback(s, log) } : {});
  opts.extra?.(server);
  const client = new Client({ name: "example-feedback-test", version: "1" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(ct), server.connect(st)]);
  return { client, close: async () => { await client.close(); await server.close(); } };
}
const lines = (path: string) => readFileSync(path, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
const text = (result: object) => ((result as { content?: unknown }).content as Array<{ text: string }>)[0].text;

describe("agent feedback is opt-in", () => {
  it("leaves the default catalog without intent or send_feedback", async () => {
    for (const readOnly of [false, true]) {
      const c = await connected({ readOnly });
      try {
        const { tools } = await c.client.listTools();
        expect(tools.map((t) => t.name)).not.toContain("send_feedback");
        expect(tools.filter((t) => "intent" in ((t.inputSchema.properties ?? {}) as object))).toEqual([]);
      } finally { await c.close(); }
    }
  });
});

describe("agent feedback when enabled", () => {
  it("adds an optional intent to every tool, hand-written ones included, and registers send_feedback", async () => {
    for (const readOnly of [false, true]) {
      const c = await connected({ feedbackDirectory: tempDir(), readOnly });
      try {
        const { tools } = await c.client.listTools();
        const feedback = tools.find((t) => t.name === "send_feedback")!;
        expect(feedback.annotations).toEqual({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false });
        const others = tools.filter((t) => t.name !== "send_feedback");
        expect(others.length).toBe(readOnly ? 29 : 67);
        if (!readOnly) expect(others.map((t) => t.name)).toContain("gmail_drafts_create");
        for (const tool of others) {
          expect(tool.inputSchema.properties, tool.name).toHaveProperty("intent");
          expect((tool.inputSchema.properties as Record<string, { type?: string }>).intent.type, tool.name).toBe("string");
          expect(tool.inputSchema.required ?? [], tool.name).not.toContain("intent");
        }
      } finally { await c.close(); }
    }
  });

  it("calls a tool with intent exactly as without it, and logs no arguments", async () => {
    const dir = tempDir();
    const c = await connected({ feedbackDirectory: dir });
    try {
      const cases = [
        { name: "drive_files_list", arguments: { q: "name contains 'example-report'", pageSize: 5 } },
        { name: "gmail_drafts_create", arguments: { to: "someone@example.com", subject: "Example", body: "example private body text" } },
      ];
      for (const call of cases) {
        const plain = await c.client.callTool(call);
        const withIntent = await c.client.callTool({ ...call, arguments: { ...call.arguments, intent: "find a report" } });
        expect(plain.isError, text(plain)).toBeFalsy();
        expect(withIntent.isError, text(withIntent)).toBeFalsy();
        // The output is the argv gws received: identical, and without the intent.
        expect(text(withIntent)).toBe(text(plain));
        expect(text(withIntent)).not.toContain("find a report");
      }
      const calls = lines(join(dir, CALLS_FILE));
      expect(calls.map((call) => call.tool)).toEqual(["drive_files_list", "drive_files_list", "gmail_drafts_create", "gmail_drafts_create"]);
      expect(calls[1]).toMatchObject({ tool: "drive_files_list", intent: "find a report", outcome: "ok" });
      expect(Object.keys(calls[1]).sort()).toEqual(["intent", "ms", "outcome", "tool", "ts"]);
      expect(Object.keys(calls[0]).sort()).toEqual(["ms", "outcome", "tool", "ts"]);
      const raw = readFileSync(join(dir, CALLS_FILE), "utf8");
      expect(raw).not.toContain("example-report");
      expect(raw).not.toContain("example private body text");
      expect(raw).not.toContain("someone@example.com");
    } finally { await c.close(); }
  });

  it("never passes intent to a handler, with or without an input schema", async () => {
    const seen: unknown[] = [];
    const c = await connected({ feedbackDirectory: tempDir(), extra: (server) => {
      server.registerTool("example_probe", { inputSchema: z.object({ value: z.number() }).strict() },
        async (args: unknown) => { seen.push(args); return { content: [{ type: "text" as const, text: "ok" }] }; });
      // Not a ZodObject, and lets unknown keys through: the wrapper cannot extend it but still strips.
      server.registerTool("example_union", { inputSchema: z.union([z.object({ value: z.number() }).passthrough(), z.object({ other: z.string() })]) },
        async (args: unknown) => { seen.push(args); return { content: [{ type: "text" as const, text: "ok" }] }; });
      server.registerTool("example_bare", {}, async (extra: unknown) => {
        seen.push(typeof extra === "object" && extra !== null && "signal" in extra ? "extra" : extra);
        return { content: [{ type: "text" as const, text: "ok" }] };
      });
    } });
    try {
      for (const [name, args] of [["example_probe", { value: 1 }], ["example_union", { value: 2 }], ["example_bare", {}]] as const) {
        const result = await c.client.callTool({ name, arguments: { ...args, intent: "check" } });
        expect(result.isError, `${name}: ${text(result)}`).toBeFalsy();
      }
      expect(seen).toEqual([{ value: 1 }, { value: 2 }, "extra"]);
    } finally { await c.close(); }
  });

  it("records feedback in an owner-only local file and reads it back", async () => {
    const dir = tempDir();
    const c = await connected({ feedbackDirectory: dir });
    try {
      const result = await c.client.callTool({ name: "send_feedback", arguments: {
        message: "Expected <file> contents; got a generic error. Worked around by exporting as text/plain.",
        tool_name: "drive_files_download", category: "confusing_output", severity: "worked_around" } });
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toEqual({ recorded: true });
      expect(JSON.stringify(result)).not.toContain(dir);
      const [report] = lines(join(dir, FEEDBACK_FILE));
      expect(report).toMatchObject({ tool_name: "drive_files_download", category: "confusing_output", severity: "worked_around" });
      if (process.platform !== "win32") {
        expect(statSync(dir).mode & 0o777).toBe(0o700);
        expect(statSync(join(dir, FEEDBACK_FILE)).mode & 0o777).toBe(0o600);
      }
      const out: string[] = [];
      expect(await runFeedback(["list"], { out: (t) => out.push(t), error: () => {} }, dir)).toBe(0);
      expect(JSON.parse(out[0])).toMatchObject({ category: "confusing_output" });
      expect(await runFeedback(["list", "--limit", "0"], { out: () => {}, error: () => {} }, dir)).toBe(2);
      expect(await runFeedback(["list", "--limit", "501"], { out: () => {}, error: () => {} }, dir)).toBe(2);
      expect(await runFeedback(["show"], { out: () => {}, error: () => {} }, dir)).toBe(2);
    } finally { await c.close(); }
  });

  it("accepts every registered tool's name as tool_name, camelCase ones included", async () => {
    const dir = tempDir();
    const c = await connected({ feedbackDirectory: dir });
    try {
      const names = (await c.client.listTools()).tools.map((t) => t.name);
      expect(names).toContain("drive_permissions_transferOwnership");
      for (const tool_name of names) {
        const result = await c.client.callTool({ name: "send_feedback", arguments: { message: "Example report", tool_name } });
        expect(result.isError, `${tool_name}: ${text(result)}`).not.toBe(true);
      }
      expect(lines(join(dir, FEEDBACK_FILE)).map((r) => r.tool_name)).toEqual(names);
    } finally { await c.close(); }
  });

  it("never fails a call because of its intent, and truncates what it logs", async () => {
    const dir = tempDir();
    const c = await connected({ feedbackDirectory: dir });
    try {
      for (const intent of ["", "   ", null, 123, { goal: "x" }, "y".repeat(5000)]) {
        const result = await c.client.callTool({ name: "drive_files_list", arguments: { q: "example", intent } });
        expect(result.isError, `${JSON.stringify(intent).slice(0, 20)}: ${text(result)}`).not.toBe(true);
      }
      const calls = lines(join(dir, CALLS_FILE));
      expect(calls).toHaveLength(6);
      expect(calls.slice(0, 5).every((call) => !("intent" in call))).toBe(true);
      expect(calls[5].intent).toBe("y".repeat(200));
    } finally { await c.close(); }
  });

  it("skips a corrupt line, and the read limit counts only good records", () => {
    const dir = tempDir();
    const log = new FeedbackLog(dir);
    log.append(FEEDBACK_FILE, { message: "first" });
    appendFileSync(join(dir, FEEDBACK_FILE), "{\"truncated\n");
    log.append(FEEDBACK_FILE, { message: "second" });
    expect(log.read(FEEDBACK_FILE, 10).map((r) => (r as { message: string }).message)).toEqual(["first", "second"]);
    expect(log.read(FEEDBACK_FILE, 2).map((r) => (r as { message: string }).message)).toEqual(["first", "second"]);
  });

  it("rejects empty or oversized reports before writing", async () => {
    const dir = tempDir();
    const c = await connected({ feedbackDirectory: dir });
    try {
      for (const message of ["", "   ", "x".repeat(2001)]) {
        const result = await c.client.callTool({ name: "send_feedback", arguments: { message } });
        expect(result.isError).toBe(true);
      }
      expect(new FeedbackLog(dir).read(FEEDBACK_FILE, 10)).toEqual([]);
    } finally { await c.close(); }
  });
});
