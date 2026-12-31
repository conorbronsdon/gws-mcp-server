import { describe, it, expect } from "vitest";
import { z } from "zod";
import { getToolsForServices, SERVICE_TOOLS, ALL_SERVICES, DEFAULT_SERVICES, buildAnnotations, type ToolDef } from "../services.js";
import { buildArgs } from "../executor.js";
import { buildZodSchema } from "../index.js";

describe("getToolsForServices", () => {
  it("returns tools for requested services", () => {
    const tools = getToolsForServices(["drive"]);
    expect(tools.length).toBeGreaterThan(0);
    // All returned tools should be from the drive service
    for (const tool of tools) {
      expect(tool.command[0]).toBe("drive");
    }
  });

  it("returns tools for multiple services", () => {
    const tools = getToolsForServices(["drive", "sheets"]);
    const commands = new Set(tools.map((t) => t.command[0]));
    expect(commands.has("drive")).toBe(true);
    expect(commands.has("sheets")).toBe(true);
  });

  it("returns empty array for unknown services (and logs warning)", () => {
    const tools = getToolsForServices(["nonexistent"]);
    expect(tools).toEqual([]);
  });

  it("skips unknown services but includes valid ones", () => {
    const tools = getToolsForServices(["drive", "nonexistent"]);
    expect(tools.length).toBe(SERVICE_TOOLS["drive"].length);
  });

  it("returns all tools when given all services", () => {
    const tools = getToolsForServices(ALL_SERVICES);
    const totalExpected = Object.values(SERVICE_TOOLS).reduce((sum, arr) => sum + arr.length, 0);
    expect(tools.length).toBe(totalExpected);
  });

  it("keeps People supported but outside the default service set", () => {
    expect(ALL_SERVICES).toContain("people");
    expect(DEFAULT_SERVICES).toEqual([
      "drive", "sheets", "calendar", "docs", "slides", "gmail", "tasks",
    ]);
    expect(DEFAULT_SERVICES).not.toContain("people");
    expect(getToolsForServices(DEFAULT_SERVICES).some((tool) => tool.name.startsWith("people_"))).toBe(false);
    expect(getToolsForServices(["people"]).length).toBe(6);
  });
});

describe("tool definitions integrity", () => {
  const allTools = getToolsForServices(ALL_SERVICES);

  it("all tool names are unique", () => {
    const names = allTools.map((t) => t.name);
    const uniqueNames = new Set(names);
    expect(uniqueNames.size).toBe(names.length);
  });

  it("all tools have required fields", () => {
    for (const tool of allTools) {
      expect(tool.name).toBeTruthy();
      expect(typeof tool.name).toBe("string");
      expect(tool.description).toBeTruthy();
      expect(typeof tool.description).toBe("string");
      expect(Array.isArray(tool.command)).toBe(true);
      expect(tool.command.length).toBeGreaterThan(0);
      expect(Array.isArray(tool.params)).toBe(true);
    }
  });

  it("has correct tool counts per service", () => {
    expect(SERVICE_TOOLS["drive"].length).toBe(21);
    expect(SERVICE_TOOLS["sheets"].length).toBe(5);
    expect(SERVICE_TOOLS["calendar"].length).toBe(6);
    expect(SERVICE_TOOLS["docs"].length).toBe(3);
    expect(SERVICE_TOOLS["slides"].length).toBe(5);
    expect(SERVICE_TOOLS["gmail"].length).toBe(5);
    expect(SERVICE_TOOLS["tasks"].length).toBe(12);
    expect(SERVICE_TOOLS["people"].length).toBe(6);
  });

  it("total tool count is 63", () => {
    expect(allTools.length).toBe(63);
  });

  it("all params have required fields", () => {
    for (const tool of allTools) {
      const allParams = [...tool.params, ...(tool.bodyParams || [])];
      for (const p of allParams) {
        expect(p.name).toBeTruthy();
        expect(p.description).toBeTruthy();
        expect(["string", "number", "boolean"]).toContain(p.type);
        expect(typeof p.required).toBe("boolean");
      }
    }
  });
});

describe("tasks service shape", () => {
  const tasksTools = SERVICE_TOOLS["tasks"];

  it("all tools route to the 'tasks' gws service", () => {
    for (const tool of tasksTools) {
      expect(tool.command[0]).toBe("tasks");
    }
  });

  it("exposes both tasklists and tasks resources", () => {
    const resources = new Set(tasksTools.map((t) => t.command[1]));
    expect(resources.has("tasklists")).toBe(true);
    expect(resources.has("tasks")).toBe(true);
  });

  it("requires 'tasklist' on every tasklists method except list and insert", () => {
    const tasklists = tasksTools.filter((t) => t.command[1] === "tasklists");
    for (const tool of tasklists) {
      const method = tool.command[2];
      if (method === "list" || method === "insert") continue;
      const tasklistParam = tool.params.find((p) => p.name === "tasklist");
      expect(tasklistParam?.required, `${tool.name} should require 'tasklist'`).toBe(true);
    }
  });

  it("requires 'tasklist' on every tasks method", () => {
    const taskOps = tasksTools.filter((t) => t.command[1] === "tasks");
    for (const tool of taskOps) {
      const tasklistParam = tool.params.find((p) => p.name === "tasklist");
      expect(tasklistParam?.required, `${tool.name} should require 'tasklist'`).toBe(true);
    }
  });

  it("requires 'task' on per-task operations (get, update, patch, move, delete)", () => {
    const PER_TASK_METHODS = new Set(["get", "update", "patch", "move", "delete"]);
    const perTask = tasksTools.filter(
      (t) => t.command[1] === "tasks" && PER_TASK_METHODS.has(t.command[2]),
    );
    for (const tool of perTask) {
      const taskParam = tool.params.find((p) => p.name === "task");
      expect(taskParam?.required, `${tool.name} should require 'task'`).toBe(true);
    }
  });

  it("declares bodyParams on insert/update/patch and only those", () => {
    const NEEDS_BODY = new Set(["insert", "update", "patch"]);
    for (const tool of tasksTools) {
      const method = tool.command[2];
      const hasBody = Array.isArray(tool.bodyParams) && tool.bodyParams.length > 0;
      if (NEEDS_BODY.has(method)) {
        expect(hasBody, `${tool.name} should declare bodyParams`).toBe(true);
      } else {
        expect(hasBody, `${tool.name} should not declare bodyParams`).toBe(false);
      }
    }
  });
});

