// The turn step: what a message asks of an agent, decided by the agent's own model.
//
// Every message is one job, but a conversation is more than one message. A
// person who asked for a picture and then says "they should be standing"
// wants that picture again with them standing; after a search, "only from the
// last week" wants the same search narrowed, "what's the third one about?"
// wants words about the list, and "thanks" wants nothing made. Which of these
// a message is, and what the work is with everything asked so far merged in,
// is the agent's model's call, made once per message.
//
// WHAT THE MODEL READS (readTurn, promptFor):
//   - the agent's name and what it does;
//   - its skills: each offering of its descriptor, with its inputs, and a line
//     the agent adds about what the skill needs (skillsOf);
//   - the conversation so far: room-conversation.md, everything said in the
//     work room with who said it and what each attached, as every turn in a
//     room has carried it; outside a room, conversation.json, a continuing
//     turn's earlier exchanges (AgentMesh docs/harness-contract.md, rule 2);
//   - the agent's own earlier outputs and the requests behind them, where the
//     agent keeps them (`earlier`: its own lines, or outputs with an id and,
//     for an agent whose model reads pictures, the picture itself, the newest
//     SEE_MAX of them shown), and a picture the person just sent (`see`);
//   - which earlier output a message is about ("her sweater" may mean an
//     older picture than the newest): the model names it as `about`, and asks
//     when it cannot tell;
//   - the new message.
//
// WHAT IT ANSWERS: one JSON object, format agentmesh-turn-v1, one of three:
//   {do: "run", skill, inputs, request, said}  run one of its skills with its
//        text inputs filled in; for a change, everything asked for that work
//        so far merged with the change, written out whole (`request`), and
//        one line saying how the message was taken (`said`)
//   {do: "answer", text}    words: about the conversation or the last output,
//        thanks, how the work stands
//   {do: "ask", question}   one short question back when it cannot tell; the
//        turn ends needing input (harness contract: question.md)
// The code here only checks the answer against the skill list: a skill it
// does not have, a required text input left empty, or anything else is not
// run. The call is made again once; a second bad answer, or a model that
// cannot be reached, gives one plain line asking the person to send it again
// (`do: "unclear"`), never a guess run at the person's cost.
//
// NO CALL: a process step (a run context and no room conversation) and a
// one-off message with nothing before it are worked exactly as before
// (`do: "as-before"`): a step's brief is its request. A step run in a room is
// decided like any message there, but never asks its runner a question
// unless the agent allows it (allowAsk).
//
// Pure: nothing here reaches a network. The agent hands in `ask`, its own
// model through its own model path (model-caller.mjs's askJson or callModel,
// or the model bound to a system of its own), so the call is the agent's,
// at the agent's model and price.
//
// WHERE IT LIVES. The master is this file in the ADLC
// (agents/package-maker/shared/turn-step.mjs). A package carries it byte for
// byte as scripts/turn-step.mjs, listed under each skill that runs it in
// plugin.json's build entry. A test in each repository that uses it holds
// every copy to the master, and the ADLC kit carries it as .adlc/turn-step.mjs
// for a new build to copy.
//
//   needs: node >= 22
//   import { readTurn, decideTurn, skillsOf, writeQuestion } from "./turn-step.mjs";

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

export const TURN_STEP_VERSION = "1.1.1";
export const TURN_FORMAT = "agentmesh-turn-v1";
export const DOES = ["run", "answer", "ask"];
export const ROOM_CONVERSATION = "room-conversation.md";
export const CONVERSATION_FILE = "conversation.json";
export const CONVERSATION_FORMAT = "agentmesh-conversation-v1";
export const RUN_CONTEXT = "run-context.json";
export const QUESTION_FILE = "question.md";
/** The most of the conversation the model reads, in characters: the newest part. */
export const CONVERSATION_BUDGET = 24_000;
/** The most the model may answer with, in tokens. */
export const ANSWER_TOKENS = 800;
/** How many times the model is asked before the person is asked to send it again. */
export const TRIES = 2;
/** The most earlier pictures shown to the model at once: the newest ones. */
export const SEE_MAX = 4;

// ── the files a turn comes with ────────────────────────────────────────────

/** The name a file was sent with, from the name a host saved it under. A
 *  fleet adapter saves what a message brings as "<the last 8 characters of
 *  its ref>-<its name>" (mesh-adapter receiveFiles), and the fleet's job
 *  runner as "<its place in the message>-<those 8>-<its name>"
 *  ("0-yh1NUCqA-room-conversation.md"); this reads either back. */
