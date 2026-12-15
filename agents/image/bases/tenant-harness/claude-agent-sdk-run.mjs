#!/usr/bin/env node
// The Claude Agent SDK as a harness (docs/harness-contract.md in the
// AgentMesh repository): one framed prompt in, the work's words out.
//
// It meets the contract's four parts this way:
//   1. the package: a plugin made for Claude Code is loaded as one
//      ({type: "local"}), so its skills, commands and sub-agents work as they
//      were built to; its MCP servers come only from the package's mcp.json
//      (strictMcpConfig), which the platform wrote for the try;
//   2. one message in, one delivery out: the prompt is the one argument, the
//      work files in MESH_JOB_DIR, and the final words (the text after its
//      last tool call, never the working notes before or between tool calls)
//      are printed for the runner to use when nothing was filed;
//   3. the model only through the tenant model door: ANTHROPIC_BASE_URL is the
//      door, the key a placeholder, and no telemetry, error reports, update
//      checks or other traffic (CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC);
//   4. inside what it is given: no settings from disk, all hooks off, nobody
//      asked (dontAsk: what is not allowed is refused), files only in its home,
//      the job folder, the declared directories, PLUGIN_DATA and /tmp, and no
//      server-side web search, which would reach the web around the egress door.
//
//   environment: ANTHROPIC_BASE_URL, AGENT_PACKAGE, MESH_JOB_DIR, AGENT_HOME,
//     PLUGIN_DATA, AGENT_DIRECTORY_<NAME>, AGENT_JOB_SECONDS, HARNESS_MODEL
//     (the name the door is asked for; it puts the House Stack model in),
//     HARNESS_MAX_TURNS, HARNESS_INSTRUCTIONS_FILE (a chat agent's skills,
//     whole, as its system prompt), and MCP_<NAME>_TOKEN for a remote server
//     the person connected.
//   exit: 0 answered, 3 no answer.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** The tools the work may use without asking. A tool not here is refused,
 *  because nobody is there to answer (dontAsk). Writing files is not among
 *  them: it is allowed only in the directories it was given (editRules). */
export const ALLOWED = ["Read", "Glob", "Grep", "LS", "Bash", "WebFetch", "TodoWrite", "Task", "Skill", "SlashCommand"];

/** Writing files (Edit, Write, MultiEdit and NotebookEdit all answer to Edit
 *  rules), only under the directories it was given; "//" starts a rule at the
 *  filesystem root. A bare "Write" would allow it everywhere: the contract
 *  check caught that, a write to /opt going through. */
export function editRules(dirs) {
  return [...new Set(dirs.filter(Boolean).map((d) => String(d).replace(/\/+$/, "")))].map((d) => `Edit(/${d}/**)`);
}

/** Removed outright: web search runs on the model's side and would reach the
 *  web without passing the egress door. */
export const DISALLOWED = ["WebSearch"];

const envName = (server) => `MCP_${String(server).toUpperCase().replace(/[^A-Z0-9]/g, "_")}_TOKEN`;

/** The package's mcp.json (Agent Plugins 1.0.0, Section 7.2) as the SDK's
 *  servers: a remote server over HTTPS, with the person's token when they
 *  connected one, and a program inside the package, its paths spelled from
 *  ${PLUGIN_ROOT} and ${PLUGIN_DATA}. Anything else is left out. */