// ── Tasks update tools use patch semantics ───────────────────────────────
// The Tasks API's PUT methods require the resource's own `id` inside the
// request body, which these schemas cannot supply — every call through the
// old `update` verb failed with "Missing task ID" / "Missing task list ID".
// The tools therefore route to the `patch` verb, where only supplied fields
// change and partial bodies are valid.

describe("tasks update tools (patch semantics)", () => {
  const byName = new Map(SERVICE_TOOLS["tasks"].map((t) => [t.name, t]));
  const tasksUpdate = byName.get("tasks_tasks_update")!;
  const tasklistsUpdate = byName.get("tasks_tasklists_update")!;

  it("tasks_tasks_update routes to the patch verb", () => {
    expect(tasksUpdate.command).toEqual(["tasks", "tasks", "patch"]);
  });

  it("tasks_tasklists_update routes to the patch verb", () => {
    expect(tasklistsUpdate.command).toEqual(["tasks", "tasklists", "patch"]);
  });

  it("all body fields are optional, so partial updates are schema-valid", () => {
    for (const tool of [tasksUpdate, tasklistsUpdate]) {
      for (const p of tool.bodyParams!) {
        expect(p.required, `${tool.name}.${p.name} must be optional`).toBe(false);
      }
    }
  });

  it("a title-only call sends only title in the body (unsupplied fields untouched)", () => {
    const args = buildArgs(tasksUpdate, {
      tasklist: "@default",
      task: "abc123",
      title: "New title",
    });
    expect(args.slice(0, 3)).toEqual(["tasks", "tasks", "patch"]);
    const jsonIdx = args.indexOf("--json");
    expect(jsonIdx).toBeGreaterThan(-1);
    // Body must contain exactly the supplied field — nothing injected that
    // would overwrite notes/status/due on the server.
    // Compare the JSON text passed directly on every platform.
    expect(args[jsonIdx + 1]).toBe(JSON.stringify({ title: "New title" }));
  });

  it("no separate *_patch tools remain (one safe update verb per resource)", () => {
    expect(byName.has("tasks_tasks_patch")).toBe(false);
    expect(byName.has("tasks_tasklists_patch")).toBe(false);
  });
});

// ── Calendar event updates use patch semantics ───────────────────────────
// The Calendar API's events.update (PUT) always replaces the entire event
// and rejects bodies missing required event fields (e.g. "Missing end
// time"), so partial calls through the old verb failed. The tool routes to
// events.patch instead, where only supplied fields change.

describe("calendar_events_update (patch semantics)", () => {
  const tool = SERVICE_TOOLS["calendar"].find((t) => t.name === "calendar_events_update")!;

  it("routes to the patch verb", () => {
    expect(tool.command).toEqual(["calendar", "events", "patch"]);
  });

  it("all body fields are optional, so partial updates are schema-valid", () => {
    for (const p of tool.bodyParams!) {
      expect(p.required, `${p.name} must be optional`).toBe(false);
    }
  });

  it("a summary-only call sends only summary in the body (start/end not required)", () => {
    const args = buildArgs(tool, {
      calendarId: "primary",
      eventId: "evt123",
      summary: "New title",
    });
    expect(args.slice(0, 3)).toEqual(["calendar", "events", "patch"]);
    const jsonIdx = args.indexOf("--json");
    expect(jsonIdx).toBeGreaterThan(-1);
    // Body must contain exactly the supplied field — start/end/description
    // stay untouched on the server.
    // Compare the JSON text passed directly on every platform.
    expect(args[jsonIdx + 1]).toBe(JSON.stringify({ summary: "New title" }));
  });
});

// ── Calendar attendees + sendUpdates ─────────────────────────────────────
// calendar_events_insert/update previously had no way to invite anyone: the
// request body accepts `attendees` and the real API only emails them when
// `sendUpdates` is set on the request — neither was exposed, so an event
// created through this tool never notified its guests.

describe("calendar attendees + sendUpdates", () => {
  const insertTool = SERVICE_TOOLS["calendar"].find((t) => t.name === "calendar_events_insert")!;
  const updateTool = SERVICE_TOOLS["calendar"].find((t) => t.name === "calendar_events_update")!;

  it("insert and update both declare an optional 'attendees' bodyParam", () => {
    for (const tool of [insertTool, updateTool]) {
      const attendees = tool.bodyParams!.find((p) => p.name === "attendees");
      expect(attendees, `${tool.name} should declare 'attendees'`).toBeDefined();
      expect(attendees!.required).toBe(false);
      expect(attendees!.type).toBe("string");
    }
  });

  it("insert and update both declare an optional 'sendUpdates' param (query, not body)", () => {
    for (const tool of [insertTool, updateTool]) {
      const sendUpdates = tool.params.find((p) => p.name === "sendUpdates");
      expect(sendUpdates, `${tool.name} should declare 'sendUpdates'`).toBeDefined();
      expect(sendUpdates!.required).toBe(false);
      expect(tool.bodyParams!.find((p) => p.name === "sendUpdates")).toBeUndefined();
    }
  });

  it("a JSON-string attendees value is parsed into a real array in the request body", () => {
    const args = buildArgs(insertTool, {
      calendarId: "primary",
      summary: "Standup",
      start: '{"dateTime":"2026-03-10T10:00:00-07:00"}',
      end: '{"dateTime":"2026-03-10T10:30:00-07:00"}',
      attendees: '[{"email":"a@x.com"},{"email":"b@x.com","optional":true}]',
    });
    const jsonIdx = args.indexOf("--json");
    expect(jsonIdx).toBeGreaterThan(-1);
    // Compare the complete JSON text.
    expect(args[jsonIdx + 1]).toBe(
      JSON.stringify({
        summary: "Standup",
        start: { dateTime: "2026-03-10T10:00:00-07:00" },
        end: { dateTime: "2026-03-10T10:30:00-07:00" },
        attendees: [{ email: "a@x.com" }, { email: "b@x.com", optional: true }],
      }),
    );
  });

  it("sendUpdates lands in --params, never in the --json body", () => {
    const args = buildArgs(updateTool, {
      calendarId: "primary",
      eventId: "evt123",
      attendees: '[{"email":"a@x.com"}]',
      sendUpdates: "all",
    });
    const paramsIdx = args.indexOf("--params");
    const jsonIdx = args.indexOf("--json");
    expect(args[paramsIdx + 1]).toBe(
      JSON.stringify({ sendUpdates: "all", calendarId: "primary", eventId: "evt123" })
    );
    expect(args[jsonIdx + 1]).toBe(JSON.stringify({ attendees: [{ email: "a@x.com" }] }));
  });

  it("both tools constrain sendUpdates to the closed set Google accepts", () => {
    // Pins the real tools, not just buildZodSchema's enum branch. Without this
    // the enum could be dropped from either definition and index.test.ts would
    // still pass on its synthetic tool.
    for (const tool of [insertTool, updateTool]) {
      const sendUpdates = tool.params.find((p) => p.name === "sendUpdates")!;
      expect(sendUpdates.enum, `${tool.name} should constrain 'sendUpdates'`).toEqual([
        "all",
        "externalOnly",
        "none",
      ]);
      const schema = buildZodSchema(tool);
      expect(schema.sendUpdates.safeParse("all").success).toBe(true);
      expect(schema.sendUpdates.safeParse("everyone").success).toBe(false);
    }
  });

  it("update is not marked idempotent — a retry with sendUpdates re-emails attendees", () => {
    // The tool patches, so the event state is idempotent, but the notification
    // is not: "all"/"externalOnly" sends mail on every call. A client reading
    // idempotentHint as permission to retry would mail attendees twice.
    expect(updateTool.idempotent).toBeUndefined();
    expect(buildAnnotations(updateTool).idempotentHint).toBe(false);
  });

  it("omitting attendees/sendUpdates keeps existing insert/update calls unchanged", () => {
    // Regression guard: a caller that never passes the new fields must see
    // the exact same body as before this change.
    const args = buildArgs(updateTool, {
      calendarId: "primary",
      eventId: "evt123",
      summary: "New title",
    });
    const jsonIdx = args.indexOf("--json");
    expect(args[jsonIdx + 1]).toBe(JSON.stringify({ summary: "New title" }));
  });
});

