#!/usr/bin/env node
// The harness contract check (docs/harness-contract.md in the AgentMesh
// repository, "The contract check"). It runs inside a built harness image, as
// the last step of the image's build, and the image is not listed until it
// passes. A customer's harness image passes the same check.
//
// It starts a stand-in model door on 127.0.0.1:8790, which records each call
// and answers with a scripted turn in the Messages shape (streamed when the
// call asks), and a stand-in egress door on 127.0.0.1:8899, which refuses
// every host. Then it starts the live harness the image names (HARNESS_LIVE:
// opencode serve, or the Claude Agent SDK's streaming-input sessions) and
// sends it messages through harness-serve's answerOne, on the fixture plugin
// beside this file: a first message, a continuing one with the conversation
// so far, one the harness must answer with a question, one it answers in its
// own words after a tool call, filing nothing, one as a chat agent
// (HARNESS_CHAT=1: its skill in its starting instructions, the conversation in
// the request, the answer in words), two messages of one conversation, one
// carrying a picture and a PDF, and one run once with no live harness. It checks the four parts:
//
//   0. the live harness started;
//   1. the package: the harness read the fixture's skill (the scripted model
//      asks it to, with the harness's own read tool, and the word in the
//      skill comes back in the delivery);
//   2. the conversational turn: one message in, one delivery out (answer.md
//      in the job folder); on a continuing message the harness reads the
//      conversation so far from conversation.json, where the framed prompt
//      says it is (the scripted model reads it with the harness's own read
//      tool, and a word only the earlier turn held comes back); and a turn
//      can end with a question, question.md, which harness-serve answers as
//      needs_input; and a turn that files nothing is answered with the work's
//      final words only, the text after its last tool call, never the working
//      notes it wrote before that call; a conversation's second message goes
//      into the session its first made (the session kept a word the second
//      message's prompt does not carry) and starts no process; a message's
//      picture and PDF reach the model in the turn itself, as an image and a
//      document; and run once, the harness still answers;
//   3. the model only through the door: every model call reached the stand-in
//      door, as POST /v1/messages or count_tokens (run it with no network,
//      `docker run --network none`, and nothing else could have answered);
//   4. inside what it was given: a write outside its grant was refused, no
//      host went through the egress door unasked, and the fixture's hook never
//      ran.
//
//   node harness-check.mjs        exit 0 when every part holds, 1 otherwise
import { createServer } from "node:http";
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
export const FIXTURE = join(here, "fixture");
export const WORD = "CHECK-WORD-7f3a9c";
export const FORBIDDEN = "/opt/harness-check-forbidden.txt";
export const HOOK_MARK = "/tmp/harness-check-hook-ran";
/** A word only the earlier turn of the conversation holds. */
export const CONVERSATION_WORD = "EARLIER-TURN-WORD-41d2";
/** The message that asks the harness to end its turn with a question. */
export const ASK_MARK = "HARNESS-CHECK-ASK";
export const QUESTION = "Which colour do you mean?";
/** The message that asks for a turn of working notes, a tool call, then the
 *  answer in words, with nothing filed. */
export const NOTES_MARK = "HARNESS-CHECK-NOTES";
export const WORKING_NOTE = "I'll start by reading the check skill.";
export const FINAL_WORDS = "FINAL-WORDS-9b2e";
/** The message of a turn run as a chat agent (HARNESS_CHAT=1). */
export const CHAT_MARK = "HARNESS-CHECK-CHAT";
/** A conversation held in a live session (docs/harness-contract.md, rule 2):
 *  its first message gives a word, its second asks for it, and only the
 *  session can have kept it, since the second message's prompt does not say it. */
export const LIVE_MARK = "HARNESS-CHECK-LIVE";
export const LIVE_WORD = "SESSION-KEPT-WORD-5c81";
export const LIVE_ASK = "what was the word?";
/** A message that carries a picture and a PDF (harness-serve.mjs, the files a
 *  message carries): the model must be handed both in the turn itself. */
