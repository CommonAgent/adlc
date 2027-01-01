#!/usr/bin/env node
// A harness, served for a try (docs/harness-contract.md in the AgentMesh
// repository; docs/try-mode-plan.md there, "Trial for plugins").
//
// WHY THIS EXISTS. A try runs an outside agent as one container with the
// tenant host and the mesh adapter on top, and the adapter hands each message
// to the agent's own server over HTTP (http-agent.mjs). A plugin has no
// server: it is skills, commands and MCP servers that a person's own tool
// runs. So the harness image it is tried in carries this one, which takes a
// message over HTTP, hands it to the harness and answers with what the work
// delivered.
//
//   GET  /health            200 when it can take a message
//   GET  /file?name=<name>  one file a turn made, by the name its answer lists in `delivered`
//   POST /attach            multipart/form-data, the files a message carries:
//                           each saved in the harness's workspace under its own
//                           name; answers {files: [where each was put]}
//   POST /message {text, conversation?, session?}
//                           one turn; answers {reply, files, timing}, and
//                           needs_input: true when the turn ended with a question;
//                           timing is where the turn's time went, in numbers only
//
// THE FILES A MESSAGE CARRIES (since 2026-12-15). The adapter (http-agent.mjs,
// answers.attach) posts a message's files to /attach first, then the words to
// /message, naming where each file was put in the words' last line ("Attached
// files: ..."). That line is taken off, and the turn is told about each file
// in words: where it is, and how the work can read it. Pictures and PDFs go to
// the model in the turn itself, as images and documents, up to SHOW_MAX_BYTES
// for a live session; a larger PDF's text is taken out beside it; text is read
// with the harness's own read tool; any other kind is named and said to be
// unreadable here. Every file the agent was not given is said in one line
// under its reply. Until then a person's own agent was told that a picture
// it was sent "cannot be opened here" (2026-12-15, dev: a meme Media Maker
// made, carried back into its owner's conversation).
//
// A LIVE HARNESS, ONE SESSION PER CONVERSATION (since 2026-12-14). This server
// starts the harness once, when it starts (the agent woke), and keeps it for
// as long as it runs: opencode as `opencode serve` (opencode-live.mjs), the
// Claude Agent SDK as one streaming-input session per conversation with a
// spare started ahead (claude-agent-sdk-run.mjs startLive). The image names
// the module in HARNESS_LIVE. Each conversation, named by `session` (the
// host's key for the conversation: the sender and the A2A context), gets its
// own harness session, and each message that continues it goes into that
// session, which already holds what was said. A message whose conversation
// the session has not followed turn for turn (the first after a wake, one
// with no key, a process step) gets a new session, given the conversation so
// far as before. Sessions are in memory only. When the live harness cannot be
// started, each message runs the harness once instead, as before
// (AGENT_HARNESS_BIN: opencode's wrapper or the SDK's runner, with the framed
// prompt as its one argument).
//
// THE LIVE HARNESS WAITS FOR THE NETWORK, NOT FOR THE FIRST MESSAGE (since
// 2026-12-15). Starting it makes the first conversation's session ahead, and
// that connects the package's MCP servers. A container that sends through
// the tenant network may reach nothing for its first seconds, and an MCP
// server opencode cannot reach when it connects stays missing for the whole
// wake. The tenant host says when the network is up (NETWORK_FILE); the live
// harness's own process starts at once, and what reaches out waits for that
// word (networkUp). Without the tenant host's word nothing waits.
//
// Each message has a job folder of its own. What the work files there is the
// delivery; otherwise its final words are: the text after its last tool call,
// never its working notes before or between tool calls (opencode-live.mjs
// finalWordsOf, the SDK's finalWords; one-shot, opencode-answer.mjs).
//
//   needs: node >= 22, AGENT_HARNESS_BIN, AGENT_PACKAGE (the plugin, read only)
//   environment: HARNESS_PORT (default 8085; the tenant host has 8080 and the model door 8790), HARNESS_LABEL, AGENT_JOB_SECONDS
//     (default 900), HARNESS_CHAT=1 for an agent a person chats with (see
//     skillsAsInstructions below), HARNESS_LIVE (the live harness's module;
//     unset or 0 runs each message once), HARNESS_LIVE_SESSIONS (default 4,
//     the most conversations kept live at once; the least recently used idle
//     one is closed for a new one), and whatever the adapter gave the server:
//     the model door (ANTHROPIC_BASE_URL) and, once the person connected
//     something, the egress door as HTTPS_PROXY with the keys' settings.
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, createReadStream, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { basename, extname, join, relative, sep } from "node:path";
import { pathToFileURL } from "node:url";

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

// ── the files a message carries ──────────────────────────────────────────
// Saved under the harness's workspace (AGENT_HOME, the harness's working
// folder) in files/, each under its own name, a number put in front when the
// name is taken, so a later file never overwrites an earlier one.
export const FILES_DIR = "files";
/** The most one /attach may carry: what the adapter hands at most (http-agent.mjs ATTACH_MAX_BYTES). */
export const ATTACH_MAX_BYTES = 100 * 1024 * 1024;
/** The most one file may be to be saved. The platform sends at most 8 MB a file (services job-files.ts JOB_FILE_MAX). */
export const FILE_MAX_BYTES = 25 * 1024 * 1024;
/**
 * The most the pictures and PDFs in one live session may come to, to be put
 * in front of the model whole (HARNESS_SHOW_MAX_BYTES overrides it). Every
 * model call of a session carries every picture shown in it, base64 makes
 * each a third larger, and one call through the tenant model door is at most
 * 800,000 characters (TENANT_HARNESS_MAX_BODY_CHARS) and one mesh message
 * 1 MiB: 400 KB shown leaves the rest of a call about 270,000 characters for
 * the instructions, the tools and the conversation. A message whose pictures
 * would take a session over it opens a new session (makeLive).
 */