// Google's default for an omitted sendUpdates is externalOnly, which emails
// every guest outside Google Calendar. The README and the tool descriptions
// promise no email by default, so the server has to send "none" itself.
describe("calendar writes send no email unless asked", () => {
  const writes = SERVICE_TOOLS["calendar"].filter((t) => !t.readOnly);
  const paramsOf = (tool: ToolDef, args: Record<string, unknown>) => {
    const cli = buildArgs(tool, args);
    return JSON.parse(cli[cli.indexOf("--params") + 1]);
  };

  it("covers insert, update and delete", () => {
    expect(writes.map((t) => t.name).sort()).toEqual([
      "calendar_events_delete", "calendar_events_insert", "calendar_events_update",
    ]);
  });

  it("sends sendUpdates=none when the caller omits it, and the caller's value otherwise", () => {
    for (const tool of writes) {
      expect(paramsOf(tool, { calendarId: "primary" }).sendUpdates, tool.name).toBe("none");
      expect(paramsOf(tool, { calendarId: "primary", sendUpdates: "all" }).sendUpdates, tool.name).toBe("all");
    }
  });
});

describe("drive sharing, moving and trashing", () => {
  const byName = (name: string) => SERVICE_TOOLS["drive"].find((t) => t.name === name)!;

  it("drive_permissions_create reaches shared-drive files and can skip the notification email", () => {
    const args = buildArgs(byName("drive_permissions_create"), {
      fileId: "f1", role: "reader", type: "user", emailAddress: "a@example.com", sendNotificationEmail: false,
    });
    expect(JSON.parse(args[args.indexOf("--params") + 1])).toEqual({
      supportsAllDrives: true, fileId: "f1", sendNotificationEmail: false,
    });
  });

  it("drive_permissions_create sends the domain a domain share needs, and refuses role owner", () => {
    const tool = byName("drive_permissions_create");
    const args = buildArgs(tool, { fileId: "f1", role: "reader", type: "domain", domain: "example.com" });
    expect(JSON.parse(args[args.indexOf("--json") + 1])).toEqual({ role: "reader", type: "domain", domain: "example.com" });
    expect(buildZodSchema(tool).role.safeParse("owner").success).toBe(false);
  });

  it("every Drive tool on files or permissions sends supportsAllDrives, except export, which has no such parameter", () => {
    for (const tool of SERVICE_TOOLS["drive"]) {
      if (!["files", "permissions"].includes(tool.command[1]) || tool.name === "drive_files_export") continue;
      expect(tool.defaultParams?.supportsAllDrives, tool.name).toBe(true);
    }
  });

  it("drive_files_update moves with query params and trashes with a body field", () => {
    const args = buildArgs(byName("drive_files_update"), {
      fileId: "f1", addParents: "new", removeParents: "old", trashed: true,
    });
    expect(JSON.parse(args[args.indexOf("--params") + 1])).toEqual({
      supportsAllDrives: true, fileId: "f1", addParents: "new", removeParents: "old",
    });
    expect(JSON.parse(args[args.indexOf("--json") + 1])).toEqual({ trashed: true });
  });
});

describe("listing past the first page", () => {
  // The only list or search methods here whose API has no page token.
  const UNPAGED = ["people_people_searchContacts"];

  it("every list tool accepts a pageToken", () => {
    const lists = getToolsForServices(ALL_SERVICES).filter((t) => /_(list|searchContacts)$/.test(t.name));
    expect(lists.length).toBeGreaterThan(8);
    for (const tool of lists) {
      expect(tool.params.some((p) => p.name === "pageToken"), tool.name).toBe(!UNPAGED.includes(tool.name));
    }
  });
});

describe("gmail_messages_list labelIds", () => {
  const tool = SERVICE_TOOLS["gmail"].find((t) => t.name === "gmail_messages_list")!;

  it("sends one value per label from a single ID, a comma list or a JSON array", () => {
    for (const [given, sent] of [
      ["INBOX", ["INBOX"]],
      ["INBOX, UNREAD", ["INBOX", "UNREAD"]],
      ['["INBOX","UNREAD"]', ["INBOX", "UNREAD"]],
    ] as const) {
      const args = buildArgs(tool, { userId: "me", labelIds: given });
      expect(JSON.parse(args[args.indexOf("--params") + 1]).labelIds, given).toEqual(sent);
    }
  });
});

