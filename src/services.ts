/**
 * Service definitions for gws MCP server.
 *
 * Each service maps to a gws CLI service and defines the subset of
 * resource.method combinations exposed as MCP tools. This curated approach
 * avoids the context bloat problem (200-400 tools) that caused the original
 * gws MCP implementation to be removed.
 */

export interface ToolDef {
  /** MCP tool name, e.g. "drive_files_list" */
  name: string;
  /** Human-readable description */
  description: string;
  /** gws CLI args, e.g. ["drive", "files", "list"] */
  command: string[];
  /** Parameters passed via --params (query/path params) */
  params: ParamDef[];
  /** Parameters passed via --json (request body) */
  bodyParams?: ParamDef[];
  /** Whether this tool accepts a file upload via --upload */
  supportsUpload?: boolean;
  /** Decode the base64url text bodies in a Gmail message or thread response */
  decodeMailBodies?: boolean;
  /** Default params injected into every call (can be overridden by caller) */
  defaultParams?: Record<string, unknown>;
  /**
   * Read-only tool: no side effects on the user's data. Maps to MCP
   * annotation `readOnlyHint: true`. Mutually exclusive with `destructive`.
   */
  readOnly?: boolean;
  /**
   * Destructive write: irreversibly removes or overwrites user data (deletes).
   * Maps to MCP annotations `{ readOnlyHint: false, destructiveHint: true }`.
   * Additive/reversible writes leave this unset and emit an explicit
   * `{ readOnlyHint: false, destructiveHint: false }`.
   */
  destructive?: boolean;
  /**
   * Repeating the call with the same arguments leaves the account in the same
   * state as calling it once. Maps to MCP `idempotentHint`.
   *
   * Patches and deletes qualify; a delete's second call errors but adds no
   * further effect. Creates and appends do not — each call produces another
   * entity. Only meaningful on a write, so reads leave it unset.
   */
  idempotent?: boolean;
}

/** MCP tool annotations derived from a ToolDef's declarative flags. */
export interface ToolAnnotationHints {
  readOnlyHint: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint: boolean;
}

/**
 * Map a ToolDef's declarative flags into MCP `annotations`.
 *
 * Every tool gets an explicit `readOnlyHint` (true for reads, false for any
 * write) so clients always know the side-effect class, and every write gets an
 * explicit `destructiveHint`.
 *
 * The explicit `destructiveHint: false` matters. Per the MCP schema the hint
 * defaults to **true**, so leaving it off an additive write does not mean
 * "non-destructive" — it means the opposite, and the client renders a
 * delete-grade consent prompt for a tool that only creates a draft. Only omit
 * it on a `readOnlyHint: true` tool, where the spec says it is ignored.
 *
 * `openWorldHint` is true on every tool: they all reach Google Workspace,
 * whose state changes independently of this server. That matches the schema
 * default, so stating it changes no client behaviour — it is documentation,
 * and it stops the hint being read as "unset because nobody considered it".
 *
 * `idempotentHint` is the one that carries weight. It defaults to **false**,
 * so unlike `destructiveHint` an omission is the safe direction: a client that
 * assumes a retry is unsafe merely asks again. It is emitted only on writes,
 * matching how `destructiveHint` is omitted on reads where the spec ignores it.
 */
export function buildAnnotations(tool: ToolDef): ToolAnnotationHints {
  if (tool.readOnly) {
    return { readOnlyHint: true, openWorldHint: true };
  }
  if (tool.destructive) {
    return {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: tool.idempotent === true,
      openWorldHint: true,
    };
  }
  // Write-but-additive (or reversible) tool.
  return {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: tool.idempotent === true,
    openWorldHint: true,
  };
}

export interface ParamDef {
  name: string;
  description: string;
  type: "string" | "number" | "boolean";
  required: boolean;
  /** Closed set of accepted values (string params only). Enforced at the tool
   *  boundary via z.enum, so an out-of-set value never reaches the wire. */
  enum?: string[];
  /** Body params only: send the value as the literal string it is. Without
   *  this, buildArgs JSON-parses any string that decodes to an object or array
   *  (how `requests`/`attendees` reach the API as arrays). Set it on every
   *  free-text or scalar field (titles, notes, descriptions, IDs) so text that
   *  happens to parse as JSON — "null", '{"a":1}' — is sent as typed, and on
   *  fields the API itself types as a string holding JSON, e.g. a comment
   *  `anchor`. services.test.ts enforces it for any body param whose
   *  description doesn't mention JSON. */
  literalString?: boolean;
  /** Query params only: the API takes this parameter more than once. The caller
   *  passes one value, a comma-separated list or a JSON array string, and
   *  buildArgs sends an array, which gws expands to repeated query params. */
  repeated?: boolean;
}

const pageToken: ParamDef = { name: "pageToken", description: "nextPageToken from the previous response, to get the next page (repeat the other arguments unchanged)", type: "string", required: false };

// ── Drive ──────────────────────────────────────────────────────────────

// Shared drive defaults — injected automatically so callers never forget
const DRIVE_SHARED_DEFAULTS = { supportsAllDrives: true, includeItemsFromAllDrives: true };
const DRIVE_SHARED_DEFAULTS_NO_INCLUDE = { supportsAllDrives: true };