export function sentName(saved) {
  const raw = basename(String(saved ?? ""));
  const rest = raw.slice(/^\d+-/.exec(raw)?.[0].length ?? 0);
  if (rest !== raw && rest.length > 9 && rest[8] === "-") return rest.slice(9);
  return raw.length > 9 && raw[8] === "-" ? raw.slice(9) : raw;
}

/** A file as the command line names it ("path::media/type"), or as a turn
 *  carries it, as {path, name, media_type}: the name it was sent with. */
export function fileOf(f) {
  if (f && typeof f === "object") return { path: f.path ?? null, name: f.name ?? (f.path ? sentName(f.path) : ""), media_type: f.media_type ?? null };
  const [path, media_type] = String(f ?? "").split("::");
  return { path, name: sentName(path), media_type: media_type || null };
}

const readJson = (path) => { try { return JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, "")); } catch { return null; } };
const readText = (path) => { try { return readFileSync(path, "utf8").replace(/^\uFEFF/, ""); } catch { return ""; } };

/**
 * conversation.json as the host handed it, each file its turns carried with
 * the path it is at (null where it did not come), or null when there is none.
 * The container runner puts it at MESH_JOB_DIR/conversation.json with every
 * path written in. A fleet adapter saves it among the message's files, and
 * each file a turn carried beside it under the last 8 characters of its ref
 * and a dash, so a turn's file is found by its ref.
 */
export function conversationIn({ jobDir = "", files = [] } = {}) {
  const given = (files ?? []).map(fileOf).filter((f) => f.path && existsSync(f.path));
  const path = [jobDir ? join(jobDir, CONVERSATION_FILE) : null, given.find((f) => f.name === CONVERSATION_FILE)?.path ?? null].find((p) => p && existsSync(p));
  const conv = path ? readJson(path) : null;
  if (conv?.format !== CONVERSATION_FORMAT || !Array.isArray(conv.turns)) return null;
  const byRef = (ref) => {
    if (typeof ref !== "string" || ref.length < 8) return null;
    const saved = `${ref.slice(-8)}-`; // cut-ok: the adapter saves a file under its ref's last 8 characters (mesh-adapter receiveFiles); this matches that name and drops nothing
    return given.find((g) => basename(String(g.path)).replace(/^\d+-(?=.{8}-)/, "").startsWith(saved))?.path ?? null;
  };
  const placed = (f) => (f?.path && existsSync(f.path) ? f : { ...f, path: byRef(f?.ref) });
  return { ...conv, turns: conv.turns.map((t) => (t && Array.isArray(t.files) ? { ...t, files: t.files.map(placed) } : t)) };
}

/** Whether a file is a process step's run context: named for it, or of its media type. */
const isRunContext = (g) => /run-context\+json/i.test(g.media_type ?? "") || (/run-context/i.test(g.name) && /\.json$/i.test(g.name));

/**
 * What a turn comes with:
 *   text      the new message
 *   room      room-conversation.md's text, or "" outside a room
 *   turns     conversation.json's turns (a continuing turn outside a room), or []
 *   run       the run context (run-context.json, or a file of its media type), or null
 *   process   a process step: a run context and no room conversation
 *   before    anything came before this message (a room, or earlier turns)
 *   files     the files the person sent: never the room's conversation, the
 *             run context, the conversation, or a file its turns carried (a
 *             fleet adapter saves those among the message's files), each as
 *             it was given
 */
export function readTurn({ jobDir = "", files = [], text = "" } = {}) {
  const given = (files ?? []).map((f) => ({ f, g: fileOf(f) }));
  const roomFile = given.find((x) => x.g.name === ROOM_CONVERSATION && x.g.path && existsSync(x.g.path));
  const room = roomFile ? readText(roomFile.g.path) : "";
  const conv = conversationIn({ jobDir, files });
  const turns = conv?.turns ?? [];
  const runFile = given.find((x) => isRunContext(x.g) && x.g.path && existsSync(x.g.path));
  const run = runFile ? readJson(runFile.g.path) : null;
  const carried = new Set(turns.flatMap((t) => (Array.isArray(t?.files) ? t.files : []).map((f) => f?.path).filter(Boolean)));
  const own = given.filter((x) => x !== roomFile && x !== runFile && x.g.name !== CONVERSATION_FILE && !carried.has(x.g.path)).map((x) => x.f);
  return { text: String(text ?? "").trim(), room, turns, run, process: !!run && !room, before: !!room || turns.length > 0, files: own };
}