// ── drive_permissions_list: shared drives + grantee identification ───────
// Two silent-failure modes, both invisible unless something asserts on the
// generated --params. Without defaultParams the shared-drive flag never
// reaches the CLI, so listing permissions fails on exactly the shared-drive
// files the other drive tools can already read. Without a declared `fields`
// param buildArgs discards the caller's field mask, and Drive's default
// permissions response carries only id/type/kind/role — an audit can see
// that a file is shared but not with whom, which is the tool's whole point.

describe("drive_permissions_list (shared drives + grantee fields)", () => {
  const tool = SERVICE_TOOLS["drive"].find((t) => t.name === "drive_permissions_list")!;

  it("sends supportsAllDrives without the caller asking, like drive_files_get", () => {
    const args = buildArgs(tool, { fileId: "file123" });
    const paramsIdx = args.indexOf("--params");
    expect(paramsIdx).toBeGreaterThan(-1);
    // Compare the JSON text passed directly on every platform.
    expect(args[paramsIdx + 1]).toBe(
      JSON.stringify({ supportsAllDrives: true, fileId: "file123" }),
    );
  });

  it("declares fields as an optional param — undeclared params are discarded", () => {
    const fields = tool.params.find((p) => p.name === "fields");
    expect(fields, "drive_permissions_list should declare 'fields'").toBeDefined();
    expect(fields!.required).toBe(false);
    expect(fields!.type).toBe("string");
  });

  it("passes a caller's field mask through, so grantees can be identified", () => {
    const fields = "nextPageToken,permissions(id,type,role,emailAddress,domain)";
    const args = buildArgs(tool, { fileId: "file123", fields });
    const paramsIdx = args.indexOf("--params");
    expect(args[paramsIdx + 1]).toBe(
      JSON.stringify({ supportsAllDrives: true, fileId: "file123", fields }),
    );
  });

  it("keeps pagination working alongside the injected default", () => {
    const args = buildArgs(tool, { fileId: "file123", pageSize: 100, pageToken: "tok" });
    const paramsIdx = args.indexOf("--params");
    expect(args[paramsIdx + 1]).toBe(
      JSON.stringify({
        supportsAllDrives: true,
        fileId: "file123",
        pageSize: 100,
        pageToken: "tok",
      }),
    );
  });
});

// ── drive_permissions_update/delete: shared drives ────────────────────────
// Same silent-failure mode #56 fixed on drive_permissions_list: without
// defaultParams, supportsAllDrives never reaches the CLI, so these two tools
// would fail on exactly the shared-drive files the other drive tools already
// handle. Asserted directly here instead of relying on generic buildArgs
// coverage, since nothing else pins that *this* tool carries the default.

describe("drive_permissions_update (shared drives)", () => {
  const tool = SERVICE_TOOLS["drive"].find((t) => t.name === "drive_permissions_update")!;

  it("sends supportsAllDrives without the caller asking, like drive_permissions_list", () => {
    const args = buildArgs(tool, { fileId: "file123", permissionId: "perm456", role: "writer" });
    const paramsIdx = args.indexOf("--params");
    expect(paramsIdx).toBeGreaterThan(-1);
    // Compare the JSON text passed directly on every platform.
    expect(args[paramsIdx + 1]).toBe(
      JSON.stringify({ supportsAllDrives: true, fileId: "file123", permissionId: "perm456" }),
    );
    const jsonIdx = args.indexOf("--json");
    expect(args[jsonIdx + 1]).toBe(JSON.stringify({ role: "writer" }));
  });

  it("declares fields as an optional param — undeclared params are discarded", () => {
    const fields = tool.params.find((p) => p.name === "fields");
    expect(fields, "drive_permissions_update should declare 'fields'").toBeDefined();
    expect(fields!.required).toBe(false);
    expect(fields!.type).toBe("string");
  });

  it("passes a caller's field mask through alongside the injected default", () => {
    const args = buildArgs(tool, {
      fileId: "file123",
      permissionId: "perm456",
      fields: "id,role,emailAddress",
      role: "reader",
    });
    const paramsIdx = args.indexOf("--params");
    expect(args[paramsIdx + 1]).toBe(
      JSON.stringify({
        supportsAllDrives: true,
        fileId: "file123",
        permissionId: "perm456",
        fields: "id,role,emailAddress",
      }),
    );
  });
});

describe("drive_permissions_delete (shared drives)", () => {
  const tool = SERVICE_TOOLS["drive"].find((t) => t.name === "drive_permissions_delete")!;

  it("sends supportsAllDrives without the caller asking, like drive_permissions_list", () => {
    const args = buildArgs(tool, { fileId: "file123", permissionId: "perm456" });
    const paramsIdx = args.indexOf("--params");
    expect(paramsIdx).toBeGreaterThan(-1);
    expect(args[paramsIdx + 1]).toBe(
      JSON.stringify({ supportsAllDrives: true, fileId: "file123", permissionId: "perm456" }),
    );
    // Delete has no request body — nothing should be sent via --json.
    expect(args.indexOf("--json")).toBe(-1);
  });
});

// ── Drive comments/replies: fields is mandatory for comments, not replies ──
// developers.google.com/workspace/drive/api/guides/manage-comments states
// this explicitly: "For all methods (excluding delete) on the comments
// resource, you must set the fields system parameter... If you omit the
// fields parameter, the method returns an error." Confirmed directly against
// `gws schema drive.comments.*`/`drive.replies.*`: only comments.list/get/
// create/update carry "Required: The fields parameter must be set" in their
// description; none of the replies.* methods do. Getting this backwards in
// either direction is a real, silent functional gap: too strict on replies
// blocks a valid no-fields call, too loose on comments ships a tool that
// always 400s unless the caller happens to pass fields anyway.