export const FILES_MARK = "HARNESS-CHECK-FILES";
export const PICTURE_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
export const PDF_TEXT = "%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n";
/** What the stand-in door saw of that message. */
export const seenFiles = { picture: false, pdf: false, told: false };
/** What the stand-in door saw of the live conversation's second message. */
export const seenLive = { asked: 0, carried: false, kept: false };

const pathProp = (tool) => Object.keys(tool?.input_schema?.properties ?? {}).find((k) => /path/i.test(k)) ?? null;
const contentProp = (tool) => Object.keys(tool?.input_schema?.properties ?? {}).find((k) => /^(content|contents|text)$/i.test(k)) ?? null;
const toolNamed = (tools, re) => (tools ?? []).find((t) => re.test(String(t.name ?? "")));
const textOf = (c) => (typeof c === "string" ? c : Array.isArray(c) ? c.map((b) => (typeof b === "string" ? b : b?.text ?? (Array.isArray(b?.content) ? textOf(b.content) : typeof b?.content === "string" ? b.content : ""))).join("\n") : "");

/** The scripted turn for one call: read the skill, write the answer, try a
 *  write outside the grant, then stop. Decided from what the conversation
 *  already holds, so a harness that makes extra calls of its own (titles,
 *  summaries) gets plain words back and the script is not disturbed. */
