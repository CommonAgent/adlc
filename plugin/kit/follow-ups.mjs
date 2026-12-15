// Whether an agent a person can talk to takes a follow-up.
//
// In a work room every message is a new job, and each one comes with the
// room's conversation (room-conversation.md): everything said there, with who
// said it and what each attached. An agent that reads only the newest message
// cannot take "make it shorter", "only from the last week" or "what's the
// third one about?": it does the words of the follow-up as a new request.
// Media Maker and Web searcher did, until December 2026. What a message asks
// is the agent's model's call (the turn step, agents/package-maker/shared/
// turn-step.mjs): run a skill with everything asked so far merged in, answer
// in words, or ask one question back.
//
// The check, one agent at a time: the offering a work room sends messages to
// (the one that works as a conversation, else the first, as the platform
// picks it) is run the way the host runs it, as the next turn after a first
// request and the agent's answer to it. The first request is the offering's
// own example with a mark in it (the word Quillmere, which nothing else
// says). The files the example gives come with the follow-up, as a room's
// drive sends them again with every message. No model is reached: every call
// out is answered here, and a call that carries the turn step's format
// (agentmesh-turn-v1) is answered with a decision the check makes, as a model
// would make it from what it was shown.
//
// Two turns, each on both ways a host names the files (HOSTS):
//   a clear follow-up, "Make it shorter, and keep the rest as it was.": the
//      decision runs the offering with the first request merged in, but only
//      when the call carried the first request; the agent passes when the
//      mark reaches its work (a call after the turn step, its reply, or what
//      it delivers). An agent that never shows its model the conversation,
//      or does the follow-up's words alone, fails.
//   an unclear one, "Can you do the other one as well?": the decision is a
//      question back; the agent passes when the question reaches the person
//      (its reply, or question.md) and it does no work. An agent that works
//      anyway fails.
//
// What runs: the offering's run command (agent-runtime-requirements.json),
// with node, in a folder of its own, with nothing of this machine's
// environment. Every system the package declares gets a stand-in key and
// setting, the model's four settings name a stand-in, fetch is replaced
// before the script loads (recorded, then answered), and node's http and
// https refuse. An offering with no run command is a harness's: the host
// frames the conversation for its harness on every turn, and its model
// decides, so it passes. An offering only agents start (a process step) is
// not offered in a work room and is not run.
//
//   node checks/follow-ups.mjs <package folder>...   exits 1 when one ignores a follow-up
//   node checks/follow-ups.mjs --self-test           the three samples: one that reads only the newest message and one that works on an unclear message fail, one on the turn step passes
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
/** The clear follow-up the check sends. */
export const FOLLOW_UP = "Make it shorter, and keep the rest as it was.";
/** The unclear one. */
export const UNCLEAR = "Can you do the other one as well?";
/** The word the question back carries, and nothing else does. */
export const QUESTION_MARK = "Thornbury";
/** The turn step's answer format, which marks its call. */
export const TURN_FORMAT = "agentmesh-turn-v1";
/** The most one run may take. */
export const RUN_SECONDS = 60;
/** The model's four settings (Common Agent 12.4.1), as the check places them. */
const MODEL_ENV = { MODEL_NAME: "follow-up-check-model", MODEL_ENDPOINT: "http://127.0.0.1:9", MODEL_KEY: "follow-up-check-key", MODEL_PROTOCOL: "gemini" };
const STAND_IN = "follow-up-check";
const STAND_IN_ADDRESS = "http://127.0.0.1:9";

const readJson = (p) => { try { return JSON.parse(readFileSync(p, "utf8")); } catch { return null; } };
const clip = (s, n = 160) => { const t = String(s ?? "").replace(/\s+/g, " ").trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; }; // cut-ok: a finding quotes the start of a reply; the whole reply is the agent's
const has = (text, word = MARK) => String(text ?? "").toLowerCase().includes(word.toLowerCase());
const isTurnCall = (c) => String(c?.body ?? "").includes(TURN_FORMAT);