const driveTools: ToolDef[] = [
  {
    name: "drive_files_list",
    description: "List files in Google Drive. Supports search queries via the 'q' parameter. Shared drive files are included automatically.",
    command: ["drive", "files", "list"],
    params: [
      { name: "q", description: "Search query (e.g. \"name contains 'report'\" or \"mimeType='application/vnd.google-apps.folder'\")", type: "string", required: false },
      { name: "pageSize", description: "Max results per page (1-1000, default 100)", type: "number", required: false },
      { name: "fields", description: "Fields to include (e.g. \"nextPageToken,files(id,name,mimeType)\"; without nextPageToken there is no way to tell that more pages exist)", type: "string", required: false },
      { name: "orderBy", description: "Sort order (e.g. \"modifiedTime desc\")", type: "string", required: false },
      pageToken,
    ],
    defaultParams: DRIVE_SHARED_DEFAULTS,
    readOnly: true,
  },
  {
    name: "drive_files_get",
    description: "Get a file's metadata by ID. Shared drive files are supported automatically.",
    command: ["drive", "files", "get"],
    params: [
      { name: "fileId", description: "The file ID", type: "string", required: true },
      { name: "fields", description: "Fields to include", type: "string", required: false },
    ],
    defaultParams: DRIVE_SHARED_DEFAULTS_NO_INCLUDE,
    readOnly: true,
  },
  {
    name: "drive_files_create",
    description: "Create a new file in Google Drive. Use with bodyParams for metadata and optionally upload a local file.",
    command: ["drive", "files", "create"],
    params: [
      { name: "fields", description: "Fields to return (e.g. \"id,webViewLink\")", type: "string", required: false },
    ],
    bodyParams: [
      { name: "name", description: "File name", type: "string", required: true, literalString: true },
      { name: "mimeType", description: "MIME type (e.g. \"application/vnd.google-apps.document\")", type: "string", required: false, literalString: true },
      { name: "parents", description: "Parent folder IDs (JSON array as string, e.g. '[\"folderId\"]')", type: "string", required: false },
    ],
    supportsUpload: true,
    defaultParams: DRIVE_SHARED_DEFAULTS_NO_INCLUDE,
    // Additive write.
  },
  {
    name: "drive_files_copy",
    description: "Copy a file. Useful for converting formats (e.g. markdown to Google Doc).",
    command: ["drive", "files", "copy"],
    params: [
      { name: "fileId", description: "Source file ID to copy", type: "string", required: true },
      { name: "fields", description: "Fields to return", type: "string", required: false },
    ],
    bodyParams: [
      { name: "name", description: "Name for the copy", type: "string", required: true, literalString: true },
      { name: "mimeType", description: "Target MIME type for conversion", type: "string", required: false, literalString: true },
      { name: "parents", description: "Parent folder IDs (JSON array as string)", type: "string", required: false },
    ],
    defaultParams: DRIVE_SHARED_DEFAULTS_NO_INCLUDE,
  },
  {
    name: "drive_files_update",
    description: "Update a file's metadata or content, move it between folders (addParents/removeParents), or move it to the trash (trashed: true, reversible). An uploadPath replaces the file's content and no copy of the old content is kept. Because it can do that, the whole tool is marked destructive, including calls without uploadPath.",
    command: ["drive", "files", "update"],
    params: [
      { name: "fileId", description: "The file ID to update", type: "string", required: true },
      { name: "addParents", description: "Folder ID to move the file into. Pass the current folder as removeParents in the same call", type: "string", required: false },
      { name: "removeParents", description: "Folder ID to move the file out of (get it from drive_files_get with fields \"parents\")", type: "string", required: false },
      { name: "fields", description: "Fields to return", type: "string", required: false },
    ],
    bodyParams: [
      { name: "name", description: "New file name", type: "string", required: false, literalString: true },
      { name: "mimeType", description: "New MIME type", type: "string", required: false, literalString: true },
      { name: "trashed", description: "true moves the file to the trash, false restores it. Only the file's owner can trash it", type: "boolean", required: false },
    ],
    supportsUpload: true,
    defaultParams: DRIVE_SHARED_DEFAULTS_NO_INCLUDE,
    // destructive: with uploadPath this replaces the file's content.
    destructive: true,
    idempotent: true,
  },
  {
    name: "drive_files_delete",
    description: "Permanently delete a file, skipping the trash. Deleting a folder also deletes everything in it that you own. There is no undo; to remove a file reversibly, use drive_files_update with trashed: true.",
    command: ["drive", "files", "delete"],
    params: [
      { name: "fileId", description: "The file ID to delete", type: "string", required: true },
    ],
    defaultParams: DRIVE_SHARED_DEFAULTS_NO_INCLUDE,
    destructive: true,
    idempotent: true,
  },
  {
    name: "drive_files_export",
    description: "Export a Google Workspace file (Doc, Sheet, Slide) to a specific format. Returns JSON with export metadata. Use drive_files_download for automatic export with content returned inline.",
    command: ["drive", "files", "export"],
    params: [
      { name: "fileId", description: "The Google Workspace file ID to export", type: "string", required: true },
      { name: "mimeType", description: "Export format: text/plain, text/csv, application/pdf, application/vnd.openxmlformats-officedocument.wordprocessingml.document (docx), application/vnd.openxmlformats-officedocument.spreadsheetml.sheet (xlsx)", type: "string", required: true },
    ],
    readOnly: true,
  },
  {
    name: "drive_permissions_create",
    description: "Share a file by creating a permission. Sharing with a user or group sends them a notification email unless sendNotificationEmail is false. Ownership can't be granted here; use the drive_permissions_*Ownership* tools.",
    command: ["drive", "permissions", "create"],
    params: [
      { name: "fileId", description: "The file ID to share", type: "string", required: true },
      { name: "sendNotificationEmail", description: "Whether to email the user or group about the share (Google's default: true). Not allowed when type is domain or anyone", type: "boolean", required: false },
      { name: "emailMessage", description: "Custom message for the notification email", type: "string", required: false },
      { name: "fields", description: "Fields to return (e.g. \"id,role,type,emailAddress\")", type: "string", required: false },
    ],
    bodyParams: [
      // No "owner": the API rejects it here without transferOwnership, which
      // only the dedicated ownership tools send.
      { name: "role", description: "Permission role (organizer and fileOrganizer apply to shared drives only)", type: "string", required: true, enum: ["organizer", "fileOrganizer", "writer", "commenter", "reader"], literalString: true },
      { name: "type", description: "Grantee type. \"anyone\" makes the file available to anyone with the link", type: "string", required: true, enum: ["user", "group", "domain", "anyone"], literalString: true },
      { name: "emailAddress", description: "Email of user/group (required for user/group type)", type: "string", required: false, literalString: true },
      { name: "domain", description: "Domain to share with, e.g. \"example.com\" (required for domain type)", type: "string", required: false, literalString: true },
    ],
    defaultParams: DRIVE_SHARED_DEFAULTS_NO_INCLUDE,
  },
  {
    name: "drive_permissions_list",
    description: "List all permissions on a file. Use to audit sharing state — e.g. a permission with type \"anyone\" means the file is publicly accessible; there is no separate is-public field. Pass fields (e.g. \"permissions(id,type,role,emailAddress,domain)\") to identify grantees — the default response omits emailAddress/domain.",
    command: ["drive", "permissions", "list"],
    params: [
      { name: "fileId", description: "The file to list permissions for", type: "string", required: true },
      { name: "pageSize", description: "Max permissions to return", type: "number", required: false },
      { name: "pageToken", description: "Page token from a previous call", type: "string", required: false },
      { name: "fields", description: "Fields to include (e.g. \"permissions(id,type,role,emailAddress,domain)\")", type: "string", required: false },
    ],
    defaultParams: DRIVE_SHARED_DEFAULTS_NO_INCLUDE,
    readOnly: true,
  },
  {
    name: "drive_permissions_update",
    description: "Change an existing permission's role on a file (e.g. reader to writer). Can remove capabilities by downgrading a role. Ownership transfers are not supported. Per the Drive API: concurrent permissions operations on the same file aren't supported, only the last update is applied.",
    command: ["drive", "permissions", "update"],
    params: [
      { name: "fileId", description: "The file the permission belongs to", type: "string", required: true },
      { name: "permissionId", description: "The permission to update (get it from drive_permissions_list)", type: "string", required: true },
      { name: "fields", description: "Fields to return (e.g. \"id,role,type,emailAddress\")", type: "string", required: false },
    ],
    bodyParams: [
      { name: "role", description: "New non-owner role", type: "string", required: true, enum: ["organizer", "fileOrganizer", "writer", "commenter", "reader"], literalString: true },
    ],
    defaultParams: DRIVE_SHARED_DEFAULTS_NO_INCLUDE,
    // Downgrading a role removes capabilities, so updates are not only additive.
    destructive: true,
    idempotent: true,
  },
  {
    name: "drive_permissions_delete",
    description: "Revoke a permission from a file, removing that user's/group's/domain's access. Per the Drive API: concurrent permissions operations on the same file aren't supported, only the last update is applied.",
    command: ["drive", "permissions", "delete"],
    params: [
      { name: "fileId", description: "The file the permission belongs to", type: "string", required: true },
      { name: "permissionId", description: "The permission to revoke (get it from drive_permissions_list)", type: "string", required: true },
    ],
    defaultParams: DRIVE_SHARED_DEFAULTS_NO_INCLUDE,
    destructive: true,
    idempotent: true,
  },
  // Comments/replies: usable on any Drive file (not just Docs/Sheets/Slides),
  // since this is the Drive API's comments resource, not the editor APIs'.
  // Google Workspace editor apps (Docs/Sheets/Slides) treat comments created
  // here as unanchored regardless of the anchor field — use the Docs/Sheets/
  // Slides APIs directly for comments that need to visually bind to content
  // in those editors. Neither comments nor replies support supportsAllDrives
  // — confirmed absent from every comments.*/replies.* method's parameters,
  // unlike every other Drive resource here.
  {
    name: "drive_comments_list",
    description: "List comments on a file.",
    command: ["drive", "comments", "list"],
    params: [
      { name: "fileId", description: "The file to list comments for", type: "string", required: true },
      { name: "includeDeleted", description: "Whether to include deleted comments (they have no content)", type: "boolean", required: false },
      { name: "pageSize", description: "Max comments to return (default 20)", type: "number", required: false },
      { name: "pageToken", description: "Page token from a previous call", type: "string", required: false },
      { name: "startModifiedTime", description: "Only return comments modified at or after this time (RFC 3339)", type: "string", required: false },
      // The comments resource requires fields on every method except delete —
      // omitting it is a hard API error here, unlike most Drive resources
      // where fields only trims the response.
      { name: "fields", description: "Fields to include (required by the API for this resource, e.g. \"comments(id,content,author,resolved),nextPageToken\")", type: "string", required: true },
    ],
    readOnly: true,
  },
  {
    name: "drive_comments_get",
    description: "Get a single comment on a file.",
    command: ["drive", "comments", "get"],
    params: [
      { name: "fileId", description: "The file the comment belongs to", type: "string", required: true },
      { name: "commentId", description: "The comment to retrieve", type: "string", required: true },
      { name: "includeDeleted", description: "Whether to return the comment if it has been deleted (it will have no content)", type: "boolean", required: false },
      { name: "fields", description: "Fields to include (required by the API for this resource, e.g. \"id,content,author,resolved,replies\")", type: "string", required: true },
    ],
    readOnly: true,
  },
  {
    name: "drive_comments_create",
    description: "Add a comment to a file. Set anchor to bind it to an app-defined region — Drive stores this as an opaque JSON string you define yourself, and does not validate or interpret it. Google Workspace editor apps (Docs/Sheets/Slides) still display comments created this way as unanchored; use the Docs/Sheets/Slides APIs directly if visual anchoring in those editors matters.",
    command: ["drive", "comments", "create"],
    params: [
      { name: "fileId", description: "The file to comment on", type: "string", required: true },
      { name: "fields", description: "Fields to include in the response (required by the API for this resource, e.g. \"id,content,createdTime\")", type: "string", required: true },
    ],
    bodyParams: [
      { name: "content", description: "Comment text", type: "string", required: true, literalString: true },
      { name: "anchor", description: "App-defined region JSON string, optional (e.g. '{\"line\":10}')", type: "string", required: false, literalString: true },
    ],
  },
  {
    name: "drive_comments_update",
    description: "Change the text of an existing comment. This overwrites the comment's content; the previous text is not retained. Only the comment's own author can update it — the API rejects the request otherwise. The resolved state can't be changed here: see drive_replies_create's action field.",
    command: ["drive", "comments", "update"],
    params: [
      { name: "fileId", description: "The file the comment belongs to", type: "string", required: true },
      { name: "commentId", description: "The comment to update", type: "string", required: true },
      { name: "fields", description: "Fields to include in the response (required by the API for this resource, e.g. \"id,content,modifiedTime\")", type: "string", required: true },
    ],
    bodyParams: [
      { name: "content", description: "New comment text", type: "string", required: true, literalString: true },
    ],
    // Idempotency matches drive_permissions_update/drive_files_update: repeating the
    // same content leaves the comment in the same end state.
    destructive: true,
    idempotent: true,
  },
  {
    name: "drive_comments_delete",
    description: "Permanently delete a comment. Only the comment's own author can delete it — the API rejects the request otherwise.",
    command: ["drive", "comments", "delete"],
    params: [
      { name: "fileId", description: "The file the comment belongs to", type: "string", required: true },
      { name: "commentId", description: "The comment to delete", type: "string", required: true },
    ],
    destructive: true,
    idempotent: true,
  },
  {
    name: "drive_replies_list",
    description: "List replies to a comment.",
    command: ["drive", "replies", "list"],
    params: [
      { name: "fileId", description: "The file the comment belongs to", type: "string", required: true },
      { name: "commentId", description: "The comment to list replies for", type: "string", required: true },
      { name: "includeDeleted", description: "Whether to include deleted replies (they have no content)", type: "boolean", required: false },
      { name: "pageSize", description: "Max replies to return (default 20)", type: "number", required: false },
      { name: "pageToken", description: "Page token from a previous call", type: "string", required: false },
      { name: "fields", description: "Fields to include (e.g. \"replies(id,content,action),nextPageToken\")", type: "string", required: false },
    ],
    readOnly: true,
  },
  {
    name: "drive_replies_get",
    description: "Get a single reply to a comment.",
    command: ["drive", "replies", "get"],
    params: [
      { name: "fileId", description: "The file the comment belongs to", type: "string", required: true },
      { name: "commentId", description: "The parent comment", type: "string", required: true },
      { name: "replyId", description: "The reply to retrieve", type: "string", required: true },
      { name: "includeDeleted", description: "Whether to return the reply if it has been deleted (it will have no content)", type: "boolean", required: false },
      { name: "fields", description: "Fields to include (e.g. \"id,content,action\")", type: "string", required: false },
    ],
    readOnly: true,
  },
  {
    name: "drive_replies_create",
    description: "Add a reply to a comment, or resolve/reopen it — a comment can only be resolved or reopened by posting a reply with action set. content is required unless action is set; combine both to leave closing/reopening text. Setting action changes the parent comment's resolved field, but resolving is advisory only: the API keeps accepting further replies and doesn't hide anything itself, it's on the client to act on resolved being true (e.g. hide or dim the thread).",
    command: ["drive", "replies", "create"],
    params: [
      { name: "fileId", description: "The file the comment belongs to", type: "string", required: true },
      { name: "commentId", description: "The comment to reply to", type: "string", required: true },
      { name: "fields", description: "Fields to include (e.g. \"id,content,action\")", type: "string", required: false },
    ],
    bodyParams: [
      { name: "content", description: "Reply text. Required if action is not set", type: "string", required: false, literalString: true },
      { name: "action", description: "Set to change the parent comment's resolved state instead of (or alongside) replying with text", type: "string", required: false, enum: ["resolve", "reopen"], literalString: true },
    ],
    // Additive: resolving/reopening is a reversible state toggle the API
    // itself doesn't enforce anything on (no replies are blocked, nothing is
    // hidden server-side) — matches gmail_threads_modify's TRASH-label
    // reasoning, not a data-loss operation. Judgment call: open to
    // reclassifying if that read is wrong.
  },
  {
    name: "drive_replies_update",
    description: "Change the text of an existing reply. This overwrites the reply's content; the previous text is not retained. Only the reply's own author can update it — the API rejects the request otherwise. Does not support changing action — use drive_replies_create to resolve/reopen.",
    command: ["drive", "replies", "update"],
    params: [
      { name: "fileId", description: "The file the comment belongs to", type: "string", required: true },
      { name: "commentId", description: "The parent comment", type: "string", required: true },
      { name: "replyId", description: "The reply to update", type: "string", required: true },
      { name: "fields", description: "Fields to include (e.g. \"id,content,modifiedTime\")", type: "string", required: false },
    ],
    bodyParams: [
      { name: "content", description: "New reply text", type: "string", required: true, literalString: true },
    ],
    // Idempotency matches drive_permissions_update/drive_files_update: repeating the
    // same content leaves the reply in the same end state.
    destructive: true,
    idempotent: true,
  },
  {
    name: "drive_replies_delete",
    description: "Permanently delete a reply. Only the reply's own author can delete it — the API rejects the request otherwise.",
    command: ["drive", "replies", "delete"],
    params: [
      { name: "fileId", description: "The file the comment belongs to", type: "string", required: true },
      { name: "commentId", description: "The parent comment", type: "string", required: true },
      { name: "replyId", description: "The reply to delete", type: "string", required: true },
    ],
    destructive: true,
    idempotent: true,
  },
];

