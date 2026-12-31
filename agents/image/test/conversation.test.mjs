// The conversation so far and a turn that asks (docs/harness-contract.md in
// the AgentMesh repository, rule 2), in the three files that carry the
// CONVERSATION BLOCK: one-message.mjs, http-agent.mjs and the harness's own
// harness-serve.mjs. What is pinned: the block is one text in all three; a
// conversation is checked, refused in words over its limit and never cut; it
// is taken off the message into the job folder with its earlier files; a
// first message is unchanged; harness-serve writes it where the framed prompt
// says and tells the harness so; and a turn that wrote question.md is a
// question, not an answer.
// Run: node --test agents/image/test/conversation.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import * as om from "../one-message.mjs";
import * as serve from "../bases/tenant-harness/harness-serve.mjs";
import { tmp } from "./helpers.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const FS = { copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync };
const blockOf = (file) => {
  const s = readFileSync(file, "utf8").replace(/\r\n/g, "\n");
  const a = s.indexOf("// ── the conversation so far (docs/harness-contract.md, rule 2)");
  const b = s.indexOf("// END CONVERSATION BLOCK");
  assert.ok(a >= 0 && b > a, `${file} carries the CONVERSATION BLOCK`);
  return s.slice(a, b);
};

const TURNS = [
  { from: "requester", by: "Dana", text: "Write a tagline for the spring launch.", files: [] },
  { from: "agent", text: "Who is the launch for?", asks: true, files: [] },
];
const doc = (turns = TURNS) => ({ format: "agentmesh-conversation-v1", context_id: "ctx-1", turns });

test("the block is one text in the three files", () => {
  const files = [join(HERE, "..", "one-message.mjs"), join(HERE, "..", "http-agent.mjs"), join(HERE, "..", "bases", "tenant-harness", "harness-serve.mjs")];
  const [first, ...rest] = files.map(blockOf);
  for (const [i, b] of rest.entries()) assert.equal(b, first, `${files[i + 1]} carries the same block as one-message.mjs`);
  assert.equal(readFileSync(join(HERE, "..", "one-message.mjs"), "utf8"), readFileSync(join(HERE, "..", "..", "..", "plugin", "kit", "image", "one-message.mjs"), "utf8"), "the kit's copy of one-message.mjs is the same file");
});

test("a conversation is checked, and refused in words over its limit, never cut", () => {
  const ok = om.checkConversation(doc());
  assert.ok(ok.ok);
  assert.deepEqual(ok.conversation.turns.map((t) => [t.from, t.asks ?? false]), [["requester", false], ["agent", true]]);
  const many = om.checkConversation(doc(Array.from({ length: om.CONVERSATION_MAX_TURNS + 1 }, () => ({ from: "requester", text: "x" }))));
  assert.ok(!many.ok && /201 turns/.test(many.error) && /Start a new conversation/.test(many.error));
  const big = om.checkConversation(doc(), om.CONVERSATION_MAX_BYTES + 1);
  assert.ok(!big.ok && /KiB/.test(big.error));
  assert.ok(!om.checkConversation({ format: "something else", turns: [] }).ok);
  assert.ok(!om.checkConversation(doc([{ from: "someone", text: "x" }])).ok, "a turn is from the requester or the agent");
  const long = "y".repeat(100_000);
  assert.equal(om.checkConversation(doc([{ from: "agent", text: long }])).conversation.turns[0].text, long, "a turn's words are kept whole");
});

test("a first message is unchanged", () => {
  const dir = tmp("conv-first-");
  const entry = { id: "m1", text: "hello", files: [{ name: "notes.txt", path: join(dir, "notes.txt"), media_type: "text/plain" }] };
  const took = om.takeConversation(entry, dir, FS);
  assert.equal(took.turns, 0);
  assert.equal(took.error, null);
  assert.equal(took.entry, entry);
  assert.ok(!existsSync(join(dir, "conversation.json")));
  const words = om.conversationWords(dir, 0).join("\n");
  assert.ok(!/conversation so far/.test(words), "no conversation is spoken of");
  assert.match(words, /question\.md/, "how to ask is said on every turn");
});