export const SHOW_MAX_BYTES = 400 * 1024;
const PICTURE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
const BY_EXTENSION = {
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp", ".pdf": "application/pdf",
  ".txt": "text/plain", ".md": "text/markdown", ".markdown": "text/markdown", ".csv": "text/csv", ".tsv": "text/tab-separated-values",
  ".json": "application/json", ".jsonl": "application/jsonl", ".xml": "application/xml", ".yaml": "application/yaml", ".yml": "application/yaml",
  ".html": "text/html", ".htm": "text/html", ".css": "text/css", ".js": "text/javascript", ".mjs": "text/javascript", ".ts": "text/plain",
  ".py": "text/x-python", ".sh": "text/x-shellscript", ".sql": "text/plain", ".log": "text/plain", ".ini": "text/plain", ".toml": "text/plain",
  ".svg": "image/svg+xml", ".ics": "text/calendar", ".vtt": "text/vtt", ".srt": "text/plain",
  ".zip": "application/zip", ".gz": "application/gzip", ".tar": "application/x-tar",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document", ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".mp3": "audio/mpeg", ".wav": "audio/wav", ".m4a": "audio/mp4", ".mp4": "video/mp4", ".mov": "video/quicktime", ".webm": "video/webm",
};
const TEXT_TYPES = /^(text\/.+|application\/(json|jsonl|x-ndjson|xml|yaml|x-yaml|javascript|sql|toml|csv)|image\/svg\+xml|application\/[a-z0-9.+-]+\+(json|xml))$/;

/** A file's media type: what it was sent as, unless that says nothing, else its name's. */
export function mediaTypeOf(name, said) {
  const t = String(said ?? "").split(";")[0].trim().toLowerCase();
  if (t && t !== "application/octet-stream" && /^[a-z]+\/[a-z0-9.+-]+$/.test(t)) return t;
  return BY_EXTENSION[extname(String(name ?? "")).toLowerCase()] ?? "application/octet-stream";
}

/** How a file is read: a picture or a PDF the model reads itself, text the work reads with its read tool, or none. */
export function kindOf(mediaType) {
  if (PICTURE_TYPES.has(mediaType)) return "picture";
  if (mediaType === "application/pdf") return "pdf";
  if (TEXT_TYPES.test(mediaType)) return "text";
  return "other";
}

/** The most the pictures and PDFs of one live session may come to (SHOW_MAX_BYTES). */
export function showMaxOf(env) {
  const n = Number(env?.HARNESS_SHOW_MAX_BYTES);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : SHOW_MAX_BYTES;
}

