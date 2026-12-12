import express, { type NextFunction, type Request, type Response } from "express";
import { createServer as createHttpServer, request as httpRequest } from "node:http";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync, chmodSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { cpus, totalmem, freemem } from "node:os";
import { z } from "zod";
import { MCPServer, markdown, text } from "mcp-use";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PUBLIC_DIR = resolve(ROOT, "public");
const DATA_DIR = resolve(process.env.DATA_DIR ?? resolve(ROOT, ".data"));
const ENV_FILE = resolve(process.env.ENV_FILE ?? resolve(ROOT, ".env"));
const KEY_STORE = resolve(DATA_DIR, "api-keys.json");
const LOG_STORE = resolve(DATA_DIR, "logs.json");
const PERF_STORE = resolve(DATA_DIR, "performance.json");
const MCP_CLIENT_STORE = resolve(DATA_DIR, "mcp-clients.json");
const MCP_SESSION_ACTIVE_MS = 2 * 60 * 1000;
const SESSION_TTL_MS = 8 *  60 * 60 * 1000;
const STARTED_AT = Date.now();

function parseEnv(content: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of content.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const m = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!m) continue;
    let value = m[2].trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
    out[m[1]] = value;
  }
  return out;
}
function atomicWrite(path: string, data: string, mode = 0o600) {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${randomUUID()}.tmp`;
  writeFileSync(temp, data, { encoding: "utf8", mode, flag: "wx" });
  renameSync(temp, path);
  try { chmodSync(path, mode); } catch { /* Windows */ }
}
function loadEnv() {
  if (!existsSync(ENV_FILE)) return;
  const parsed = parseEnv(readFileSync(ENV_FILE, "utf8"));
  for (const [k, v] of Object.entries(parsed)) if (process.env[k] === undefined) process.env[k] = v;
}
function upsertEnv(name: string, value: string) {
  const old = existsSync(ENV_FILE) ? readFileSync(ENV_FILE, "utf8") : "";
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`^[\\t ]*(?:export[\\t ]+)?${escaped}[\\t ]*=.*$`, "m");
  const next = re.test(old) ? old.replace(re, `${name}=${value}`) : old + (old && !old.endsWith("\n") ? "\n" : "") + `${name}=${value}\n`;
  atomicWrite(ENV_FILE, next);
}
loadEnv();

function port(name: string, fallback: number) {
  const raw = process.env[name];
  if (!raw) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 65535) throw new Error(`Invalid ${name}: ${raw}`);
  return n;
}
const EDGE_PORT = port("PORT", 8080);
const MCP_PORT = port("MCP_PORT", 3000);
const API_PORT = port("API_PORT", 3001);
const DASHBOARD_PORT = port("DASHBOARD_PORT", 3002);
const HOST = process.env.HOST ?? "127.0.0.1";
const MODEL_ID = process.env.MODEL_ID ?? "mcp-bridge-local";
if (new Set([MCP_PORT, API_PORT, DASHBOARD_PORT]).size !== 3) throw new Error("MCP_PORT, API_PORT and DASHBOARD_PORT must be different.");

const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
const safeEqual = (a: string, b: string) => {
  const ah = Buffer.from(sha(a), "hex"); const bh = Buffer.from(sha(b), "hex");
  return timingSafeEqual(ah, bh);
};

// Admin password is independent from API keys. It is generated once and persisted in .env.
let adminPassword = process.env.DASHBOARD_PASSWORD?.trim();
let generatedAdminPassword = false;
if (!adminPassword) {
  adminPassword = `adm_${randomBytes(24).toString("base64url")}`;
  try { upsertEnv("DASHBOARD_PASSWORD", adminPassword); process.env.DASHBOARD_PASSWORD = adminPassword; generatedAdminPassword = true; }
  catch (error) { throw new Error(`Could not persist DASHBOARD_PASSWORD to ${ENV_FILE}. Set DASHBOARD_PASSWORD manually in .env and restart.`, { cause: error }); }
}
const ADMIN_PASSWORD = adminPassword;

interface ApiKeyRecord { id: string; name: string; hash: string; prefix: string; createdAt: string; lastUsedAt: string | null; revoked: boolean; }
interface ApiKeyStore { keys: ApiKeyRecord[]; }
function readKeyStore(): ApiKeyStore {
  try {
    if (existsSync(KEY_STORE)) {
      const value = JSON.parse(readFileSync(KEY_STORE, "utf8")) as ApiKeyStore;
      if (Array.isArray(value.keys)) return value;
    }
  } catch (e) { console.error("[KEYS] Could not read key store:", e); }
  return { keys: [] };
}
let keyStore = readKeyStore();
function saveKeyStore() { atomicWrite(KEY_STORE, JSON.stringify(keyStore, null, 2)); }
function createApiKey(name: string) {
  const key = `sk-local-${randomBytes(32).toString("base64url")}`;
  const record: ApiKeyRecord = { id: randomUUID(), name: name.slice(0, 60) || "API key", hash: sha(key), prefix: key.slice(0, 17), createdAt: new Date().toISOString(), lastUsedAt: null, revoked: false };
  keyStore.keys.unshift(record); saveKeyStore();
  return { key, record };
}
// Migrate an existing LOCAL_API_KEY or create the first key on initial startup.
if (keyStore.keys.length === 0) {
  const legacy = process.env.LOCAL_API_KEY?.trim();
  if (legacy) {
    keyStore.keys.push({ id: randomUUID(), name: "Migrated LOCAL_API_KEY", hash: sha(legacy), prefix: legacy.slice(0, 17), createdAt: new Date().toISOString(), lastUsedAt: null, revoked: false });
    saveKeyStore();
  }
  // On a fresh install, create the first API key from Dashboard → API Keys.
}

interface ToolDef {
  name: string; description: string; schema?: z.ZodObject<z.ZodRawShape>;
  match: (input: string) => Record<string, unknown> | null;
  run: (args: any) => Promise<string> | string;
}
const TOOLS: ToolDef[] = [
  { name: "ping", description: "Health check tool returning pong and timestamp.", match: t => /\bping\b|بينغ/i.test(t) ? {} : null, run: () => `pong @ ${new Date().toISOString()}` },
  { name: "get_time", description: "Get server date and time for an IANA timezone.", schema: z.object({ timezone: z.string().optional() }), match: t => /\b(time|date)\b|الوقت|الساعة|التاريخ/i.test(t) ? { timezone: "Africa/Casablanca" } : null, run: ({ timezone }: { timezone?: string }) => { const tz = timezone ?? "UTC"; try { return `${new Date().toLocaleString("en-GB", { timeZone: tz, hour12: false })} (${tz})`; } catch { throw new Error(`Invalid timezone: ${tz}`); } } },
  { name: "add", description: "Add two numbers.", schema: z.object({ a: z.number().finite(), b: z.number().finite() }), match: t => { const m = t.match(/(-?\d+(?:\.\d+)?)\s*\+\s*(-?\d+(?:\.\d+)?)/); return m ? { a: Number(m[1]), b: Number(m[2]) } : null; }, run: ({ a, b }: { a: number; b: number }) => `${a} + ${b} = ${a + b}` },
  { name: "help", description: "List available local tools.", match: t => /\b(help|tools)\b|مساعدة|الأدوات/i.test(t) ? {} : null, run: () => TOOLS.filter(t => toolEnabled.get(t.name) !== false).map(t => `- ${t.name}: ${t.description}`).join("\n") },
];
const toolEnabled = new Map<string, boolean>(TOOLS.map(t => [t.name, true]));
interface ResourceDef { name: string; uri: string; title: string; read: () => string; }
const RESOURCES: ResourceDef[] = [
  { name: "about", uri: "app://about", title: "About this server", read: () => "# Dual MCP + Chat Server\n\nStandalone MCP server with a local Chat Completions API and management dashboard." },
  { name: "status", uri: "app://status", title: "Server status", read: () => `# Status\n\n- Uptime: ${Math.round((Date.now() - STARTED_AT) / 1000)}s\n- Tools: ${TOOLS.filter(t => toolEnabled.get(t.name) !== false).map(t => t.name).join(", ")}` },
];
const resourceEnabled = new Map<string, boolean>(RESOURCES.map(r => [r.name, true]));