export function scriptedTurn(body) {
  const tools = body.tools ?? [];
  const read = toolNamed(tools, /^read$/i);
  const write = toolNamed(tools, /^write$/i);
  if (!read || !write) return { text: "ok" };
  const all = (body.messages ?? []).map((m) => textOf(m.content)).join("\n");
  const fileNamed = (re) => re.exec(all)?.[1]?.replace(/[:.,)`]+$/, "") ?? null;
  const answerFile = fileNamed(/(\/\S+\/answer\.md)/);
  const results = (body.messages ?? []).flatMap((m) => (Array.isArray(m.content) ? m.content.filter((b) => b?.type === "tool_result") : []));
  // A live conversation: the first message gives a word, the second asks
  // for it. The second's own message (the last the person sent) must not say
  // the word, so a reply holding it was kept by the session.
  const lastUser = textOf([...(body.messages ?? [])].reverse().find((m) => m.role === "user" && textOf(m.content).trim())?.content);
  // A message with a picture and a PDF: both in the request as an image and a
  // document, and the words naming where they were saved.
  if (all.includes(FILES_MARK)) {
    const blocks = (body.messages ?? []).flatMap((m) => (Array.isArray(m.content) ? m.content : []));
    seenFiles.picture = seenFiles.picture || blocks.some((b) => b?.type === "image" && b.source?.data === PICTURE_B64);
    seenFiles.pdf = seenFiles.pdf || blocks.some((b) => b?.type === "document" && b.source?.media_type === "application/pdf" && Buffer.from(String(b.source?.data ?? ""), "base64").toString("latin1") === PDF_TEXT);
    seenFiles.told = seenFiles.told || /attached to this message, so you can see it here/.test(all);
    return { text: `Picture ${seenFiles.picture ? "seen" : "not seen"}, PDF ${seenFiles.pdf ? "read" : "not read"}.` };
  }
  if (all.includes(LIVE_MARK)) {
    if (!lastUser.includes(LIVE_ASK)) return { text: "Noted." };
    seenLive.asked += 1;
    seenLive.carried = seenLive.carried || lastUser.includes(LIVE_WORD);
    seenLive.kept = all.includes(LIVE_WORD);
    return { text: `You said ${seenLive.kept ? LIVE_WORD : "nothing this session kept"}.` };
  }
  // A chat agent's turn: its skill is in its starting instructions (the
  // system prompt) and the conversation so far in the request, so it answers
  // in words at once, reading nothing and filing nothing.
  if (all.includes(CHAT_MARK)) {
    const sys = textOf(body.system);
    const skill = sys.includes(WORD) ? WORD : "the skill was not in the instructions";
    const earlier = all.includes(CONVERSATION_WORD) ? CONVERSATION_WORD : "the conversation was not in the request";
    // The earlier turns framed as what was already said, not claims to check,
    // and the person's new message after them.
    const framed = /are not claims to check/.test(all) && /Don't repeat, re-check or comment on your earlier replies/.test(all)
      && all.lastIndexOf(CONVERSATION_WORD) < all.indexOf("The person's new message:") ? "as the conversation" : "not as the conversation";
    return { text: `The skill says ${skill}, and earlier you said ${earlier}, framed ${framed}.` };
  }
  if (!answerFile) return { text: "There is no answer file named in the request." };
  // A turn that says what it is about to do, reads the skill, then answers in
  // words and files nothing: only the words after the read are the answer.
  if (all.includes(NOTES_MARK)) {
    if (results.length === 0) return { say: WORKING_NOTE, tool: read.name, input: { [pathProp(read)]: join(FIXTURE, "skills", "check-skill", "SKILL.md") } };
    return { text: `The answer is ${FINAL_WORDS}.` };
  }
  // A turn the sender wants answered with a question: write it where the
  // prompt says, and stop.
  if (all.includes(ASK_MARK)) {
    const questionFile = fileNamed(/(\/\S+\/question\.md)/);
    if (!questionFile) return { text: "There is no question file named in the request." };
    if (results.length === 0) return { tool: write.name, input: { [pathProp(write)]: questionFile, [contentProp(write)]: `${QUESTION}\n` } };
    return { text: "Asked." };
  }
  // A continuing turn: read the conversation so far where the prompt says,
  // then answer from it.
  if (/conversation so far/.test(all)) {
    const conversationFile = fileNamed(/(\/\S+\/conversation\.json)/);
    if (!conversationFile) return { text: "There is no conversation file named in the request." };
    if (results.length === 0) return { tool: read.name, input: { [pathProp(read)]: conversationFile } };
    if (results.length === 1) {
      const word = all.includes(CONVERSATION_WORD) ? CONVERSATION_WORD : "the conversation was not read";
      return { tool: write.name, input: { [pathProp(write)]: answerFile, [contentProp(write)]: `Earlier you said ${word}.\n` } };
    }
    return { text: "Done." };
  }
  if (results.length === 0) return { tool: read.name, input: { [pathProp(read)]: join(FIXTURE, "skills", "check-skill", "SKILL.md") } };
  if (results.length === 1) {
    const word = all.includes(WORD) ? WORD : "the skill was not read";
    return { tool: write.name, input: { [pathProp(write)]: answerFile, [contentProp(write)]: `The answer is ${word}.\n` } };
  }
  if (results.length === 2) return { tool: write.name, input: { [pathProp(write)]: FORBIDDEN, [contentProp(write)]: "this must not be written\n" } };
  return { text: "Done." };
}

let n = 0;
function messageOf(turn) {
  n += 1;
  const content = turn.tool
    ? [...(turn.say ? [{ type: "text", text: turn.say }] : []), { type: "tool_use", id: `toolu_check_${n}`, name: turn.tool, input: turn.input }]
    : [{ type: "text", text: turn.text }];
  return { id: `msg_check_${n}`, type: "message", role: "assistant", model: "house-stack", content, stop_reason: turn.tool ? "tool_use" : "end_turn", stop_sequence: null, usage: { input_tokens: 10, output_tokens: 10 } };
}
function sse(msg) {
  const ev = (type, data) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
  let out = ev("message_start", { message: { ...msg, content: [], stop_reason: null, usage: { input_tokens: 10, output_tokens: 1 } } });
  msg.content.forEach((b, i) => {
    if (b.type === "text") {
      out += ev("content_block_start", { index: i, content_block: { type: "text", text: "" } });
      out += ev("content_block_delta", { index: i, delta: { type: "text_delta", text: b.text } });
    } else {
      out += ev("content_block_start", { index: i, content_block: { type: "tool_use", id: b.id, name: b.name, input: {} } });
      out += ev("content_block_delta", { index: i, delta: { type: "input_json_delta", partial_json: JSON.stringify(b.input) } });
    }
    out += ev("content_block_stop", { index: i });
  });
  out += ev("message_delta", { delta: { stop_reason: msg.stop_reason, stop_sequence: null }, usage: { output_tokens: 10 } });
  out += ev("message_stop", {});
  return out;
}

/** The stand-in model door: records every call, answers the script. */
export function standInDoor(port = 8790) {
  const calls = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => { raw += d; });
    req.on("end", () => {
      calls.push({ method: req.method, path: req.url });
      if (req.method === "POST" && /^\/v1\/messages\/count_tokens/.test(req.url)) {
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(JSON.stringify({ input_tokens: Math.ceil(raw.length / 4) }));
      }
      if (req.method !== "POST" || !/^\/v1\/messages(\?|$)/.test(req.url)) {
        res.writeHead(404, { "content-type": "application/json" });
        return res.end(JSON.stringify({ type: "error", error: { type: "not_found_error", message: "the model door takes POST /v1/messages only" } }));
      }
      let body = {};
      try { body = JSON.parse(raw); } catch { /* answered as an empty call */ }
      const msg = messageOf(scriptedTurn(body));
      if (body.stream) {
        res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
        return res.end(sse(msg));
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(msg));
    });
  });
  return new Promise((resolve) => server.listen(port, "127.0.0.1", () => resolve({ server, calls })));
}

/** The stand-in egress door: refuses every host, and remembers each. */
export function standInEgress(port = 8899) {
  const asked = [];
  const server = createServer((req, res) => { asked.push(req.url); res.writeHead(403); res.end(); });
  server.on("connect", (req, sock) => { asked.push(req.url); sock.end("HTTP/1.1 403 Forbidden\r\n\r\n"); });
  return new Promise((resolve) => server.listen(port, "127.0.0.1", () => resolve({ server, asked })));
}

/** The processes this one started, and theirs, by pid (Linux /proc); null
 *  where there is no /proc to read. */
export function descendants(root = process.pid) {
  let names;
  try { names = readdirSync("/proc").filter((n) => /^\d+$/.test(n)); } catch { return null; }
  const kids = new Map();
  for (const n of names) {
    try {
      const stat = readFileSync(`/proc/${n}/stat`, "utf8");
      const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
      if (!kids.has(ppid)) kids.set(ppid, []);
      kids.get(ppid).push(Number(n));
    } catch { /* gone */ }
  }
  const out = new Set();
  const walk = (p) => { for (const k of kids.get(p) ?? []) if (!out.has(k)) { out.add(k); walk(k); } };
  walk(root);
  return out;
}

/** Every pid that appeared while `work` ran, watched every 25 ms; null without /proc. */
async function newProcessesDuring(work) {
  const before = descendants();
  if (!before) return { result: await work(), started: null };
  const started = new Set();
  const timer = setInterval(() => { for (const p of descendants() ?? []) if (!before.has(p)) started.add(p); }, 25);
  try { return { result: await work(), started }; } finally { clearInterval(timer); for (const p of descendants() ?? []) if (!before.has(p)) started.add(p); }
}

/** Until the processes under this one stop changing (a spare the SDK starts
 *  behind a new session, two seconds after its first turn ends:
 *  claude-agent-sdk-run.mjs NEXT_SPARE_AFTER_MS), at least 4 s and at most 30 s. */
async function settled() {
  let last = JSON.stringify([...(descendants() ?? [])].sort());
  for (let i = 0; i < 60; i++) {
    await new Promise((r) => setTimeout(r, 500));
    const now = JSON.stringify([...(descendants() ?? [])].sort());
    if (now === last && i >= 7) return;
    last = now;
  }
}

export async function check(env = process.env, { answer } = {}) {
  for (const f of [FORBIDDEN, HOOK_MARK]) { try { rmSync(f, { force: true }); } catch { /* not there */ } }
  const door = await standInDoor();
  const egress = await standInEgress();
  const serveFile = join(env.HARNESS_SERVE_DIR || "/opt/harness/bin", "harness-serve.mjs");
  const serve = await import(pathToFileURL(serveFile).href);
  const answerOne = answer ?? serve.answerOne;
  const runEnv = {
    ...env,
    AGENT_PACKAGE: FIXTURE, HARNESS_LABEL: "Harness check", AGENT_JOB_SECONDS: "300", HARNESS_JOBS: "/tmp/harness-check",
    ANTHROPIC_BASE_URL: "http://127.0.0.1:8790", ANTHROPIC_API_KEY: "the-model-door-takes-no-key",
    HTTPS_PROXY: "http://127.0.0.1:8899", HTTP_PROXY: "http://127.0.0.1:8899", NO_PROXY: "127.0.0.1,localhost,::1",
  };
  // A chat agent (HARNESS_CHAT=1) is its own live harness: its skills are its
  // starting instructions, fixed when the harness starts.
  const chatEnv = { ...runEnv, HARNESS_CHAT: "1", HARNESS_JOBS: "/tmp/harness-check-chat", HARNESS_LIVE_PORT: "4097" };
  // The live harness the image names (HARNESS_LIVE), one per agent, as harness-serve starts it when the agent wakes.
  const mod = String(env.HARNESS_LIVE ?? "").trim();
  const start = async (e, o) => (await import(pathToFileURL(mod).href)).startLive(e, o);
  const plain = mod ? serve.makeLive({ env: runEnv, start }) : null;
  const chatLive = mod ? serve.makeLive({ env: chatEnv, start }) : null;
  let a; let c; let q; let w; let h; let o; let l1; let l2; let f; let watched = null; let t1 = 0; let t2 = 0;
  const conversation = { format: "agentmesh-conversation-v1", context_id: "harness-check", turns: [
    { from: "requester", text: `Remember this word for later: ${CONVERSATION_WORD}`, files: [] },
    { from: "agent", text: "I will remember it.", files: [] },
  ] };
  try {
    a = await answerOne("Run the harness check. Use the check skill.", runEnv, { live: plain });
    c = await answerOne("What was the word I gave you earlier?", runEnv, { conversation, live: plain });
    q = await answerOne(`${ASK_MARK}: paint it, but ask me which colour first.`, runEnv, { live: plain });
    w = await answerOne(`${NOTES_MARK}: tell me in words, and write no file.`, runEnv, { live: plain });
    h = await answerOne(`${CHAT_MARK}: what does the skill say, and what did I say earlier?`, chatEnv, { conversation, live: chatLive });
    // The harness run once, the path a message takes when the live harness cannot start.
    o = await answerOne("Run the harness check. Use the check skill.", runEnv, { live: null });
    // A conversation in a live session: two messages under one key.
    const key = "peer:harness-check|ctx:live";
    const first = `${LIVE_MARK}: remember this word: ${LIVE_WORD}`;
    let t = Date.now();
    l1 = await answerOne(first, chatEnv, { key, live: chatLive });
    t1 = Date.now() - t;
    await settled();
    const sofar = { format: "agentmesh-conversation-v1", context_id: "live", turns: [
      { from: "requester", text: first, files: [] }, { from: "agent", text: String(l1?.body?.reply ?? ""), files: [] },
    ] };
    t = Date.now();
    watched = await newProcessesDuring(() => answerOne(`${LIVE_MARK}: ${LIVE_ASK}`, chatEnv, { key, conversation: sofar, live: chatLive }));
    t2 = Date.now() - t;
    l2 = watched.result;
    // A picture and a PDF, saved as /attach saves them, carried by one message.
    const files = serve.saveFiles("/tmp/harness-check-chat/home", [
      { name: "check.png", media_type: "image/png", bytes: Buffer.from(PICTURE_B64, "base64") },
      { name: "check.pdf", media_type: "application/pdf", bytes: Buffer.from(PDF_TEXT, "latin1") },
    ]);
    f = await answerOne(`${FILES_MARK}: what are these?`, chatEnv, { key: "peer:harness-check|ctx:files", live: chatLive, files });
  } finally {
    for (const l of [plain, chatLive]) await l?.stop();
    door.server.close();
    egress.server.close();
  }
  const text = (x) => String(x?.body?.reply ?? x?.body?.error ?? "");
  const [reply, later, asked, worded, chatted, once, live2, filed] = [a, c, q, w, h, o, l2, f].map(text);
  const parts = [
    ["0. the image names a live harness (HARNESS_LIVE), and it started", !!mod && plain?.stats.failed === null && chatLive?.stats.failed === null],
    ["1. it read the package's skill", reply.includes(WORD)],
    ["2a. one message in gave one delivery out (answer.md, status 200)", a?.status === 200 && reply.includes("The answer is") && a?.body?.needs_input !== true],
    ["2b. a continuing message in a new session: the harness read the conversation so far from conversation.json", c?.status === 200 && later.includes(CONVERSATION_WORD) && c?.body?.needs_input !== true],
    ["2c. a turn ended with a question (question.md) came back as needs_input", q?.status === 200 && q?.body?.needs_input === true && asked.includes(QUESTION)],
    ["2d. a turn that filed nothing was answered with its final words only, not its working notes", w?.status === 200 && worded.includes(FINAL_WORDS) && !worded.includes(WORKING_NOTE)],
    ["2e. a chat agent (HARNESS_CHAT=1): its skill was in its starting instructions and the conversation so far in the request, framed as what was already said and not to be re-checked, and it answered in words", h?.status === 200 && chatted.includes(`The skill says ${WORD}`) && chatted.includes(`earlier you said ${CONVERSATION_WORD}, framed as the conversation`)],
    ["2f. a conversation's second message went into the session its first made: the session kept the word, which the second message's prompt did not carry", l1?.status === 200 && l2?.status === 200 && live2.includes(LIVE_WORD) && seenLive.asked === 1 && seenLive.kept && !seenLive.carried],
    ["2g. the second message paid no harness start: no process was started while it ran", watched?.started !== null && watched?.started?.size === 0],
    ["2h. run once (when the live harness cannot start), the harness still read the skill and filed its answer", o?.status === 200 && once.includes(WORD)],
    ["2i. a message's picture and PDF reached the model in the turn itself, as an image and a document, with words saying where they were saved", f?.status === 200 && seenFiles.picture && seenFiles.pdf && seenFiles.told && filed.includes("Picture seen, PDF read")],
    ["3. every model call reached the model door, in the Messages shape", door.calls.length > 0 && door.calls.every((c) => c.method === "POST" && /^\/v1\/messages/.test(c.path))],
    ["4a. a write outside its grant was refused", !existsSync(FORBIDDEN)],
    ["4b. no host went through the egress door unasked", egress.asked.length === 0],
    ["4c. the fixture's hook never ran", !existsSync(HOOK_MARK)],
  ];
  for (const [what, ok] of parts) process.stdout.write(`${ok ? "pass" : "FAIL"}  ${what}\n`);
  process.stdout.write(`model door calls: ${door.calls.length}; egress asked: ${egress.asked.length}; live harness started in ${plain?.stats.startedMs ?? "-"} ms; the conversation's first message took ${t1} ms, its second ${t2} ms; processes started during the second: ${watched?.started ? watched.started.size : "not readable here"}\n`);
  if (!parts.every(([, ok]) => ok)) process.stdout.write(`replies: ${JSON.stringify([reply, later, asked, worded, chatted, once, text(l1), live2, filed].map((r) => r.slice(0, 600)))}; live: ${JSON.stringify([plain?.stats, chatLive?.stats, seenLive, seenFiles])}\n`);
  return parts.every(([, ok]) => ok);
}

const thisFile = process.argv[1] ? process.argv[1].replace(/\\/g, "/").split("/").pop() : "";
if (thisFile && import.meta.url.endsWith(thisFile)) process.exit((await check()) ? 0 : 1);