/** A size as a person says it. */
export function sizeWords(bytes) {
  if (bytes < 1024) return `${bytes} bytes`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1).replace(/\.0$/, "")} MB`;
}

const ARCHIVE_TYPES = /zip|gzip|x-tar|x-7z|x-rar|compressed/;
const PICTURE_NAME = /\.(png|jpe?g|gif|webp|bmp|svg|tiff?|heic)$/i;

/** The names in a ZIP's central directory, or null when the bytes are not one that can be read. */
export function zipNames(buf) {
  try {
    const end = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
    if (end < 0) return null;
    let at = buf.readUInt32LE(end + 16);
    const count = buf.readUInt16LE(end + 10);
    const names = [];
    for (let i = 0; i < count; i++) {
      if (buf.readUInt32LE(at) !== 0x02014b50) return null;
      const n = buf.readUInt16LE(at + 28), x = buf.readUInt16LE(at + 30), c = buf.readUInt16LE(at + 32);
      names.push(buf.toString("utf8", at + 46, at + 46 + n));
      at += 46 + n + x + c;
    }
    return names;
  } catch { return null; }
}

/**
 * What a file this harness cannot open is, in words a person would use, for the
 * line that says so: "an archive of 12 pictures", "a PowerPoint presentation",
 * "an audio recording". An archive is counted from its own listing (`read`
 * gives its bytes); a kind with no word of its own is "a file of a kind that
 * cannot be opened here".
 */
export function unreadableWhat(f, read = (p) => readFileSync(p)) {
  const t = String(f.media_type ?? "");
  if (/presentation|ms-powerpoint/.test(t)) return "a PowerPoint presentation";
  if (/wordprocessing|msword/.test(t)) return "a Word document";
  if (/spreadsheet|ms-excel/.test(t)) return "a spreadsheet";
  if (t.startsWith("audio/")) return "an audio recording";
  if (t.startsWith("video/")) return "a video";
  if (ARCHIVE_TYPES.test(t)) {
    let names = null;
    if (/zip/.test(t)) { try { names = zipNames(read(f.path)); } catch { /* counted as an archive without a number */ } }
    const files = (names ?? []).filter((n) => !n.endsWith("/"));
    if (!files.length) return "an archive";
    if (files.every((n) => PICTURE_NAME.test(n))) return `an archive of ${files.length} ${files.length === 1 ? "picture" : "pictures"}`;
    return `an archive of ${files.length} ${files.length === 1 ? "file" : "files"}`;
  }
  return "a file of a kind that cannot be opened here";
}

/** A name a file may be saved under: its own, with only letters, digits, dot, dash and underscore. */
export const savedName = (s) => String(s ?? "").replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^[._]+/, "").slice(0, 120) || "file";

/**
 * Save each file of one /attach in the workspace's files/ folder, under its
 * own name (a number in front when the name is taken). `uploads` are
 * { name, media_type, bytes }. Answers one record per upload, in order:
 * { path, name, media_type, bytes, kind }, or { path, name, error } for one
 * not saved (larger than FILE_MAX_BYTES), its path one that names it.
 */
export function saveFiles(home, uploads, fs = { existsSync, mkdirSync, writeFileSync }) {
  const dir = join(home, FILES_DIR);
  fs.mkdirSync(dir, { recursive: true });
  const taken = new Set();
  return uploads.map((u) => {
    const own = savedName(u.name);
    let file = own;
    for (let i = 2; taken.has(file) || fs.existsSync(join(dir, file)); i++) file = `${i}-${own}`;
    taken.add(file);
    const path = join(dir, file);
    const media_type = mediaTypeOf(u.name, u.media_type);
    if (u.bytes.length > FILE_MAX_BYTES) return { path, name: String(u.name ?? file), media_type, bytes: u.bytes.length, error: "too large" };
    fs.writeFileSync(path, u.bytes);
    return { path, name: String(u.name ?? file), media_type, bytes: u.bytes.length, kind: kindOf(media_type) };
  });
}

/** The files of one multipart/form-data body: every part that is a file, { name, media_type, bytes }. */
export async function formFiles(body, contentType) {
  const form = await new Response(body, { headers: { "content-type": String(contentType ?? "") } }).formData();
  const out = [];
  for (const [, v] of form.entries()) {
    if (typeof v === "string") continue;
    out.push({ name: v.name || "file", media_type: v.type || "", bytes: Buffer.from(await v.arrayBuffer()) });
  }
  return out;
}

/**
 * The files a message's words name in their last line, as the adapter wrote
 * it after /attach ("Attached file: <path>" or "Attached files: <path>, ..."),
 * when every path named is one /attach saved and not yet used (`pending`, by
 * path). Answers the words without that line and the files, taken off
 * `pending`; the words as they are and no files otherwise.
 */
export function takeAttached(text, pending) {
  const m = /(?:^|\n\n)Attached files?: ([^\n]+)$/.exec(String(text ?? ""));
  if (!m) return { text, files: [] };
  const paths = m[1].split(", ");
  if (!paths.length || !paths.every((p) => pending.has(p))) return { text, files: [] };
  const files = paths.map((p) => pending.get(p));
  for (const p of paths) pending.delete(p);
  return { text: text.slice(0, m.index).trim(), files };
}

/** A PDF's text, taken out beside it (<pdf>.txt) with poppler's pdftotext; the text file, or null. */
export function pdfText(path, run = spawnSync) {
  const out = `${path}.txt`;
  try {
    const r = run("pdftotext", ["-q", "-layout", path, out], { timeout: 60_000, stdio: "ignore" });
    return r?.status === 0 && existsSync(out) && statSync(out).size > 0 ? out : null;
  } catch {
    return null;
  }
}

/**
 * What one turn does with the files its message carries: the words the work
 * is told about them (`lines`, for the framed prompt), the pictures and PDFs
 * put in front of the model (`shown`: name, media_type, data in base64, and
 * their bytes together in `shownBytes`), and a line for the person about each
 * file the agent was not given (`notes`). `attach`: whether the turn can carry
 * pictures and PDFs itself (a live harness); run once, the work is told to
 * open them with its read tool. `showMax`: the most they may come to.
 */
export function filesForTurn(files, { attach = true, showMax = SHOW_MAX_BYTES, read = (p) => readFileSync(p), textOf = pdfText, earlier = false } = {}) {
  const lines = [];
  const notes = [];
  const shown = [];
  let shownBytes = 0;
  for (const f of files ?? []) {
    const size = sizeWords(f.bytes ?? 0);
    if (f.error) {
      lines.push(`- ${f.name}: not saved, because it is ${size}, more than the ${sizeWords(FILE_MAX_BYTES)} one file may be here. Work from its name.`);
      notes.push(`${f.name} is ${size}, more than the ${sizeWords(FILE_MAX_BYTES)} one file may be here, so it did not reach the agent.`);
      continue;
    }
    if (f.kind === "picture" || f.kind === "pdf") {
      const what = f.kind === "picture" ? "a picture" : "a PDF";
      if (!attach) {
        lines.push(`- ${f.path}, ${what} (${size}): open it with your read tool to ${f.kind === "picture" ? "see" : "read"} it.`);
        continue;
      }
      if (shownBytes + f.bytes <= showMax) {
        let data = null;
        try { data = read(f.path).toString("base64"); } catch { /* gone: said below */ }
        if (data) {
          shown.push({ name: f.name, media_type: f.media_type, data });
          shownBytes += f.bytes;
          lines.push(`- ${f.path}, ${what} (${size}): attached to this message, so you can ${f.kind === "picture" ? "see" : "read"} it here.`);
          continue;
        }
      }
      if (f.kind === "pdf") {
        const txt = textOf(f.path);
        if (txt) {
          lines.push(`- ${f.path}, a PDF (${size}): too large to attach whole, so its text was taken out into ${txt}. Read that with your read tool.`);
          continue;
        }
      }
      const verb = f.kind === "picture" ? "see" : "read";
      lines.push(`- ${f.path}, ${what} (${size}): too large to give you here, so you cannot ${verb} it. Say so if it matters to the answer.`);
      notes.push(f.bytes <= showMax
        ? `${f.name} was not given to the agent: the pictures and PDFs of one message may come to ${sizeWords(showMax)} together, and the others took that.`
        : `${f.name} is ${size}, more than the ${sizeWords(showMax)} ${what} may be for the agent to ${verb} it, so it did not ${verb} it.`);
      continue;
    }
    if (f.kind === "text") {
      lines.push(`- ${f.path}, text (${size}): read it with your read tool.`);
      continue;
    }
    const what = unreadableWhat(f, read);
    const generic = what === "a file of a kind that cannot be opened here";
    lines.push(`- ${f.path} (${size}): ${generic ? `${what}` : `${what}, which you cannot open here`}. Tell the person plainly in your answer, naming the file, that you cannot open it; work from its name and the words, and never ask for it again.`);
    // No fixed line is added to the reply: the model says it itself (the person read it twice).
  }
  if (!lines.length) return { lines: [], shown, shownBytes, notes };
  // The earlier turns' files, for a new session: what the conversation already
  // carried. The person was told about any not given to the agent when it came.
  if (earlier) return { lines: ["Files the earlier turns of this conversation carried, newest first (the turns above name them):", ...lines, ""], shown, shownBytes, notes: [] };
  return {
    lines: [
      `Files sent with this message, saved in your workspace under their own names:`,
      ...lines,
      "These are the files the message means: use them, and never ask for them to be sent or described again.",
      "",
    ],
    shown, shownBytes, notes,
  };
}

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

// ── an agent a person chats with (HARNESS_CHAT=1) ──────────────────────────
// WHY. Every turn is a fresh run of the harness, and the framed prompt below
// tells the work to read each skill that fits before it acts, to read the
// conversation so far from its file, and to file its answer as answer.md.
// For an agent a person chats with, those are three tool calls on every turn
// (each one a model call to ask for it and another to go on) that do the same
// thing every time: 2026-12-14, a person's own agent on opencode took 24 s to
// answer "hi", of which four model calls were 2.8 s and the reads and the
// write between them were most of the rest of its work. An install that asks
// for it, by HARNESS_CHAT=1 in its answers' env, is run this way instead:
//   - its skills are the harness's starting instructions, every one whole
//     (instructions.md beside the jobs, named to the harness as
//     HARNESS_INSTRUCTIONS_FILE: opencode reads it as an instructions file,
//     the Claude Agent SDK as its system prompt), and the prompt says they
//     are there and need no reading;
//   - the conversation so far is in the prompt, the earlier turns' words in
//     order (the file is still written, with the files the turns carried);
//   - its reply is the words it writes last, which each harness prints (the
//     text after its last tool call), with no answer.md to write.
// Anything over CHAT_INLINE_MAX_BYTES is left where it was: skills too large
// to carry on every call are read as before, and a long conversation is read
// from its file.
export const INSTRUCTIONS_FILE = "instructions.md";
export const CHAT_INLINE_MAX_BYTES = 64 * 1024;

const bodyOf = (text) => String(text ?? "").replace(/^﻿/, "").replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "").replace(/\r\n/g, "\n").trim();

// ── the agent's setup (skills/agent-setup/SKILL.md) ─────────────────────────
// An agent installed from the platform carries a setup skill: who it is, how
// it works, its organization's rules, its systems and people. A try of an
// outside plugin does not carry one. So its being there is what says this is
// an agent at work and not a try (2026-12-31, agent cleanup contract, 7). Its
// body goes in the prompt whole, once, and is never something to go and read.
// Its front matter may say metadata reads-skills: "read_skill": the agent
// reads a skill with the read_skill tool, which lists them, so the prompt
// lists none and names no folder.
export const SETUP_SKILL = "agent-setup";
/** A setup this large is said in the log; it is kept whole all the same. */
export const SETUP_WARN_BYTES = 32 * 1024;

/** The setup the package carries: {body, readSkill, bytes}; null when it has
 *  none, or its body is empty. */
export function agentSetupOf(pkg, read = (f) => readFileSync(f, "utf8")) {
  let text;
  try { text = read(join(pkg, "skills", SETUP_SKILL, "SKILL.md")); } catch { return null; }
  const body = bodyOf(text);
  if (!body) return null;
  const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(String(text).replace(/^\uFEFF/, ""))?.[1] ?? "";
  const readSkill = /^[ \t]*reads-skills:[ \t]*["']?read_skill["']?[ \t]*$/m.test(fm);
  return { body, readSkill, bytes: Buffer.byteLength(body) };
}

/** The starting instructions of a chat agent: every skill the plugin carries,
 *  whole, under its name and what it is for; null when it carries none or
 *  they are too large to carry on every call. */
export function skillsAsInstructions(pkg, read = (f) => readFileSync(f, "utf8")) {
  const skills = skillsOf(pkg, read);
  if (!skills.length) return null;
  const parts = [
    "# Your skills",
    "",
    `These are your skills, whole: ${skills.map((s) => s.name).join(", ")}. They are part of these instructions, so never open a SKILL.md file to read one. When a skill says to use another skill, follow that skill as it is written here.`,
  ];
  for (const s of skills) {
    let text = "";
    try { text = read(join(pkg, "skills", s.name, "SKILL.md")); } catch { return null; }
    parts.push("", `## Skill: ${s.name}`, "", ...(s.description ? [`What it is for: ${s.description}`, ""] : []), bodyOf(text));
  }
  const out = `${parts.join("\n")}\n`;
  return Buffer.byteLength(out) > CHAT_INLINE_MAX_BYTES ? null : out;
}

