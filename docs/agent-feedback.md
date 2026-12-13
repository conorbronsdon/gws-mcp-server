# Agent feedback

An opt-in way for the agents using this server to tell you what's broken. It
is off by default and works only on local stdio, the only transport this
server has. Nothing is sent to Google or anywhere else.

## Enable

Set `GWS_MCP_AGENT_FEEDBACK=1` in the server's environment and restart it.
The setting is read once at startup.

When enabled:

- **`send_feedback`** is added. An agent calls it once per distinct problem: a
  tool error, a missing capability, or confusing output or documentation. The
  report names what it expected, what happened and any workaround. Fields:
  `message` (required, at most 2,000 characters), plus optional `tool_name`,
  `category` (`tool_error`, `missing_capability`, `confusing_output`,
  `documentation`, `other`) and `severity` (`blocked`, `worked_around`,
  `friction`). The description asks for placeholders instead of names, email
  addresses, IDs or document text, and says not to retry a failed report. The
  tool returns only `recorded: true` or an error. It is registered under
  `--read-only` too: it writes only to the local log, never to Google.
- **Every tool except `send_feedback` gains an optional `intent`.** It's a phrase of at most 200
  characters naming the goal of the call. An empty value is ignored and a
  longer one is truncated, so it can never fail the call. The server removes
  it before the tool runs, so it never reaches the `gws` command line or a
  request body.
- **Each call to any tool except `send_feedback` appends one line to a call
  log:** tool name, intent if given, outcome (`ok`, `tool_error` or `error`)
  and duration. Other arguments and results are never logged. `send_feedback`
  writes only its report to the feedback file and gets no call-log line. A
  call that never reaches a tool (an unknown tool name, or arguments that fail
  validation) is not logged either.

The default catalog (61 tools) and its schemas are unchanged when the setting
is off. When it's on, `send_feedback` is one more tool on top of the counts in
the README.

## Read the feedback

```sh
gws-mcp-server feedback list            # latest 50 reports, one JSON object per line
gws-mcp-server feedback list --calls    # latest tool calls with intent and outcome
gws-mcp-server feedback list --limit 200
```

Both files live in `~/.gws-mcp-server/feedback/`: `feedback.jsonl` and
`calls.jsonl`. On macOS and Linux the directory is created 0700 and the files
0600; on Windows they inherit the folder's access rules. Each file stops
growing at about 5 MiB (a concurrent append can overshoot by a line); once
full, `send_feedback` returns an error and the call log stops. Delete the
folder to reset. In the Docker image the server runs as `node`, so the folder
is `/home/node/.gws-mcp-server/feedback` inside the container; mount a volume
there to keep it.

Reports are written by a model and can be wrong. Reproduce a problem before
acting on it. A report or an intent can still contain user content despite
the instructions, so review both files before sharing them.

## Why opt-in and local

Anthropic's Software Directory Policy says software "must not collect
extraneous conversation data, even for logging purposes". OpenAI's Apps SDK
guidance allows "a brief, task-specific user intent field only when it
meaningfully improves execution". A local log you turn on for your own
debugging meets both. Exporting the data to a tracing service would be a new
outbound flow and is not supported.

The pattern comes from Braintrust's MCP tracing guidance (a `send_feedback`
tool and an `intent` field) and from Granola's and Sanity's feedback tools.
