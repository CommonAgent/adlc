#!/usr/bin/env node
// opencode as a live harness: one `opencode serve` for as long as the agent is
// awake, and one opencode session per conversation (docs/harness-contract.md
// in the AgentMesh repository, rule 2).
//
// WHY THIS EXISTS. Until 2026-12-14 every message started opencode afresh
// (`opencode run`, through the wrapper beside this file), so every turn paid
// opencode's start, 5 to 8 seconds on a one-CPU container, and a
// conversation's earlier turns had to be fed back into each new run. A
// conversation is a live thing: harness-serve.mjs starts this once, when the
// agent wakes, and puts each conversation's messages into that
// conversation's own session, which keeps what was said.
//
// What it keeps from the one-shot wrapper:
//   - the configuration is the same one (opencode-config.mjs configFor), with
//     the job folders' root granted in place of one job folder, since the
//     server outlives every message;
//   - nobody is there to answer opencode's questions: its question tool is
//     denied, and any permission or question it asks anyway is rejected at
//     once, as `opencode run` rejects them;
//   - only the work's final words are its reply: the text after its last tool
//     call in the turn, never what it wrote before or between tool calls
//     (finalWordsOf, the same rule as opencode-answer.mjs);
//   - nothing leaves the container: the server listens on 127.0.0.1 only,
//     behind a password made here, and calls models only through the door.
//
// What a first message paid, it now pays as the agent wakes. opencode builds
// its instance (its configuration, agents and commands, the MCP servers'
// connections, the tools it gives the model) the first time a session asks
// for it: about 4 of the 5 to 6 seconds a first answer took on a one-CPU
// container (2026-12-15). startLive makes the first conversation's session
// and reads those parts once while the adapter connects, after `network`
// (harness-serve's: the MCP servers can be reached), so no MCP server is
// asked for before it can answer; open() takes that session.
//
// ITS MCP SERVERS COME BACK. opencode connects to each once, as it starts, and
// one that did not answer then stays failed for as long as opencode runs: an
// agent that woke while its platform was restarting told the person it had no
// tools, message after message (2026-12-30). So each message first looks at how
// they stand and connects any that failed. Their tools are also read again
// every REFRESH_MS between messages, since an agent held awake for hours would
// otherwise go on with the list it woke with.
//
//   startLive(env, { log, network }) -> { open({ title }) -> session, stop(), harness, startedMs, warm }
//   session.send(prompt, { timeoutMs }) -> { ok, text, errors, steps, tools, firstStepMs }
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { request as httpRequest } from "node:http";
// Beside this file in the image; in the repository it lives with the wrapper, in agentmesh-harness.
const { configFor, namesModel } = await import("./opencode-config.mjs").catch(() => import("../agentmesh-harness/opencode-config.mjs"));

export const DEFAULT_PORT = 4096;
const START_TIMEOUT_MS = 60_000;
const TITLE = "conversation";
/** How long a look at the MCP servers, and connecting one, may take before the message goes on without it. */
const MCP_LOOK_MS = 3_000, MCP_CONNECT_MS = 8_000;
/** How often the tools of the MCP servers are read again while the agent is up. */
export const REFRESH_MS = 10 * 60_000;

/** The MCP servers to connect: the ones that failed, or with `all` every one that is in use. One switched off, or waiting for a person to sign in, is left. */
export function toConnect(status, all = false) {
  return Object.entries(status && typeof status === "object" ? status : {}).filter(([, s]) => s?.status === "failed" || (all && s?.status === "connected")).map(([name]) => name);
}

/** What opencode makes the first time it is asked, read once while the agent
 *  wakes so that the first conversation does not wait for it: its
 *  configuration, agents and commands, its MCP servers (connected by this
 *  read), the tools it gives this model, its file search (the file watcher
 *  and the project's index, which a first turn built: the largest part) and
 *  its providers. Reads only: no model is called. Measured with opencode
 *  1.18.30 on a laptop, the internet held as the tenant network holds it:
 *  a first turn took 1.4 s more than the second without these, and the same
 *  as the second with them. */
export function warmReads(model) {
  return ["/config", "/agent", "/command", "/mcp",
    ...(model ? [`/experimental/tool?provider=${encodeURIComponent(model.providerID)}&model=${encodeURIComponent(model.modelID)}`] : []),
    "/find/file?query=a", "/provider", "/config/providers"];
}
const WARM_READ_MS = 30_000;