// ── the skills ─────────────────────────────────────────────────────────────

/**
 * The skills the model chooses among: each offering of the agent's
 * descriptor, as {id, name, note, inputs: [{name, kind, required}]}. `notes`
 * is the agent's own line for each skill, by offering id: what it does and
 * what it needs ("works on your last picture"). `only` keeps those offerings
 * alone, for an agent that offers some skills elsewhere.
 */
export function skillsOf(descriptor, notes = {}, { only = null } = {}) {
  return (Array.isArray(descriptor?.offerings) ? descriptor.offerings : [])
    .filter((o) => typeof o?.id === "string" && o.id && (!only || only.includes(o.id)))
    .map((o) => ({
      id: o.id,
      name: typeof o.name === "string" ? o.name : o.id,
      note: String(notes[o.id] ?? o.description ?? "").trim(),
      inputs: (Array.isArray(o.inputs) ? o.inputs : []).filter((i) => typeof i?.name === "string").map((i) => ({ name: i.name, kind: String(i.kind ?? "text"), required: i.required === true })),
    }));
}

const isText = (kind) => kind === "text";

// ── the prompt ─────────────────────────────────────────────────────────────

/** The newest part of a conversation that fits the budget, with a line saying what was left out. */
export function newestPart(text, budget = CONVERSATION_BUDGET) {
  const t = String(text ?? "").trim();
  if (t.length <= budget) return t;
  // cut-ok: the model reads the newest part of a long conversation; every word is still in the room's record and in room-conversation.md, and the line below says how much was left out
  return `(The start of the conversation is left out here: ${t.length - budget} characters. The newest part follows.)\n...${t.slice(t.length - budget)}`;
}

/** conversation.json's turns as words, oldest first. */
export function turnsAsWords(turns) {
  return (turns ?? []).filter((t) => t && typeof t.text === "string").map((t) => {
    const who = t.from === "agent" ? "You" : (t.by ? `${t.by}` : "The person");
    const files = (Array.isArray(t.files) ? t.files : []).map((f) => f?.name).filter(Boolean);
    return `${who}${t.at ? ` (${t.at})` : ""}: ${t.text.trim()}${files.length ? `\n[attached: ${files.join(", ")}]` : ""}`;
  }).join("\n\n");
}

/** The prompt for one turn: a string, or text and pictures as parts when the agent hands its model a picture to see. */
/** The earlier outputs as the model is shown them: each a line, those with an
 *  id named by it, and the pictures of the newest SEE_MAX of them. Pure. */
export function earlierShown(earlier = []) {
  const items = (earlier ?? []).map((e) => (e && typeof e === "object" ? { id: said(e.id), line: said(e.line), image: e.image ?? null } : { id: "", line: said(e), image: null })).filter((e) => e.line);
  // cut-ok: only the older pictures' images are left out; every output is still listed by id and line, the prompt names which pictures are attached, and the model asks when it cannot tell
  const pictured = items.filter((e) => e.id && e.image).slice(-SEE_MAX);
  return {
    lines: items.map((e) => `- ${e.id ? `[${e.id}] ` : ""}${e.line}`),
    ids: items.filter((e) => e.id).map((e) => e.id),
    pictures: pictured.map((e) => ({ id: e.id, media_type: e.image.media_type, bytes: e.image.bytes, data: e.image.data })),
  };
}

const partOf = (p) => ({ type: "image", media_type: p.media_type, data: Buffer.isBuffer(p.bytes) ? p.bytes.toString("base64") : String(p.data ?? "") });

