#!/usr/bin/env node
// A harness, served for a try (docs/harness-contract.md in the AgentMesh
// repository; docs/try-mode-plan.md there, "Trial for plugins").
//
// WHY THIS EXISTS. A try runs an outside agent as one container with the
// tenant host and the mesh adapter on top, and the adapter hands each message
// to the agent's own server over HTTP (http-agent.mjs). A plugin has no
// server: it is skills, commands and MCP servers that a person's own tool
// runs. So the harness image it is tried in carries this one, which takes a
// message over HTTP, runs the harness once on it (the contract's one message
// in, one delivery out) and answers with what the work delivered.
//
//   GET  /health            200 when it can take a message
//   POST /message {text, conversation?}
//                           runs the harness once; answers {reply, files}, and
//                           needs_input: true when the turn ended with a question
//
// The harness is the program the base names in AGENT_HARNESS_BIN (opencode's
// wrapper, or the Claude Agent SDK's runner), called with the framed prompt as
// its one argument, in a job folder of its own. What it files in the job
// folder is the delivery; what it printed is used only when it filed nothing,
// and each harness prints only the work's final words for that: the text
// after its last tool call, never its working notes before or between tool
// calls (the opencode wrapper through opencode-answer.mjs, the Claude Agent
// SDK's runner through its finalWords).
//
//   needs: node >= 22, AGENT_HARNESS_BIN, AGENT_PACKAGE (the plugin, read only)
//   environment: HARNESS_PORT (default 8085; the tenant host has 8080 and the model door 8790), HARNESS_LABEL, AGENT_JOB_SECONDS
//     (default 900), and whatever the adapter gave the server: the model door
//     (ANTHROPIC_BASE_URL) and, once the person connected something, the
//     egress door as HTTPS_PROXY with the keys' settings.
import { spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { join, relative } from "node:path";

export const ANSWER_FILE = "answer.md";
export const OUT_DIR = "out";
// The words and the conversation so far, which may take CONVERSATION_MAX_BYTES.
const MAX_BODY = 1024 * 1024;
const FS = { copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync };
const MAX_REPLY = 200_000;

// ── the conversation so far (docs/harness-contract.md, rule 2) ─────────────
// CONVERSATION BLOCK: the same lines in one-message.mjs, http-agent.mjs and
// harness-serve.mjs, because each is copied flat into an image and none can
// import another. test/conversation.test.mjs holds the three to one text.
//
// A message that continues a conversation (a later turn of the same A2A
// context, sent by whoever holds the conversation: the platform for a
// person's chat, the process runner for a step) carries the turns before it as
// one attached file, conversation.json of the media type below, and the files
// those turns carried beside it, each by the ref the conversation names. The
// host takes them off the message and puts them where every harness and every
// skill can read them without code of its own: MESH_JOB_DIR/conversation.json,
// with each earlier file under MESH_JOB_DIR/conversation/ and its path written
// into the turn that carried it. A first message carries none, and nothing
// changes for it.
//
// A turn ends in one of three ways: an answer (answer.md, a declared piece),
// no answer (exit 3), or a question: the work writes the question, and nothing
// else, to MESH_JOB_DIR/question.md. The host then answers on A2A with the
// task in input-required and the question as its words, and the reply comes
// back as the next turn of the same conversation.
export const CONVERSATION_FILE = "conversation.json";
export const CONVERSATION_DIR = "conversation";
export const CONVERSATION_MEDIA_TYPE = "application/vnd.agentmesh.conversation+json";
export const CONVERSATION_FORMAT = "agentmesh-conversation-v1";
/** The most one conversation carries, as its file and in turns. A longer one
 *  is refused in words, never cut: the sender keeps the same limit and refuses
 *  first (services job-conversation.ts). */
export const CONVERSATION_MAX_BYTES = 512 * 1024;
export const CONVERSATION_MAX_TURNS = 200;
export const QUESTION_FILE = "question.md";

const conversationName = (s) => String(s ?? "").replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^[._]+/, "").slice(0, 96) || "file";

/** Whether one attached file is the conversation: its declared name and its
 *  declared media type, both. */
