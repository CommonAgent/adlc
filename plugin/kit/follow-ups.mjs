// Whether an agent a person can talk to takes a follow-up.
//
// In a work room every message is a new job, and the platform hands each one
// the turn context: the room's conversation as room-conversation.md, and the
// agent's own earlier exchanges there as conversation.json (the harness
// contract's agentmesh-conversation-v1), with the files it delivered. An
// agent that reads only the newest message cannot take "make it shorter",
// "only from the last week" or "what's the third one about?": it does the
// words of the follow-up as a new request, or refuses them. Media Maker and
// Web searcher did, until December 2026.
//
// The check, one agent at a time: the offering a work room sends messages to
// (the one that works as a conversation, else the first, as the platform
// picks it) is run the way the host runs it, as the next turn after a first
// request and the agent's answer to it. The first request is the offering's
// own example with a mark in it (the word Quillmere, which nothing else
// says), and the earlier answer carries a file of the offering's first
// output kind, with the mark in it too. The files the example gives (a
// document, a deck) come with the follow-up, as a room's drive sends them
// again with every message. The follow-up is "Make it shorter, and keep the
// rest as it was." The agent takes the follow-up when the mark
// reaches its work: a call it makes out (a model, a search), its reply, or
// what it delivers. An agent that does the follow-up's words alone, or stops
// on them, has ignored it. It is run twice, once for each way a host hands
// the turn context (HOSTS): in the job folder, as the container runner does,
// and among the message's files under their refs' tails, as a fleet adapter
// does. It must take the follow-up on both.
//
// What it runs: the offering's run command (agent-runtime-requirements.json),
// with node, in a folder of its own, with nothing of this machine's
// environment. Every system the package declares gets a stand-in key and
// setting, the model's four settings name a stand-in, and every call out is
// answered here, never sent: fetch is replaced before the script loads
// (recorded, then answered with one stand-in body that reads as a model's
// answer in each protocol), and node's http and https refuse. An offering
// with no run command is a harness's, and the host frames the conversation
// for its harness on every turn (agents/image/one-message.mjs,
// conversationWords), so it passes. An offering only agents start (a process
// step, started_by without "person") is not offered in a work room and is
// not run. An offering that declares it takes no follow-up, with why
// (follow_ups { handled: false, why }, proposed for Common Agent 0.45.0,
// Section 6.13.2), is not run either; one that says so with no why fails.
//
//   node checks/follow-ups.mjs <package folder>...   exits 1 when one ignores a follow-up
//   node checks/follow-ups.mjs --self-test           an agent that reads only the newest message fails, one on the shared module passes
//
//   needs: node >= 22
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));

/** The word the first turn carries, and nothing else does. */
export const MARK = "Quillmere";
/** The follow-up the check sends. */
export const FOLLOW_UP = "Make it shorter, and keep the rest as it was.";
/** The most one run may take. */
export const RUN_SECONDS = 60;
/** The model's four settings (Common Agent 12.4.1), as the check places them. */
const MODEL_ENV = { MODEL_NAME: "follow-up-check-model", MODEL_ENDPOINT: "http://127.0.0.1:9", MODEL_KEY: "follow-up-check-key", MODEL_PROTOCOL: "gemini" };
const STAND_IN = "follow-up-check";
const STAND_IN_ADDRESS = "http://127.0.0.1:9";

const readJson = (p) => { try { return JSON.parse(readFileSync(p, "utf8")); } catch { return null; } };
const clip = (s, n = 160) => { const t = String(s ?? "").replace(/\s+/g, " ").trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; }; // cut-ok: a finding quotes the start of a reply; the whole reply is the agent's
const has = (text) => String(text ?? "").toLowerCase().includes(MARK.toLowerCase());

/** The offering a work room sends messages to, or null when people do not start any. */
export function roomOffering(descriptor) {
  const offerings = Array.isArray(descriptor?.offerings) ? descriptor.offerings.filter((o) => o && typeof o.id === "string") : [];
  const o = offerings.find((x) => x.works_as === "conversation") ?? offerings[0] ?? null;
  if (!o) return null;
  const by = Array.isArray(o.started_by) ? o.started_by : null;
  return by && !by.includes("person") ? null : o;
}

/** What an offering declares about follow-ups: { handled: false, why } when it takes none. */
export function declaredFollowUps(offering) {
  const f = offering?.follow_ups;
  if (!f || typeof f !== "object" || f.handled !== false) return null;
  return { handled: false, why: String(f.why ?? "").trim() };
}