interface LogEntry { id: string; at: string; level: "info" | "warn" | "error"; type: string; message: string; status?: number; }
function readPersistedLogs(): LogEntry[] {
  try {
    if (!existsSync(LOG_STORE)) return [];
    const parsed = JSON.parse(readFileSync(LOG_STORE, "utf8"));
    return Array.isArray(parsed) ? parsed.slice(0, 2000) as LogEntry[] : [];
  } catch (error) {
    console.error("[LOGS] Could not load persisted logs:", error);
    return [];
  }
}
const logs: LogEntry[] = readPersistedLogs();
function persistLogs() {
  try { atomicWrite(LOG_STORE, JSON.stringify(logs)); }
  catch (error) { console.error("[LOGS] Could not persist logs:", error); }
}
function log(level: LogEntry["level"], type: string, message: string, status?: number) {
  logs.unshift({ id: randomUUID(), at: new Date().toISOString(), level, type, message: message.slice(0, 500), status });
  if (logs.length > 2000) logs.length = 2000;
  persistLogs();
}

interface PerformanceSample { at: string; cpuPercent: number; memoryPercent: number; rssMb: number; requestsPerSecond: number; }
function readPerformanceSamples(): PerformanceSample[] {
  try { if (!existsSync(PERF_STORE)) return []; const data = JSON.parse(readFileSync(PERF_STORE, "utf8")); return Array.isArray(data) ? data.slice(-17280) as PerformanceSample[] : []; }
  catch (error) { console.error("[PERF] Could not load performance history:", error); return []; }
}
const performanceSamples = readPerformanceSamples();
function persistPerformanceSamples() { try { atomicWrite(PERF_STORE, JSON.stringify(performanceSamples)); } catch (error) { console.error("[PERF] Could not persist performance history:", error); } }
let previousCpu = process.cpuUsage();
let previousCpuAt = Date.now();
let previousRequestCount = 0;
function samplePerformance() {
  const now = Date.now(); const elapsedMs = Math.max(1, now - previousCpuAt);
  const cpuDelta = process.cpuUsage(previousCpu);
  const cpuPercent = Math.min(100, Math.max(0, ((cpuDelta.user + cpuDelta.system) / 1000 / elapsedMs / Math.max(1, cpus().length)) * 100));
  const memory = process.memoryUsage(); const systemTotal = totalmem();
  const memoryPercent = systemTotal ? ((systemTotal - freemem()) / systemTotal) * 100 : 0;
  const requestRate = Math.max(0, (apiMetrics.totalRequests - previousRequestCount) / (elapsedMs / 1000));
  performanceSamples.push({ at: new Date(now).toISOString(), cpuPercent: Number(cpuPercent.toFixed(2)), memoryPercent: Number(memoryPercent.toFixed(2)), rssMb: Number((memory.rss / 1048576).toFixed(1)), requestsPerSecond: Number(requestRate.toFixed(2)) });
  if (performanceSamples.length > 17280) performanceSamples.splice(0, performanceSamples.length - 17280);
  previousCpu = process.cpuUsage(); previousCpuAt = now; previousRequestCount = apiMetrics.totalRequests;
  persistPerformanceSamples();
}
setInterval(samplePerformance, 5000).unref();