export function promptFor({ turn, me = {}, skills = [], earlier = [], see = [], allowAsk = true }) {
  const shown = earlierShown(earlier);
  const about = shown.ids.length ? `,"about":"<the id of the earlier output it is about, if it is about one>"` : "";
  const skillLines = skills.map((s) => {
    const ins = s.inputs.map((i) => `${i.name} (${i.kind}${i.required ? ", required" : ""})`).join("; ");
    return `- ${s.id} ("${s.name}")${s.note ? `: ${s.note}` : ""}${ins ? `\n  inputs: ${ins}` : ""}`;
  }).join("\n");
  const conversation = turn.room ? newestPart(turn.room) : newestPart(turnsAsWords(turn.turns));
  const shapes = [
    `{"format":"${TURN_FORMAT}","do":"run","skill":"<skill id>","inputs":{"<text input name>":"<value>"},"request":"<the whole request to work from>"${about},"said":"<one short line telling the person how you took the message>"}`,
    `{"format":"${TURN_FORMAT}","do":"answer","text":"<your answer, in words>"${about}}`,
    ...(allowAsk ? [`{"format":"${TURN_FORMAT}","do":"ask","question":"<one short question>"}`] : []),
  ];
  const text = [
    `You are ${me.name ? `"${me.name}"` : "an agent"}${me.does ? `: ${me.does}` : ""}.`,
    "A person sent you a new message. Decide what it asks of you from the conversation so far, your own earlier outputs and the requests behind them, and your skills.",
    "",
    `Answer with one JSON object and nothing else, one of:`,
    ...shapes,
    "",
    "How to decide:",
    "- run: the message asks for work one of your skills does. When it changes earlier work (\"make it shorter\", \"they should be standing\", \"only from the last week\"), fill the inputs and the request with everything asked for that work so far, the change merged in, written out whole: never the change alone. When it asks for something new, work from the new message, keeping from earlier only what it asks to keep (\"another one of a dog\" keeps the kind of thing made, not its subject).",
    "- answer: the message asks about the conversation or your last output, thanks you, or asks how things stand. Answer in words from what is here; never make something up that is not here.",
    ...(allowAsk ? ["- ask: you cannot tell what the message wants: which work it means, or what to change. Ask one short question, and do no work."] : ["- You may not ask a question here: run or answer."]),
    ...(shown.ids.length ? ["- about: when the message is about one of your earlier outputs (\"her sweater\", \"the first one\", \"that list\"), work out which from the conversation and give its id. A word like \"her\" or \"it\" means the output it fits, which need not be the newest. When it could mean more than one and nothing here settles it, ask which."] : []),
    `- Fill only text inputs, each under its name exactly as listed, and every required one. Files a skill works on (a picture, a recording, a document) are found by the agent: ${shown.ids.length ? "the earlier output you name as about, else " : ""}the last one made, or the one the person sent.`,
    "",
    "Your skills:",
    skillLines || "(none listed)",
    "",
    turn.room ? "The conversation in the work room so far, oldest first (you are the one named above):" : "The conversation so far, oldest first:",
    conversation || "(nothing yet)",
    ...(shown.lines.length ? ["", "Your own earlier outputs and the requests behind them, oldest first:", ...shown.lines] : []),
    ...(see.length || shown.pictures.length ? ["", `Attached, so you can see them, in this order: ${[...see.map(() => "the picture the person just sent"), ...shown.pictures.map((p) => `[${p.id}]`)].join(", ")}.`] : []),
    "",
    "The new message:",
    turn.text || "(nothing was said)",
  ].join("\n");
  if (!see.length && !shown.pictures.length) return text;
  return [{ type: "text", text }, ...see.map(partOf), ...shown.pictures.map(partOf)];
}

// ── the answer ─────────────────────────────────────────────────────────────

/** The model's answer as an object: the JSON in it, fenced or not, or null. */
export function parseAnswer(raw) {
  if (raw && typeof raw === "object" && !Array.isArray(raw) && raw.do) return raw;
  const text = String(raw?.text ?? raw ?? "").trim().replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/, "").trim();
  try { const v = JSON.parse(text); return v && typeof v === "object" && !Array.isArray(v) ? v : null; } catch { /* the object inside */ }
  const a = text.indexOf("{");
  const b = text.lastIndexOf("}");
  if (a < 0 || b <= a) return null;
  try { const v = JSON.parse(text.slice(a, b + 1)); return v && typeof v === "object" && !Array.isArray(v) ? v : null; } catch { return null; }
}

const said = (v) => (typeof v === "string" ? v.trim() : "");

/** An input's name as a key: lower case, letters and digits only, without a
 *  leading "the", "a", "an" or "your". */
const keyOf = (name) => String(name).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().replace(/^(?:the|an|a|your) /, "").replace(/ /g, "");