/** The first request, from the offering's example, with the mark in it. */
export function firstRequest(offering) {
  const inputs = Object.entries(offering?.example?.inputs ?? {}).filter(([, v]) => typeof v === "string" && v.trim());
  const required = new Set((offering?.inputs ?? []).filter((i) => i?.required).map((i) => i.name));
  inputs.sort(([a], [b]) => Number(required.has(b)) - Number(required.has(a)));
  if (!inputs.length) return `A first piece of work for the ${MARK} team: ${offering?.name || offering?.id || "what you do"}`;
  if (inputs.length === 1) return `${inputs[0][1].trim()} (for the ${MARK} team)`;
  return inputs.map(([k, v], i) => `${k}: ${v.trim()}${i === 0 ? ` (for the ${MARK} team)` : ""}`).join("\n");
}

// A 4x4 JPEG and a 1x1 PNG: enough for an agent that reads a picture's size.
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x04, 0x00, 0x04, 0x03, 1, 0x11, 0, 2, 0x11, 0, 3, 0x11, 0, 0xff, 0xd9]);
const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8ffff3f0005fe02fea7d6a4b70000000049454e44ae426082", "hex");

/** The file the agent's earlier answer carried: its first output's kind, with the mark in it where it can hold words. */
export function earlierOutput(offering, request) {
  const out = (offering?.outputs ?? [])[0] ?? {};
  const kind = typeof out.kind === "string" && out.kind.includes("/") ? out.kind : "text/markdown";
  const stem = String(out.name || "the earlier output").replace(/[^\w .-]+/g, " ").trim().replace(/\s+/g, "-") || "output";
  if (kind === "image/png") return { name: `${stem}.png`, media_type: kind, bytes: PNG };
  if (kind.startsWith("image/")) return { name: `${stem}.jpg`, media_type: kind, bytes: JPEG };
  if (/json/.test(kind)) return { name: `${stem}.json`, media_type: kind, bytes: Buffer.from(JSON.stringify({ about: request, note: "the earlier output" }, null, 2)) };
  if (kind === "text/html") return { name: `${stem}.html`, media_type: kind, bytes: Buffer.from(`<!DOCTYPE html><html><body><h1>${request}</h1><p>The earlier output.</p></body></html>\n`) };
  const media = kind.startsWith("text/") ? kind : "text/markdown";
  return { name: `${stem}.${media === "text/plain" ? "txt" : "md"}`, media_type: media, bytes: Buffer.from(`# ${request}\n\nThe earlier output.\n`) };
}

/** Every environment name the package declares for a system: credentials and settings. */
export function declaredEnv(requirements) {
  const env = {};
  for (const s of requirements?.systems ?? []) {
    if (typeof s?.env === "string" && s.env) env[s.env] = STAND_IN;
    for (const st of s?.settings ?? []) {
      if (typeof st?.env === "string" && st.env) env[st.env] = /ENDPOINT|BASE|URL|ADDRESS|HOST/i.test(st.env) ? STAND_IN_ADDRESS : STAND_IN;
    }
  }
  return env;
}

// What runs before the agent's own code: every fetch recorded and answered,
// node's http and https refused.
const GUARD = `import { appendFileSync } from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
const LOG = process.env.FOLLOW_UP_CHECK_LOG;
const ANSWER = JSON.stringify({
  candidates: [{ content: { role: "model", parts: [{ text: "OK" }] }, finishReason: "STOP" }],
  usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
  choices: [{ index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop" }],
  content: [{ type: "text", text: "OK" }], stop_reason: "end_turn", role: "assistant", type: "message",
  usage: { input_tokens: 1, output_tokens: 1, prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
});
async function bodyText(body) {
  if (body == null) return "";
  if (typeof body === "string") return body;
  if (body instanceof URLSearchParams) return body.toString();
  if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) return Buffer.from(body.buffer ?? body, body.byteOffset ?? 0, body.byteLength).toString("utf8");
  if (typeof body.text === "function") return await body.text();
  if (typeof body.entries === "function") { const parts = []; for (const [k, v] of body.entries()) parts.push(k + "=" + (typeof v === "string" ? v : typeof v?.text === "function" ? await v.text() : "")); return parts.join("&"); }
  return String(body);
}
globalThis.fetch = async (input, init = {}) => {
  const url = typeof input === "string" ? input : input?.url ?? String(input);
  let body = "";
  try { body = await bodyText(init.body ?? (typeof input?.text === "function" ? await input.clone().text() : null)); } catch {}
  appendFileSync(LOG, JSON.stringify({ url, body }) + "\\n");
  return new Response(ANSWER, { status: 200, headers: { "content-type": "application/json" } });
};
const require = createRequire(import.meta.url);
for (const name of ["node:http", "node:https"]) {
  const m = require(name);
  const refuse = () => { appendFileSync(LOG, JSON.stringify({ url: name, body: "", refused: true }) + "\\n"); throw new Error("no network in the follow-up check"); };
  m.request = refuse; m.get = refuse;
}
syncBuiltinESMExports();
`;