// ── Sheets ──────────────────────────────────────────────────────────────

const sheetsTools: ToolDef[] = [
  {
    name: "sheets_get",
    description: "Get spreadsheet metadata.",
    command: ["sheets", "spreadsheets", "get"],
    params: [
      { name: "spreadsheetId", description: "The spreadsheet ID", type: "string", required: true },
      { name: "includeGridData", description: "Include grid data", type: "boolean", required: false },
    ],
    readOnly: true,
  },
  {
    name: "sheets_values_get",
    description: "Read values from a spreadsheet range.",
    command: ["sheets", "spreadsheets", "values", "get"],
    params: [
      { name: "spreadsheetId", description: "The spreadsheet ID", type: "string", required: true },
      { name: "range", description: "A1 notation range (e.g. \"Sheet1!A1:D10\")", type: "string", required: true },
      { name: "majorDimension", description: "ROWS or COLUMNS", type: "string", required: false },
      { name: "valueRenderOption", description: "FORMATTED_VALUE, UNFORMATTED_VALUE, or FORMULA", type: "string", required: false },
    ],
    readOnly: true,
  },
  {
    name: "sheets_values_update",
    description: "Write values to a spreadsheet range. Overwrites the values already in the range; the previous values are not kept, so this tool is marked destructive.",
    command: ["sheets", "spreadsheets", "values", "update"],
    params: [
      { name: "spreadsheetId", description: "The spreadsheet ID", type: "string", required: true },
      { name: "range", description: "A1 notation range to write", type: "string", required: true },
      { name: "valueInputOption", description: "RAW or USER_ENTERED", type: "string", required: true },
    ],
    bodyParams: [
      { name: "values", description: "2D array of values as JSON string (e.g. '[[\"A\",\"B\"],[\"C\",\"D\"]]')", type: "string", required: true },
    ],
    // destructive: overwrites whatever was in the range; no copy is kept.
    destructive: true,
    idempotent: true,
  },
  {
    name: "sheets_values_append",
    description: "Append values after the last row of a spreadsheet range.",
    command: ["sheets", "spreadsheets", "values", "append"],
    params: [
      { name: "spreadsheetId", description: "The spreadsheet ID", type: "string", required: true },
      { name: "range", description: "A1 notation range to append to", type: "string", required: true },
      { name: "valueInputOption", description: "RAW or USER_ENTERED", type: "string", required: true },
    ],
    bodyParams: [
      { name: "values", description: "2D array of values as JSON string", type: "string", required: true },
    ],
  },
  {
    name: "sheets_batchUpdate",
    description: "Apply updates to a spreadsheet (conditional formatting, cell/border formatting, adding sheets, and more). Can also permanently delete content — e.g. removing a sheet or a conditional formatting rule — with no undo via the API.",
    command: ["sheets", "spreadsheets", "batchUpdate"],
    params: [
      { name: "spreadsheetId", description: "The spreadsheet ID", type: "string", required: true },
    ],
    bodyParams: [
      { name: "requests", description: "Array of update requests as JSON string", type: "string", required: true },
    ],
    // Mirrors docs_batchUpdate: the request union includes delete-capable
    // requests (e.g. deleteConditionalFormatRule, deleteSheet), so the
    // annotation describes the tool's worst-case capability, not per-call behavior.
    destructive: true,
  },
];