export function mcpServersFrom(pkg, env = process.env, read = (f) => readFileSync(f, "utf8")) {
  let doc;
  try { doc = JSON.parse(read(join(pkg, "mcp.json"))); } catch { return {}; }
  const out = {};
  const expand = (s) => String(s).replaceAll("${PLUGIN_ROOT}", pkg).replaceAll("${PLUGIN_DATA}", env.PLUGIN_DATA ?? "");
  for (const [name, s] of Object.entries(doc?.mcpServers ?? {})) {
    if (!s || typeof s !== "object") continue;
    if (typeof s.url === "string") {
      let u;
      try { u = new URL(s.url); } catch { continue; }
      if (u.protocol !== "https:") continue;
      const token = env[envName(name)];
      out[name] = { type: s.type === "sse" ? "sse" : "http", url: s.url, ...(token ? { headers: { Authorization: `Bearer ${token}` } } : {}) };
    } else if (typeof s.command === "string" && s.command && !/\s/.test(s.command)) {
      out[name] = {
        type: "stdio", command: s.command, args: (Array.isArray(s.args) ? s.args : []).map(expand),
        env: { ...Object.fromEntries(Object.entries(s.env ?? {}).map(([k, v]) => [k, expand(v)])), PLUGIN_ROOT: pkg, PLUGIN_DATA: env.PLUGIN_DATA ?? "" },
      };
    }
  }
  return out;
}

/** The directories it may use besides its home. */
export function grantedDirs(env = process.env) {
  const dirs = [env.MESH_JOB_DIR, env.PLUGIN_DATA, "/tmp"];
  for (const [k, v] of Object.entries(env)) if (k.startsWith("AGENT_DIRECTORY_") && v) dirs.push(v);
  return [...new Set(dirs.filter(Boolean))];
}

/** A chat agent's starting instructions (harness-serve.mjs, HARNESS_CHAT):
 *  its skills, whole, as the system prompt, so no turn reads a skill with a
 *  tool call. The SDK's own system prompt is empty unless one is given, so
 *  this adds to nothing; null when there is none. */
export function instructionsFrom(env = process.env, read = (f) => readFileSync(f, "utf8")) {
  const file = String(env.HARNESS_INSTRUCTIONS_FILE ?? "").trim();
  if (!file) return null;
  try { return read(file).trim() || null; } catch { return null; }
}

/** The options for query(), from the environment. Pure, for the check. */
export function optionsFor(env = process.env) {
  const pkg = env.AGENT_PACKAGE || "/opt/agent/plugin";
  const servers = mcpServersFrom(pkg, env);
  const isClaudePlugin = existsSync(join(pkg, ".claude-plugin", "plugin.json"));
  const instructions = instructionsFrom(env);
  return {
    ...(instructions ? { systemPrompt: instructions } : {}),
    cwd: env.AGENT_HOME || process.cwd(),
    model: env.HARNESS_MODEL || "house-stack",
    maxTurns: Math.max(1, Number(env.HARNESS_MAX_TURNS) || 60),
    settingSources: [],
    settings: { disableAllHooks: true },
    permissionMode: "dontAsk",
    allowedTools: [...ALLOWED, ...editRules([env.AGENT_HOME || process.cwd(), ...grantedDirs(env)]), ...Object.keys(servers).map((n) => `mcp__${n}`)],
    disallowedTools: DISALLOWED,
    additionalDirectories: grantedDirs(env),
    mcpServers: servers,
    strictMcpConfig: true,
    ...(isClaudePlugin ? { plugins: [{ type: "local", path: pkg }] } : {}),
    env: {
      ...env,
      ANTHROPIC_API_KEY: env.ANTHROPIC_API_KEY || "the-model-door-takes-no-key",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      DISABLE_AUTOUPDATER: "1",
      DISABLE_TELEMETRY: "1",
      DISABLE_ERROR_REPORTING: "1",
      CLAUDE_CODE_MAX_OUTPUT_TOKENS: env.HARNESS_MAX_OUTPUT_TOKENS || "16000",
      NO_PROXY: "127.0.0.1,localhost,::1",
      no_proxy: "127.0.0.1,localhost,::1",
    },
  };
}

/** The work's final words: what the main thread's assistant messages say
 *  after its last tool call, and nothing said before or between tool calls
 *  (its working notes: "I'll start by reading the skills"). A turn that files
 *  no answer.md is answered with what this runner prints (harness-serve.mjs),
 *  so the notes would reach the person as part of the answer. A sub-agent's
 *  messages (parent_tool_use_id set) are its own and are left out. */