test("a continuing message: the conversation and its earlier files go into the job folder, off the message", () => {
  const dir = tmp("conv-take-");
  const dl = tmp("conv-dl-");
  writeFileSync(join(dl, "c.json"), JSON.stringify(doc([{ ...TURNS[0], files: [{ name: "brief.md", media_type: "text/markdown", ref: "r-brief" }] }, TURNS[1]])));
  writeFileSync(join(dl, "brief.md"), "# the brief");
  writeFileSync(join(dl, "new.png"), "png");
  const entry = { id: "m2", text: "Small bakeries.", files: [
    { name: "conversation.json", media_type: "application/vnd.agentmesh.conversation+json", ref: "r-conv", path: join(dl, "c.json") },
    { name: "brief.md", media_type: "text/markdown", ref: "r-brief", path: join(dl, "brief.md") },
    { name: "new.png", media_type: "image/png", ref: "r-new", path: join(dl, "new.png") },
  ] };
  const took = om.takeConversation(entry, dir, FS);
  assert.equal(took.error, null);
  assert.equal(took.turns, 2);
  assert.deepEqual(took.entry.files.map((f) => f.name), ["new.png"], "only this message's own file stays an attachment");
  const placed = JSON.parse(readFileSync(join(dir, "conversation.json"), "utf8"));
  assert.equal(readFileSync(placed.turns[0].files[0].path, "utf8"), "# the brief");
  assert.ok(placed.turns[0].files[0].path.startsWith(join(dir, "conversation")));
  const words = om.conversationWords(dir, took.turns).join("\n");
  assert.match(words, /2 earlier turns/);
  assert.match(words, /conversation\.json/);
  assert.match(words, /change that rather than starting again/);
  // Staged by the host already: used as it is.
  const again = om.takeConversation({ id: "m2", text: "x", files: [] }, dir, FS);
  assert.equal(again.turns, 2);
});

test("a file named conversation.json without the declared type is an ordinary attachment", () => {
  const dir = tmp("conv-plain-");
  const entry = { id: "m3", text: "here", files: [{ name: "conversation.json", media_type: "application/json", path: join(dir, "x.json") }] };
  const took = om.takeConversation(entry, dir, FS);
  assert.equal(took.turns, 0);
  assert.equal(took.entry.files.length, 1);
});

test("one-message: the framed prompt speaks of the conversation only when there is one", () => {
  const where = { agentName: "Copywriter", instructionsFile: "AGENTS.md", home: "/home/agent", jobDir: "/tmp/mesh/j1" };
  const first = om.promptFor({ text: "hello", handle: "dana@x" }, { ...where, turns: 0 });
  assert.ok(!/conversation so far/.test(first));
  assert.ok(first.includes(join("/tmp/mesh/j1", "question.md")), "the question file is named in the job folder");
  const later = om.promptFor({ text: "shorter", handle: "dana@x" }, { ...where, turns: 4 });
  assert.match(later, /4 earlier turns/);
  assert.ok(later.indexOf("conversation so far") < later.indexOf("--- BEGIN SENDER MESSAGE ---"), "outside the sender's fence");
});

// ── harness-serve ───────────────────────────────────────────────────────────

/** harness-serve's environment for one test, with a harness file that exists
 *  (the run itself is the test's). */
function serveEnv() {
  const root = tmp("serve-");
  const bin = join(root, "harness");
  writeFileSync(bin, "#!/bin/sh\n");
  mkdirSync(join(root, "plugin", "skills", "s"), { recursive: true });
  writeFileSync(join(root, "plugin", "skills", "s", "SKILL.md"), "---\ndescription: a skill\n---\n");
  return { AGENT_HARNESS_BIN: bin, AGENT_PACKAGE: join(root, "plugin"), HARNESS_JOBS: join(root, "jobs"), HARNESS_LABEL: "Copywriter" };
}