// ── Calendar ───────────────────────────────────────────────────────────

// Sent on every event write unless the caller overrides it. Google's own default
// for an omitted sendUpdates is externalOnly, so leaving it out emails every
// guest who isn't on Google Calendar.
const CALENDAR_NO_EMAIL = { sendUpdates: "none" };

const calendarTools: ToolDef[] = [
  {
    name: "calendar_events_list",
    description: "List events from a calendar.",
    command: ["calendar", "events", "list"],
    params: [
      { name: "calendarId", description: "Calendar ID (use 'primary' for main calendar)", type: "string", required: true },
      { name: "timeMin", description: "Lower bound (RFC3339, e.g. \"2026-03-07T00:00:00Z\")", type: "string", required: false },
      { name: "timeMax", description: "Upper bound (RFC3339)", type: "string", required: false },
      { name: "maxResults", description: "Max events to return", type: "number", required: false },
      { name: "singleEvents", description: "Expand recurring events (usually true)", type: "boolean", required: false },
      { name: "orderBy", description: "Sort order (startTime requires singleEvents: true)", type: "string", required: false, enum: ["startTime", "updated"] },
      { name: "q", description: "Free-text search", type: "string", required: false },
      pageToken,
    ],
    readOnly: true,
  },
  {
    name: "calendar_events_get",
    description: "Get a single calendar event by ID.",
    command: ["calendar", "events", "get"],
    params: [
      { name: "calendarId", description: "Calendar ID", type: "string", required: true },
      { name: "eventId", description: "Event ID", type: "string", required: true },
    ],
    readOnly: true,
  },
  {
    name: "calendar_events_insert",
    description: "Create a new calendar event.",
    command: ["calendar", "events", "insert"],
    params: [
      { name: "calendarId", description: "Calendar ID", type: "string", required: true },
      { name: "sendUpdates", description: "Sends invitation email to attendees when set: \"all\", \"externalOnly\", or \"none\" (default: none — no email, though the event may still appear on an attendee's calendar depending on their settings). With \"none\", guests who don't use Google Calendar may never learn of the event", type: "string", required: false, enum: ["all", "externalOnly", "none"] },
    ],
    defaultParams: CALENDAR_NO_EMAIL,
    bodyParams: [
      { name: "summary", description: "Event title", type: "string", required: true, literalString: true },
      { name: "start", description: "Start time JSON (e.g. '{\"dateTime\":\"2026-03-10T10:00:00-07:00\"}')", type: "string", required: true },
      { name: "end", description: "End time JSON", type: "string", required: true },
      { name: "description", description: "Event description", type: "string", required: false, literalString: true },
      { name: "location", description: "Event location", type: "string", required: false, literalString: true },
      { name: "attendees", description: "Attendees (JSON array as string, e.g. '[{\"email\":\"a@x.com\"},{\"email\":\"b@x.com\",\"optional\":true}]')", type: "string", required: false },
    ],
  },
  {
    name: "calendar_events_update",
    description: "Update an existing calendar event with patch semantics (only supplied fields change). attendees replaces the whole list and anyone omitted is uninvited. Because it can do that, the whole tool is marked destructive, including calls without attendees.",
    command: ["calendar", "events", "patch"],
    params: [
      { name: "calendarId", description: "Calendar ID", type: "string", required: true },
      { name: "eventId", description: "Event ID to update", type: "string", required: true },
      { name: "sendUpdates", description: "Sends update email to attendees when set: \"all\", \"externalOnly\", or \"none\" (default: none — no email). With \"all\" or \"externalOnly\", attendees removed by this update receive a cancellation email. Omitted attendees are uninvited whatever this is set to; it only decides whether they are emailed", type: "string", required: false, enum: ["all", "externalOnly", "none"] },
    ],
    defaultParams: CALENDAR_NO_EMAIL,
    bodyParams: [
      { name: "summary", description: "Event title", type: "string", required: false, literalString: true },
      { name: "start", description: "Start time JSON", type: "string", required: false },
      { name: "end", description: "End time JSON", type: "string", required: false },
      { name: "description", description: "Event description", type: "string", required: false, literalString: true },
      { name: "location", description: "Event location", type: "string", required: false, literalString: true },
      { name: "attendees", description: "REPLACES the full attendee list — Google's patch overwrites array fields, so include everyone who should remain; anyone omitted is uninvited. JSON array as string, e.g. '[{\"email\":\"a@x.com\"},{\"email\":\"b@x.com\",\"optional\":true}]'", type: "string", required: false },
    ],
    // Not marked idempotent since sendUpdates landed: with "all"/"externalOnly",
    // every retry re-emails all attendees — an additional effect per call.
    // destructive: attendees replaces the whole list, uninviting anyone
    // omitted regardless of sendUpdates; sendUpdates only decides whether
    // they are also emailed a cancellation.
    destructive: true,
  },
  {
    name: "calendar_events_delete",
    description: "Delete a calendar event.",
    command: ["calendar", "events", "delete"],
    params: [
      { name: "calendarId", description: "Calendar ID", type: "string", required: true },
      { name: "eventId", description: "Event ID to delete", type: "string", required: true },
      { name: "sendUpdates", description: "Sends cancellation email to attendees when set: \"all\", \"externalOnly\", or \"none\" (default: none — no email, so guests who don't use Google Calendar are not told)", type: "string", required: false, enum: ["all", "externalOnly", "none"] },
    ],
    defaultParams: CALENDAR_NO_EMAIL,
    destructive: true,
    idempotent: true,
  },
  {
    name: "calendar_freebusy_query",
    description: "Query free/busy information for one or more calendars over a time range.",
    command: ["calendar", "freebusy", "query"],
    params: [],
    bodyParams: [
      { name: "timeMin", description: "Start of the interval, RFC3339 timestamp (e.g. \"2026-03-10T00:00:00Z\")", type: "string", required: true, literalString: true },
      { name: "timeMax", description: "End of the interval, RFC3339 timestamp", type: "string", required: true, literalString: true },
      { name: "timeZone", description: "IANA time zone for the response (e.g. \"America/Los_Angeles\")", type: "string", required: false, literalString: true },
      { name: "items", description: "Calendars/groups to query, as JSON array string, e.g. '[{\"id\":\"primary\"}]'", type: "string", required: true },
    ],
    readOnly: true,
  },
];

