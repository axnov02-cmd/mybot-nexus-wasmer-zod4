# MyBot Nexus — Wasmer deployment build

This package adapts the MCP Control Center Inspector project for a single public HTTP ingress on Wasmer Edge.

## Public routes

- `POST/GET /mcp` — Remote MCP endpoint (Streamable HTTP transport from `mcp-use`); requires `Authorization: Bearer <API_KEY>`.
- `/` — Admin dashboard.
- `/admin/*` — Dashboard login and protected administration routes.
- `/v1/*` — Chat Completions API (Bearer API key required).
- `/health` and `/_health` — health checks.

The app starts three internal services and a small HTTP gateway on the single public `PORT` supplied by Wasmer. MCP requests are proxied without buffering the request/response body, which is important for streaming responses.

## Wasmer setup

1. Upload this ZIP as a project, or import the extracted project from GitHub.
2. Use the Node.js/Express runtime (Node.js 24 is the currently documented Wasmer Edge Node runtime).
3. Configure the build commands exactly as follows:
   - Install Command: `true`
   - Build Command: `npm install && npm run build`
   - Start Command: `npm start`
4. The project uses Zod 4 because the current `mcp-use` release declares Zod 4 as a peer dependency.
5. Configure `DASHBOARD_PASSWORD` as a Wasmer secret/environment variable before exposing the dashboard. Set a long, unique password.
6. Set `COOKIE_SECURE=true`.
7. Keep the platform-provided `PORT`; do not hard-code it to 3000. The app listens on `PORT` for public traffic and uses 3000/3001/3002 only for internal services.
8. After deployment, open `/` and sign in using `DASHBOARD_PASSWORD`. In **API Keys**, create a key and copy it immediately. The remote MCP endpoint requires that key as a Bearer token. Then test `https://YOUR-APP.wasmer.app/_health` and connect to `https://YOUR-APP.wasmer.app/mcp` with the key.

### Important deployment limitations

- This is a Wasmer compatibility build, not a verified production deployment. The `mcp-use` transport and its Node.js dependencies must be tested on Wasmer's current Node.js 24 runtime.
- Wasmer Edge apps are stateless/ephemeral by default. The `.data` directory and generated `.env` file in this build are not guaranteed to survive instance replacement or scale-out. Before relying on API keys, logs, client records, or inspector history in production, attach persistent storage and set `DATA_DIR` to the mounted path (or move state to a managed database). Do not assume in-memory sessions are shared across app instances.
- The admin dashboard is exposed on the same origin as the MCP endpoint and protected by its login cookie. Use a strong `DASHBOARD_PASSWORD`; do not place secrets in source control. The gateway enforces an API-key Bearer token on every `/mcp` request.
- The gateway routes `/mcp` to the MCP listener, `/v1/*` and `/health` to the API, and other paths to the dashboard. It supports ordinary HTTP request/response streaming; websocket upgrade behavior is not implemented.
- Wasmer Node.js support is currently documented as beta. If the app fails at startup or the MCP handshake fails, capture the deployment logs before changing the project.

## Local test

```bash
npm install
npm run build
PORT=8080 npm start
```

Then check `http://127.0.0.1:8080/_health`, open `http://127.0.0.1:8080/`, and test MCP with a Streamable HTTP-compatible client.

---

# MCP Control Center

A management dashboard and remote MCP server built with Express + `mcp-use`. It exposes:

- MCP server (default port 3000)
- Chat Completions API (default port 3001)
- Admin dashboard (default port 3002)

## Requirements

- Node.js 20+
- npm

## Install and run

```bash
npm install
cp .env.example .env
npm run typecheck
npm run dev
```

On first startup, if `DASHBOARD_PASSWORD` is not set, the server generates one, saves it to `.env`, and prints it once in the terminal. Save it securely. Open http://127.0.0.1:3002 and sign in.

The dashboard password is separate from API keys. In **API Keys**, generate an API key; the secret is displayed only once. API key hashes and metadata are stored in `.data/api-keys.json`.

## Test the Chat API

```bash
curl http://127.0.0.1:3001/v1/chat/completions \
  -H "Authorization: Bearer YOUR_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model":"mcp-bridge-local","messages":[{"role":"user","content":"ping"}]}'
```

## Configuration

Edit `.env` before startup:

```dotenv
MCP_PORT=3000
API_PORT=3001
DASHBOARD_PORT=3002
MODEL_ID=mcp-bridge-local
HOST=127.0.0.1
DASHBOARD_PASSWORD=choose-a-long-unique-password
```

Restart the process after changing ports, host, model ID, or dashboard password. `HOST=127.0.0.1` keeps the services local to the machine by default. Do not expose the dashboard directly to the public internet. For remote access, put it behind a properly configured HTTPS reverse proxy and additional access controls.

## Live monitoring