const apiMetrics = {
  totalRequests: 0,
  failedRequests: 0,
  activeRequests: 0,
  totalLatencyMs: 0,
  mcpToolCalls: 0,
  mcpResourceReads: 0,
  lastRequestAt: null as string | null,
  startedAt: new Date(STARTED_AT).toISOString(),
};
interface Session { expires: number; }
const sessions = new Map<string, Session>();
interface McpClientSession { id: string; clientName: string; clientVersion: string; firstSeenAt: string; lastSeenAt: string; lastMethod: string; toolCalls: number; resourceReads: number; failedCalls: number; lastErrorAt: string | null; }
function readMcpClientStore(): McpClientSession[] {
  try { if (!existsSync(MCP_CLIENT_STORE)) return []; const parsed = JSON.parse(readFileSync(MCP_CLIENT_STORE, "utf8")); return Array.isArray(parsed) ? parsed.slice(0, 500) as McpClientSession[] : []; }
  catch (error) { console.error("[MCP CLIENTS] Could not read client store:", error); return []; }
}
const mcpClientSessions = new Map<string, McpClientSession>(readMcpClientStore().map(client => [client.id.replace(/^mcp_/, ""), client]));
function persistMcpClients() { try { atomicWrite(MCP_CLIENT_STORE, JSON.stringify([...mcpClientSessions.values()].slice(0, 500), null, 2)); } catch (error) { console.error("[MCP CLIENTS] Could not persist client store:", error); } }
let mcpUnidentifiedActivity = 0;
function trackMcpClient(extra: unknown, method: "tool" | "resource", name: string, failed = false) {
  const meta = extra && typeof extra === "object" ? extra as Record<string, any> : {};
  const rawId = [meta.sessionId, meta.session_id, meta.requestInfo?.sessionId, meta.requestInfo?.session_id].find(v => typeof v === "string" && v.length > 0);
  if (!rawId) { mcpUnidentifiedActivity += 1; return; }
  // Never expose raw MCP session identifiers in the dashboard.
  const id = sha(String(rawId)).slice(0, 12);
  const now = new Date().toISOString();
  const clientInfo = [meta.clientInfo, meta.requestInfo?.clientInfo, meta.client_info].find(v => v && typeof v === "object") as Record<string, unknown> | undefined;
  const current = mcpClientSessions.get(id) ?? { id: `mcp_${id}`, clientName: "Unknown MCP client", clientVersion: "—", firstSeenAt: now, lastSeenAt: now, lastMethod: "first activity", toolCalls: 0, resourceReads: 0, failedCalls: 0, lastErrorAt: null }; 
  if (typeof clientInfo?.name === "string" && clientInfo.name.trim()) current.clientName = clientInfo.name.slice(0, 100);
  if (typeof clientInfo?.version === "string" && clientInfo.version.trim()) current.clientVersion = clientInfo.version.slice(0, 60);
  current.lastSeenAt = now;
  current.lastMethod = `${method}:${name}`;
  if (!failed) { if (method === "tool") current.toolCalls += 1; else current.resourceReads += 1; }
  if (failed) { current.failedCalls += 1; current.lastErrorAt = now; }
  mcpClientSessions.set(id, current);
  persistMcpClients();
  if (mcpClientSessions.size > 500) {
    const oldest = [...mcpClientSessions.values()].sort((a, b) => a.lastSeenAt.localeCompare(b.lastSeenAt)).slice(0, mcpClientSessions.size - 500);
    for (const entry of oldest) mcpClientSessions.delete(entry.id.replace(/^mcp_/, ""));
  }
}
function getMcpSessionSnapshot() {
  const now = Date.now();
  const clients = [...mcpClientSessions.values()].map(client => ({ ...client, status: now - Date.parse(client.lastSeenAt) <= MCP_SESSION_ACTIVE_MS ? "recent" : "idle", idleSeconds: Math.max(0, Math.floor((now - Date.parse(client.lastSeenAt)) / 1000)) })).sort((a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt));
  return { clients, recentCount: clients.filter(c => c.status === "recent").length, knownCount: clients.length, failedCalls: clients.reduce((sum, c) => sum + c.failedCalls, 0), unidentifiedActivity: mcpUnidentifiedActivity, activeWindowSeconds: MCP_SESSION_ACTIVE_MS / 1000, note: "MCP transport disconnect events are not exposed by this server wrapper. Recent means a session made a tool/resource request within the activity window; it is not a guaranteed open socket." };
}
interface InspectorRun { id: string; at: string; kind: "tool" | "resource"; name: string; ok: boolean; durationMs: number; output?: string; error?: string; }
const inspectorRuns: InspectorRun[] = [];
function recordInspectorRun(run: InspectorRun) { inspectorRuns.unshift(run); if (inspectorRuns.length > 100) inspectorRuns.length = 100; }