// ── Docs ────────────────────────────────────────────────────────────────

const docsTools: ToolDef[] = [
  {
    name: "docs_get",
    description: "Get a Google Doc's content and metadata.",
    command: ["docs", "documents", "get"],
    params: [
      { name: "documentId", description: "The document ID", type: "string", required: true },
    ],
    readOnly: true,
  },
  {
    name: "docs_create",
    description: "Create a new empty Google Doc.",
    command: ["docs", "documents", "create"],
    params: [],
    bodyParams: [
      { name: "title", description: "Document title", type: "string", required: true, literalString: true },
    ],
  },
  {
    name: "docs_batchUpdate",
    description: "Apply updates to a Google Doc (insert, format, replace, or permanently delete content).",
    command: ["docs", "documents", "batchUpdate"],
    params: [
      { name: "documentId", description: "The document ID", type: "string", required: true },
    ],
    bodyParams: [
      { name: "requests", description: "Array of update requests as JSON string", type: "string", required: true },
    ],
    // The request union includes deleteContentRange. An individual call may be
    // additive, but the annotation describes the tool's worst-case capability.
    destructive: true,
  },
];

// ── Slides ──────────────────────────────────────────────────────────────

const slidesTools: ToolDef[] = [
  {
    name: "slides_get",
    description: "Get a presentation's slides, layouts, masters, and page elements.",
    command: ["slides", "presentations", "get"],
    params: [
      { name: "presentationId", description: "The presentation ID", type: "string", required: true },
    ],
    readOnly: true,
  },
  {
    name: "slides_create",
    description: "Create a new blank presentation.",
    command: ["slides", "presentations", "create"],
    params: [],
    bodyParams: [
      { name: "title", description: "Presentation title", type: "string", required: true, literalString: true },
    ],
    // Additive write: each call creates a new presentation.
  },
  {
    name: "slides_batchUpdate",
    description: "Apply updates to a presentation (insert/update/delete slides, text, shapes, tables, etc). Delete requests in a batch are permanent — the API has no undo.",
    command: ["slides", "presentations", "batchUpdate"],
    params: [
      { name: "presentationId", description: "The presentation ID", type: "string", required: true },
    ],
    bodyParams: [
      { name: "requests", description: "Array of update requests as JSON string", type: "string", required: true },
    ],
    // The request union includes deleteObject and deleteSlide. An individual
    // call may be additive, but the annotation describes the tool's worst-case
    // capability; unlike Gmail trash, these operations have no API-level undo.
    destructive: true,
  },
  {
    name: "slides_pages_get",
    description: "Get a single page (slide, layout, or master) from a presentation.",
    command: ["slides", "presentations", "pages", "get"],
    params: [
      { name: "presentationId", description: "The presentation ID", type: "string", required: true },
      { name: "pageObjectId", description: "The object ID of the page (slide, layout, or master) to retrieve", type: "string", required: true },
    ],
    readOnly: true,
  },
  {
    name: "slides_pages_getThumbnail",
    description: "Get a thumbnail image URL for a page (slide, layout, or master).",
    command: ["slides", "presentations", "pages", "getThumbnail"],
    params: [
      { name: "presentationId", description: "The presentation ID", type: "string", required: true },
      { name: "pageObjectId", description: "The object ID of the page to render", type: "string", required: true },
      { name: "thumbnailProperties.mimeType", description: "Thumbnail image format (PNG is the only supported value)", type: "string", required: false },
      { name: "thumbnailProperties.thumbnailSize", description: "Thumbnail size: THUMBNAIL_SIZE_UNSPECIFIED, LARGE, MEDIUM, SMALL, or WIDTH2000_PX", type: "string", required: false },
    ],
    readOnly: true,
  },
];