export function isConversationFile(f) {
  return !!f && f.name === CONVERSATION_FILE && String(f.media_type ?? "").split(";")[0].trim().toLowerCase() === CONVERSATION_MEDIA_TYPE;
}

/** The words a turn ended over the limit carry. */
export function conversationTooLong(what) {
  return `This message continues a conversation that is longer than one turn here may carry (${what}; the most is ${CONVERSATION_MAX_TURNS} turns and ${CONVERSATION_MAX_BYTES / 1024} KiB), so it was not read and no work was done. Start a new conversation, and carry over what matters in its first message.`;
}

/** A conversation document checked: `{ ok: true, conversation }` with every
 *  turn in the one shape, or `{ ok: false, error }` in words. Nothing is cut:
 *  a document over the limit is refused. */
export function checkConversation(doc, bytes = null) {
  if (bytes !== null && bytes > CONVERSATION_MAX_BYTES) return { ok: false, error: conversationTooLong(`${Math.ceil(bytes / 1024)} KiB`) };
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) return { ok: false, error: "The conversation that came with this message is not a JSON object, so it was not read and no work was done." };
  if (doc.format !== CONVERSATION_FORMAT) return { ok: false, error: `The conversation that came with this message is not ${CONVERSATION_FORMAT}, so it was not read and no work was done.` };
  if (!Array.isArray(doc.turns)) return { ok: false, error: "The conversation that came with this message has no turns list, so it was not read and no work was done." };
  if (doc.turns.length > CONVERSATION_MAX_TURNS) return { ok: false, error: conversationTooLong(`${doc.turns.length} turns`) };
  const turns = [];
  for (const [i, t] of doc.turns.entries()) {
    if (!t || typeof t !== "object" || (t.from !== "requester" && t.from !== "agent") || typeof t.text !== "string") {
      return { ok: false, error: `Turn ${i + 1} of the conversation that came with this message is not a turn (from requester or agent, with text), so it was not read and no work was done.` };
    }
    const files = (Array.isArray(t.files) ? t.files : []).filter((f) => f && typeof f === "object" && typeof f.name === "string")
      .map((f) => ({ name: f.name, ...(typeof f.media_type === "string" ? { media_type: f.media_type } : {}), ...(typeof f.ref === "string" ? { ref: f.ref } : {}), ...(typeof f.path === "string" ? { path: f.path } : {}) }));
    turns.push({
      from: t.from, ...(typeof t.by === "string" && t.by ? { by: t.by } : {}), text: t.text,
      ...(t.asks === true ? { asks: true } : {}), ...(typeof t.at === "string" ? { at: t.at } : {}), files,
    });
  }
  return { ok: true, conversation: { format: CONVERSATION_FORMAT, ...(typeof doc.context_id === "string" ? { context_id: doc.context_id } : {}), turns } };
}

/**
 * Put a checked conversation in the job folder: each earlier file the turns
 * name that is on this machine (`have`: ref to path) copied under
 * conversation/, its path written into the turn, and the document as
 * conversation.json. A file the turns name that did not come is left with no
 * path and says so. Answers the number of turns.
 */
export function placeConversation(jobDir, conversation, have = new Map(), fs) {
  const dir = join(jobDir, CONVERSATION_DIR);
  const used = new Set();
  const turns = conversation.turns.map((t, i) => ({
    ...t,
    files: t.files.map((f) => {
      const from = (f.ref && have.get(f.ref)) || (f.path && fs.existsSync(f.path) ? f.path : null);
      if (!from) return { ...f, path: null, missing: "it did not come with this message" };
      let name = `${i + 1}-${conversationName(f.name)}`;
      for (let n = 2; used.has(name); n++) name = `${i + 1}-${n}-${conversationName(f.name)}`;
      used.add(name);
      fs.mkdirSync(dir, { recursive: true });
      fs.copyFileSync(from, join(dir, name));
      return { ...f, path: join(dir, name) };
    }),
  }));
  fs.writeFileSync(join(jobDir, CONVERSATION_FILE), `${JSON.stringify({ ...conversation, turns }, null, 2)}\n`);
  return turns.length;
}