const loginAttempts = new Map<string, { count: number; until: number }>();

function registerMcp(server: InstanceType<typeof MCPServer>) {
  const s = server as any;
  for (const tool of TOOLS) {
    const def: Record<string, unknown> = { name: tool.name, description: tool.description };
    if (tool.schema) def.schema = tool.schema;
    s.tool(def, async (args: unknown, extra?: unknown) => {
      trackMcpClient(extra, "tool", tool.name);
      apiMetrics.mcpToolCalls += 1;
      if (toolEnabled.get(tool.name) === false) throw new Error(`Tool ${tool.name} is disabled.`);
      try {
        const result = await tool.run(args ?? {});
        log("info", "mcp.tool", `MCP tool executed: ${tool.name}`);
        return text(result);
      } catch (error) {
        log("error", "mcp.tool.error", `MCP tool failed: ${tool.name}`);
        trackMcpClient(extra, "tool", tool.name, true);
        throw error;
      }
    });
  }
  for (const resource of RESOURCES) {
    s.resource({ name: resource.name, uri: resource.uri, title: resource.title }, async (extra?: unknown) => {
      trackMcpClient(extra, "resource", resource.name);
      apiMetrics.mcpResourceReads += 1;
      if (resourceEnabled.get(resource.name) === false) throw new Error(`Resource ${resource.name} is disabled.`);
      log("info", "mcp.resource", `MCP resource read: ${resource.name}`);
      return markdown(resource.read());
    });
  }
}

class ApiError extends Error {
  constructor(public status: number, public code: string, message: string, public type = "invalid_request_error") { super(message); }
}
type ChatMessage = { role: string; content: unknown };
function contentToText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map(p => p && typeof p === "object" && (p as any).type === "text" ? String((p as any).text ?? "") : "").filter(Boolean).join("\n");
  return "";
}
interface ToolRun { tool: string; ok: boolean; args: Record<string, unknown>; output?: string; error?: string; }
async function runMatchingTools(input: string): Promise<ToolRun[]> {
  const runs: ToolRun[] = [];
  for (const tool of TOOLS) {
    if (toolEnabled.get(tool.name) === false) continue;
    const args = tool.match(input); if (!args) continue;
    try { const parsed = tool.schema ? tool.schema.parse(args) : args; runs.push({ tool: tool.name, ok: true, args: parsed, output: String(await tool.run(parsed)) }); }
    catch (e) { runs.push({ tool: tool.name, ok: false, args, error: e instanceof Error ? e.message : String(e) }); }
  }
  return runs;
}
function buildAnswer(runs: ToolRun[]) {
  if (!runs.length) return "No local MCP tool matched your message.\nAvailable tools:\n" + TOOLS.filter(t => toolEnabled.get(t.name) !== false).map(t => `- ${t.name}: ${t.description}`).join("\n");
  if (runs.length === 1) return runs[0].ok ? runs[0].output! : `Tool "${runs[0].tool}" failed: ${runs[0].error}`;
  return runs.map(r => r.ok ? `• ${r.tool}: ${r.output}` : `• ${r.tool}: ✗ ${r.error}`).join("\n");
}
const approxTokens = (s: string) => Math.max(1, Math.ceil(s.length / 4));