describe("drive comments tools require fields; drive replies tools don't", () => {
  const driveByName = new Map(SERVICE_TOOLS["drive"].map((t) => [t.name, t]));
  const commentsToolsNeedingFields = ["drive_comments_list", "drive_comments_get", "drive_comments_create", "drive_comments_update"];
  const repliesTools = ["drive_replies_list", "drive_replies_get", "drive_replies_create", "drive_replies_update"];

  it("every comments.* method except delete requires fields", () => {
    for (const name of commentsToolsNeedingFields) {
      const tool = driveByName.get(name)!;
      const fields = tool.params.find((p) => p.name === "fields");
      expect(fields, `${name} should declare 'fields'`).toBeDefined();
      expect(fields!.required, `${name}'s fields param should be required`).toBe(true);
    }
  });

  it("drive_comments_delete declares no fields param at all — delete has no response body to select fields from", () => {
    const tool = driveByName.get("drive_comments_delete")!;
    expect(tool.params.find((p) => p.name === "fields")).toBeUndefined();
  });

  it("no replies.* method requires fields", () => {
    for (const name of repliesTools) {
      const tool = driveByName.get(name)!;
      const fields = tool.params.find((p) => p.name === "fields");
      // fields is still offered (useful for trimming the response), just not required.
      expect(fields, `${name} should declare 'fields'`).toBeDefined();
      expect(fields!.required, `${name}'s fields param should be optional`).toBe(false);
    }
  });

  it("omitting fields on a required-fields comments tool is a schema-level rejection, not a runtime surprise", () => {
    const tool = driveByName.get("drive_comments_list")!;
    const schema = z.object(buildZodSchema(tool));
    expect(schema.safeParse({ fileId: "file123" }).success).toBe(false);
    expect(schema.safeParse({ fileId: "file123", fields: "comments(id)" }).success).toBe(true);
  });
});

describe("drive_replies_create (resolve/reopen)", () => {
  const tool = SERVICE_TOOLS["drive"].find((t) => t.name === "drive_replies_create")!;

  it("constrains action to resolve/reopen — pins the real tool, not just buildZodSchema's enum branch", () => {
    const action = tool.bodyParams!.find((p) => p.name === "action")!;
    expect(action.enum).toEqual(["resolve", "reopen"]);

    const schema = buildZodSchema(tool);
    expect(schema.action.safeParse("resolve").success).toBe(true);
    expect(schema.action.safeParse("reopen").success).toBe(true);
    expect(schema.action.safeParse("close").success).toBe(false);
    // Optional still holds: a plain text reply with no action is valid.
    expect(schema.action.safeParse(undefined).success).toBe(true);
  });

  it("sends action through to the request body, alongside content", () => {
    const args = buildArgs(tool, { fileId: "file123", commentId: "c1", action: "resolve", content: "done" });
    const jsonIdx = args.indexOf("--json");
    expect(args[jsonIdx + 1]).toBe(JSON.stringify({ content: "done", action: "resolve" }));
  });

  it("is additive, not destructive — resolving/reopening doesn't block replies or hide anything server-side", () => {
    // Judgment call, stated explicitly so it can be argued with: matches
    // gmail_threads_modify's TRASH-label reasoning (a reversible state flag),
    // not a data-loss operation.
    const a = buildAnnotations(tool);
    expect(a.readOnlyHint).toBe(false);
    expect(a.destructiveHint).toBe(false);
  });
});

// ── People (Contacts): field masks required despite the schema flag ──────
// The People API's own Discovery schema marks personFields/readMask/
// updatePersonFields as required:false, but their *description* text says
// "Required," and people.people.get's method description states outright
// "The request returns a 400 error if 'personFields' is not specified" —
// confirmed live. Same asymmetry lesson as #61's Drive comments fields
// requirement, encoded differently in this API's schema: trust the prose,
// not just the machine-readable flag.

describe("people field masks are required despite the schema's own required:false flag", () => {
  const peopleByName = new Map(SERVICE_TOOLS["people"].map((t) => [t.name, t]));

  it("people_people_get requires personFields", () => {
    const tool = peopleByName.get("people_people_get")!;
    const personFields = tool.params.find((p) => p.name === "personFields")!;
    expect(personFields.required).toBe(true);
  });

  it("people_people_searchContacts requires readMask", () => {
    const tool = peopleByName.get("people_people_searchContacts")!;
    const readMask = tool.params.find((p) => p.name === "readMask")!;
    expect(readMask.required).toBe(true);
  });

  it("people_people_updateContact requires updatePersonFields but not personFields (response-shaping only)", () => {
    const tool = peopleByName.get("people_people_updateContact")!;
    const updatePersonFields = tool.params.find((p) => p.name === "updatePersonFields")!;
    expect(updatePersonFields.required).toBe(true);
  });

  it("people_connections_list requires personFields", () => {
    const tool = peopleByName.get("people_connections_list")!;
    const personFields = tool.params.find((p) => p.name === "personFields")!;
    expect(personFields.required).toBe(true);
  });

  it("people_people_createContact's personFields is genuinely optional — it only shapes the response, not what's written", () => {
    const tool = peopleByName.get("people_people_createContact")!;
    const personFields = tool.params.find((p) => p.name === "personFields")!;
    expect(personFields.required).toBe(false);
  });

  it("omitting personFields on people_people_get is a schema-level rejection", () => {
    const tool = peopleByName.get("people_people_get")!;
    const schema = z.object(buildZodSchema(tool));
    expect(schema.safeParse({ resourceName: "people/me" }).success).toBe(false);
    expect(schema.safeParse({ resourceName: "people/me", personFields: "names" }).success).toBe(true);
  });
});

describe("people_connections_list (locked resourceName + sortOrder)", () => {
  const tool = SERVICE_TOOLS["people"].find((t) => t.name === "people_connections_list")!;

  it("constrains resourceName to people/me — pins the real tool, not just buildZodSchema's enum branch", () => {
    const resourceName = tool.params.find((p) => p.name === "resourceName")!;
    expect(resourceName.enum).toEqual(["people/me"]);

    const schema = buildZodSchema(tool);
    expect(schema.resourceName.safeParse("people/me").success).toBe(true);
    expect(schema.resourceName.safeParse("people/c12345").success).toBe(false);
  });

  it("constrains sortOrder to the four real values Google documents", () => {
    const sortOrder = tool.params.find((p) => p.name === "sortOrder")!;
    expect(sortOrder.enum).toEqual([
      "LAST_MODIFIED_ASCENDING",
      "LAST_MODIFIED_DESCENDING",
      "FIRST_NAME_ASCENDING",
      "LAST_NAME_ASCENDING",
    ]);

    const schema = buildZodSchema(tool);
    expect(schema.sortOrder.safeParse("FIRST_NAME_ASCENDING").success).toBe(true);
    expect(schema.sortOrder.safeParse("RANDOM").success).toBe(false);
    // Optional still holds.
    expect(schema.sortOrder.safeParse(undefined).success).toBe(true);
  });

  it("sends the locked resourceName and personFields through buildArgs", () => {
    const args = buildArgs(tool, { resourceName: "people/me", personFields: "names,emailAddresses" });
    const paramsIdx = args.indexOf("--params");
    expect(args[paramsIdx + 1]).toBe(
      JSON.stringify({ resourceName: "people/me", personFields: "names,emailAddresses" }),
    );
  });

  it("routes to gws people people connections list (4 segments) — connections is nested under people, not top-level", () => {
    // Live-verified bug: `gws people connections list` doesn't exist at all
    // ("unrecognized subcommand 'connections'") — `gws people --help` only
    // lists contactGroups/otherContacts/people as top-level resources.
    // connections is a sub-resource of `people people`, confirmed via
    // `gws people people --help`.
    expect(tool.command).toEqual(["people", "people", "connections", "list"]);
  });
});