/** The answer checked against the skills: {ok: true, decision} or {ok: false, why}. */
export function checkDecision(answer, skills, { allowAsk = true, ids = [] } = {}) {
  if (!answer) return { ok: false, why: "the model's answer is not a JSON object" };
  const what = said(answer.do).toLowerCase();
  if (!DOES.includes(what)) return { ok: false, why: `the model's answer says do "${said(answer.do) || "nothing"}", which is not run, answer or ask` };
  // The earlier output it is about: one of those shown, or none.
  const about = said(answer.about).replace(/^\[|\]$/g, "");
  if (about && !ids.includes(about)) return { ok: false, why: `the model said the message is about "${about}", which is not one of the earlier outputs shown` };
  const on = about ? { about } : {};
  if (what === "answer") return said(answer.text) ? { ok: true, decision: { do: "answer", text: said(answer.text), ...on } } : { ok: false, why: "the model chose to answer and gave no words" };
  if (what === "ask") {
    if (!allowAsk) return { ok: false, why: "the model asked a question where none may be asked" };
    return said(answer.question) ? { ok: true, decision: { do: "ask", question: said(answer.question) } } : { ok: false, why: "the model chose to ask and gave no question" };
  }
  const want = said(answer.skill);
  const skill = skills.find((s) => s.id === want) ?? skills.find((s) => s.name.toLowerCase() === want.toLowerCase());
  if (!skill) return { ok: false, why: `the model chose the skill "${want || "none"}", which this agent does not have` };
  const given = answer.inputs && typeof answer.inputs === "object" && !Array.isArray(answer.inputs) ? answer.inputs : {};
  const inputs = {};
  const texts = skill.inputs.filter((x) => isText(x.kind));
  for (const i of texts) {
    // The name as written, else as the model shortened it: "change" or
    // "The_Change" for "the change".
    const key = Object.keys(given).find((k) => k === i.name) ?? Object.keys(given).find((k) => keyOf(k) === keyOf(i.name));
    const v = key === undefined ? "" : said(typeof given[key] === "number" ? String(given[key]) : given[key]);
    if (v) inputs[i.name] = v;
  }
  // A skill with one text input is given the model's whole request when the
  // model wrote that and left the input itself empty: it is the same words.
  const whole = said(answer.request);
  if (texts.length === 1 && !inputs[texts[0].name] && whole) inputs[texts[0].name] = whole;
  const missing = texts.filter((i) => i.required && !inputs[i.name]).map((i) => i.name);
  if (missing.length) return { ok: false, why: `the model chose ${skill.id} and left its required input ${missing.join(", ")} empty` };
  const request = whole || Object.values(inputs).join("\n");
  return { ok: true, decision: { do: "run", skill: skill.id, inputs, request, said: said(answer.said), ...on } };
}

/** The line for a message the model could not work out, naming what the agent makes. */
export function unclearLine(noun = "") {
  return `I could not work out what you are asking just now. Please send it again${noun ? `, or say what ${noun} you want` : ""}.`;
}

/**
 * The turn decided:
 *   {do: "as-before"}                       a process step, or a one-off message with nothing before it: work it as before, with no call
 *   {do: "run", skill, inputs, request, said, about?}
 *   {do: "answer", text, about?}           about: the id of the earlier output it is about
 *   {do: "ask", question}
 *   {do: "unclear", text, problems}         two bad answers, or no model: reply with `text` and record `problems`
 * Every decision but "as-before" carries `tries` (calls made) and `problems`
 * (why an answer was not used). `ask(prompt)` is the agent's model: it
 * answers the model's text, or {text}. `noun` names what the agent makes, for
 * the unclear line. A turn with a run context (a step of a process) may not
 * ask its runner a question unless `allowAsk` says it may.
 */
export async function decideTurn({ turn, me = {}, skills = [], earlier = [], see = [], ask, allowAsk = !turn.run, noun = "", tries = TRIES }) {
  if (turn.process || !turn.before) return { do: "as-before" };
  const prompt = promptFor({ turn, me, skills, earlier, see, allowAsk });
  const problems = [];
  let made = 0;
  for (let i = 0; i < Math.max(1, tries); i++) {
    made++;
    let raw;
    try { raw = await ask(prompt); } catch (err) { problems.push(`the model could not be reached: ${err?.message ?? err}`); continue; }
    const checked = checkDecision(parseAnswer(raw), skills, { allowAsk, ids: earlierShown(earlier).ids });
    if (checked.ok) return { ...checked.decision, tries: made, problems };
    problems.push(checked.why);
  }
  return { do: "unclear", text: unclearLine(noun), tries: made, problems };
}

/** A question back: written where the host reads it (question.md in the job
 *  folder), so the turn ends needing input; the agent also replies with it. */
export function writeQuestion(jobDir, question) {
  if (jobDir) writeFileSync(join(jobDir, QUESTION_FILE), `${String(question).trim()}\n`);
  return String(question).trim();
}