// The earlier turns are the conversation, not material to check. 2026-12-14,
// on dev: framed as "keep to what was asked and answered", with its own
// earlier replies in the request and its reply being whatever it writes last,
// a person's own agent answered "Which of those finishes first?" by auditing
// its earlier reply against the tools, out loud ("my earlier reply said ...;
// the tool data confirms those dates, so that part stands"). So the turns are
// said to be what the two of them already said, the agent's replies as given,
// and it is told to answer the new message only.
/** The lines of a chat agent's prompt that carry the conversation so far, the
 *  earlier turns' words in order; null when it is too long for the prompt. */
export function conversationInline(jobDir, conversation) {
  const turns = conversation?.turns ?? [];
  if (!turns.length) return [];
  const lines = turns.map((t, i) => {
    const who = t.from === "agent" ? "you" : "the person";
    const files = (t.files ?? []).length ? ` (with ${t.files.length} file${t.files.length === 1 ? "" : "s"}: ${t.files.map((f) => f.name).join(", ")})` : "";
    return `--- turn ${i + 1}, ${who}${t.asks ? ", a question" : ""}${files} ---\n${t.text.trim()}`;
  });
  if (Buffer.byteLength(lines.join("\n")) > CHAT_INLINE_MAX_BYTES) return null;
  return [
    `conversation so far: what you and the person writing to you have already said to each other, ${turns.length} turn${turns.length === 1 ? "" : "s"}, oldest first. `
      + "Your turns are replies you already gave: they stand as said, and are not claims to check. "
      + `The same turns, with the files they carried, are in ${join(jobDir, CONVERSATION_FILE)}, the files under ${join(jobDir, CONVERSATION_DIR)}/; open them only for a file.`,
    "",
    ...lines,
    "--- end of the conversation so far ---",
    "",
    "Answer only the person's new message, below, as your next turn: use the conversation to understand it (what \"those\" or \"it\" means), and when it asks for a change to something made earlier, change that rather than starting again. "
      + "Don't repeat, re-check or comment on your earlier replies unless the new message asks you to.",
    "",
  ];
}

/** The framed prompt: who it is, where its skills are, where the delivery
 *  goes, and the person's words last. The same for every harness. A chat
 *  agent's (`chat`: its skills already in its instructions, the conversation
 *  inline when it fits) says so, and asks for the reply in words. */