// ── createContact/updateContact: no "person" wrapper ──────────────────────
// Live-verified bug: the original design declared a single `person`
// bodyParam holding the whole Person object as a JSON string. buildArgs
// nests every bodyParam under its own name, so that produced
// `--json '{"person": {...}}'` — the real API rejects this outright
// ("person: Unknown property. Valid properties: [...]"), because Person
// fields belong directly at the body's top level, with no wrapper key.
// Fixed by declaring each writable field (names/emailAddresses/
// phoneNumbers/organizations/etag) as its own bodyParam, so buildArgs nests
// each one under its own real top-level API field name instead of one
// synthetic "person" container.

describe("people_people_createContact / updateContact have no person wrapper", () => {
  it("createContact sends Person fields directly at the body's top level", () => {
    const tool = SERVICE_TOOLS["people"].find((t) => t.name === "people_people_createContact")!;
    const args = buildArgs(tool, {
      names: '[{"givenName":"Jane"}]',
      emailAddresses: '[{"value":"jane@example.com"}]',
    });
    const jsonIdx = args.indexOf("--json");
    expect(args[jsonIdx + 1]).toBe(
      JSON.stringify({ names: [{ givenName: "Jane" }], emailAddresses: [{ value: "jane@example.com" }] }),
    );
    // The regression this pins: no "person" key anywhere in the body.
    expect(args[jsonIdx + 1]).not.toContain("\"person\"");
  });

  it("updateContact sends etag and Person fields directly at the body's top level", () => {
    const tool = SERVICE_TOOLS["people"].find((t) => t.name === "people_people_updateContact")!;
    const args = buildArgs(tool, {
      resourceName: "people/c1",
      updatePersonFields: "names",
      etag: "abc123",
      names: '[{"givenName":"Jane"}]',
    });
    const jsonIdx = args.indexOf("--json");
    expect(args[jsonIdx + 1]).toBe(
      JSON.stringify({ etag: "abc123", names: [{ givenName: "Jane" }] }),
    );
    expect(args[jsonIdx + 1]).not.toContain("\"person\"");
  });

  it("updateContact requires etag as its own bodyParam", () => {
    const tool = SERVICE_TOOLS["people"].find((t) => t.name === "people_people_updateContact")!;
    const etag = tool.bodyParams!.find((p) => p.name === "etag")!;
    expect(etag, "should declare 'etag'").toBeDefined();
    expect(etag.required).toBe(true);
  });
});

describe("people_people_updateContact / deleteContact classification", () => {
  it("updateContact matches drive_permissions_update/drive_files_update: destructive AND idempotent", () => {
    const tool = SERVICE_TOOLS["people"].find((t) => t.name === "people_people_updateContact")!;
    const a = buildAnnotations(tool);
    expect(a.destructiveHint).toBe(true);
    expect(a.idempotentHint).toBe(true);
  });

  it("deleteContact matches drive_files_delete/drive_comments_delete: destructive AND idempotent", () => {
    const tool = SERVICE_TOOLS["people"].find((t) => t.name === "people_people_deleteContact")!;
    const a = buildAnnotations(tool);
    expect(a.destructiveHint).toBe(true);
    expect(a.idempotentHint).toBe(true);
  });

  it("createContact is additive and non-idempotent, like every other *_create tool", () => {
    const tool = SERVICE_TOOLS["people"].find((t) => t.name === "people_people_createContact")!;
    const a = buildAnnotations(tool);
    expect(a.readOnlyHint).toBe(false);
    expect(a.destructiveHint).toBe(false);
    expect(a.idempotentHint).toBe(false);
  });
});

// ── Tool annotations (issue #5) ──────────────────────────────────────────

describe("buildAnnotations mapping", () => {
  const mk = (flags: Partial<ToolDef>): ToolDef => ({
    name: "x",
    description: "x",
    command: ["x"],
    params: [],
    ...flags,
  });

  it("readOnly:true -> read hints only, no destructiveHint or idempotentHint", () => {
    const a = buildAnnotations(mk({ readOnly: true }));
    expect(a).toEqual({ readOnlyHint: true, openWorldHint: true });
    expect(a.destructiveHint).toBeUndefined();
    // The spec ignores idempotentHint on a read, same rule as destructiveHint.
    expect(a.idempotentHint).toBeUndefined();
  });

  it("destructive:true -> destructive write, non-idempotent unless flagged", () => {
    const a = buildAnnotations(mk({ destructive: true }));
    expect(a).toEqual({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    });
  });

  it("destructive + idempotent -> idempotentHint: true", () => {
    const a = buildAnnotations(mk({ destructive: true, idempotent: true }));
    expect(a.idempotentHint).toBe(true);
    expect(a.destructiveHint).toBe(true);
  });

  it("no flags (additive write) -> explicit destructiveHint and idempotentHint", () => {
    const a = buildAnnotations(mk({}));
    expect(a).toEqual({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    });
    // Not `undefined`: the MCP default for destructiveHint is true, so an
    // omitted hint advertises an additive write as destructive.
    expect(a.destructiveHint).toBe(false);
  });

  it("additive + idempotent -> idempotentHint: true", () => {
    const a = buildAnnotations(mk({ idempotent: true }));
    expect(a.idempotentHint).toBe(true);
    expect(a.destructiveHint).toBe(false);
  });

  it("readOnly wins if both flags are set (defensive)", () => {
    const a = buildAnnotations(mk({ readOnly: true, destructive: true }));
    expect(a).toEqual({ readOnlyHint: true, openWorldHint: true });
  });

  it("openWorldHint is true on every branch", () => {
    for (const flags of [{ readOnly: true }, { destructive: true }, {}, { idempotent: true }]) {
      expect(buildAnnotations(mk(flags)).openWorldHint).toBe(true);
    }
  });
});