/** The offering a work room sends messages to, or null when people do not start any. */
export function roomOffering(descriptor) {
  const offerings = Array.isArray(descriptor?.offerings) ? descriptor.offerings.filter((o) => o && typeof o.id === "string") : [];
  const o = offerings.find((x) => x.works_as === "conversation") ?? offerings[0] ?? null;
  if (!o) return null;
  const by = Array.isArray(o.started_by) ? o.started_by : null;
  return by && !by.includes("person") ? null : o;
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

/**
 * The decisions the stand-in model gives the turn step, as a model would from
 * what it was shown: { seen, unseen }, seen when the call carried the mark.
 * The clear follow-up runs the offering with every text input it requires
 * filled with the first request and the change; without the mark, with the
 * change alone. The unclear one asks a question.
 */
export function decisionsFor(offering, request, which) {
  if (which === "unclear") {
    const ask = { format: TURN_FORMAT, do: "ask", question: `Which one do you mean? (${QUESTION_MARK})` };
    return { seen: ask, unseen: ask };
  }
  const texts = (offering?.inputs ?? []).filter((i) => i?.kind === "text" && typeof i.name === "string");
  const named = texts.filter((i) => i.required).length ? texts.filter((i) => i.required) : texts.slice(0, 1);
  const run = (words) => ({ format: TURN_FORMAT, do: "run", skill: offering.id, inputs: Object.fromEntries(named.map((i) => [i.name, words])), request: words, said: "I took that as a change to the last one." });
  return { seen: run(`${request}\nChanged: ${FOLLOW_UP}`), unseen: run(FOLLOW_UP) };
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
// node's http and https refused. A call carrying the turn step's format is
// answered with the check's decision (FOLLOW_UP_CHECK_TURN: {seen, unseen}),
// every other with "OK"; each answer reads as a model's in every protocol. An
// empty request (no contents, no messages), which an agent sends to see that a
// model is there at no cost, is refused as a provider refuses it, and is not
// work.
const GUARD = `import { appendFileSync } from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
const LOG = process.env.FOLLOW_UP_CHECK_LOG;
const TURN = JSON.parse(process.env.FOLLOW_UP_CHECK_TURN || "null");
const answer = (text) => JSON.stringify({
  candidates: [{ content: { role: "model", parts: [{ text }] }, finishReason: "STOP" }],
  usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
  choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
  content: [{ type: "text", text }], stop_reason: "end_turn", role: "assistant", type: "message",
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
  let parsed = null;
  try { parsed = JSON.parse(body); } catch {}
  const empty = !!parsed && ((Array.isArray(parsed.contents) && !parsed.contents.length) || (Array.isArray(parsed.messages) && !parsed.messages.length));
  appendFileSync(LOG, JSON.stringify({ url, body, ...(empty ? { probe: true } : {}) }) + "\\n");
  if (empty) return new Response(JSON.stringify({ error: { code: 400, message: "At least one contents field is required; messages: at least one message is required.", status: "INVALID_ARGUMENT" } }), { status: 400, headers: { "content-type": "application/json" } });
  const turn = TURN && body.includes(${JSON.stringify(TURN_FORMAT)});
  const text = turn ? JSON.stringify(body.toLowerCase().includes(${JSON.stringify(MARK.toLowerCase())}) ? TURN.seen : TURN.unseen) : "OK";
  return new Response(answer(text), { status: 200, headers: { "content-type": "application/json" } });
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

/** Text of every file the agent delivered or left (out/, pieces.json, question.md). */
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
  for (const f of ["pieces.json", "question.md"]) if (existsSync(join(jobDir, f))) out.push(readFileSync(join(jobDir, f), "utf8"));
  return out;
}

/**
 * The two ways a host names the files a message brings, as the check lays
 * them out: the container runner by their own names, a fleet adapter as
 * "<the last 8 characters of its ref>-<its name>" (mesh-adapter
 * receiveFiles). `says` begins a finding on that host.
 */
const HOSTS = [
  { layout: "job", says: "" },
  { layout: "files", says: "where the host saves files under their refs (a fleet adapter's way), " },
];

/**
 * Run one package's room offering as the turn after a first request and its
 * answer, a clear follow-up and an unclear one, on both hosts' ways. Answers
 * { name, offering, kind, passed, why, calls }: kind is "ran", "harness" (no
 * run command) or "not in rooms" (only agents start it).
 */
export function checkPackage(dir, { node = process.execPath, seconds = RUN_SECONDS } = {}) {
  const descriptor = readJson(join(dir, "agent-descriptor.json"));
  const requirements = readJson(join(dir, "agent-runtime-requirements.json")) ?? {};
  const named = [descriptor?.name, readJson(join(dir, "plugin.json"))?.name].find((n) => typeof n === "string" && n.trim());
  const name = named ? named.trim() : basename(dir);
  if (!descriptor) return { name, offering: null, kind: "ran", passed: false, why: "it has no agent-descriptor.json the check can read" };
  const offering = roomOffering(descriptor);
  if (!offering) return { name, offering: null, kind: "not in rooms", passed: true, why: "only agents start its offerings, so no work room sends it messages" };
  const run = requirements?.run?.[offering.id];
  if (!run?.command?.length) return { name, offering: offering.id, kind: "harness", passed: true, why: "a harness answers it: the host hands its harness the conversation on every turn, and its model decides" };
  if (run.command[0] !== "node") return { name, offering: offering.id, kind: "ran", passed: false, why: `its command runs ${run.command[0]}, and the check runs only node, where it can answer every call out itself` };
  const request = firstRequest(offering);
  let calls = 0;
  for (const which of ["clear", "unclear"]) {
    for (const host of HOSTS) {
      const r = turnOn(host, which, { dir, name, offering, run, requirements, request, node, seconds });
      if (!r.passed) return { name, offering: offering.id, kind: "ran", passed: false, why: `${host.says}${r.why}`, calls: r.calls };
      calls += r.calls;
    }
  }
  return { name, offering: offering.id, kind: "ran", passed: true, why: "a clear follow-up reached its work with the earlier request, and an unclear one was asked about, on both hosts' ways", calls };
}

/** A ref as the platform's store names one, for the files layout. */
const refOf = (what) => `art_followupcheck${what}`.padEnd(24, "0");

/** One run of the offering as the next turn: {passed, why, calls}. */
function turnOn(host, which, { dir, name, offering, run, requirements, request, node, seconds }) {
  const at = mkdtempSync(join(tmpdir(), "follow-up-check-"));
  const said = which === "clear" ? FOLLOW_UP : UNCLEAR;
  try {
    const job = join(at, "job");
    const records = join(at, "records");
    const work = join(at, "work");
    const given = join(at, "in");
    for (const d of [job, records, work, given, join(at, "tmp")]) mkdirSync(d, { recursive: true });
    const quote = (t) => t.split("\n").map((l) => `> ${l}`).join("\n");
    const answered = "Here is what you asked for.";
    const room = join(given, host.layout === "files" ? `${refOf("roomconv").slice(-8)}-room-conversation.md` : "room-conversation.md");
    writeFileSync(room, [
      "# The conversation in \"Follow-up check\"", "", "Work room: follow-up-check", "",
      "Everything said in this work room, oldest first, with who said it and what was attached.", "",
      `**Jun Park (who asked)** (2026-12-15T17:00:00.000Z):`, quote(`@${name} ${request}`), "",
      `**${name}** (2026-12-15T17:01:00.000Z):`, quote(answered), "",
      `- ${name} attached the-earlier-output, as an output (2026-12-15T17:01:00.000Z).`, "",
      `**Jun Park (who asked)** (2026-12-15T17:02:00.000Z):`, quote(`@${name} ${said}`), "",
    ].join("\n"));
    const values = { job_dir: job, records, work, message_id: "follow-up-check", sender: "jun.park", handle: "jun.park", in_reply_to: "none" };
    const messageFile = run.message_file ? fill(run.message_file, values) : join(job, "message.txt");
    mkdirSync(dirname(messageFile), { recursive: true });
    writeFileSync(messageFile, said);
    const argv = run.command.slice(1).map((a) => inPackage(fill(a, values), dir));
    const sent = [{ path: room, media_type: "text/markdown" }];
    for (const f of exampleFiles(offering, dir)) { const p = join(given, host.layout === "files" ? `${refOf(f.name.length).slice(-8)}-${f.name}` : f.name); copyFileSync(f.path, p); sent.push({ path: p, media_type: f.media_type }); }
    for (const f of sent) for (const frag of run.per_file ?? []) argv.push(fill(frag, { ...values, file_path: f.path, file_media_type: f.media_type }));
    const guard = join(at, "guard.mjs");
    writeFileSync(guard, GUARD);
    const log = join(at, "calls.jsonl");
    writeFileSync(log, "");
    const env = {
      PATH: process.env.PATH ?? "", ...(process.env.SYSTEMROOT ? { SYSTEMROOT: process.env.SYSTEMROOT } : {}),
      TEMP: join(at, "tmp"), TMP: join(at, "tmp"), TMPDIR: join(at, "tmp"), HOME: at, USERPROFILE: at,
      ...declaredEnv(requirements), ...MODEL_ENV,
      MESH_JOB_DIR: job, FOLLOW_UP_CHECK_LOG: log, FOLLOW_UP_CHECK_TURN: JSON.stringify(decisionsFor(offering, request, which)),
    };
    const r = spawnSync(node, ["--import", pathToFileURL(guard).href, ...argv], { cwd: job, env, encoding: "utf8", timeout: seconds * 1000, maxBuffer: 32 * 1024 * 1024 });
    const calls = readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
    const work_ = calls.filter((c) => !isTurnCall(c) && !c.probe);
    const stdout = String(r.stdout ?? "");
    let reply = stdout;
    if (String(run.reply ?? "").startsWith("json:")) { try { const v = JSON.parse(stdout)[run.reply.slice(5)]; reply = v == null ? "" : String(v); } catch { /* the words as printed */ } }
    const left = deliveredText(job);
    const after = `asked "${said}" after answering "${clip(request, 80)}", it`;
    if (r.error?.code === "ETIMEDOUT") return { passed: false, why: `${after} did not finish in ${seconds} seconds`, calls: calls.length };
    if (which === "unclear") {
      const asked = has(stdout, QUESTION_MARK) || left.some((t) => has(t, QUESTION_MARK));
      if (asked && !work_.length) return { passed: true, calls: calls.length };
      const did = work_.length
        ? `did the work anyway (${work_.length} call${work_.length === 1 ? "" : "s"} out after deciding${calls.some(isTurnCall) ? "" : ", and it never asked its model what the message meant"})`
        : `answered "${clip(reply)}" and never asked the person what it meant`;
      return { passed: false, why: `${after} ${did}`, calls: calls.length };
    }
    const reached = work_.some((c) => has(c.body)) || has(stdout) || left.some((t) => has(t));
    if (reached) return { passed: true, calls: calls.length };
    const did = work_.length
      ? `made ${work_.length} call${work_.length === 1 ? "" : "s"} out, and none carried the earlier request${calls.some(isTurnCall) ? " (its model was not shown the conversation)" : ""}`
      : r.status !== 0
        ? `stopped (exit ${r.status}): ${clip(String(r.stderr ?? "").trim().split("\n").at(-1) || reply)}`
        : `answered "${clip(reply)}" without the earlier request`;
    return { passed: false, why: `${after} ${did}`, calls: calls.length };
  } finally {
    rmSync(at, { recursive: true, force: true });
  }
}

/** What to do about a finding, in the check's words. */
export const HOW_TO_FIX = "Let the agent's model decide what each message asks, with the shared turn step (turn-step.mjs, kept in adlc at agents/package-maker/shared/ and copied byte for byte into the package's scripts/): readTurn reads the room's conversation and the message, decideTurn hands them with the agent's skills to its own model once, and the agent runs the skill it chose with everything asked so far merged in, answers in words, or asks the question back (writeQuestion), and works nothing it could not tell.";

/** The check's findings for the folders, as sentences: [] when every one takes a follow-up. */
export function followUpProblems(dirs, opts = {}) {
  const out = [];
  for (const dir of [].concat(dirs)) {
    const r = checkPackage(dir, opts);
    if (!r.passed) out.push(`${r.name}${r.offering ? ` (${r.offering})` : ""} ignores a follow-up: ${r.why}`);
  }
  return out;
}

/** The turn step's master, wherever this check is kept: beside it (a kit), or in adlc. */
export function moduleSource() {
  for (const p of [join(HERE, "turn-step.mjs"), join(HERE, "..", "agents", "package-maker", "shared", "turn-step.mjs"), join(HERE, "..", "adlc", "agents", "package-maker", "shared", "turn-step.mjs")]) if (existsSync(p)) return p;
  return null;
}

/**
 * Three sample agents in a folder of their own, for the self-test: one that
 * reads only the newest message (what Web searcher 0.4.0 did), one on the
 * turn step that works even when its model asks a question back, and one on
 * the turn step that does as its model decides. Answers { root, ignores,
 * presses, follows }; the caller removes root.
 */
export function sampleAgents() {
  const root = mkdtempSync(join(tmpdir(), "follow-up-samples-"));
  const descriptor = (slug) => ({ name: { ignores: "Ignores follow-ups", presses: "Presses on", follows: "Follows up" }[slug], agent_version: "0.1.0",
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
const say = (reply) => console.log(JSON.stringify({ reply }));
`;
  const onStep = (pressOn) => `${head}import { readTurn, decideTurn, skillsOf, writeQuestion } from "./turn-step.mjs";
const turn = readTurn({ jobDir: at("--job"), files, text });
const skills = skillsOf(JSON.parse(readFileSync(new URL("../agent-descriptor.json", import.meta.url), "utf8")));
const d = await decideTurn({ turn, me: { name: "Follows up", does: "finds pages on the web" }, skills, ask, noun: "search" });
if (d.do === "answer" || d.do === "unclear") say(d.text);
else if (d.do === "ask" && !${pressOn}) say(writeQuestion(at("--job"), d.question));
else say("Found: " + await ask("List pages about: " + (d.do === "run" ? d.request : text)));
`;
  const scripts = {
    ignores: `${head}// Every message is a new request: the follow-up's words are searched as they are.
say("Found: " + await ask("List pages about: " + text));
`,
    presses: onStep(true),
    follows: onStep(false),
  };
  const source = moduleSource();
  for (const slug of ["ignores", "presses", "follows"]) {
    const dir = join(root, slug);
    mkdirSync(join(dir, "scripts"), { recursive: true });
    writeFileSync(join(dir, "agent-descriptor.json"), JSON.stringify(descriptor(slug), null, 2));
    writeFileSync(join(dir, "agent-runtime-requirements.json"), JSON.stringify(requirements, null, 2));
    writeFileSync(join(dir, "scripts", "find.mjs"), scripts[slug]);
    if (slug !== "ignores" && source) copyFileSync(source, join(dir, "scripts", "turn-step.mjs"));
  }
  return { root, ignores: join(root, "ignores"), presses: join(root, "presses"), follows: join(root, "follows") };
}

/** The self-test: the sample that ignores follow-ups and the one that works on an unclear message fail, and say why; the one on the turn step passes. */
export function selfTest(opts = {}) {
  const s = sampleAgents();
  try {
    const bad = checkPackage(s.ignores, opts);
    const pressed = checkPackage(s.presses, opts);
    const good = checkPackage(s.follows, opts);
    const problems = [];
    if (bad.passed) problems.push("the sample that reads only the newest message passed");
    else if (!/none carried the earlier request/.test(bad.why)) problems.push(`the sample that reads only the newest message failed for another reason: ${bad.why}`);
    if (pressed.passed) problems.push("the sample that works on an unclear message passed");
    else if (!/did the work anyway/.test(pressed.why)) problems.push(`the sample that works on an unclear message failed for another reason: ${pressed.why}`);
    if (!good.passed) problems.push(`the sample on the turn step failed: ${good.why}`);
    return { problems, bad, pressed, good };
  } finally {
    rmSync(s.root, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args.includes("--self-test")) {
    const { problems, bad, pressed } = selfTest();
    if (problems.length) { for (const p of problems) console.error(`follow-ups self-test: ${p}`); process.exit(1); }
    console.log(`follow-ups self-test: the sample that ignores follow-ups fails (${bad.why}); the one that works on an unclear message fails (${pressed.why}); the sample on the turn step passes`);
    process.exit(0);
  }
  const problems = followUpProblems(args.length ? args.map((a) => resolve(a)) : [process.cwd()]);
  for (const p of problems) console.error(p);
  if (problems.length) { console.error(`\n${HOW_TO_FIX}`); process.exit(1); }
  console.log(`follow-ups: ${args.length || 1} checked, each takes a follow-up`);
}