/**
 * Take the conversation off one message (an inbox entry: files[{path, name,
 * ref, media_type, error}]) and into the job folder. Answers `{ entry, turns,
 * error }`: the entry without the conversation and the earlier files it
 * names, how many earlier turns there are (0 for a first message), and the
 * words to refuse the message with when the conversation came and cannot be
 * read. One the host already put in the job folder is used as it is.
 */
export function takeConversation(entry, jobDir, fs) {
  const files = Array.isArray(entry?.files) ? entry.files : [];
  const file = files.find(isConversationFile);
  const staged = join(jobDir, CONVERSATION_FILE);
  if (!file) {
    if (!fs.existsSync(staged)) return { entry, turns: 0, error: null };
    try {
      const checked = checkConversation(JSON.parse(fs.readFileSync(staged, "utf8")), fs.statSync(staged).size);
      return checked.ok ? { entry, turns: checked.conversation.turns.length, error: null } : { entry, turns: 0, error: checked.error };
    } catch (err) {
      return { entry, turns: 0, error: `The conversation in the job folder could not be read (${err?.message ?? err}), so no work was done.` };
    }
  }
  if (file.error || !file.path) return { entry, turns: 0, error: `The conversation that came with this message could not be read (${file.error ?? "it is not on this machine"}), so no work was done.` };
  let checked;
  try {
    checked = checkConversation(JSON.parse(fs.readFileSync(file.path, "utf8").replace(/^﻿/, "")), fs.statSync(file.path).size);
  } catch (err) {
    checked = { ok: false, error: `The conversation that came with this message is not JSON this can read (${err?.message ?? err}), so no work was done.` };
  }
  if (!checked.ok) return { entry, turns: 0, error: checked.error };
  const named = new Set(checked.conversation.turns.flatMap((t) => t.files.map((f) => f.ref).filter(Boolean)));
  const have = new Map();
  const rest = [];
  for (const f of files) {
    if (f === file) continue;
    if (f?.ref && named.has(f.ref) && f.path && !f.error) have.set(f.ref, f.path);
    else rest.push(f);
  }
  const turns = placeConversation(jobDir, checked.conversation, have, fs);
  return { entry: { ...entry, files: rest }, turns, error: null };
}

/** The lines of a framed prompt about the conversation and about asking: what
 *  every harness is told, whatever the agent. */
export function conversationWords(jobDir, turns) {
  const out = [];
  if (turns > 0) {
    out.push(`conversation so far: this message is the next turn of a conversation with ${turns} earlier turn${turns === 1 ? "" : "s"}. `
      + `Every earlier turn, oldest first, with who said it, their words and the files they carried, is in ${join(jobDir, CONVERSATION_FILE)} `
      + `(also MESH_CONVERSATION_FILE); the earlier files are under ${join(jobDir, CONVERSATION_DIR)}/. Read it before you answer, `
      + "and answer this message as the next turn of that conversation: keep to what was asked and answered, and when this "
      + "message asks for a change to something made earlier, change that rather than starting again.", "");
  }
  out.push(`asking: if you cannot do the work well without something only the sender can tell you (who it is for, which one, `
    + `what they mean) and you cannot fairly assume it, ask instead of guessing: write your question, and nothing else, to `
    + `${join(jobDir, QUESTION_FILE)} and stop. The sender is asked, and their answer comes back to you as the next turn of `
    + "this conversation. Ask only what you need; when you have enough, do the work.", "");
  return out;
}

/** The question a turn ended with, or "" when it ended otherwise. */
export function questionOf(jobDir, fs) {
  try { return fs.readFileSync(join(jobDir, QUESTION_FILE), "utf8").trim(); } catch { return ""; }
}
// END CONVERSATION BLOCK

/** The skills the plugin carries: each folder under skills/ with a SKILL.md,
 *  its name and the one line its front matter says it is for. */