describe("tool annotation classifications", () => {
  const allTools = getToolsForServices(ALL_SERVICES);
  const byName = new Map(allTools.map((t) => [t.name, t]));

  it("every *_list and *_get tool is read-only", () => {
    const reads = allTools.filter(
      (t) => t.name.endsWith("_list") || t.name.endsWith("_get"),
    );
    expect(reads.length).toBeGreaterThan(0);
    for (const tool of reads) {
      const a = buildAnnotations(tool);
      expect(a.readOnlyHint, `${tool.name} should be readOnlyHint:true`).toBe(true);
      expect(a.destructiveHint, `${tool.name} should not be destructive`).toBeUndefined();
      // destructiveHint is ignored by the spec when readOnlyHint is true.
    }
  });

  it("every *_delete tool is destructive", () => {
    const deletes = allTools.filter((t) => t.name.endsWith("_delete"));
    expect(deletes.length).toBeGreaterThan(0);
    for (const tool of deletes) {
      const a = buildAnnotations(tool);
      expect(a.readOnlyHint, `${tool.name} should be readOnlyHint:false`).toBe(false);
      expect(a.destructiveHint, `${tool.name} should be destructiveHint:true`).toBe(true);
    }
  });

  it("named destructive tools carry destructiveHint:true", () => {
    const expectDestructive = [
      "drive_files_delete",
      "calendar_events_delete",
      "docs_batchUpdate",
      "slides_batchUpdate",
      "sheets_batchUpdate",
      "drive_permissions_delete",
      "drive_permissions_update",
      "drive_comments_update",
      "drive_comments_delete",
      "drive_replies_update",
      "drive_replies_delete",
      "tasks_tasklists_delete",
      "tasks_tasks_delete",
      "tasks_tasks_clear",
    ];
    for (const name of expectDestructive) {
      const tool = byName.get(name)!;
      expect(tool, `${name} should exist`).toBeDefined();
      expect(buildAnnotations(tool).destructiveHint, name).toBe(true);
    }
  });

  it("named read tools carry readOnlyHint:true", () => {
    const expectReadOnly = [
      "drive_files_list", "drive_files_get", "drive_files_export", "drive_permissions_list",
      "drive_comments_list", "drive_comments_get", "drive_replies_list", "drive_replies_get",
      "sheets_get", "sheets_values_get",
      "calendar_events_list", "calendar_events_get", "calendar_freebusy_query",
      "docs_get",
      "slides_get", "slides_pages_get", "slides_pages_getThumbnail",
      "gmail_messages_list", "gmail_messages_get", "gmail_threads_list", "gmail_threads_get",
      "tasks_tasklists_list", "tasks_tasklists_get", "tasks_tasks_list", "tasks_tasks_get",
    ];
    for (const name of expectReadOnly) {
      const tool = byName.get(name)!;
      expect(tool, `${name} should exist`).toBeDefined();
      expect(buildAnnotations(tool).readOnlyHint, name).toBe(true);
    }
  });

  it("additive writes are readOnlyHint:false with an explicit destructiveHint:false", () => {
    const expectAdditive = [
      "drive_files_create", "drive_files_copy", "drive_permissions_create",
      "drive_comments_create", "drive_replies_create",
      "sheets_values_append",
      "calendar_events_insert",
      "docs_create",
      "slides_create",
      "tasks_tasklists_insert", "tasks_tasklists_update",
      "tasks_tasks_insert", "tasks_tasks_update", "tasks_tasks_move",
    ];
    for (const name of expectAdditive) {
      const tool = byName.get(name)!;
      const a = buildAnnotations(tool);
      expect(a.readOnlyHint, name).toBe(false);
      expect(a.destructiveHint, name).toBe(false);
    }
  });

  it("overwriting updates are destructive writes, like drive_comments_update (#94)", () => {
    // Each replaces user data with no copy kept: cell values, file content
    // (via uploadPath), the whole attendee list (plus cancellation emails).
    const expectOverwrite = ["sheets_values_update", "drive_files_update", "calendar_events_update"];
    for (const name of expectOverwrite) {
      const tool = byName.get(name)!;
      expect(tool, `${name} should exist`).toBeDefined();
      const a = buildAnnotations(tool);
      expect(a.readOnlyHint, name).toBe(false);
      expect(a.destructiveHint, name).toBe(true);
      // tools/list descriptions are what agents read, so they must say why.
      expect(tool.description, name).toMatch(/marked destructive/);
    }
  });

  // Values on main before the overwrite tools became destructive (#94): marking
  // them destructive must not change these, so they are pinned here.
  it("overwrite tools keep their main idempotency: sheets/drive true, calendar false", () => {
    expect(buildAnnotations(byName.get("sheets_values_update")!).idempotentHint).toBe(true);
    expect(buildAnnotations(byName.get("drive_files_update")!).idempotentHint).toBe(true);
    expect(buildAnnotations(byName.get("calendar_events_update")!).idempotentHint).toBe(false);
  });

  it("calendar_events_update sendUpdates says it does not decide who is uninvited", () => {
    const sendUpdates = byName.get("calendar_events_update")!.params.find((p) => p.name === "sendUpdates")!;
    expect(sendUpdates.description).toMatch(/uninvited/);
    expect(sendUpdates.description).toMatch(/email/);
  });

  it("calendar_events_update sends attendees with the no-email default, so the overwrite does not depend on it", () => {
    const args = buildArgs(byName.get("calendar_events_update")!, {
      calendarId: "primary",
      eventId: "evt123",
      attendees: '[{"email":"a@x.com"}]',
    });
    expect(args[args.indexOf("--params") + 1]).toBe(
      JSON.stringify({ sendUpdates: "none", calendarId: "primary", eventId: "evt123" }),
    );
    expect(args[args.indexOf("--json") + 1]).toBe(JSON.stringify({ attendees: [{ email: "a@x.com" }] }));
  });

  it("gmail_threads_modify is a non-destructive write (TRASH is reversible)", () => {
    // Judgment call: this tool can apply the TRASH label, but label changes
    // are reversible, so it stays readOnlyHint:false with destructiveHint:false.
    const tool = byName.get("gmail_threads_modify")!;
    const a = buildAnnotations(tool);
    expect(a.readOnlyHint).toBe(false);
    expect(a.destructiveHint).toBe(false);
  });

  it("completeness: every registry tool carries exactly one classification", () => {
    // No tool can have both flags; every tool yields an explicit readOnlyHint
    // so future additions cannot slip through unclassified.
    for (const tool of allTools) {
      expect(
        !(tool.readOnly && tool.destructive),
        `${tool.name} cannot be both readOnly and destructive`,
      ).toBe(true);
      const a = buildAnnotations(tool);
      expect(typeof a.readOnlyHint, `${tool.name} must declare readOnlyHint`).toBe("boolean");
    }
  });

  it("no write tool leaves destructiveHint to the spec default of true", () => {
    // The regression this pins: an omitted destructiveHint on a write is not
    // neutral. The MCP schema defaults it to true, so the client shows a
    // delete-grade prompt for tools that only create or update.
    const writes = allTools.filter((t) => buildAnnotations(t).readOnlyHint === false);
    expect(writes.length).toBeGreaterThan(0);
    for (const tool of writes) {
      expect(
        typeof buildAnnotations(tool).destructiveHint,
        `${tool.name} is a write and must state destructiveHint explicitly`,
      ).toBe("boolean");
    }
  });

  it("classification counts match the intended split (28 read / 19 destructive / 16 additive)", () => {
    const read = allTools.filter((t) => buildAnnotations(t).readOnlyHint === true).length;
    const destructive = allTools.filter((t) => buildAnnotations(t).destructiveHint === true).length;
    const additive = allTools.filter(
      (t) => buildAnnotations(t).readOnlyHint === false && buildAnnotations(t).destructiveHint === false,
    ).length;
    expect(read).toBe(28);
    expect(destructive).toBe(19);
    expect(additive).toBe(16);
    expect(read + destructive + additive).toBe(allTools.length);
  });
});

