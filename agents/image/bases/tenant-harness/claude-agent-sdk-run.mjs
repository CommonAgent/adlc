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
// conversation pays no start either; another spare is started behind it
// (when, below).
// What the one-shot runner keeps is kept: the same options (optionsFor, with
// the job folders' root granted), and only the final words as the reply.
//
// The first spare is started at once, while the container waits for the
// network, without the package's MCP servers: a server asked for before the
// network answers is not reached, and Claude Code's own start (two to four
// seconds of CPU on a starting container) needs no network. Once the network
// is up (`network`, harness-serve.mjs networkUp) the first conversation is
// opened ahead on it and the servers are added (setMcpServers), so the first
// message finds a session with every server connected, as before, without
// waiting for either. 2026-12-15, dev: the spare was started only after the
// network, which took 4.2 s on a new instance, and its 3.7 s start then took
// the one CPU from the adapter's, which was waiting for the network too, so
// the first message was taken 10.7 s after the wake. A package made for Claude Code may bring MCP
// servers of its own, which start with the process, so its spare still waits
// for the network. The next spare is started a moment after the first turn
// ends, not as the turn begins, where it took the one CPU from the turn and
// the reply.
//
//   startLive(env, { log, network }) -> { open() -> session, stop(), harness, startedMs }
//   session.send(prompt, { timeoutMs }) -> { ok, text, errors, steps, tools, firstStepMs }

/** A turn's content in the Messages shape: the prompt's words, and the
 *  pictures and PDFs harness-serve attached to it (prompt.files: name,
 *  media_type, data in base64) as image and document blocks, so the model
 *  sees them in the turn itself. A prompt of words alone stays a string. */
export function contentOf(prompt) {
  if (typeof prompt === "string") return prompt;
  const files = Array.isArray(prompt?.files) ? prompt.files : [];
  const text = String(prompt?.text ?? "");
  if (!files.length) return text;
  return [
    { type: "text", text },
    ...files.map((f) => (f.media_type === "application/pdf"
      ? { type: "document", source: { type: "base64", media_type: "application/pdf", data: f.data }, title: String(f.name ?? "").slice(0, 200) || undefined }
      : { type: "image", source: { type: "base64", media_type: f.media_type, data: f.data } })),
  ];
}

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
      queue.push({ type: "user", message: { role: "user", content: contentOf(prompt) }, parent_tool_use_id: null, session_id: "" });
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

/** How long after a session's first turn ends the next spare is started:
 *  after the reply has gone, so the two do not share the CPU. */
export const NEXT_SPARE_AFTER_MS = 2000;

export async function startLive(env, { log = (s) => process.stderr.write(`${s}\n`), sdk = null, network = null, later = (ms, fn) => { const t = setTimeout(fn, ms); t.unref?.(); } } = {}) {
  if (!env.ANTHROPIC_BASE_URL) throw new Error("ANTHROPIC_BASE_URL is not set, so there is no model door to call");
  const { query, prewarm } = sdk ?? await import("@anthropic-ai/claude-agent-sdk");
  const options = { ...optionsFor(env), stderr: (d) => process.stderr.write(d) };
  const servers = options.mcpServers ?? {};
  const named = Object.keys(servers);
  const ownServers = Boolean(options.plugins?.length);
  const began = Date.now();
  let stopped = false;
  let spare = null;
  let warming = null;
  const warm = async (opts) => {
    if (typeof prewarm !== "function") return null;
    try { return await prewarm({ options: opts }); } catch (e) { log(`claude-agent-sdk live: no spare process (${e?.message ?? e}); a new conversation starts its own`); return null; }
  };
  /** A spare claimed for a conversation with its prompt still to come. */
  const claimOf = async (s, queue) => {
    const q = s.claim({ prompt: queue, options: { cwd: options.cwd, model: options.model } });
    try { await s.claimed; } catch (e) { if (!String(e?.message ?? "").startsWith("option_not_applied")) throw e; }
    return q;
  };
  /** The package's MCP servers added to a claimed session; the names that did not connect. */
  const addServers = async (q) => {
    const r = await q.setMcpServers(servers);
    return Object.keys(r?.errors ?? {});
  };
  // Opened ahead: the first conversation, claimed once the network is up and
  // given the MCP servers, its first message still to come. Null when there
  // is nothing to open ahead (no servers to add: the spare is enough).
  let ahead = null;
  if (named.length && !ownServers) {
    const first = await warm({ ...options, mcpServers: {} });
    if (first) {
      ahead = (async () => {
        if (network) await network;
        const t = Date.now();
        const queue = inputQueue();
        let q = null;
        try {
          q = await claimOf(first, queue);
          if (typeof q.setMcpServers !== "function") throw new Error("this SDK cannot add MCP servers to a session");
          const failed = await addServers(q);
          log(`claude-agent-sdk live: the first conversation was opened ahead in ${Date.now() - t} ms once the network was up, with its MCP servers (${named.join(", ")})${failed.length ? `; ${failed.join(", ")} did not connect and are asked for again when it is used` : ""}`);
          return { q, queue, failed };
        } catch (e) {
          log(`claude-agent-sdk live: the first conversation could not be opened ahead (${e?.message ?? e}); it starts as any other`);
          queue.end();
          try { (q ?? first).close?.(); } catch { /* gone */ }
          return null;
        }
      })();
    } else if (network) {
      // No spare to open ahead: a conversation started from nothing connects
      // its servers as it starts, so nothing starts before the network.
      await network;
    }
  } else {
    if (network && (named.length || ownServers)) await network;
    spare = await warm(options);
  }
  const startedMs = Date.now() - began;
  // The next spare, with every server (the network is up by the time a turn has ended).
  const warmNext = () => {
    if (stopped || spare || warming) return;
    warming = warm(options).then((n) => { warming = null; if (spare || stopped) n?.close?.(); else spare = n; });
  };
  const withNext = (session) => {
    let asked = false;
    const send = session.send;
    session.send = async (...a) => {
      const r = await send(...a);
      if (!asked) { asked = true; later(NEXT_SPARE_AFTER_MS, warmNext); }
      return r;
    };
    return session;
  };
  return {
    harness: "claude-agent-sdk",
    startedMs,
    alive: () => true,
    async open() {
      if (ahead) {
        const got = await ahead;
        ahead = null;
        if (got) {
          if (got.failed.length) {
            try {
              const still = await addServers(got.q);
              if (still.length) log(`claude-agent-sdk live: MCP server(s) ${still.join(", ")} still did not connect; the conversation goes on without them`);
            } catch { /* goes on as it is */ }
          }
          return withNext(liveSession(got.q, got.queue, { log }));
        }
      }
      let queue = inputQueue();
      let q = null;
      const s = spare;
      spare = null;
      if (s) {
        try {
          q = await claimOf(s, queue);
        } catch (e) {
          log(`claude-agent-sdk live: the spare could not be claimed (${e?.message ?? e}); starting the session afresh`);
          q = null;
          queue = inputQueue();
        }
      }
      if (!q) q = query({ prompt: queue, options });
      return withNext(liveSession(q, queue, { log }));
    },
    stop() {
      stopped = true;
      try { spare?.close?.(); } catch { /* gone */ }
      spare = null;
      void ahead?.then((got) => { if (got) { got.queue.end(); try { got.q.close?.(); } catch { /* gone */ } } });
      ahead = null;
    },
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