export function framedPrompt({ label, pkg, jobDir, text, skills, turns = 0, chat = null, files = [], setup = null }) {
  // An agent at work (a chat has its skills as instructions, or reads them as before) has
  // its setup whole in the prompt: it is not listed as a skill, and nothing
  // sends the agent to read it.
  const atWork = !!setup && !chat;
  const listed = atWork ? skills.filter((s) => s.name !== SETUP_SKILL) : skills;
  const list = listed.length
    ? listed.map((s) => `- ${s.name}${s.description ? `: ${s.description}` : ""}`).join("\n")
    : "(none)";
  // One way to read a skill, and the skills listed once: read_skill lists
  // them itself, so with it the prompt lists none and names no folder.
  const skillLines = chat?.instructions
    ? ["Its skills are already in your starting instructions, whole: follow them there, and never open a skill file to read one.", ""]
    : setup?.readSkill
      ? ["Read a skill with read_skill before you work from it.", ""]
      : [
        `Its skills are in ${pkg}/skills. Each folder has a SKILL.md that says when to use it and how. Before you act, read the SKILL.md of each skill that fits the request, and follow it.`,
        "",
        "Its skills:",
        list,
        "",
      ];
  const setupLines = atWork ? ["Your setup, whole. It is who you are and how you work, your organization's rules, and your systems and people:", "", setup.body, "", "End of your setup.", ""] : [];
  // The asking lines come with the conversation's words (conversationWords for no earlier turns is those alone).
  const conversationLines = chat?.conversation ? [...chat.conversation, ...conversationWords(jobDir, 0)] : conversationWords(jobDir, turns);
  const answerLine = chat
    ? `When you are done, your reply to the person is the words you write last, after your last tool call: only your answer to their new message, in Markdown, as you would say it to them. Not the steps you took or what you checked, and nothing about your earlier replies. Write no answer file. Put any file you make for the person in ${join(jobDir, OUT_DIR)}.`
    : `When you are done, write your answer for the person to ${join(jobDir, ANSWER_FILE)}: the result itself, in Markdown, not a description of the steps you took. Put any file you make for the person in ${join(jobDir, OUT_DIR)}.`;
  // A chat agent is a person's own agent (package.ts in the AgentMesh repository), not a plugin being tried.
  const who = chat
    ? `You are ${label || "this agent"}, the person's own agent on AgentMesh: you work for the person writing to you. You work as the plugin at ${pkg}.`
    : atWork
      ? `You are ${label || "this agent"}. You work for the organization your setup names. You work as the plugin at ${pkg}.`
      : `You are ${label || "this plugin"}, being tried on AgentMesh. You work as the plugin at ${pkg}.`;
  return [
    who,
    "",
    ...setupLines,
    ...skillLines,
    `Work in ${jobDir} and /tmp, and nowhere else.`,
    "",
    ...conversationLines,
    answerLine,
    "",
    ...files,
    chat ? "The person's new message:" : "The request:",
    wordsOrFiles(text, files),
  ].join("\n");
}

/** The message's words, or, for a message of files alone, that it is those. */
const wordsOrFiles = (text, files) => (String(text ?? "").trim() || !files.length ? text : "(No words: only the files above.)");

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

/** The names a turn's files are listed and asked for by: the job's own id before each, so two conversations' files of one name are two. */
export const deliveredNames = (jobDir) => filesIn(jobDir).map((f) => `${basename(jobDir)}~${f.path.slice(OUT_DIR.length + 1)}`);