const fill = (s, values) => String(s).replace(/\{([a-z_]+)\}/g, (whole, key) => (key in values ? values[key] : whole));

/** A command's path in the package: {home}/{package}/skills/<slug>/scripts/x is the source's scripts/x. */
function inPackage(arg, dir) {
  if (!/\{home\}|\{package\}/.test(arg)) return arg;
  const rest = arg.replace(/^\{home\}\/\{package\}\/?|^\{package\}\/?|^\{home\}\/?/, "");
  const direct = join(dir, rest);
  if (existsSync(direct)) return direct;
  const m = /^skills\/[^/]+\/(.+)$/.exec(rest);
  return m && existsSync(join(dir, m[1])) ? join(dir, m[1]) : direct;
}

/** The files the offering's example gives that the package carries: [{ path, name, media_type }]. */
export function exampleFiles(offering, dir) {
  const out = [];
  for (const v of Object.values(offering?.example?.inputs ?? {})) {
    if (!v || typeof v !== "object" || typeof v.file !== "string") continue;
    const path = inPackage(`{home}/{package}/${v.file}`, dir);
    if (existsSync(path)) out.push({ path, name: v.name || basename(v.file), media_type: v.media_type || "application/octet-stream" });
  }
  return out;
}

/** Text of every file the agent delivered, for the mark. */
function deliveredText(jobDir) {
  const out = [];
  const walk = (d) => {
    let names = [];
    try { names = readdirSync(d); } catch { return; }
    for (const n of names) {
      const p = join(d, n);
      const st = statSync(p);
      if (st.isDirectory()) walk(p);
      else if (st.size <= 4 * 1024 * 1024) out.push(readFileSync(p, "utf8"));
    }
  };
  walk(join(jobDir, "out"));
  if (existsSync(join(jobDir, "pieces.json"))) out.push(readFileSync(join(jobDir, "pieces.json"), "utf8"));
  return out;
}

/**
 * Run one package's room offering as the turn after a first request and its
 * answer. Answers { offering, kind, passed, why, calls }: kind is "ran",
 * "harness" (no run command), "not in rooms" (only agents start it) or
 * "declares none" (follow_ups.handled false, with why).
 */
export function checkPackage(dir, { node = process.execPath, seconds = RUN_SECONDS } = {}) {
  const descriptor = readJson(join(dir, "agent-descriptor.json"));
  const requirements = readJson(join(dir, "agent-runtime-requirements.json")) ?? {};
  const named = [descriptor?.name, readJson(join(dir, "plugin.json"))?.name].find((n) => typeof n === "string" && n.trim());
  const name = named ? named.trim() : basename(dir);
  if (!descriptor) return { name, offering: null, kind: "ran", passed: false, why: "it has no agent-descriptor.json the check can read" };
  const offering = roomOffering(descriptor);
  if (!offering) return { name, offering: null, kind: "not in rooms", passed: true, why: "only agents start its offerings, so no work room sends it messages" };
  const declared = declaredFollowUps(offering);
  if (declared) {
    return declared.why
      ? { name, offering: offering.id, kind: "declares none", passed: true, why: declared.why }
      : { name, offering: offering.id, kind: "declares none", passed: false, why: "its offering says it takes no follow-up (follow_ups.handled false) and does not say why" };
  }
  const run = requirements?.run?.[offering.id];
  if (!run?.command?.length) return { name, offering: offering.id, kind: "harness", passed: true, why: "a harness answers it, and the host hands its harness the conversation on every turn" };
  if (run.command[0] !== "node") return { name, offering: offering.id, kind: "ran", passed: false, why: `its command runs ${run.command[0]}, and the check runs only node, where it can answer every call out itself` };

  const request = firstRequest(offering);
  const earlier = earlierOutput(offering, request);
  // Both hosts' ways of handing the turn context: an agent the container
  // runner runs reads it in the job folder, one a fleet adapter runs reads it
  // among the message's files, and a package is run by either.
  let calls = 0;
  for (const host of HOSTS) {
    const r = turnOn(host, { dir, name, offering, run, requirements, request, earlier, node, seconds });
    if (!r.passed) return { name, offering: offering.id, kind: "ran", passed: false, why: `${host.says}${r.why}`, calls: r.calls };
    calls += r.calls;
  }
  return { name, offering: offering.id, kind: "ran", passed: true, why: "the earlier request reached its work on both hosts' layouts", calls };
}