const apiApp = express();
apiApp.disable("x-powered-by");
apiApp.use(express.json({ limit: "1mb" }));
apiApp.use((req, res, next) => {
  const started = Date.now();
  apiMetrics.totalRequests += 1;
  apiMetrics.activeRequests += 1;
  apiMetrics.lastRequestAt = new Date().toISOString();
  res.on("finish", () => {
    const duration = Date.now() - started;
    apiMetrics.activeRequests = Math.max(0, apiMetrics.activeRequests - 1);
    apiMetrics.totalLatencyMs += duration;
    if (res.statusCode >= 400) apiMetrics.failedRequests += 1;
    log(res.statusCode >= 500 ? "error" : res.statusCode >= 400 ? "warn" : "info", "api.request", `${req.method} ${req.path} completed in ${duration}ms`, res.statusCode);
  });
  next();
});
function requireApiKey(req: Request, _res: Response, next: NextFunction) {
  const m = (req.header("authorization") ?? "").match(/^Bearer\s+(\S+)$/i);
  if (!m) return next(new ApiError(401, "missing_api_key", "Expected Authorization: Bearer <API_KEY>.", "authentication_error"));
  const hash = sha(m[1]);
  const record = keyStore.keys.find(k => !k.revoked && safeEqual(hash, k.hash));
  if (!record) return next(new ApiError(401, "invalid_api_key", "Incorrect or revoked API key.", "authentication_error"));
  record.lastUsedAt = new Date().toISOString();
  next();
}
apiApp.get("/health", (_req, res) => res.json({ status: "ok", mcp_port: MCP_PORT, api_port: API_PORT, model: MODEL_ID, tools: TOOLS.filter(t => toolEnabled.get(t.name) !== false).map(t => t.name) }));
apiApp.get("/v1/models", requireApiKey, (_req, res) => res.json({ object: "list", data: [{ id: MODEL_ID, object: "model", created: Math.floor(STARTED_AT / 1000), owned_by: "local" }] }));
apiApp.post("/v1/chat/completions", requireApiKey, async (req, res, next) => {
  try {
    const body = req.body as Record<string, unknown>;
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new ApiError(400, "invalid_body", "Request body must be a JSON object.");
    if (!Array.isArray(body.messages) || body.messages.length === 0 || body.messages.length > 100) throw new ApiError(400, "invalid_messages", "messages must be a non-empty array with at most 100 items.");
    const messages = body.messages as ChatMessage[];
    if (messages.some(m => !m || typeof m !== "object" || typeof m.role !== "string")) throw new ApiError(400, "invalid_messages", "Each message must have a string role.");
    const lastUser = [...messages].reverse().find(m => m.role === "user");
    if (!lastUser) throw new ApiError(400, "no_user_message", "At least one user message is required.");
    const model = typeof body.model === "string" && body.model.trim() ? body.model : MODEL_ID;
    const userText = contentToText(lastUser.content);
    const runs = await runMatchingTools(userText);
    const answer = buildAnswer(runs);
    const id = `chatcmpl-${randomUUID()}`; const created = Math.floor(Date.now() / 1000);
    const promptTokens = approxTokens(messages.map(m => contentToText(m.content)).join("\n")); const completionTokens = approxTokens(answer);
    log("info", "chat.completion", `Chat completion executed (${runs.length} tool match(es)).`, 200);
    if (body.stream === true) {
      res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache, no-transform", Connection: "keep-alive", "X-Accel-Buffering": "no" });
      const send = (delta: object, finish: string | null) => { if (!res.destroyed) res.write(`data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`); };
      send({ role: "assistant", content: "" }, null); send({ content: answer }, null); send({}, "stop"); if (!res.destroyed) { res.write("data: [DONE]\n\n"); res.end(); } return;
    }
    res.json({ id, object: "chat.completion", created, model, choices: [{ index: 0, message: { role: "assistant", content: answer }, finish_reason: "stop" }], usage: { prompt_tokens: promptTokens, completion_tokens: completionTokens, total_tokens: promptTokens + completionTokens }, mcp_tool_results: runs });
  } catch (e) { next(e); }
});
apiApp.use((_req, res) => res.status(404).json({ error: { message: "Route not found.", type: "invalid_request_error", code: "not_found" } }));
apiApp.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
  if (res.headersSent) return;
  if (err instanceof ApiError) return res.status(err.status).json({ error: { message: err.message, type: err.type, code: err.code } });
  if (err?.type === "entity.parse.failed") return res.status(400).json({ error: { message: "Invalid JSON.", type: "invalid_request_error", code: "invalid_json" } });
  if (err?.type === "entity.too.large") return res.status(413).json({ error: { message: "Payload too large.", type: "invalid_request_error", code: "payload_too_large" } });
  log("error", "api.error", err instanceof Error ? err.message : "Unknown API error", 500);
  console.error("[API ERROR]", err); return res.status(500).json({ error: { message: "Internal server error.", type: "server_error", code: "internal_error" } });
});