/** The configuration a live opencode is started with: the one-shot wrapper's,
 *  and its question tool denied, because nobody is there to answer it. */
export function liveConfig(env) {
  const c = configFor(env);
  return { ...c, permission: { ...c.permission, question: "deny" } };
}

/** The model a turn names, from AGENT_MODEL (provider/model). */
export function modelOf(env) {
  const m = String(env.AGENT_MODEL ?? "");
  const i = m.indexOf("/");
  return i > 0 ? { providerID: m.slice(0, i), modelID: m.slice(i + 1) } : null;
}

/** A turn's parts as opencode takes them: the prompt's words, and the
 *  pictures and PDFs harness-serve attached to it (prompt.files: name,
 *  media_type, data in base64) as file parts carrying their bytes, which
 *  opencode hands the model as images and documents (the gateway model says
 *  it reads both: opencode-config.mjs gatewayProvider). */
export function partsOf(prompt) {
  if (typeof prompt === "string") return [{ type: "text", text: prompt }];
  const files = Array.isArray(prompt?.files) ? prompt.files : [];
  return [
    { type: "text", text: String(prompt?.text ?? "") },
    ...files.map((f) => ({ type: "file", mime: f.media_type, filename: String(f.name ?? "file"), url: `data:${f.media_type};base64,${f.data}` })),
  ];
}

/** The words of an opencode error, as it names them. */
const errorWords = (e) => String(e?.data?.message ?? e?.message ?? e?.name ?? JSON.stringify(e ?? "an error with no words"));

/**
 * One turn's outcome, from the session's messages: the assistant messages
 * after the user message `userId`, in order. `text` is what the work wrote
 * after its last tool call, its parts in order; `steps` how many model calls
 * it made, `tools` the tool calls, `errors` the words of any error.
 */
export function finalWordsOf(messages, userId) {
  const list = Array.isArray(messages) ? messages : [];
  const at = list.findIndex((m) => m?.info?.id === userId);
  const after = (at >= 0 ? list.slice(at + 1) : list).filter((m) => m?.info?.role === "assistant");
  let said = [];
  let steps = 0;
  const tools = [];
  const errors = [];
  for (const m of after) {
    if (m.info?.error) errors.push(errorWords(m.info.error));
    for (const p of Array.isArray(m.parts) ? m.parts : []) {
      if (p?.type === "step-start") steps += 1;
      else if (p?.type === "tool") { tools.push(String(p.tool ?? "a tool")); said = []; }
      else if (p?.type === "text" && typeof p.text === "string" && !p.synthetic && !p.ignored && p.text.trim()) said.push(p.text.trim());
    }
  }
  const first = after.map((m) => m.info?.time?.created).filter(Number.isFinite);
  return { text: said.join("\n\n"), steps, tools, errors, firstAt: first.length ? Math.min(...first) : null };
}

/** Server-sent events, one JSON object per data line, until stopped. */
function watchEvents(url, headers, onEvent, log) {
  const ac = new AbortController();
  let stopped = false;
  (async () => {
    while (!stopped) {
      try {
        const r = await fetch(`${url}/event`, { headers: { ...headers, accept: "text/event-stream" }, signal: ac.signal });
        const reader = r.body.getReader();
        const dec = new TextDecoder();
        let buf = "";
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let i;
          while ((i = buf.indexOf("\n\n")) >= 0) {
            const data = buf.slice(0, i).split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).join("\n");
            buf = buf.slice(i + 2);
            if (!data) continue;
            try { onEvent(JSON.parse(data)); } catch { /* not an event */ }
          }
        }
      } catch (e) {
        if (stopped) return;
        log(`opencode-live: its event stream dropped (${e?.message ?? e}); reading it again`);
      }
      if (!stopped) await new Promise((r) => setTimeout(r, 500));
    }
  })();
  return () => { stopped = true; ac.abort(); };
}

/**
 * Start opencode's server once. `env` is the server's environment as
 * harness-serve made it: AGENT_HOME (its working folder and HOME),
 * MESH_JOB_DIR (the root of every job folder, which the grant covers),
 * AGENT_MODEL, the model door, and HARNESS_INSTRUCTIONS_FILE for a chat agent.
 * Refuses (throws) when the model is not one the configuration names: the
 * one-shot wrapper is the path that asks opencode about other models.
 */