/**
 * The two ways a host hands the turn context, as the check lays them out:
 *   job    the container runner (agents/image/one-message.mjs,
 *          takeConversation): conversation.json in MESH_JOB_DIR, each file
 *          its turns carried under conversation/ with its path written in
 *   files  a fleet adapter (mesh-adapter receiveFiles): conversation.json and
 *          the files its turns carried among the message's files, each saved
 *          as "<the last 8 characters of its ref>-<its name>", and the turns
 *          name refs
 * `says` begins a finding on that host; the first host's says nothing, so its
 * finding reads as it always has.
 */
const HOSTS = [
  { layout: "job", says: "" },
  { layout: "files", says: "where the turn context comes among the message's files (a fleet adapter's way), " },
];

/** A ref as the platform's store names one, for the files layout. */
const refOf = (what) => `art_followupcheck${what}`.padEnd(24, "0");

/** One run of the offering as the next turn, on one host's layout: {passed, why, calls}. */
function turnOn(host, { dir, name, offering, run, requirements, request, earlier, node, seconds }) {
  const at = mkdtempSync(join(tmpdir(), "follow-up-check-"));
  try {
    const job = join(at, "job");
    const records = join(at, "records");
    const work = join(at, "work");
    const given = join(at, "in");
    for (const d of [job, records, work, given, join(job, "conversation"), join(at, "tmp")]) mkdirSync(d, { recursive: true });
    const onFleet = host.layout === "files";
    // A fleet adapter saves what a message brings under its ref's tail.
    const saved = (ref, fileName) => join(given, `${ref.slice(-8)}-${fileName}`);
    const earlierRef = refOf("earlier1");
    const earlierPath = onFleet ? saved(earlierRef, earlier.name) : join(job, "conversation", `2-${earlier.name}`);
    writeFileSync(earlierPath, earlier.bytes);
    const answered = `Here is what you asked for: ${earlier.name}.`;
    const conversationPath = onFleet ? saved(refOf("conversa"), "conversation.json") : join(job, "conversation.json");
    const earlierFile = onFleet ? { name: earlier.name, media_type: earlier.media_type, ref: earlierRef } : { name: earlier.name, media_type: earlier.media_type, path: earlierPath };
    writeFileSync(conversationPath, `${JSON.stringify({ format: "agentmesh-conversation-v1", context_id: null, turns: [
      { from: "requester", by: "Jun Park", text: request, at: "2026-12-15T17:00:00.000Z", files: [] },
      { from: "agent", text: answered, at: "2026-12-15T17:01:00.000Z", files: [earlierFile] },
    ] }, null, 2)}\n`);
    const quote = (t) => t.split("\n").map((l) => `> ${l}`).join("\n");
    const room = onFleet ? saved(refOf("roomconv"), "room-conversation.md") : join(given, "room-conversation.md");
    writeFileSync(room, [
      "# The conversation in \"Follow-up check\"", "", "Work room: follow-up-check", "",
      "Everything said in this work room, oldest first, with who said it and what was attached.", "",
      `**Jun Park (who asked)** (2026-12-15T17:00:00.000Z):`, quote(`@${name} ${request}`), "",
      `**${name}** (2026-12-15T17:01:00.000Z):`, quote(answered), "",
      `- ${name} attached ${earlier.name}, as an output (2026-12-15T17:01:00.000Z).`, "",
      `**Jun Park (who asked)** (2026-12-15T17:02:00.000Z):`, quote(`@${name} ${FOLLOW_UP}`), "",
    ].join("\n"));
    const values = { job_dir: job, records, work, message_id: "follow-up-check", sender: "jun.park", handle: "jun.park", in_reply_to: "none" };
    const messageFile = run.message_file ? fill(run.message_file, values) : join(job, "message.txt");
    mkdirSync(dirname(messageFile), { recursive: true });
    writeFileSync(messageFile, FOLLOW_UP);
    const argv = run.command.slice(1).map((a) => inPackage(fill(a, values), dir));
    const sent = [{ path: room, media_type: "text/markdown" }];
    if (onFleet) sent.push({ path: conversationPath, media_type: "application/json" }, { path: earlierPath, media_type: earlier.media_type });
    for (const f of exampleFiles(offering, dir)) { const p = join(given, f.name); copyFileSync(f.path, p); sent.push({ path: p, media_type: f.media_type }); }
    for (const f of sent) for (const frag of run.per_file ?? []) argv.push(fill(frag, { ...values, file_path: f.path, file_media_type: f.media_type }));
    const guard = join(at, "guard.mjs");
    writeFileSync(guard, GUARD);
    const log = join(at, "calls.jsonl");
    writeFileSync(log, "");
    const env = {
      PATH: process.env.PATH ?? "", ...(process.env.SYSTEMROOT ? { SYSTEMROOT: process.env.SYSTEMROOT } : {}),
      TEMP: join(at, "tmp"), TMP: join(at, "tmp"), TMPDIR: join(at, "tmp"), HOME: at, USERPROFILE: at,
      ...declaredEnv(requirements), ...MODEL_ENV,
      MESH_JOB_DIR: job, ...(onFleet ? {} : { MESH_CONVERSATION_FILE: conversationPath }), FOLLOW_UP_CHECK_LOG: log,
    };
    const r = spawnSync(node, ["--import", pathToFileURL(guard).href, ...argv], { cwd: job, env, encoding: "utf8", timeout: seconds * 1000, maxBuffer: 32 * 1024 * 1024 });
    const calls = readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
    const stdout = String(r.stdout ?? "");
    let reply = stdout;
    if (String(run.reply ?? "").startsWith("json:")) { try { const v = JSON.parse(stdout)[run.reply.slice(5)]; reply = v == null ? "" : String(v); } catch { /* the words as printed */ } }
    const reached = calls.some((c) => has(c.body)) || has(stdout) || deliveredText(job).some(has);
    if (reached) return { passed: true, calls: calls.length };
    const did = r.error?.code === "ETIMEDOUT"
      ? `did not finish in ${seconds} seconds`
      : calls.length
        ? `made ${calls.length} call${calls.length === 1 ? "" : "s"} out, and none carried the earlier request or its earlier output`
        : r.status !== 0
          ? `stopped (exit ${r.status}): ${clip(String(r.stderr ?? "").trim().split("\n").at(-1) || reply)}`
          : `answered "${clip(reply)}" without the earlier request or output`;
    return { passed: false, why: `asked "${FOLLOW_UP}" after answering "${clip(request, 80)}", it ${did}`, calls: calls.length };
  } finally {
    rmSync(at, { recursive: true, force: true });
  }
}

