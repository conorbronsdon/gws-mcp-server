/**
 * An argument a tool doesn't have is refused before gws runs. Dropping it made
 * writes report success without doing part of what was asked, for example a
 * "weekly" event that was created once.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../index.js";
import { enableAgentFeedback, FeedbackLog } from "../agent-feedback.js";
import { getToolsForServices, ALL_SERVICES } from "../services.js";

let dir: string;
let bin: string;
let marker: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "gws-unknown-args-"));
  bin = join(dir, "gws.cjs");
  marker = join(dir, "ran");
  writeFileSync(bin, `#!/usr/bin/env node\nrequire("node:fs").writeFileSync(${JSON.stringify(marker)}, "1");\nprocess.stdout.write("{}");\n`);
  chmodSync(bin, 0o755);
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

async function connect(feedback: boolean): Promise<Client> {
  const server = createServer(getToolsForServices(ALL_SERVICES), ALL_SERVICES, bin, true, false, dir, feedback
    ? { beforeRegistration: (s) => enableAgentFeedback(s, new FeedbackLog(join(dir, "feedback"))) }
    : {});
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "unknown-args-test", version: "1.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return client;
}

const event = {
  calendarId: "primary",
  summary: "Standup",
  start: '{"dateTime":"2026-01-05T10:00:00Z"}',
  end: '{"dateTime":"2026-01-05T10:15:00Z"}',
};
const CALLS: Array<[string, Record<string, unknown>, string]> = [
  ["calendar_events_insert", event, "recurrence"],
  ["drive_files_download", { fileId: "example" }, "revisionId"],
  ["gmail_drafts_create", { to: "a@example.com", body: "hi" }, "attachments"],
  ["drive_permissions_transferOwnership", { fileId: "example", emailAddress: "a@example.com" }, "emailMessage"],
  ["drive_permissions_proposeOwnershipTransfer", { fileId: "example", emailAddress: "a@example.com" }, "emailMessage"],
];

describe.each([false, true])("unknown arguments (agent feedback: %s)", (feedback) => {
  it.each(CALLS)("%s refuses one by name without running gws", async (name, args, unknown) => {
    const client = await connect(feedback);
    rmSync(marker, { force: true });
    const refused = await client.callTool({ name, arguments: { ...args, [unknown]: "x" } });
    expect(refused.isError).toBe(true);
    expect((refused.content as Array<{ text: string }>)[0].text).toContain(`"${unknown}"`);
    expect(existsSync(marker)).toBe(false);

    // The same call without it reaches gws.
    await client.callTool({ name, arguments: { ...args, ...(feedback ? { intent: "example" } : {}) } });
    expect(existsSync(marker)).toBe(true);
  });
});

it("every tool's schema tells clients that no other arguments are accepted", async () => {
  const { tools } = await (await connect(false)).listTools();
  expect(tools.filter((t) => t.inputSchema.additionalProperties !== false).map((t) => t.name)).toEqual([]);
});