test("harness-serve: a first message has no conversation, and its prompt says how to ask", async () => {
  let seen = null;
  const a = await serve.answerOne("Write a tagline.", serveEnv(), {
    run: async (bin, prompt, env) => { seen = { prompt, env }; writeFileSync(join(env.MESH_JOB_DIR, "answer.md"), "Fresh every morning."); return { code: 0, stdout: "" }; },
  });
  assert.equal(a.status, 200);
  assert.equal(a.body.reply, "Fresh every morning.");
  assert.equal(a.body.needs_input, undefined);
  assert.ok(!/conversation so far/.test(seen.prompt));
  assert.match(seen.prompt, /question\.md/);
  assert.ok(!existsSync(join(seen.env.MESH_JOB_DIR, "conversation.json")));
  assert.equal(seen.env.MESH_CONVERSATION_FILE, undefined);
});

test("harness-serve: a continuing turn writes the conversation where the prompt says, and the harness reads it", async () => {
  let seen = null;
  const a = await serve.answerOne("Small bakeries.", serveEnv(), {
    conversation: doc(),
    run: async (bin, prompt, env) => {
      seen = { prompt, env };
      const c = JSON.parse(readFileSync(env.MESH_CONVERSATION_FILE, "utf8"));
      writeFileSync(join(env.MESH_JOB_DIR, "answer.md"), `For small bakeries, as you asked ("${c.turns[0].text}").`);
      return { code: 0, stdout: "" };
    },
  });
  assert.equal(a.status, 200);
  assert.match(a.body.reply, /spring launch/);
  assert.match(seen.prompt, /2 earlier turns/);
  assert.equal(seen.env.MESH_CONVERSATION_FILE, join(seen.env.MESH_JOB_DIR, "conversation.json"));
});

test("harness-serve: a turn that wrote question.md is a question, needs_input", async () => {
  const a = await serve.answerOne("Write a tagline.", serveEnv(), {
    run: async (bin, prompt, env) => { writeFileSync(join(env.MESH_JOB_DIR, "question.md"), "Who is the launch for?\n"); return { code: 0, stdout: "I asked." }; },
  });
  assert.equal(a.status, 200);
  assert.equal(a.body.needs_input, true);
  assert.equal(a.body.reply, "Who is the launch for?");
});

test("harness-serve: a conversation over the limit is refused in words and the harness is not run", async () => {
  let ran = false;
  const a = await serve.answerOne("again", serveEnv(), {
    conversation: doc(Array.from({ length: 201 }, () => ({ from: "requester", text: "x" }))),
    run: async () => { ran = true; return { code: 0, stdout: "" }; },
  });
  assert.equal(a.status, 422);
  assert.match(a.body.error, /201 turns/);
  assert.equal(ran, false);
});

// ── the files a turn made ───────────────────────────────────────────────────

test("harness-serve: a turn's files are listed by name and handed over one by one, and nothing else on the machine is", async () => {
  const env = serveEnv(), bin = join(env.HARNESS_JOBS, "..", "h.mjs");
  writeFileSync(bin, `import { mkdirSync, writeFileSync } from "node:fs"; const d = process.env.MESH_JOB_DIR; mkdirSync(d + "/out/tables", { recursive: true }); writeFileSync(d + "/out/segment purpose.md", "# Why"); writeFileSync(d + "/out/tables/list.csv", "a,b"); writeFileSync(d + "/answer.md", "Done.");`);
  const server = serve.serve({ ...env, AGENT_HARNESS_BIN: bin, HARNESS_PORT: "0" });
  try {
    await new Promise((go) => (server.listening ? go() : server.once("listening", go)));
    const at = `http://127.0.0.1:${server.address().port}`, a = await (await fetch(`${at}/message`, { method: "POST", body: JSON.stringify({ text: "go" }) })).json();
    assert.equal(a.reply, "Done.");
    const names = a.delivered.map((n) => n.replace(/^[a-z0-9]+-[0-9a-f]{6}~/, "")).sort();
    assert.deepEqual(names, ["segment purpose.md", "tables/list.csv"]);
    const get = (name) => fetch(`${at}/file?name=${encodeURIComponent(name)}`), mine = a.delivered.find((n) => n.endsWith("purpose.md")), id = mine.split("~")[0];
    assert.equal(await (await get(mine)).text(), "# Why");
    for (const bad of [`${id}~../answer.md`, `${id}~nothing.md`, "../../etc/passwd", `${id}~../../../h.mjs`, ""]) assert.equal((await get(bad)).status, 404, bad);
  } finally { server.close(); }
});