The Overview page refreshes automatically every 3 seconds while the browser tab is visible. The Logs page also refreshes automatically while open. Event history is stored in `.data/logs.json`; API traffic, MCP tool executions, resource reads, authentication events, and dashboard actions are recorded. The metrics endpoint is available to an authenticated dashboard session at `/admin/api/metrics`. The **Client Sessions** page shows MCP session IDs (hashed before display), first/last activity, tool calls and resource reads. Its endpoint is `/admin/api/mcp-sessions`.

## Important implementation notes

- Tool and resource enable/disable controls are in-memory runtime switches; they reset to enabled after restart.
- Activity logs are persisted in `.data/logs.json` (up to 2,000 recent entries) and survive server restarts. The dashboard polls live metrics and recent events every 3 seconds while the tab is visible. CPU, system RAM, and API throughput charts sample every 5 seconds; the last 24 hours (up to 17,280 samples) are stored in `.data/performance.json`. Threshold alerts are shown for process CPU at 80% and system memory at 90%.
- Live metrics include API request totals, failed requests, active requests, average API latency, MCP tool calls, and MCP resource reads. Request counters are process-local and reset after restart; event logs and performance samples are persistent. CPU is the Node.js process CPU usage normalized across available CPU cores; RAM chart shows system-wide memory utilization, with process RSS recorded in each sample.
- The included Chat API is a local regex-to-tool router, not an LLM inference server. The `stream: true` response sends the completed answer as an SSE chunk; it is not token-by-token model generation.
- MCP tools/resources are registered when the MCP server starts. The dashboard toggles execution/read access without dynamically registering or unregistering protocol definitions.
- MCP client session monitoring is activity-based. A session is labelled “Recently active” after a tool/resource request within two minutes; this wrapper does not expose a reliable transport disconnect event, so the label does not guarantee an open socket. Calls without an exposed session ID are counted separately. Session activity is in-memory and resets after restart; raw session identifiers are hashed before display.
- Verify the installed `mcp-use` version's `MCPServer.listen`, `.tool`, and `.resource` APIs if you use a different release.

### Performance history API

The authenticated endpoint `GET /admin/api/performance` returns recent CPU, RAM, and request-throughput samples plus alert thresholds. Samples are collected every five seconds and retained for up to 24 hours.

### MCP client sessions API

The authenticated `GET /admin/api/mcp-sessions` endpoint returns known session activity, per-session tool/resource counts, a two-minute recent-activity window, and requests for which the MCP wrapper did not expose a session ID. It does not claim to detect transport disconnects.

## MCP Client Manager

The Dashboard includes a Client Manager that discovers inbound MCP clients when the server receives tool/resource activity. It stores hashed session identifiers, client name/version when exposed by the transport metadata, first/last activity timestamps, tool/resource counts, and failed tool-call counts in `.data/mcp-clients.json`. The registry is capped at 500 entries. Administrators can forget a registry entry; it will be rediscovered if the client sends another request.

This is an inbound MCP server: the server cannot initiate a reconnect to a remote client. The current `mcp-use` wrapper does not expose reliable transport connect/disconnect callbacks in this integration, so activity state is an observation window, not a guaranteed socket state. Reconnection must be initiated by the MCP client application itself.


## MCP Client Setup Wizard

The Dashboard includes a Client Setup Wizard for Claude Desktop, Cursor, and Visual Studio Code. It generates JSON snippets for the Streamable HTTP endpoint (`http://127.0.0.1:<MCP_PORT>/mcp`), supports copy/download, and offers an HTTP reachability check. The wizard does not edit client files automatically; merge the generated entry into the relevant client configuration and restart/reload that client.

The default URL is loopback and therefore only works when the MCP client runs on the same machine. For remote clients, use a reachable HTTPS endpoint and configure appropriate network security/authentication before sharing it. The reachability check verifies HTTP response only; it does not perform a full MCP initialize/tools-list handshake. Claude Desktop remote URL configuration availability can vary by Desktop release; if the config-file URL entry is not supported, use the app's Connectors interface.

## MCP Inspector

The Dashboard includes an authenticated **MCP Inspector** page. It lists the server's registered tools and resources, validates tool arguments against each tool's Zod schema, runs only allowlisted local handlers, and reads only registered resources. Tool execution has a 10-second response timeout. The inspector is a direct local handler test; it does not create a separate MCP client session or prove a remote protocol handshake. Recent inspector runs (up to 100) are retained in memory and reset when the process restarts.

Protected endpoints:
- `GET /admin/api/inspector` — tools, resources, and recent runs.
- `POST /admin/api/inspector/tools/:name/run` — execute one registered, enabled tool with `{ "arguments": {} }`.
- `POST /admin/api/inspector/resources/:name/read` — read one registered, enabled resource.

All endpoints require the Dashboard administrator session. The inspector cannot execute shell commands, arbitrary code, or unregistered tools.
# mybot-nexus-wasmer-zod4