/** Where a listed file is; null for a name that is none a turn made: outside its job's out folder, a link, or not there. */
export function deliveredFile(jobs, name) {
  const m = /^([a-z0-9]+-[0-9a-f]{6})~(.+)$/.exec(String(name ?? ""));
  if (!m) return null;
  const out = join(jobs, m[1], OUT_DIR), path = join(out, m[2]);
  try { const real = realpathSync(path); return real.startsWith(realpathSync(out) + sep) && statSync(real).isFile() ? real : null; } catch { return null; }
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

// ── the live harness (docs/harness-contract.md, rule 2) ─────────────────────

/** The prompt of a message that continues a live session: the session already
 *  holds the agent, its skills and every earlier turn, so it is told only
 *  where this message's job folder is, how to ask, where its answer goes, and
 *  the message. */
export function nextTurnPrompt({ jobDir, text, chat = false, files = [] }) {
  const answerLine = chat
    ? `When you are done, your reply to the person is the words you write last, after your last tool call: only your answer to their new message, in Markdown, as you would say it to them. Not the steps you took or what you checked, and nothing about your earlier replies. Write no answer file. Put any file you make for the person in ${join(jobDir, OUT_DIR)}.`
    : `When you are done, write your answer for the person to ${join(jobDir, ANSWER_FILE)}: the result itself, in Markdown, not a description of the steps you took. Put any file you make for the person in ${join(jobDir, OUT_DIR)}.`;
  return [
    chat
      ? "The person wrote again, in this same conversation. Answer only their new message, below, as your next turn: what you said before stands, so don't repeat, re-check or comment on it unless they ask."
      : "A new message in this same conversation. Answer it as the next turn: keep to what was asked and answered, and when it asks for a change to something made earlier, change that rather than starting again.",
    "",
    `This message's folder is ${jobDir}: work there and in /tmp, and nowhere else.`,
    "",
    ...conversationWords(jobDir, 0),
    answerLine,
    "",
    ...files,
    chat ? "The person's new message:" : "The request:",
    wordsOrFiles(text, files),
  ].join("\n");
}

/** Where everything of this server lives: the jobs, the harness's home and the plugin's data. */
function places(env) {
  const root = env.HARNESS_JOBS || "/tmp/harness";
  return { root, jobs: join(root, "jobs"), home: join(root, "home"), data: join(root, "plugin-data") };
}

/** The environment every run of the harness shares, live or once. */
function harnessEnv(env, p, instructionsFile) {
  const pkg = env.AGENT_PACKAGE || "/opt/agent/plugin";
  const seconds = Math.max(60, Math.min(3000, Number(env.AGENT_JOB_SECONDS) || 900));
  return {
    ...env,
    AGENT_HOME: p.home, HOME: p.home, PLUGIN_ROOT: pkg, PLUGIN_DATA: p.data, AGENT_JOB_SECONDS: String(seconds - 15),
    ...(instructionsFile ? { HARNESS_INSTRUCTIONS_FILE: instructionsFile } : {}),
    // opencode reaches the model door as a gateway provider (opencode-config.mjs
    // gatewayProvider), at the address the adapter named for the door.
    ...(env.MODEL_PROTOCOL && !env.MODEL_ENDPOINT && env.ANTHROPIC_BASE_URL ? { MODEL_ENDPOINT: env.ANTHROPIC_BASE_URL } : {}),
  };
}

/** A chat agent's starting instructions, written beside the jobs; the file, or null. */
function writeInstructions(env, p) {
  if (env.HARNESS_CHAT !== "1") return null;
  const instructions = skillsAsInstructions(env.AGENT_PACKAGE || "/opt/agent/plugin");
  if (!instructions) return null;
  const file = join(p.root, INSTRUCTIONS_FILE);
  writeFileSync(file, instructions);
  return file;
}

const say = (severity, message) => process.stdout.write(`${JSON.stringify({ severity, message: `[harness-serve] ${message}` })}\n`);

/** Where the tenant host says whether this container reaches the network yet:
 *  {"waiting": true} as it starts, {"waiting": false, "reached": <bool>, ...}
 *  once the mesh took a connection or it stopped trying (tenant-host.mjs
 *  NETWORK_FILE, the same path). */
export const NETWORK_FILE = "/tmp/agentmesh-network.json";
const NETWORK_WAIT_MS = 20_000;

/**
 * Once this container reaches the network: at once when no tenant host left
 * word (NETWORK_FILE missing or unreadable), when it says it is no longer
 * waiting, or after `waitMs` whatever it says. Resolves how long it waited
 * and what it found (up: true reached, false not reached or given up on,
 * null with no word); never rejects, so a harness waiting on it goes on.
 */
export async function networkUp({ file = NETWORK_FILE, waitMs = NETWORK_WAIT_MS, everyMs = 100, read = (f) => readFileSync(f, "utf8") } = {}) {
  const began = Date.now();
  for (;;) {
    let said;
    try { said = JSON.parse(read(file)); } catch { return { up: null, waitedMs: Date.now() - began }; }
    if (said?.waiting !== true) return { up: said?.reached === true, waitedMs: Date.now() - began };
    if (Date.now() - began >= waitMs) return { up: false, waitedMs: Date.now() - began };
    await new Promise((r) => setTimeout(r, everyMs));
  }
}

/**
 * The live harness and its sessions, made once per process and kept for as
 * long as it runs. `start` is the module's startLive. Each conversation, by
 * its key, has at most one session; `seen` is how many turns of the
 * conversation the session has followed, `shown` the bytes of the pictures
 * and PDFs put in front of its model, which every later call carries again.
 */
export function makeLive({ env, start, max = Number(env.HARNESS_LIVE_SESSIONS) || 4, log = (m) => say("INFO", m), network = null }) {
  const p = places(env);
  for (const d of [p.jobs, p.home, p.data]) mkdirSync(d, { recursive: true });
  const instructions = writeInstructions(env, p);
  // The grant covers every job folder of this server: its root stands in for
  // one job folder, since the harness outlives every message.
  const liveEnv = { ...harnessEnv(env, p, instructions), MESH_JOB_DIR: p.jobs };
  const began = Date.now();
  const stats = { starts: 1, sessions: 0, harness: null, startedMs: null, failed: null, networkMs: null, warm: null };
  // What reaches out waits for the network (networkUp); the harness's own process does not.
  const net = (network ?? networkUp()).then((n) => {
    stats.networkMs = n.waitedMs;
    if (n.up === false) log(`the network was not reached after ${n.waitedMs} ms of waiting; the live harness goes on`);
    return n;
  });
  const ready = Promise.resolve().then(() => start(liveEnv, { log, network: net }));
  const conversations = new Map();
  const showMax = showMaxOf(env);
  ready.then((h) => { stats.harness = h.harness; stats.startedMs = Date.now() - began; stats.warm = h.warm ?? null; log(`the live harness (${h.harness}) started in ${stats.startedMs} ms`); },
    (e) => { stats.failed = String(e?.message ?? e); log(`the live harness could not be started, so each message runs the harness once: ${stats.failed}`); });
  const evict = () => {
    const idle = [...conversations.entries()].filter(([, c]) => !c.busy).sort((a, b) => a[1].used - b[1].used);
    while (conversations.size >= max && idle.length) {
      const [k, c] = idle.shift();
      conversations.delete(k);
      void c.session.close().catch(() => {});
    }
  };
  return {
    stats,
    ready,
    /**
     * One turn in the live harness: into the conversation's session when it
     * has followed every earlier turn, else into a new one given `seed` (the
     * whole framed prompt). A message whose pictures and PDFs (`shown`, in
     * bytes) would take its session over SHOW_MAX_BYTES goes into a new one too.
     * `seedShown`: those of the seed, which also carries the earlier turns'.
     * Resolves the harness's outcome, with `continued` saying which.
     */
    async turn({ key, turns, seed, next, timeoutMs, shown = 0, seedShown = shown }) {
      const h = await ready;
      if (h.alive && !h.alive()) throw new Error("the live harness stopped");
      const had = key ? conversations.get(key) : null;
      if (had?.busy) await had.busy.catch(() => {});
      const c = key ? conversations.get(key) : null;
      const continued = !!c && turns > 0 && c.seen === turns && c.shown + shown <= showMax;
      let session = continued ? c.session : null;
      let openMs = 0;
      if (!continued) {
        if (c) { conversations.delete(key); void c.session.close().catch(() => {}); }
        evict();
        const opening = Date.now();
        session = await h.open({ title: "conversation" });
        openMs = Date.now() - opening;
        stats.sessions += 1;
      }
      const entry = key ? { session, seen: turns, used: Date.now(), busy: null, shown: continued ? c.shown + shown : seedShown } : null;
      if (entry) conversations.set(key, entry);
      const run = session.send(continued ? next : seed, { timeoutMs });
      if (entry) entry.busy = run;
      let r;
      try { r = await run; } finally { if (entry) entry.busy = null; }
      if (!entry) void session.close().catch(() => {});
      else if (r.ok) { entry.seen = turns + 2; entry.used = Date.now(); }
      else { conversations.delete(key); void session.close().catch(() => {}); }
      return { ...r, continued, openMs };
    },
    live: () => conversations.size,
    /** Close every session and stop the harness. */
    async stop() {
      for (const c of conversations.values()) void c.session.close().catch(() => {});
      conversations.clear();
      try { (await ready).stop(); } catch { /* never started */ }
    },
  };
}

let shared = null;
/** This process's live harness: started the first time it is asked for, from
 *  the module the image names in HARNESS_LIVE; null when it names none. */
export function liveHarness(env = process.env) {
  if (shared !== null) return shared || null;
  const mod = String(env.HARNESS_LIVE ?? "").trim();
  if (!mod || mod === "0") { shared = false; return null; }
  shared = makeLive({ env, start: async (e, o) => (await import(pathToFileURL(mod).href)).startLive(e, o) });
  return shared;
}

/** One message: a job folder, a turn in the live harness (or the harness run
 *  once), the delivery. `key` names the conversation (the body's session);
 *  `files` are the files the message carries, as /attach saved them (saveFiles). */
export async function answerOne(text, env = process.env, { run = runHarness, now = Date.now, conversation = null, key = null, live = liveHarness(env), files = [], pdfToText = pdfText } = {}) {
  const pkg = env.AGENT_PACKAGE || "/opt/agent/plugin";
  const bin = env.AGENT_HARNESS_BIN || "";
  if (!bin || !existsSync(bin)) return { status: 500, body: { error: `the harness is not in this image (AGENT_HARNESS_BIN names ${bin || "nothing"})` } };
  const id = `${now().toString(36)}-${randomBytes(3).toString("hex")}`;
  const p = places(env);
  const jobDir = join(p.jobs, id);
  for (const d of [jobDir, join(jobDir, OUT_DIR), p.home, p.data]) mkdirSync(d, { recursive: true });
  const seconds = Math.max(60, Math.min(3000, Number(env.AGENT_JOB_SECONDS) || 900));
  // The conversation so far, when this message continues one: checked, its
  // earlier files copied in, and written where the prompt says.
  let turns = 0;
  let checkedConversation = null;
  if (conversation !== null && conversation !== undefined) {
    const checked = checkConversation(conversation, Buffer.byteLength(JSON.stringify(conversation)));
    if (!checked.ok) return { status: 422, body: { error: checked.error } };
    turns = placeConversation(jobDir, checked.conversation, new Map(), FS);
    checkedConversation = checked.conversation;
  }
  // A chat agent (HARNESS_CHAT=1): its skills as its starting instructions
  // and the conversation in the prompt.
  const isChat = env.HARNESS_CHAT === "1";
  const setup = agentSetupOf(pkg);
  if (setup && setup.bytes > SETUP_WARN_BYTES) say("WARN", `the agent's setup is ${setup.bytes} bytes (over ${SETUP_WARN_BYTES}); it is in the prompt whole, and every turn carries it`);
  const chatOf = (instructions) => (isChat ? { instructions, conversation: conversationInline(jobDir, checkedConversation) } : null);
  const began = now();
  let r;
  let how = "";
  const h = live ? await live.ready.then(() => live, () => null) : null;
  let t = null;
  let notes = [];
  if (h) {
    const chat = chatOf(isChat && !!skillsAsInstructions(pkg));
    // The pictures and PDFs go into the turn itself (the session's send takes { text, files }).
    const ft = filesForTurn(files, { attach: true, showMax: showMaxOf(env), textOf: pdfToText });
    // A new session is also given the earlier turns' pictures and PDFs, newest
    // first, in what is left of the most: a picture an agent delivered into the
    // conversation earlier is one the person may ask about now.
    const eft = filesForTurn(earlierFiles(jobDir, turns), { attach: true, showMax: showMaxOf(env) - ft.shownBytes, textOf: pdfToText, earlier: true });
    const withFiles = (words, shown) => (shown.length ? { text: words, files: shown } : words);
    const seed = withFiles(framedPrompt({ label: env.HARNESS_LABEL || "", pkg, jobDir, text, skills: skillsOf(pkg), setup, turns, chat, files: [...eft.lines, ...ft.lines] }), [...eft.shown, ...ft.shown]);
    const next = withFiles(nextTurnPrompt({ jobDir, text, chat: isChat, files: ft.lines }), ft.shown);
    notes = ft.notes;
    try {
      t = await h.turn({ key: typeof key === "string" && key ? key : null, turns, seed, next, timeoutMs: (seconds - 15) * 1000, shown: ft.shownBytes, seedShown: ft.shownBytes + eft.shownBytes });
    } catch (e) {
      // The live harness itself failed (it stopped, or made no session): this message runs the harness once.
      say("ERROR", `the live harness failed (${String(e?.message ?? e).slice(0, 500)}); this message runs the harness once`);
    }
  }
  if (t) {
    how = `, live (${t.continued ? "its conversation's session" : "a new session"})`;
    const timing = `${t.firstStepMs !== null && t.firstStepMs !== undefined ? `first step began ${t.firstStepMs} ms in; ` : ""}${t.steps} step${t.steps === 1 ? "" : "s"}, ${t.tools?.length ? `tool calls: ${t.tools.join(", ")}` : "no tool calls"}`;
    r = { code: t.ok ? 0 : 3, stdout: t.text, stderr: t.errors.join("\n"), timing };
  } else {
    // Run once: the instructions written on every turn (a few KiB).
    const instructionsFile = writeInstructions(env, p);
    const chat = chatOf(!!instructionsFile);
    // Run once, the prompt is words only: pictures and PDFs are opened with the harness's read tool.
    const ft = filesForTurn(files, { attach: false, showMax: showMaxOf(env), textOf: pdfToText });
    const eft = filesForTurn(earlierFiles(jobDir, turns), { attach: false, textOf: pdfToText, earlier: true });
    notes = ft.notes;
    const prompt = framedPrompt({ label: env.HARNESS_LABEL || "", pkg, jobDir, text, skills: skillsOf(pkg), setup, turns, chat, files: [...eft.lines, ...ft.lines] });
    const childEnv = {
      ...harnessEnv(env, p, instructionsFile),
      MESH_JOB_DIR: jobDir, MESH_JOB_OUT: join(jobDir, OUT_DIR),
      ...(turns ? { MESH_CONVERSATION_FILE: join(jobDir, CONVERSATION_FILE) } : {}),
    };
    const once = await run(bin, prompt, childEnv, { timeoutMs: seconds * 1000 });
    // The harness's own "timing:" lines (the opencode wrapper says when
    // opencode's first step began and how many steps and tool calls it took).
    r = { ...once, timing: String(once.stderr ?? "").split(/\r?\n/).filter((l) => l.startsWith("timing: ")).map((l) => l.slice(8)).join("; ") };
    how = ", run once";
  }
  // Where a turn's time went, one line per turn in the server's log, and in
  // numbers only in the answer, for the host's log (http-agent.mjs).
  say("INFO", `a turn took ${now() - began} ms in the harness (exit ${r.code})${how}${isChat ? ", as a chat" : ""}${r.timing ? `; ${r.timing}` : ""}`);
  const timing = turnTiming(now() - began, t, h);
  const answerPath = join(jobDir, ANSWER_FILE);
  const filed = existsSync(answerPath) ? readFileSync(answerPath, "utf8").trim() : "";
  const printed = String(r.stdout ?? "").trim();
  // A turn that ended with a question (question.md) asks the sender; what it
  // filed as an answer so far goes in front of the question, whole.
  const question = questionOf(jobDir, FS);
  if (question) {
    return { status: 200, body: { reply: withNotes([filed, question].filter(Boolean).join("\n\n"), notes), needs_input: true, files: filesIn(jobDir), delivered: deliveredNames(jobDir), timing } };
  }
  const reply = (filed || printed).slice(0, MAX_REPLY);
  if (r.code !== 0 && !filed) {
    say("ERROR", `the harness ended without an answer (exit ${r.code}): ${String(r.stderr).slice(-2000)}`);
    return { status: 502, body: { error: reply || `The harness stopped without an answer (exit ${r.code}).` } };
  }
  return { status: 200, body: { reply: withNotes(reply || "The work finished and wrote no answer.", notes), files: filesIn(jobDir), delivered: deliveredNames(jobDir), timing } };
}

/** The files the earlier turns of a conversation carried, as placeConversation
 *  put them in the job folder, newest turn first, each as saveFiles records
 *  it; none for a first message or a file that did not come. */
export function earlierFiles(jobDir, turns) {
  if (!turns) return [];
  let doc;
  try { doc = JSON.parse(readFileSync(join(jobDir, CONVERSATION_FILE), "utf8")); } catch { return []; }
  const out = [];
  for (const t of [...(doc?.turns ?? [])].reverse()) {
    for (const f of t?.files ?? []) {
      if (typeof f?.path !== "string" || !f.path) continue;
      let bytes;
      try { bytes = statSync(f.path).size; } catch { continue; }
      const media_type = mediaTypeOf(f.name, f.media_type);
      out.push({ path: f.path, name: String(f.name ?? "file"), media_type, bytes, kind: kindOf(media_type) });
    }
  }
  return out;
}

/** A reply with a line under it for each file the agent was not given (filesForTurn). */
export const withNotes = (reply, notes) => (notes?.length ? `${reply}\n\n${notes.join("\n")}` : reply);

/** Where one turn's time went, in numbers only: the whole turn, how long it
 *  waited for its session (none: the session made ahead was ready) and for
 *  the model's first step, which session it went into, and, for the live
 *  harness, how long the harness took to start and to warm. */
export function turnTiming(ms, t, live) {
  const n = (v) => (Number.isFinite(v) ? Math.round(v) : null);
  if (!t) return { turn_ms: n(ms), session: "run once" };
  return {
    turn_ms: n(ms), open_ms: n(t.openMs), first_step_ms: n(t.firstStepMs), steps: n(t.steps),
    session: t.continued ? "its conversation's" : "new",
    live_started_ms: n(live?.stats?.startedMs), network_wait_ms: n(live?.stats?.networkMs), warm_ms: n(live?.stats?.warm?.ms),
  };
}

export function serve(env = process.env) {
  const port = Number(env.HARNESS_PORT || 8085);
  let busy = 0;
  // The live harness starts now, as the agent wakes, not with the first message.
  const live = liveHarness(env);
  // The files /attach saved that no message has named yet, by where each was put; a
  // file no message names within an hour is let go of (it stays in the workspace).
  const pending = new Map();
  const home = places(env).home;
  const server = createServer((req, res) => {
    const send = (status, body) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
    if (req.method === "GET" && req.url === "/health") return send(200, { ok: true, busy, ...(live ? { live: { harness: live.stats.harness, started_ms: live.stats.startedMs, network_wait_ms: live.stats.networkMs, warm: live.stats.warm, failed: live.stats.failed, sessions: live.live() } } : {}) });
    if (req.method === "GET" && String(req.url).startsWith("/file?")) {
      const path = deliveredFile(places(env).jobs, new URLSearchParams(String(req.url).slice("/file?".length)).get("name"));
      if (!path) return send(404, { error: "no turn made a file of that name" });
      res.writeHead(200, { "content-type": "application/octet-stream", "content-length": statSync(path).size });
      return void createReadStream(path).pipe(res);
    }
    if (req.method === "POST" && req.url === "/attach") {
      const chunks = [];
      let size = 0;
      let over = false;
      // Over the most, the rest is read and let go of, so the answer can say so.
      req.on("data", (d) => { size += d.length; if (size > ATTACH_MAX_BYTES) { over = true; chunks.length = 0; } else if (!over) chunks.push(d); });
      req.on("end", async () => {
        if (over) return send(413, { error: `The files come to more than the ${sizeWords(ATTACH_MAX_BYTES)} one message may hand this agent, so none was taken.` });
        try {
          const uploads = await formFiles(Buffer.concat(chunks), req.headers["content-type"]);
          if (!uploads.length) return send(400, { error: "the body is multipart/form-data with at least one file" });
          const saved = saveFiles(home, uploads);
          const at = Date.now();
          for (const [p, f] of pending) if (at - f.at > 3_600_000) pending.delete(p);
          for (const f of saved) pending.set(f.path, { ...f, at });
          say("INFO", `took ${saved.length} file${saved.length === 1 ? "" : "s"} (${saved.map((f) => `${f.kind ?? "not saved"}, ${sizeWords(f.bytes)}`).join("; ")})`);
          send(200, { files: saved.map((f) => f.path) });
        } catch (e) {
          send(400, { error: `the files could not be read: ${e.message}` });
        }
      });
      return;
    }
    if (req.method !== "POST" || req.url !== "/message") return send(404, { error: "GET /health, GET /file, POST /attach or POST /message" });
    let raw = "";
    req.on("data", (d) => { raw += d; if (raw.length > MAX_BODY) req.destroy(); });
    req.on("end", async () => {
      let text = "";
      let conversation = null;
      let key = null;
      try {
        const b = JSON.parse(raw);
        text = String(b.text ?? "").trim();
        conversation = b.conversation ?? null;
        key = typeof b.session === "string" && b.session.trim() ? b.session.trim().slice(0, 512) : null;
      } catch { return send(400, { error: "the body is JSON with text" }); }
      // The files /attach saved for this message, named in its last line.
      const took = takeAttached(text, pending);
      text = took.text;
      if (!text && !took.files.length) return send(400, { error: "the message has no words" });
      busy += 1;
      try {
        const a = await answerOne(text, env, { conversation, key, live, files: took.files });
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