/** What to do about a finding, in the check's words. */
export const HOW_TO_FIX = "Read the turn context with the shared follow-up module (follow-up.mjs, kept in adlc at agents/package-maker/shared/ and copied byte for byte into the package's scripts/): readTurnContext gives the last output and the request behind it, classify says whether the message changes it, asks something new, asks about it, or is thanks or a status question, and the work gets the original request with the change. An agent that only ever does one thing per message says so on its offering instead: follow_ups { handled: false, why } (proposed for Common Agent 0.45.0, Section 6.13.2).";

/** The check's findings for the folders, as sentences: [] when every one takes a follow-up. */
export function followUpProblems(dirs, opts = {}) {
  const out = [];
  for (const dir of [].concat(dirs)) {
    const r = checkPackage(dir, opts);
    if (!r.passed) out.push(`${r.name}${r.offering ? ` (${r.offering})` : ""} ignores a follow-up: ${r.why}`);
  }
  return out;
}

/** The module's master, wherever this check is kept: beside it (a kit), or in adlc. */
export function moduleSource() {
  for (const p of [join(HERE, "follow-up.mjs"), join(HERE, "..", "agents", "package-maker", "shared", "follow-up.mjs"), join(HERE, "..", "adlc", "agents", "package-maker", "shared", "follow-up.mjs")]) if (existsSync(p)) return p;
  return null;
}

/**
 * Two sample agents in a folder of their own, for the self-test: one that
 * reads only the newest message (what Web searcher 0.4.0 did), and one that
 * reads the turn context with the shared module. Answers { root, ignores,
 * follows }; the caller removes root.
 */