// ── Gmail ───────────────────────────────────────────────────────────────

const gmailTools: ToolDef[] = [
  {
    name: "gmail_messages_list",
    description: "List Gmail messages matching a query.",
    command: ["gmail", "users", "messages", "list"],
    params: [
      { name: "userId", description: "User ID (use 'me')", type: "string", required: true },
      { name: "q", description: "Gmail search query (e.g. \"from:user@example.com subject:hello\")", type: "string", required: false },
      { name: "maxResults", description: "Max messages to return", type: "number", required: false },
      { name: "labelIds", description: "Only messages with all of these label IDs, comma-separated (e.g. \"INBOX,UNREAD\")", type: "string", required: false, repeated: true },
      pageToken,
    ],
    readOnly: true,
  },
  {
    name: "gmail_messages_get",
    description: "Get a single Gmail message by ID. Text bodies are returned decoded, in body.text. If the result is too long, HTML that has a plain-text alternative is left out.",
    command: ["gmail", "users", "messages", "get"],
    params: [
      { name: "userId", description: "User ID (use 'me')", type: "string", required: true },
      { name: "id", description: "Message ID", type: "string", required: true },
      { name: "format", description: "Response format: full, metadata, minimal, raw", type: "string", required: false },
    ],
    decodeMailBodies: true,
    readOnly: true,
  },
  {
    name: "gmail_threads_list",
    description: "List Gmail threads matching a query.",
    command: ["gmail", "users", "threads", "list"],
    params: [
      { name: "userId", description: "User ID (use 'me')", type: "string", required: true },
      { name: "q", description: "Gmail search query", type: "string", required: false },
      { name: "maxResults", description: "Max threads to return", type: "number", required: false },
      pageToken,
    ],
    readOnly: true,
  },
  {
    name: "gmail_threads_get",
    description: "Get a full Gmail thread by ID (all messages in the conversation). Text bodies are returned decoded, in body.text. If the result is too long, HTML that has a plain-text alternative is left out.",
    command: ["gmail", "users", "threads", "get"],
    params: [
      { name: "userId", description: "User ID (use 'me')", type: "string", required: true },
      { name: "id", description: "Thread ID", type: "string", required: true },
      { name: "format", description: "Response format: full, metadata, minimal", type: "string", required: false },
    ],
    decodeMailBodies: true,
    readOnly: true,
  },
  {
    name: "gmail_threads_modify",
    description:
      "Modify a Gmail thread: add/remove labels. To archive, remove INBOX. To mark read, remove UNREAD. To star, add STARRED.",
    command: ["gmail", "users", "threads", "modify"],
    params: [
      { name: "userId", description: "User ID (use 'me')", type: "string", required: true },
      { name: "id", description: "Thread ID", type: "string", required: true },
    ],
    bodyParams: [
      { name: "addLabelIds", description: "JSON array of label IDs to add, e.g. [\"STARRED\"]", type: "string", required: false },
      { name: "removeLabelIds", description: "JSON array of label IDs to remove, e.g. [\"INBOX\",\"UNREAD\"]", type: "string", required: false },
    ],
    // Judgment call: this can apply the TRASH label, but label changes (incl.
    // trashing) are reversible — untrashing restores the thread. It is a write,
    // not a destructive (irreversible) one, so it stays readOnlyHint:false with
    // no destructiveHint. Permanent deletion is not exposed by this tool.
    idempotent: true,
  },
];

// ── Tasks ───────────────────────────────────────────────────────────────

