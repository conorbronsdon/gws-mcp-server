/**
 * gmail_messages_get / gmail_threads_get through a real MCP client and a fake
 * gws that prints a Gmail API response. Synthetic mail only.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../index.js";
import { getToolsForServices } from "../services.js";

let dir: string;
let bin: string;
let response: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "fake-gws-gmail-"));
  bin = join(dir, "gws.cjs");
  response = join(dir, "response.json");
  writeFileSync(bin, `#!/usr/bin/env node\nprocess.stdout.write(require("node:fs").readFileSync(${JSON.stringify(response)}));\n`);
  chmodSync(bin, 0o755);
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

async function call(name: string, stdout: string): Promise<string> {
  writeFileSync(response, stdout);
  const server = createServer(getToolsForServices(["gmail"]), ["gmail"], bin, true);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "gmail-body-test", version: "1.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  const result = await client.callTool({ name, arguments: { userId: "me", id: "example" } });
  const text = (result.content as Array<{ text: string }>)[0].text;
  expect(result.isError, text).toBeFalsy();
  return text;
}

const get = async (message: unknown) =>
  JSON.parse(await call("gmail_messages_get", JSON.stringify(message))).payload;

const part = (mimeType: string, content: string | Buffer, contentType?: string) => ({
  mimeType,
  ...(contentType ? { headers: [{ name: "Content-Type", value: contentType }] } : {}),
  body: { size: content.length, data: Buffer.from(content).toString("base64url") },
});

const alternative = (plain: string, html: string) => ({
  mimeType: "multipart/alternative",
  body: { size: 0 },
  parts: [part("text/plain", plain), part("text/html", html)],
});

const BIG_HTML = "<td></td>".repeat(12_000);

describe("Gmail message bodies", () => {
  it("returns text and HTML bodies decoded", async () => {
    const payload = await get({ id: "m", payload: alternative("Café at 9? ☕", "<p>Café at 9? ☕</p>") });
    expect(payload.parts.map((p: { body: unknown }) => p.body)).toEqual([
      { size: 12, text: "Café at 9? ☕" },
      { size: 19, text: "<p>Café at 9? ☕</p>" },
    ]);
  });

  it("decodes a body that sits directly on the payload", async () => {
    expect((await get({ id: "m", payload: part("text/plain", "hello") })).body.text).toBe("hello");
  });

  it("falls back to the declared charset when the bytes are not UTF-8", async () => {
    const latin1 = await get({ id: "m", payload: part("text/plain", Buffer.from("café", "latin1"), "text/plain; charset=\"iso-8859-1\"") });
    expect(latin1.body.text).toBe("café");
    const jis = Buffer.from([0x1b, 0x24, 0x42, 0x46, 0x7c, 0x4b, 0x5c, 0x1b, 0x28, 0x42]);
    expect((await get({ id: "m", payload: part("text/plain", jis, "text/plain; charset=ISO-2022-JP") })).body.text).toBe("日本");
  });

  it("leaves data alone when it can't be decoded or isn't text", async () => {
    const bytes = Buffer.from([0xff, 0xfe, 0xc0]);
    for (const p of [part("text/plain", bytes), part("text/plain", bytes, "text/plain; charset=x-unknown"), part("image/png", bytes)]) {
      expect((await get({ id: "m", payload: p })).body).toEqual(p.body);
    }
  });

  it("returns every message of a thread whose HTML would overflow the output limit", async () => {
    const messages = ["first", "second", "third"].map((text) => ({ id: text, payload: alternative(text, BIG_HTML) }));
    const out = await call("gmail_threads_get", JSON.stringify({ id: "t", messages }));
    const thread = JSON.parse(out) as { messages: Array<{ payload: { parts: Array<{ body: Record<string, string> }> } }> };
    expect(thread.messages.map((m) => m.payload.parts[0].body.text)).toEqual(["first", "second", "third"]);
    for (const m of thread.messages) {
      expect(m.payload.parts[1].body.text).toBeUndefined();
      expect(m.payload.parts[1].body.omitted).toContain("text/plain part");
    }
  });

  it("drops oversized HTML nested in multipart/related beside the plain text", async () => {
    const payload = await get({ id: "m", payload: {
      mimeType: "multipart/alternative",
      parts: [part("text/plain", "hello"), { mimeType: "multipart/related", parts: [part("text/html", BIG_HTML)] }],
    } });
    expect(payload.parts[1].parts[0].body.omitted).toBeDefined();
  });

  it("keeps oversized HTML when there is no usable plain text, and marks the cut", async () => {
    for (const payload of [part("text/html", BIG_HTML), alternative("  \n", BIG_HTML)]) {
      const out = await call("gmail_messages_get", JSON.stringify({ id: "m", payload }));
      expect(out).toContain("<td></td>");
      expect(out.length).toBeLessThan(100_100);
      expect(out).toMatch(/\[Output truncated\]$/);
    }
  });

  it("passes other output through unchanged", async () => {
    for (const out of ['{"id":"m","raw":"aGk"}', "not json", "null"]) {
      expect(await call("gmail_messages_get", out)).toBe(out);
    }
  });
});