export function sampleAgents() {
  const root = mkdtempSync(join(tmpdir(), "follow-up-samples-"));
  const descriptor = (slug) => ({ name: slug === "ignores" ? "Ignores follow-ups" : "Follows up", agent_version: "0.1.0",
    offerings: [{ id: "find-pages", name: "Find pages", started_by: ["person", "agent"], works_as: "job",
      inputs: [{ name: "topic", kind: "text", required: true }], outputs: [{ name: "pages", kind: "text/markdown" }],
      example: { inputs: { topic: "Lantern festivals" }, good_result: "A short list of pages about lantern festivals." } }] });
  const requirements = { format: "agent-runtime-requirements-v1", runtimes: [{ name: "node", version: ">=22" }], systems: [{ name: "text-reasoning", kind: "model" }],
    run: { "find-pages": { command: ["node", "{home}/{package}/skills/find-pages/scripts/find.mjs", "--job", "{job_dir}", "--text-file", "{job_dir}/message.txt"], reply: "json:reply", per_file: ["--file", "{file_path}::{file_media_type}"], message_file: "{job_dir}/message.txt" } } };
  const head = `import { readFileSync } from "node:fs";
const args = process.argv.slice(2);
const at = (k) => { const i = args.indexOf(k); return i < 0 ? null : args[i + 1]; };
const files = args.flatMap((a, i) => (args[i - 1] === "--file" ? [a] : []));
const text = readFileSync(at("--text-file"), "utf8");
const ask = async (prompt) => { const r = await fetch(process.env.MODEL_ENDPOINT, { method: "POST", body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }] }) }); return (await r.json()).candidates?.[0]?.content?.parts?.[0]?.text ?? ""; };
`;
  const scripts = {
    ignores: `${head}// Every message is a new request: the follow-up's words are searched as they are.
const found = await ask("List pages about: " + text);
console.log(JSON.stringify({ reply: "Found: " + found }));
`,
    follows: `${head}import { classify, chatReply, readTurnContext } from "./follow-up.mjs";
const ctx = readTurnContext({ jobDir: at("--job"), files, me: "Follows up" });
const said = classify(text, { last: ctx.last, process: ctx.process });
if (said.kind === "chat" || said.kind === "status") { console.log(JSON.stringify({ reply: chatReply(said, { noun: "list", last: ctx.last }) })); process.exit(0); }
const prompt = said.kind === "change" ? "List pages about: " + ctx.last.request + "\\nChanged as asked: " + [...ctx.last.changes, text].join("; ") : "List pages about: " + text;
console.log(JSON.stringify({ reply: "Found: " + await ask(prompt) }));
`,
  };
  const source = moduleSource();
  for (const slug of ["ignores", "follows"]) {
    const dir = join(root, slug);
    mkdirSync(join(dir, "scripts"), { recursive: true });
    writeFileSync(join(dir, "agent-descriptor.json"), JSON.stringify(descriptor(slug), null, 2));
    writeFileSync(join(dir, "agent-runtime-requirements.json"), JSON.stringify(requirements, null, 2));
    writeFileSync(join(dir, "scripts", "find.mjs"), scripts[slug]);
    if (slug === "follows" && source) copyFileSync(source, join(dir, "scripts", "follow-up.mjs"));
  }
  return { root, ignores: join(root, "ignores"), follows: join(root, "follows") };
}

/** The self-test: the agent that ignores follow-ups fails and names why; the one on the module passes. */
export function selfTest(opts = {}) {
  const s = sampleAgents();
  try {
    const bad = checkPackage(s.ignores, opts);
    const good = checkPackage(s.follows, opts);
    const problems = [];
    if (bad.passed) problems.push("the sample that reads only the newest message passed");
    else if (!/none carried the earlier request/.test(bad.why)) problems.push(`the sample that reads only the newest message failed for another reason: ${bad.why}`);
    if (!good.passed) problems.push(`the sample on the shared module failed: ${good.why}`);
    return { problems, bad, good };
  } finally {
    rmSync(s.root, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args.includes("--self-test")) {
    const { problems, bad } = selfTest();
    if (problems.length) { for (const p of problems) console.error(`follow-ups self-test: ${p}`); process.exit(1); }
    console.log(`follow-ups self-test: the sample that ignores follow-ups fails (${bad.why}); the sample on the shared module passes`);
    process.exit(0);
  }
  const problems = followUpProblems(args.length ? args.map((a) => resolve(a)) : [process.cwd()]);
  for (const p of problems) console.error(p);
  if (problems.length) { console.error(`\n${HOW_TO_FIX}`); process.exit(1); }
  console.log(`follow-ups: ${args.length || 1} checked, each takes a follow-up`);
}