const tasksTools: ToolDef[] = [
  {
    name: "tasks_tasklists_list",
    description: "List the authenticated user's task lists.",
    command: ["tasks", "tasklists", "list"],
    params: [
      { name: "maxResults", description: "Max task lists per page (1-100, default 20)", type: "number", required: false },
      { name: "pageToken", description: "Token for the next page of results", type: "string", required: false },
    ],
    readOnly: true,
  },
  {
    name: "tasks_tasklists_get",
    description: "Get a task list by ID.",
    command: ["tasks", "tasklists", "get"],
    params: [
      { name: "tasklist", description: "Task list ID (use \"@default\" for the user's default list)", type: "string", required: true },
    ],
    readOnly: true,
  },
  {
    name: "tasks_tasklists_insert",
    description: "Create a new task list.",
    command: ["tasks", "tasklists", "insert"],
    params: [],
    bodyParams: [
      { name: "title", description: "Task list title", type: "string", required: true, literalString: true },
    ],
  },
  {
    name: "tasks_tasklists_update",
    description: "Update a task list (only supplied fields change).",
    command: ["tasks", "tasklists", "patch"],
    params: [
      { name: "tasklist", description: "Task list ID to update", type: "string", required: true },
    ],
    bodyParams: [
      { name: "title", description: "New task list title", type: "string", required: false, literalString: true },
    ],
    idempotent: true,
  },
  {
    name: "tasks_tasklists_delete",
    description: "Delete a task list. If it contains assigned tasks, the originals (in Docs/Chat Spaces) are also removed.",
    command: ["tasks", "tasklists", "delete"],
    params: [
      { name: "tasklist", description: "Task list ID to delete", type: "string", required: true },
    ],
    destructive: true,
    idempotent: true,
  },
  {
    name: "tasks_tasks_list",
    description: "List tasks in a task list. Excludes hidden and assigned tasks by default; set showHidden/showAssigned to include them.",
    command: ["tasks", "tasks", "list"],
    params: [
      { name: "tasklist", description: "Task list ID (use \"@default\" for the default list)", type: "string", required: true },
      { name: "maxResults", description: "Max tasks per page (1-100, default 20)", type: "number", required: false },
      { name: "pageToken", description: "Token for the next page of results", type: "string", required: false },
      { name: "showCompleted", description: "Include completed tasks (default true; ignored unless showHidden is also true)", type: "boolean", required: false },
      { name: "showHidden", description: "Include hidden (cleared) tasks", type: "boolean", required: false },
      { name: "showDeleted", description: "Include deleted tasks", type: "boolean", required: false },
      { name: "showAssigned", description: "Include tasks assigned from Docs/Chat Spaces", type: "boolean", required: false },
      { name: "completedMin", description: "Lower bound on completion date (RFC 3339)", type: "string", required: false },
      { name: "completedMax", description: "Upper bound on completion date (RFC 3339)", type: "string", required: false },
      { name: "dueMin", description: "Lower bound on due date (RFC 3339)", type: "string", required: false },
      { name: "dueMax", description: "Upper bound on due date (RFC 3339)", type: "string", required: false },
      { name: "updatedMin", description: "Lower bound on last-modified time (RFC 3339)", type: "string", required: false },
    ],
    readOnly: true,
  },
  {
    name: "tasks_tasks_get",
    description: "Get a task by ID.",
    command: ["tasks", "tasks", "get"],
    params: [
      { name: "tasklist", description: "Task list ID", type: "string", required: true },
      { name: "task", description: "Task ID", type: "string", required: true },
    ],
    readOnly: true,
  },
  {
    name: "tasks_tasks_insert",
    description: "Create a new task. Use parent to nest as a subtask, previous to position after a sibling.",
    command: ["tasks", "tasks", "insert"],
    params: [
      { name: "tasklist", description: "Task list ID to insert into", type: "string", required: true },
      { name: "parent", description: "Parent task ID (insert as a subtask under this task)", type: "string", required: false },
      { name: "previous", description: "Sibling task ID (insert immediately after this task)", type: "string", required: false },
    ],
    bodyParams: [
      { name: "title", description: "Task title", type: "string", required: true, literalString: true },
      { name: "notes", description: "Free-text notes / body", type: "string", required: false, literalString: true },
      { name: "status", description: "Task status: needsAction or completed", type: "string", required: false, literalString: true },
      { name: "due", description: "Due date (RFC 3339, e.g. \"2026-06-01T00:00:00.000Z\")", type: "string", required: false, literalString: true },
    ],
  },
  {
    name: "tasks_tasks_update",
    description: "Update a task (only supplied fields change). Common use: complete a task by setting status to \"completed\".",
    command: ["tasks", "tasks", "patch"],
    params: [
      { name: "tasklist", description: "Task list ID", type: "string", required: true },
      { name: "task", description: "Task ID to update", type: "string", required: true },
    ],
    bodyParams: [
      { name: "title", description: "Task title", type: "string", required: false, literalString: true },
      { name: "notes", description: "Free-text notes / body", type: "string", required: false, literalString: true },
      { name: "status", description: "Task status: needsAction or completed", type: "string", required: false, literalString: true },
      { name: "due", description: "Due date (RFC 3339)", type: "string", required: false, literalString: true },
    ],
    idempotent: true,
  },
  {
    name: "tasks_tasks_move",
    description: "Move a task within its list or to another list. Use parent/previous to set position; destinationTasklist to change list.",
    command: ["tasks", "tasks", "move"],
    params: [
      { name: "tasklist", description: "Source task list ID", type: "string", required: true },
      { name: "task", description: "Task ID to move", type: "string", required: true },
      { name: "parent", description: "New parent task ID (move as subtask under this task)", type: "string", required: false },
      { name: "previous", description: "New sibling task ID (move immediately after this task)", type: "string", required: false },
      { name: "destinationTasklist", description: "Destination task list ID (omit to move within the source list)", type: "string", required: false },
    ],
    idempotent: true,
  },
  {
    name: "tasks_tasks_delete",
    description: "Delete a task. If assigned from Docs/Chat Spaces, the original is also removed.",
    command: ["tasks", "tasks", "delete"],
    params: [
      { name: "tasklist", description: "Task list ID", type: "string", required: true },
      { name: "task", description: "Task ID to delete", type: "string", required: true },
    ],
    destructive: true,
    idempotent: true,
  },
  {
    name: "tasks_tasks_clear",
    description: "Hide all completed tasks in a list. Cleared tasks are not deleted but stop appearing in default list responses.",
    command: ["tasks", "tasks", "clear"],
    params: [
      { name: "tasklist", description: "Task list ID to clear", type: "string", required: true },
    ],
    // Clear hides completed tasks rather than permanently deleting them, but it
    // bulk-mutates list visibility with no per-task undo, so we treat it as
    // destructive alongside the deletes (matches the issue's classification).
    destructive: true,
    idempotent: true,
  },
];