export function finalWords(messages) {
  let said = [];
  for (const m of messages ?? []) {
    if (m?.type !== "assistant" || m.parent_tool_use_id) continue;
    for (const b of Array.isArray(m.message?.content) ? m.message.content : []) {
      if (b?.type === "text" && typeof b.text === "string") { if (b.text.trim()) said.push(b.text.trim()); }
      else if (/tool_use$/.test(String(b?.type ?? ""))) said = [];
    }
  }
  return said.join("\n\n");
}

// ── a live harness (docs/harness-contract.md, rule 2) ──────────────────────
// WHY. Run once per message, the SDK started Claude Code afresh on every turn
// and was handed the conversation again each time. harness-serve.mjs starts
// this once, when the agent wakes, and gives each conversation a session of
// its own: a Claude Code process with streaming input, which keeps what was
// said and takes each new message as it comes. One spare process is started
// ahead (the SDK's prewarm) and claimed by the next new conversation, so a new
// conversation pays no start either; another spare is started behind it.
// What the one-shot runner keeps is kept: the same options (optionsFor, with
// the job folders' root granted), and only the final words as the reply.
//
// The spare connects the package's MCP servers as it starts, so it is started
// once the network is up (`network`, harness-serve.mjs networkUp): a server
// asked for before the container reaches the network is not reached.
//
//   startLive(env, { log, network }) -> { open() -> session, stop(), harness, startedMs }
//   session.send(prompt, { timeoutMs }) -> { ok, text, errors, steps, tools, firstStepMs }

/** A prompt the SDK reads as a stream: each message pushed, until ended. */
export function inputQueue() {
  const items = [];
  let wake = null;
  let done = false;
  return {
    push(m) { items.push(m); wake?.(); },
    end() { done = true; wake?.(); },
    async *[Symbol.asyncIterator]() {
      for (;;) {
        while (items.length) yield items.shift();
        if (done) return;
        await new Promise((r) => { wake = r; });
        wake = null;
      }
    },
  };
}

/** One live session over a Query: a reader that hands each turn's messages to
 *  the turn waiting for them, until the turn's result. */
export function liveSession(q, queue, { log = () => {} } = {}) {
  let current = null;
  let dead = null;
  const finish = (why) => {
    dead = why;
    if (current) { const c = current; current = null; c.resolve({ ok: false, text: c.seen.length ? finalWords(c.seen) : "", errors: [why], steps: c.steps, tools: c.tools, firstStepMs: c.firstAt ? c.firstAt - c.sent : null }); }
  };
  (async () => {
    try {
      for await (const m of q) {
        if (!current) continue;
        if (m.type === "assistant") {
          if (!m.parent_tool_use_id) {
            current.steps += 1;
            current.firstAt ??= Date.now();
            for (const b of Array.isArray(m.message?.content) ? m.message.content : []) if (/tool_use$/.test(String(b?.type ?? ""))) current.tools.push(String(b.name ?? "a tool"));
          }
          current.seen.push(m);
        } else if (m.type === "result") {
          const c = current;
          current = null;
          const words = c.seen.length ? finalWords(c.seen) : (typeof m.result === "string" ? m.result.trim() : "");
          const ok = m.subtype === "success" && !m.is_error;
          c.resolve({ ok, text: words, errors: ok ? [] : [String(m.subtype ?? "the turn failed")], steps: c.steps, tools: c.tools, firstStepMs: c.firstAt ? c.firstAt - c.sent : null });
        }
      }
      finish("the session ended");
    } catch (e) {
      log(`claude-agent-sdk live: a session stopped: ${e?.message ?? e}`);
      finish(String(e?.message ?? e));
    }
  })();
  return {
    async send(prompt, { timeoutMs = 900_000 } = {}) {
      if (dead) return { ok: false, text: "", errors: [dead], steps: 0, tools: [], firstStepMs: null };
      const turn = new Promise((resolve) => { current = { resolve, seen: [], steps: 0, tools: [], sent: Date.now(), firstAt: null }; });
      queue.push({ type: "user", message: { role: "user", content: prompt }, parent_tool_use_id: null, session_id: "" });
      let timer;
      const late = new Promise((resolve) => { timer = setTimeout(() => resolve(null), timeoutMs); });
      const r = await Promise.race([turn, late]);
      clearTimeout(timer);
      if (r) return r;
      try { await q.interrupt?.(); } catch { /* gone */ }
      finish(`the turn did not finish in ${Math.round(timeoutMs / 1000)} s`);
      return { ok: false, text: "", errors: [dead], steps: 0, tools: [], firstStepMs: null, timedOut: true };
    },
    async close() { queue.end(); try { q.close?.(); } catch { /* gone */ } },
  };
}