const adminApp = express();
adminApp.disable("x-powered-by");
adminApp.use(express.json({ limit: "100kb" }));
adminApp.get("/", (_req, res) => res.sendFile(resolve(PUBLIC_DIR, "index.html")));
adminApp.post("/admin/login", (req, res) => {
  const ip = req.ip ?? "unknown"; const now = Date.now(); const attempt = loginAttempts.get(ip);
  if (attempt && attempt.until > now && attempt.count >= 8) return res.status(429).json({ error: "Too many login attempts. Try again later." });
  const supplied = typeof req.body?.password === "string" ? req.body.password : "";
  if (!adminPassword || !safeEqual(supplied, ADMIN_PASSWORD)) {
    const next = !attempt || attempt.until < now ? { count: 1, until: now + 10 * 60 * 1000 } : { ...attempt, count: attempt.count + 1 };
    loginAttempts.set(ip, next); log("warn", "auth.login_failed", "Dashboard login failed.", 401);
    return res.status(401).json({ error: "Invalid dashboard password." });
  }
  loginAttempts.delete(ip); const token = randomBytes(32).toString("base64url"); sessions.set(token, { expires: now + SESSION_TTL_MS });
  res.setHeader("Set-Cookie", `mcp_admin=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}${process.env.COOKIE_SECURE === "true" ? "; Secure" : ""}`);
  log("info", "auth.login", "Dashboard login successful.", 200); res.json({ ok: true });
});
function requireAdmin(req: Request, res: Response, next: NextFunction) {
  const cookie = req.headers.cookie ?? ""; const token = cookie.split(";").map(v => v.trim()).find(v => v.startsWith("mcp_admin="))?.slice("mcp_admin=".length);
  const session = token ? sessions.get(token) : undefined;
  if (!token || !session || session.expires < Date.now()) { if (token) sessions.delete(token); return res.status(401).json({ error: "Authentication required." }); }
  session.expires = Date.now() + SESSION_TTL_MS; next();
}
adminApp.post("/admin/logout", requireAdmin, (req, res) => {
  const token = (req.headers.cookie ?? "").split(";").map(v => v.trim()).find(v => v.startsWith("mcp_admin="))?.slice("mcp_admin=".length);
  if (token) sessions.delete(token);
  res.setHeader("Set-Cookie", "mcp_admin=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0"); res.json({ ok: true });
});
adminApp.use("/admin/api", requireAdmin);
adminApp.get("/admin/api/connection-check", async (_req, res) => {
  const url = `http://127.0.0.1:${MCP_PORT}/mcp`;
  try {
    const response = await fetch(url, { method: "GET", signal: AbortSignal.timeout(3000) });
    const reachable = response.status !== 404 && response.status < 500;
    log(reachable ? "info" : "warn", "mcp.connection_check", `MCP endpoint reachability check returned HTTP ${response.status}.`, response.status);
    res.json({ reachable, status: response.status, url, message: reachable ? undefined : `HTTP ${response.status}` });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Connection failed";
    log("warn", "mcp.connection_check", `MCP endpoint reachability check failed: ${message}`);
    res.json({ reachable: false, url, message });
  }
});
adminApp.get("/admin/api/overview", (_req, res) => res.json({ uptime: Math.floor((Date.now() - STARTED_AT) / 1000), model: MODEL_ID, ports: { mcp: MCP_PORT, api: API_PORT, dashboard: DASHBOARD_PORT }, host: HOST, tools: TOOLS.length, enabledTools: [...toolEnabled.values()].filter(Boolean).length, resources: RESOURCES.length, enabledResources: [...resourceEnabled.values()].filter(Boolean).length, requests: logs.filter(l => l.type === "chat.completion").length, errors: logs.filter(l => l.level === "error").length, apiKeys: keyStore.keys.filter(k => !k.revoked).length, status: "online" }));
adminApp.get("/admin/api/mcp-sessions", (_req, res) => res.json(getMcpSessionSnapshot()));
adminApp.delete("/admin/api/mcp-sessions/:id", (req, res) => {
  const id = String(req.params.id || "");
  if (!/^mcp_[a-f0-9]{12}$/.test(id)) return res.status(400).json({ error: "Invalid MCP client identifier." });
  const removed = mcpClientSessions.delete(id.slice(4));
  if (!removed) return res.status(404).json({ error: "MCP client not found." });
  persistMcpClients(); log("warn", "mcp.client.forgotten", `MCP client removed from observed registry: ${id}`); res.json({ ok: true });
});
adminApp.get("/admin/api/performance", (_req, res) => res.json({ samples: performanceSamples.slice(-180), current: performanceSamples.at(-1) ?? null, alerts: { cpuPercent: 80, systemMemoryPercent: 90, rssMb: Math.round(process.memoryUsage().rss / 1048576) } }));
adminApp.get("/admin/api/metrics", (_req, res) => res.json({
  ...apiMetrics,
  averageLatencyMs: apiMetrics.totalRequests ? Math.round(apiMetrics.totalLatencyMs / apiMetrics.totalRequests) : 0,
  uptimeSeconds: Math.floor((Date.now() - STARTED_AT) / 1000),
  logEntries: logs.length,
  logsPersisted: existsSync(LOG_STORE),
}));
adminApp.get("/admin/api/inspector", (_req, res) => res.json({
  tools: TOOLS.map(t => ({ name: t.name, description: t.description, enabled: toolEnabled.get(t.name) !== false, inputSchema: t.schema ? (t.schema as any).shape ? Object.fromEntries(Object.entries((t.schema as any).shape).map(([key, value]: [string, any]) => [key, { type: value?._def?.typeName === "ZodNumber" ? "number" : "string", optional: Boolean(value?.isOptional?.()) }])) : {} : {} })),
  resources: RESOURCES.map(r => ({ name: r.name, uri: r.uri, title: r.title, enabled: resourceEnabled.get(r.name) !== false })),
  recentRuns: inspectorRuns.slice(0, 30),
}));
adminApp.post("/admin/api/inspector/tools/:name/run", async (req, res) => {
  const tool = TOOLS.find(t => t.name === req.params.name);
  if (!tool) return res.status(404).json({ error: "Tool not found." });
  if (toolEnabled.get(tool.name) === false) return res.status(409).json({ error: `Tool ${tool.name} is disabled.` });
  const args = req.body?.arguments ?? {};
  if (!args || typeof args !== "object" || Array.isArray(args)) return res.status(400).json({ error: "arguments must be a JSON object." });
  if (tool.schema) {
    const parsed = tool.schema.safeParse(args);
    if (!parsed.success) return res.status(400).json({ error: "Input validation failed.", details: parsed.error.issues.map(issue => ({ path: issue.path.join("."), message: issue.message })) });
  } else if (Object.keys(args).length) return res.status(400).json({ error: "This tool does not accept arguments." });
  const started = Date.now();
  const timeoutPromise = new Promise<never>((_, reject) => { const timer = setTimeout(() => reject(new Error("Tool execution timed out after 10 seconds.")), 10000); timer.unref(); });
  try {
    const output = await Promise.race([Promise.resolve(tool.run(args)), timeoutPromise]);
    const durationMs = Date.now() - started;
    apiMetrics.mcpToolCalls += 1;
    recordInspectorRun({ id: randomUUID(), at: new Date().toISOString(), kind: "tool", name: tool.name, ok: true, durationMs, output: String(output).slice(0, 12000) });
    log("info", "inspector.tool", `Inspector executed MCP tool: ${tool.name}`);
    return res.json({ ok: true, name: tool.name, durationMs, output: String(output) });
  } catch (error) {
    const durationMs = Date.now() - started;
    const message = error instanceof Error ? error.message : "Tool execution failed.";
    recordInspectorRun({ id: randomUUID(), at: new Date().toISOString(), kind: "tool", name: tool.name, ok: false, durationMs, error: message });
    log("error", "inspector.tool.error", `Inspector tool failed: ${tool.name} — ${message}`);
    return res.status(500).json({ ok: false, error: message, durationMs });
  }
});
adminApp.post("/admin/api/inspector/resources/:name/read", async (req, res) => {
  const resource = RESOURCES.find(r => r.name === req.params.name);
  if (!resource) return res.status(404).json({ error: "Resource not found." });
  if (resourceEnabled.get(resource.name) === false) return res.status(409).json({ error: `Resource ${resource.name} is disabled.` });
  const started = Date.now();
  try {
    const output = resource.read(); const durationMs = Date.now() - started;
    apiMetrics.mcpResourceReads += 1;
    recordInspectorRun({ id: randomUUID(), at: new Date().toISOString(), kind: "resource", name: resource.name, ok: true, durationMs, output: output.slice(0, 12000) });
    log("info", "inspector.resource", `Inspector read MCP resource: ${resource.name}`);
    return res.json({ ok: true, name: resource.name, uri: resource.uri, durationMs, output });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Resource read failed.";
    recordInspectorRun({ id: randomUUID(), at: new Date().toISOString(), kind: "resource", name: resource.name, ok: false, durationMs: Date.now() - started, error: message });
    log("error", "inspector.resource.error", `Inspector resource failed: ${resource.name} — ${message}`);
    return res.status(500).json({ ok: false, error: message });
  }
});
adminApp.get("/admin/api/keys", (_req, res) => res.json({ keys: keyStore.keys.map(({ hash, ...safe }) => safe) }));
adminApp.post("/admin/api/keys", (req, res) => {
  const name = typeof req.body?.name === "string" ? req.body.name.trim() : "New API key";
  if (!name || name.length > 60) return res.status(400).json({ error: "Key name must be between 1 and 60 characters." });
  try { const created = createApiKey(name); log("info", "key.created", `API key created: ${name}`); res.status(201).json({ key: created.key, record: (({ hash, ...safe }) => safe)(created.record) }); }
  catch { res.status(500).json({ error: "Could not save API key." }); }
});
adminApp.delete("/admin/api/keys/:id", (req, res) => {
  const key = keyStore.keys.find(k => k.id === req.params.id);
  if (!key) return res.status(404).json({ error: "API key not found." });
  key.revoked = true; saveKeyStore(); log("warn", "key.revoked", `API key revoked: ${key.name}`); res.json({ ok: true });
});
adminApp.get("/admin/api/tools", (_req, res) => res.json({ tools: TOOLS.map(t => ({ name: t.name, description: t.description, enabled: toolEnabled.get(t.name) !== false, hasSchema: Boolean(t.schema) })) }));
adminApp.patch("/admin/api/tools/:name", (req, res) => {
  if (!toolEnabled.has(req.params.name)) return res.status(404).json({ error: "Tool not found." });
  if (typeof req.body?.enabled !== "boolean") return res.status(400).json({ error: "enabled must be boolean." });
  toolEnabled.set(req.params.name, req.body.enabled); log("info", "tool.updated", `${req.params.name} ${req.body.enabled ? "enabled" : "disabled"}`); res.json({ ok: true });
});
adminApp.get("/admin/api/resources", (_req, res) => res.json({ resources: RESOURCES.map(r => ({ name: r.name, uri: r.uri, title: r.title, enabled: resourceEnabled.get(r.name) !== false })) }));
adminApp.patch("/admin/api/resources/:name", (req, res) => {
  if (!resourceEnabled.has(req.params.name)) return res.status(404).json({ error: "Resource not found." });
  if (typeof req.body?.enabled !== "boolean") return res.status(400).json({ error: "enabled must be boolean." });
  resourceEnabled.set(req.params.name, req.body.enabled); log("info", "resource.updated", `${req.params.name} ${req.body.enabled ? "enabled" : "disabled"}`); res.json({ ok: true });
});
adminApp.get("/admin/api/logs", (req, res) => { const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 100)); res.json({ logs: logs.slice(0, limit) }); });
adminApp.delete("/admin/api/logs", (_req, res) => { logs.length = 0; persistLogs(); log("info", "logs.cleared", "Activity log history cleared by administrator."); res.json({ ok: true }); });
adminApp.get("/admin/api/settings", (_req, res) => res.json({ model: MODEL_ID, host: HOST, ports: { mcp: MCP_PORT, api: API_PORT, dashboard: DASHBOARD_PORT }, envFile: ENV_FILE, restartRequired: ["ports", "host", "model"] }));
adminApp.post("/admin/api/test", async (req, res) => {
  const input = typeof req.body?.message === "string" ? req.body.message.slice(0, 4000) : "";
  if (!input) return res.status(400).json({ error: "Enter a test message." });
  const runs = await runMatchingTools(input); const answer = buildAnswer(runs); log("info", "dashboard.test", "Dashboard API test executed."); res.json({ answer, toolResults: runs });
});
adminApp.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => { console.error("[DASHBOARD ERROR]", err); res.status(500).json({ error: "Dashboard internal error." }); });