export function skillsOf(pkg, read = (f) => readFileSync(f, "utf8")) {
  const dir = join(pkg, "skills");
  let names = [];
  try { names = readdirSync(dir).filter((n) => existsSync(join(dir, n, "SKILL.md"))).sort(); } catch { return []; }
  return names.map((n) => {
    let text = "";
    try { text = read(join(dir, n, "SKILL.md")); } catch { /* unreadable: named only */ }
    const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] ?? "";
    const desc = /^description:\s*(.+)$/m.exec(fm)?.[1]?.replace(/^["']|["']$/g, "").trim() ?? "";
    return { name: n, description: desc.slice(0, 300) };
  });
}

/** The framed prompt: who it is, where its skills are, where the delivery
 *  goes, and the person's words last. The same for every harness. */
export function framedPrompt({ label, pkg, jobDir, text, skills, turns = 0 }) {
  const list = skills.length
    ? skills.map((s) => `- ${s.name}${s.description ? `: ${s.description}` : ""}`).join("\n")
    : "(none)";
  return [
    `You are ${label || "this plugin"}, being tried on AgentMesh. You work as the plugin at ${pkg}.`,
    "",
    `Its skills are in ${pkg}/skills. Each folder has a SKILL.md that says when to use it and how. Before you act, read the SKILL.md of each skill that fits the request, and follow it.`,
    "",
    "Its skills:",
    list,
    "",
    `Work in ${jobDir} and /tmp, and nowhere else.`,
    "",
    ...conversationWords(jobDir, turns),
    `When you are done, write your answer for the person to ${join(jobDir, ANSWER_FILE)}: the result itself, in Markdown, not a description of the steps you took. Put any file you make for the person in ${join(jobDir, OUT_DIR)}.`,
    "",
    "The request:",
    text,
  ].join("\n");
}

/** The files the work made for the person, relative to the job folder. */
export function filesIn(jobDir) {
  const out = [];
  const walk = (d) => {
    let names = [];
    try { names = readdirSync(d); } catch { return; }
    for (const n of names) {
      const p = join(d, n);
      let st;
      try { st = statSync(p); } catch { continue; }
      if (st.isDirectory()) walk(p);
      else if (out.length < 50) out.push({ path: relative(jobDir, p).replace(/\\/g, "/"), bytes: st.size });
    }
  };
  walk(join(jobDir, OUT_DIR));
  return out;
}

/** Run the harness once; resolves {code, stdout, stderr}. */
export function runHarness(bin, prompt, env, { timeoutMs, spawnImpl = spawn } = {}) {
  return new Promise((resolve) => {
    const argv = bin.endsWith(".mjs") ? [process.execPath, bin, prompt] : [bin, prompt];
    const child = spawnImpl(argv[0], argv.slice(1), { env, cwd: env.AGENT_HOME, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (d) => { if (stdout.length < 1_000_000) stdout += d; });
    child.stderr?.on("data", (d) => { if (stderr.length < 200_000) stderr += d; });
    const timer = setTimeout(() => { try { child.kill("SIGTERM"); } catch { /* gone */ } }, timeoutMs);
    child.on("close", (code) => { clearTimeout(timer); resolve({ code: code ?? 3, stdout, stderr }); });
    child.on("error", (e) => { clearTimeout(timer); resolve({ code: 3, stdout, stderr: `${stderr}${e.message}` }); });
  });
}

/** One message: a job folder, the harness once, the delivery. */
export async function answerOne(text, env = process.env, { run = runHarness, now = Date.now, conversation = null } = {}) {
  const pkg = env.AGENT_PACKAGE || "/opt/agent/plugin";
  const bin = env.AGENT_HARNESS_BIN || "";
  if (!bin || !existsSync(bin)) return { status: 500, body: { error: `the harness is not in this image (AGENT_HARNESS_BIN names ${bin || "nothing"})` } };
  const id = `${now().toString(36)}-${randomBytes(3).toString("hex")}`;
  const root = env.HARNESS_JOBS || "/tmp/harness";
  const jobDir = join(root, "jobs", id);
  const home = join(root, "home");
  const data = join(root, "plugin-data");
  for (const d of [jobDir, join(jobDir, OUT_DIR), home, data]) mkdirSync(d, { recursive: true });
  const seconds = Math.max(60, Math.min(3000, Number(env.AGENT_JOB_SECONDS) || 900));
  // The conversation so far, when this message continues one: checked, its
  // earlier files copied in, and written where the prompt says.
  let turns = 0;
  if (conversation !== null && conversation !== undefined) {
    const checked = checkConversation(conversation, Buffer.byteLength(JSON.stringify(conversation)));
    if (!checked.ok) return { status: 422, body: { error: checked.error } };
    turns = placeConversation(jobDir, checked.conversation, new Map(), FS);
  }
  const prompt = framedPrompt({ label: env.HARNESS_LABEL || "", pkg, jobDir, text, skills: skillsOf(pkg), turns });
  const childEnv = {
    ...env,
    MESH_JOB_DIR: jobDir, MESH_JOB_OUT: join(jobDir, OUT_DIR), AGENT_HOME: home, HOME: home,
    PLUGIN_ROOT: pkg, PLUGIN_DATA: data, AGENT_JOB_SECONDS: String(seconds - 15),
    ...(turns ? { MESH_CONVERSATION_FILE: join(jobDir, CONVERSATION_FILE) } : {}),
    // opencode reaches the model door as a gateway provider (opencode-config.mjs
    // gatewayProvider), at the address the adapter named for the door.
    ...(env.MODEL_PROTOCOL && !env.MODEL_ENDPOINT && env.ANTHROPIC_BASE_URL ? { MODEL_ENDPOINT: env.ANTHROPIC_BASE_URL } : {}),
  };
  const r = await run(bin, prompt, childEnv, { timeoutMs: seconds * 1000 });
  const answerPath = join(jobDir, ANSWER_FILE);
  const filed = existsSync(answerPath) ? readFileSync(answerPath, "utf8").trim() : "";
  const printed = String(r.stdout ?? "").trim();
  // A turn that ended with a question (question.md) asks the sender; what it
  // filed as an answer so far goes in front of the question, whole.
  const question = questionOf(jobDir, FS);
  if (question) {
    return { status: 200, body: { reply: [filed, question].filter(Boolean).join("\n\n"), needs_input: true, files: filesIn(jobDir) } };
  }
  const reply = (filed || printed).slice(0, MAX_REPLY);
  if (r.code !== 0 && !filed) {
    process.stderr.write(`${JSON.stringify({ severity: "ERROR", message: `[harness-serve] the harness exited ${r.code}: ${String(r.stderr).slice(-2000)}` })}\n`);
    return { status: 502, body: { error: reply || `The harness stopped without an answer (exit ${r.code}).` } };
  }
  return { status: 200, body: { reply: reply || "The work finished and wrote no answer.", files: filesIn(jobDir) } };
}

export function serve(env = process.env) {
  const port = Number(env.HARNESS_PORT || 8085);
  let busy = 0;
  const server = createServer((req, res) => {
    const send = (status, body) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
    if (req.method === "GET" && req.url === "/health") return send(200, { ok: true, busy });
    if (req.method !== "POST" || req.url !== "/message") return send(404, { error: "GET /health or POST /message" });
    let raw = "";
    req.on("data", (d) => { raw += d; if (raw.length > MAX_BODY) req.destroy(); });
    req.on("end", async () => {
      let text = "";
      let conversation = null;
      try {
        const b = JSON.parse(raw);
        text = String(b.text ?? "").trim();
        conversation = b.conversation ?? null;
      } catch { return send(400, { error: "the body is JSON with text" }); }
      if (!text) return send(400, { error: "the message has no words" });
      busy += 1;
      try {
        const a = await answerOne(text, env, { conversation });
        send(a.status, a.body);
      } catch (e) {
        send(500, { error: `the harness could not be run: ${e.message}` });
      } finally {
        busy -= 1;
      }
    });
  });
  server.listen(port, "127.0.0.1", () => process.stdout.write(`harness-serve: listening on 127.0.0.1:${port} for ${env.AGENT_HARNESS || "a harness"}\n`));
  return server;
}

const thisFile = process.argv[1] ? process.argv[1].replace(/\\/g, "/").split("/").pop() : "";
if (thisFile && import.meta.url.endsWith(thisFile)) serve();