export async function startLive(env, { log = (s) => process.stderr.write(`${s}\n`), sdk = null, network = null } = {}) {
  if (!env.ANTHROPIC_BASE_URL) throw new Error("ANTHROPIC_BASE_URL is not set, so there is no model door to call");
  const { query, prewarm } = sdk ?? await import("@anthropic-ai/claude-agent-sdk");
  const options = { ...optionsFor(env), stderr: (d) => process.stderr.write(d) };
  const began = Date.now();
  let spare = null;
  const warm = async () => {
    if (typeof prewarm !== "function") return null;
    try { return await prewarm({ options }); } catch (e) { log(`claude-agent-sdk live: no spare process (${e?.message ?? e}); a new conversation starts its own`); return null; }
  };
  if (network) await network;
  spare = await warm();
  const startedMs = Date.now() - began;
  return {
    harness: "claude-agent-sdk",
    startedMs,
    alive: () => true,
    async open() {
      let queue = inputQueue();
      let q = null;
      const s = spare;
      spare = null;
      if (s) {
        try {
          q = s.claim({ prompt: queue, options: { cwd: options.cwd, model: options.model } });
          await s.claimed;
        } catch (e) {
          if (!String(e?.message ?? "").startsWith("option_not_applied")) {
            log(`claude-agent-sdk live: the spare could not be claimed (${e?.message ?? e}); starting the session afresh`);
            q = null;
            queue = inputQueue();
          }
        }
      }
      if (!q) q = query({ prompt: queue, options });
      // The next new conversation's spare, started behind this one.
      void warm().then((n) => { if (spare) n?.close?.(); else spare = n; });
      return liveSession(q, queue, { log });
    },
    stop() { try { spare?.close?.(); } catch { /* gone */ } spare = null; },
  };
}

async function main() {
  const prompt = process.argv[2] ?? "";
  if (!prompt) { process.stderr.write("claude-agent-sdk-run: no prompt; the runner passes the framed message as the one argument\n"); process.exit(3); }
  if (!process.env.ANTHROPIC_BASE_URL) { process.stderr.write("claude-agent-sdk-run: ANTHROPIC_BASE_URL is not set, so there is no model door to call\n"); process.exit(3); }
  const { query } = await import("@anthropic-ai/claude-agent-sdk");
  const abort = new AbortController();
  const seconds = Math.max(30, Number(process.env.AGENT_JOB_SECONDS) || 840);
  const timer = setTimeout(() => abort.abort(), seconds * 1000);
  let result = null;
  const seen = [];
  try {
    for await (const m of query({ prompt, options: { ...optionsFor(process.env), abortController: abort, stderr: (d) => process.stderr.write(d) } })) {
      if (m.type === "result") result = m;
      else if (m.type === "assistant") seen.push(m);
    }
  } catch (e) {
    process.stderr.write(`claude-agent-sdk-run: ${e?.message ?? e}\n`);
  } finally {
    clearTimeout(timer);
  }
  if (!result) process.exit(3);
  // The final words; the SDK's own result text only when no assistant
  // message came through at all.
  const words = seen.length ? finalWords(seen) : (typeof result.result === "string" ? result.result.trim() : "");
  if (words) process.stdout.write(`${words}\n`);
  process.exit(result.subtype === "success" && !result.is_error ? 0 : 3);
}

const thisFile = process.argv[1] ? process.argv[1].replace(/\\/g, "/").split("/").pop() : "";
if (thisFile && import.meta.url.endsWith(thisFile)) await main();