// ── People (Contacts) ─────────────────────────────────────────────────
// Curated subset of the People API: single-contact lifecycle only. Batch
// create/update/delete and contact-group management are deliberately
// deferred — narrower registry weight for a first pass, matching this
// repo's own demonstrated skepticism toward tools that add weight for
// marginal value (issues #32/#36/#45).
//
// Needs the `contacts` scope, which this server's default gws auth login
// doesn't request. gws's filtered login (`gws auth login -s people`) REPLACES
// the saved credential rather than adding to it; `gws-mcp-server auth login
// -s people` (src/auth.ts) merges contacts into the existing grant instead.
// The README's "Contacts needs a scope outside the default grant" section is
// the source of truth. The tools themselves can't detect or prompt for the
// scope; they error with an auth/permission failure until it is granted.
//
// personFields/readMask/updatePersonFields are declared required:true
// despite the People API's own Discovery schema marking them
// required:false — verified against the schema's own *description* text
// instead of trusting the flag: `people.people.get`'s method description
// states outright "The request returns a 400 error if 'personFields' is
// not specified," and the parameter descriptions for all three say
// "Required." Same asymmetry lesson as #61's Drive comments fields
// requirement, encoded differently in this API's schema.
const peopleTools: ToolDef[] = [
  {
    name: "people_people_get",
    description: "Get a contact by resource name (e.g. \"people/c12345\") or \"people/me\" for the authenticated user's own profile.",
    command: ["people", "people", "get"],
    params: [
      { name: "resourceName", description: "Resource name of the contact, e.g. \"people/c12345\" or \"people/me\"", type: "string", required: true },
      { name: "personFields", description: "Comma-separated field mask (required by the API — omitting it is a 400 error). Valid values: addresses, ageRanges, biographies, birthdays, calendarUrls, clientData, coverPhotos, emailAddresses, events, externalIds, genders, imClients, interests, locales, locations, memberships, metadata, miscKeywords, names, nicknames, occupations, organizations, phoneNumbers, photos, relations, sipAddresses, skills, urls, userDefined", type: "string", required: true },
    ],
    readOnly: true,
  },
  {
    name: "people_people_searchContacts",
    description: "Search the authenticated user's contacts by name, nickname, email, phone number, or organization. Google's own docs recommend a warmup call with an empty query first to prime the search cache — a search run cold may return incomplete results.",
    command: ["people", "people", "searchContacts"],
    params: [
      { name: "query", description: "Plain-text search query, matched as a prefix against name/nickname/email/phone/organization fields", type: "string", required: true },
      { name: "readMask", description: "Comma-separated field mask for results (required by the API, same valid values as people_people_get's personFields)", type: "string", required: true },
      { name: "pageSize", description: "Max results to return (values above 30 are capped to 30; default 10)", type: "number", required: false },
    ],
    readOnly: true,
  },
  {
    name: "people_people_createContact",
    description: "Create a new contact. The Person fields go directly at the top level of the request body — there is no wrapping \"person\" key, unlike some other Google APIs. names/biographies/birthdays/genders are singleton fields for contact sources — the API rejects more than one entry in each of those arrays. Provide at least one of names/emailAddresses/phoneNumbers/organizations. See `gws schema people.people.createContact --resolve-refs` for the full Person resource shape.",
    command: ["people", "people", "createContact"],
    params: [
      { name: "personFields", description: "Field mask for the returned Person (optional — defaults to all fields)", type: "string", required: false },
    ],
    bodyParams: [
      { name: "names", description: "Array of Name objects as JSON string, e.g. '[{\"givenName\":\"Jane\",\"familyName\":\"Doe\"}]' — singleton for contact sources, at most one entry", type: "string", required: false },
      { name: "emailAddresses", description: "Array of EmailAddress objects as JSON string, e.g. '[{\"value\":\"jane@example.com\"}]'", type: "string", required: false },
      { name: "phoneNumbers", description: "Array of PhoneNumber objects as JSON string, e.g. '[{\"value\":\"+1 555-0100\"}]'", type: "string", required: false },
      { name: "organizations", description: "Array of Organization objects as JSON string, e.g. '[{\"name\":\"Example Co\",\"title\":\"Engineer\"}]'", type: "string", required: false },
    ],
  },
  {
    name: "people_people_updateContact",
    description: "Update an existing contact. The Person fields go directly at the top level of the request body — there is no wrapping \"person\" key, unlike some other Google APIs. Requires the contact's current etag (fetch via people_people_get first) — the API rejects the update with a 400 failedPrecondition if the etag is stale or missing, since it's used for optimistic-concurrency conflict detection. updatePersonFields controls which top-level fields are replaced; anything outside that mask is left untouched even if also supplied in the body.",
    command: ["people", "people", "updateContact"],
    params: [
      { name: "resourceName", description: "Resource name of the contact, e.g. \"people/c12345\"", type: "string", required: true },
      { name: "updatePersonFields", description: "Comma-separated field mask of which fields to update (required by the API)", type: "string", required: true },
    ],
    bodyParams: [
      { name: "etag", description: "The contact's current etag, from people_people_get or people_people_createContact's response — required for conflict detection", type: "string", required: true, literalString: true },
      { name: "names", description: "Array of Name objects as JSON string — singleton for contact sources, at most one entry", type: "string", required: false },
      { name: "emailAddresses", description: "Array of EmailAddress objects as JSON string", type: "string", required: false },
      { name: "phoneNumbers", description: "Array of PhoneNumber objects as JSON string", type: "string", required: false },
      { name: "organizations", description: "Array of Organization objects as JSON string", type: "string", required: false },
    ],
    // Idempotency matches drive_permissions_update/drive_files_update: repeating the
    // same update leaves the contact in the same end state. destructive
    // because replacing e.g. emailAddresses/phoneNumbers wholesale removes
    // whatever was there before, not just an additive change.
    destructive: true,
    idempotent: true,
  },
  {
    name: "people_people_deleteContact",
    description: "Permanently delete a contact. Only affects contact data — any linked non-contact data (such as a Google Account profile for that person) is not deleted.",
    command: ["people", "people", "deleteContact"],
    params: [
      { name: "resourceName", description: "Resource name of the contact to delete", type: "string", required: true },
    ],
    destructive: true,
    idempotent: true,
  },
  {
    name: "people_connections_list",
    description: "List the authenticated user's contacts.",
    command: ["people", "people", "connections", "list"],
    params: [
      { name: "resourceName", description: "Only \"people/me\" is valid for this method", type: "string", required: true, enum: ["people/me"] },
      { name: "personFields", description: "Comma-separated field mask for results (required by the API, same valid values as people_people_get's personFields)", type: "string", required: true },
      { name: "pageSize", description: "Max results to return (1-1000, default 100)", type: "number", required: false },
      { name: "pageToken", description: "Page token from a previous call", type: "string", required: false },
      { name: "sortOrder", description: "Sort order for results", type: "string", required: false, enum: ["LAST_MODIFIED_ASCENDING", "LAST_MODIFIED_DESCENDING", "FIRST_NAME_ASCENDING", "LAST_NAME_ASCENDING"] },
    ],
    readOnly: true,
  },
];

// ── Service registry ───────────────────────────────────────────────────

export const SERVICE_TOOLS: Record<string, ToolDef[]> = {
  drive: driveTools,
  sheets: sheetsTools,
  calendar: calendarTools,
  docs: docsTools,
  slides: slidesTools,
  gmail: gmailTools,
  tasks: tasksTools,
  people: peopleTools,
};

export const ALL_SERVICES: readonly string[] = Object.freeze(Object.keys(SERVICE_TOOLS));

// People is supported but opt-in: it needs an OAuth scope outside gws's
// default grant and a separately enabled API. Keep this list explicit so a
// future service cannot silently add context or broken-until-configured tools
// to every no-flag startup merely by joining SERVICE_TOOLS.
export const DEFAULT_SERVICES: readonly string[] = Object.freeze([
  "drive",
  "sheets",
  "calendar",
  "docs",
  "slides",
  "gmail",
  "tasks",
]);

export function getToolsForServices(services: readonly string[]): ToolDef[] {
  const tools: ToolDef[] = [];
  for (const svc of services) {
    const defs = SERVICE_TOOLS[svc];
    if (defs) {
      tools.push(...defs);
    } else {
      console.error(`Unknown service: ${svc}. Available: ${ALL_SERVICES.join(", ")}`);
    }
  }
  return tools;
}