export async function startLive(env, { log = (s) => process.stderr.write(`${s}\n`), spawnImpl = spawn, bin = env.HARNESS_OPENCODE_BIN || "opencode", network = null, refreshMs = REFRESH_MS } = {}) {
  const config = liveConfig(env);
  const model = modelOf(env);
  if (!model || !namesModel(config, env.AGENT_MODEL)) throw new Error(`a live opencode takes only the host's model gateway, and ${env.AGENT_MODEL || "no model"} is not it`);
  const port = Number(env.HARNESS_LIVE_PORT) || DEFAULT_PORT;
  const password = randomBytes(24).toString("hex");
  const headers = { authorization: `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}` };
  const began = Date.now();
  const home = env.AGENT_HOME || env.HOME || "/tmp";
  const child = spawnImpl(bin, ["serve", "--hostname=127.0.0.1", `--port=${port}`], {
    cwd: home,
    env: { ...env, HOME: home, OPENCODE_CONFIG_CONTENT: JSON.stringify(config), OPENCODE_SERVER_PASSWORD: password },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let exited = null;
  let said = "";
  const url = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`opencode serve did not say it was listening in ${START_TIMEOUT_MS / 1000} s: ${said.slice(-600)}`)), START_TIMEOUT_MS);
    const take = (d) => {
      said = (said + d).slice(-8000);
      const m = /listening on (https?:\/\/\S+)/.exec(said);
      if (m) { clearTimeout(timer); resolve(m[1].replace(/\/+$/, "")); }
    };
    child.stdout?.on("data", take);
    child.stderr?.on("data", take);
    child.on("error", (e) => { clearTimeout(timer); reject(e); });
    child.on("exit", (code, signal) => { exited = signal ?? code; clearTimeout(timer); reject(new Error(`opencode serve stopped as it started (${exited}): ${said.slice(-600)}`)); });
  });
  child.on("exit", (code, signal) => { exited = signal ?? code; log(`opencode-live: opencode serve stopped (${exited})`); });
  const startedMs = Date.now() - began;

  // Asked with node's own http and not fetch: opencode answers a message when
  // the turn is over, and fetch gives up on an answer that has not begun in
  // 300 seconds, so every turn over five minutes was lost (dev, 2026-12-31).
  // Only the caller's signal ends a call.
  const call = async (method, path, body, { signal } = {}) => {
    const data = body ? JSON.stringify(body) : null;
    const r = await new Promise((resolve, reject) => {
      const req = httpRequest(`${url}${path}`, { method, headers: { ...headers, ...(data ? { "content-type": "application/json", "content-length": Buffer.byteLength(data) } : {}) }, signal }, (res) => {
        const chunks = [];
        res.on("data", (d) => chunks.push(d)).on("error", reject).on("end", () => resolve({ status: res.statusCode, ok: res.statusCode >= 200 && res.statusCode < 300, text: Buffer.concat(chunks).toString("utf8") }));
      });
      req.on("error", reject);
      req.end(data ?? undefined);
    });
    const t = r.text;
    let j = null;
    try { j = t ? JSON.parse(t) : null; } catch { /* words */ }
    if (!r.ok) throw new Error(`opencode ${method} ${path.split("?")[0]} answered ${r.status}: ${String(t).slice(0, 300)}`);
    return j;
  };
  // Nobody is here to answer: every permission and question opencode asks is
  // rejected at once, which ends that tool call with an error the model reads.
  const unwatch = watchEvents(url, headers, (e) => {
    const id = e?.properties?.id;
    if (!id) return;
    if (e.type === "permission.asked") {
      log(`opencode-live: refused a permission it asked for (${e.properties.permission ?? "a permission"}): nobody is here to answer`);
      void call("POST", `/permission/${encodeURIComponent(id)}/reply`, { reply: "reject" }).catch(() => {});
    } else if (e.type === "question.asked") {
      log("opencode-live: refused a question it asked: nobody is here to answer");
      void call("POST", `/question/${encodeURIComponent(id)}/reject`).catch(() => {});
    }
  }, log);

  let turnsUnder = 0, connecting = null;
  /** Connect what failed (or, with `all`, read every server's tools again). One at a time, and never throws: a message goes on with what there is. */
  const connect = (all = false) => (connecting ??= (async () => {
    const names = toConnect(await call("GET", "/mcp", undefined, { signal: AbortSignal.timeout(MCP_LOOK_MS) }), all);
    await Promise.all(names.map(async (n) => {
      const ok = await call("POST", `/mcp/${encodeURIComponent(n)}/connect`, undefined, { signal: AbortSignal.timeout(MCP_CONNECT_MS) }).then((r) => r !== false, () => false);
      if (!all) log(`opencode-live: the MCP server ${n} had not connected; ${ok ? "it is connected now" : "it still does not answer"}`);
    }));
  })().catch(() => {}).finally(() => { connecting = null; }));
  const refresh = refreshMs ? setInterval(() => { if (!turnsUnder && exited === null) void connect(true); }, refreshMs) : null;
  refresh?.unref?.();

  /** A session of opencode's. A title of its own, so opencode makes no model
   *  call to write one. */
  const openSession = async (title) => {
    const s = await call("POST", "/session", { title });
    const id = s?.id;
    if (!id) throw new Error("opencode made no session");
    return {
      id,
      async send(prompt, { timeoutMs = 900_000 } = {}) {
        const ac = new AbortController();
        const timer = setTimeout(() => ac.abort(), timeoutMs);
        const sent = Date.now();
        turnsUnder += 1;
        let r;
        try {
          await connect();
          r = await call("POST", `/session/${id}/message`, { model, parts: partsOf(prompt) }, { signal: ac.signal });
        } catch (e) {
          if (ac.signal.aborted) {
            await call("POST", `/session/${id}/abort`).catch(() => {});
            return { ok: false, text: "", errors: [`the turn did not finish in ${Math.round(timeoutMs / 1000)} s`], steps: 0, tools: [], firstStepMs: null, timedOut: true };
          }
          return { ok: false, text: "", errors: [String(e?.message ?? e)], steps: 0, tools: [], firstStepMs: null };
        } finally {
          turnsUnder -= 1;
          clearTimeout(timer);
        }
        const userId = r?.info?.parentID;
        const all = await call("GET", `/session/${id}/message`).catch(() => null);
        const out = finalWordsOf(all ?? [{ info: { id: userId, role: "user" }, parts: [] }, r], userId);
        return { ok: out.errors.length === 0 || !!out.text, text: out.text, errors: out.errors, steps: out.steps, tools: out.tools, firstStepMs: out.firstAt ? out.firstAt - sent : null };
      },
      async close() { await call("DELETE", `/session/${id}`).catch(() => {}); },
    };
  };

  // The first conversation's session and opencode's instance, made now
  // (warmReads). The session is open()'s as soon as it is made, the reads
  // going on beside a first turn that comes sooner. A failure costs only
  // the time it took: open() then makes the session itself, and opencode
  // builds what the reads did not.
  const warm = { ms: null, reads: 0, failed: null };
  let spare = (async () => {
    if (network) await network;
    const at = Date.now();
    const s = await openSession(TITLE);
    void Promise.all(warmReads(model).map((p) => call("GET", p, undefined, { signal: AbortSignal.timeout(WARM_READ_MS) }).then(() => true, () => false)))
      .then((read) => { warm.reads = read.filter(Boolean).length; warm.ms = Date.now() - at; });
    return s;
  })().catch((e) => {
    warm.failed = String(e?.message ?? e);
    log(`opencode-live: no session made ahead (${warm.failed}); the first conversation makes its own`);
    return null;
  });

  return {
    harness: "opencode",
    startedMs,
    warm,
    alive: () => exited === null,
    async open({ title = TITLE } = {}) {
      // The session made ahead, taken once: claimed before it is awaited, so
      // two conversations never share it.
      const ahead = title === TITLE ? spare : null;
      if (ahead) {
        spare = null;
        const s = await ahead;
        if (s) return s;
      }
      return openSession(title);
    },
    stop() {
      unwatch();
      if (refresh) clearInterval(refresh);
      try { child.kill("SIGTERM"); } catch { /* gone */ }
    },
  };
}