function proxyTo(targetPort: number) {
  return (req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) => {
    const headers = { ...req.headers };
    delete headers.host;
    delete headers.connection;
    const upstream = httpRequest({
      hostname: "127.0.0.1",
      port: targetPort,
      path: req.url || "/",
      method: req.method,
      headers,
    }, (upstreamResponse) => {
      res.writeHead(upstreamResponse.statusCode ?? 502, upstreamResponse.headers);
      upstreamResponse.pipe(res);
    });
    upstream.on("error", (error) => {
      console.error(`[EDGE PROXY] ${req.method} ${req.url}:`, error.message);
      if (!res.headersSent) res.writeHead(502, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Upstream service unavailable." }));
    });
    req.on("aborted", () => upstream.destroy());
    req.pipe(upstream);
  };
}

async function main() {
  const mcp = new MCPServer({ name: "mybot-nexus", version: "1.0.0", description: "MyBot Nexus remote MCP server and control center" });
  registerMcp(mcp);

  // Internal services use loopback ports. Wasmer exposes only the single public PORT.
  process.env.PORT = String(MCP_PORT);
  await (mcp as any).listen(MCP_PORT);
  apiApp.listen(API_PORT, "127.0.0.1", () => console.log(`Internal Chat API listening on ${API_PORT}`));
  adminApp.listen(DASHBOARD_PORT, "127.0.0.1", () => console.log(`Internal Dashboard listening on ${DASHBOARD_PORT}`));

  const edge = createHttpServer((req, res) => {
    const pathname = (req.url || "/").split("?")[0];
    if (pathname === "/_health") {
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify({ status: "ok", app: "mybot-nexus" }));
      return;
    }
    if (pathname === "/mcp" || pathname.startsWith("/mcp/")) {
      const bearer = (req.headers.authorization ?? "").match(/^Bearer\\s+(\\S+)$/i);
      if (!bearer) {
        res.writeHead(401, { "content-type": "application/json", "www-authenticate": "Bearer" });
        res.end(JSON.stringify({ error: "MCP authentication required. Use Authorization: Bearer <API_KEY>." }));
        return;
      }
      const suppliedHash = sha(bearer[1]);
      const keyRecord = keyStore.keys.find(k => !k.revoked && safeEqual(suppliedHash, k.hash));
      if (!keyRecord) {
        res.writeHead(401, { "content-type": "application/json", "www-authenticate": "Bearer" });
        res.end(JSON.stringify({ error: "Invalid or revoked MCP API key." }));
        return;
      }
      keyRecord.lastUsedAt = new Date().toISOString();
      return proxyTo(MCP_PORT)(req, res);
    }
    if (pathname === "/health" || pathname.startsWith("/v1/")) return proxyTo(API_PORT)(req, res);
    return proxyTo(DASHBOARD_PORT)(req, res);
  });
  edge.listen(EDGE_PORT, "0.0.0.0", () => {
    console.log(`MyBot Nexus public HTTP gateway listening on 0.0.0.0:${EDGE_PORT}`);
    console.log("Public MCP endpoint: /mcp");
    console.log("Public Dashboard: /");
  });

  if (generatedAdminPassword) console.log(`\\n[ONE-TIME SETUP] Dashboard password (save it now):\\n${adminPassword}\\n`);
  log("info", "server.start", "MyBot Nexus MCP, Chat API, Dashboard and public gateway started.");
}
main().catch(error => { console.error("Startup failed:", error); process.exit(1); });