// ── Slides service shape ─────────────────────────────────────────────────

describe("slides service shape", () => {
  const slidesTools = SERVICE_TOOLS["slides"];

  it("all tools route to the 'slides' gws service", () => {
    for (const tool of slidesTools) {
      expect(tool.command[0]).toBe("slides");
    }
  });

  it("exposes both presentations and pages resources", () => {
    const resources = new Set(slidesTools.map((t) => t.command[1]));
    expect(resources.has("presentations")).toBe(true);
    // pages is the THIRD command segment, so assert it where it actually lives —
    // the Set above can never contain "pages".
    const pagesTools = slidesTools.filter((t) => t.command[2] === "pages");
    expect(pagesTools.map((t) => t.name).sort()).toEqual(["slides_pages_get", "slides_pages_getThumbnail"]);
  });

  it("requires 'presentationId' on every method except create", () => {
    for (const tool of slidesTools) {
      if (tool.name === "slides_create") continue;
      const presentationIdParam = tool.params.find((p) => p.name === "presentationId");
      expect(presentationIdParam?.required, `${tool.name} should require 'presentationId'`).toBe(true);
    }
  });

  it("requires 'pageObjectId' on both pages methods", () => {
    const pagesOps = slidesTools.filter((t) => t.command[2] === "pages");
    expect(pagesOps.length).toBe(2);
    for (const tool of pagesOps) {
      const pageObjectIdParam = tool.params.find((p) => p.name === "pageObjectId");
      expect(pageObjectIdParam?.required, `${tool.name} should require 'pageObjectId'`).toBe(true);
    }
  });

  it("declares bodyParams on create/batchUpdate and only those", () => {
    const NEEDS_BODY = new Set(["create", "batchUpdate"]);
    for (const tool of slidesTools) {
      const method = tool.command[2];
      const hasBody = Array.isArray(tool.bodyParams) && tool.bodyParams.length > 0;
      if (NEEDS_BODY.has(method)) {
        expect(hasBody, `${tool.name} should declare bodyParams`).toBe(true);
      } else {
        expect(hasBody, `${tool.name} should not declare bodyParams`).toBe(false);
      }
    }
  });
});

// The unit test in executor.test.ts proves literalString works on a synthetic
// ToolDef; this proves the real registry entry carries the flag, which is the
// half a refactor of services.ts would silently drop.
describe("drive_comments_create anchor", () => {
  it("reaches the request body as a string, not a decoded object", () => {
    const tool = getToolsForServices(["drive"]).find((t) => t.name === "drive_comments_create")!;
    const anchor = JSON.stringify({ line: 10 });
    const originalPlatform = process.platform;
    Object.defineProperty(process, "platform", { value: "linux" });
    try {
      const args = buildArgs(tool, { fileId: "f1", fields: "id", content: "hi", anchor });
      expect(JSON.parse(args[args.indexOf("--json") + 1])).toEqual({ content: "hi", anchor });
    } finally {
      Object.defineProperty(process, "platform", { value: originalPlatform });
    }
  });
});

// buildArgs JSON-decodes a body string that parses to an object, array or
// null unless the param is literalString. That is how `requests`, `values`
// and `attendees` reach the API as structures — but on a free-text or scalar
// field it rewrites what the caller typed: a task note "null" became
// `notes: null` (under patch semantics that would clear the note; not verified
// against the live API), and a comment whose text
// was '{"status":"ok"}' was sent as an object. Every body param that is not
// documented as taking JSON must go through verbatim.
describe("free-text body params", () => {
  const scalars = getToolsForServices(ALL_SERVICES).flatMap((tool) =>
    (tool.bodyParams ?? [])
      .filter((p) => p.type === "string" && !/JSON/.test(p.description))
      .map((p) => ({ tool, p })),
  );

  it("covers the free-text fields this test is about", () => {
    const names = scalars.map(({ tool, p }) => `${tool.name}.${p.name}`);
    expect(names).toEqual(expect.arrayContaining([
      "tasks_tasks_update.notes",
      "drive_comments_create.content",
      "calendar_events_update.description",
      "docs_create.title",
    ]));
  });

  for (const value of ["null", '{"status":"ok"}', '["example"]']) {
    it(`sends ${value} verbatim on every scalar body param`, () => {
      const originalPlatform = process.platform;
      Object.defineProperty(process, "platform", { value: "linux" });
      try {
        for (const { tool, p } of scalars) {
          const args = buildArgs(tool, { [p.name]: value });
          const body = JSON.parse(args[args.indexOf("--json") + 1]);
          expect(body[p.name], `${tool.name}.${p.name}`).toBe(value);
        }
      } finally {
        Object.defineProperty(process, "platform", { value: originalPlatform });
      }
    });
  }
});
