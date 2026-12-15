// The follow-up check: which offering a work room reaches, what the first
// turn carries, the decisions the stand-in model gives, and the verdicts. An
// agent that reads only the newest message fails, one that works on a message
// its model could not tell fails, one on the turn step passes, and a
// harness's offering and a process step's are not run.
//   node --test checks/test/follow-ups.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FOLLOW_UP, MARK, QUESTION_MARK, TURN_FORMAT, UNCLEAR, checkPackage, decisionsFor, declaredEnv, firstRequest, followUpProblems, roomOffering, sampleAgents, selfTest } from "../follow-ups.mjs";

test("the offering a work room reaches: the conversation, else the first; none when only agents start it", () => {
  const a = { id: "a" }, b = { id: "b", works_as: "conversation" }, step = { id: "s", started_by: ["agent"] };
  assert.equal(roomOffering({ offerings: [a, b] }), b);
  assert.equal(roomOffering({ offerings: [a] }), a, "no started_by is offered to a person (Common Agent 6.13.2)");
  assert.equal(roomOffering({ offerings: [{ id: "p", started_by: ["agent", "person"] }] }).id, "p");
  assert.equal(roomOffering({ offerings: [step] }), null);
  assert.equal(roomOffering({}), null);
});

test("the first turn is the offering's example with the mark", () => {
  assert.equal(firstRequest({ example: { inputs: { topic: "Lantern festivals" } } }), `Lantern festivals (for the ${MARK} team)`);
  assert.equal(firstRequest({ inputs: [{ name: "b", required: true }], example: { inputs: { a: "one", b: "two" } } }), `b: two (for the ${MARK} team)\na: one`);
  assert.match(firstRequest({ name: "Write a brief" }), new RegExp(`^A first piece of work for the ${MARK} team: Write a brief$`));
});

test("the stand-in model merges the first request in only when it was shown it, and asks about the unclear message", () => {
  const offering = { id: "find-pages", inputs: [{ name: "topic", kind: "text", required: true }, { name: "window", kind: "text" }, { name: "the page", kind: "document", required: true }] };
  const clear = decisionsFor(offering, "Lantern festivals (for the Quillmere team)", "clear");
  assert.deepEqual(clear.seen, { format: TURN_FORMAT, do: "run", skill: "find-pages", inputs: { topic: `Lantern festivals (for the Quillmere team)\nChanged: ${FOLLOW_UP}` }, request: `Lantern festivals (for the Quillmere team)\nChanged: ${FOLLOW_UP}`, said: "I took that as a change to the last one." });
  assert.equal(clear.unseen.inputs.topic, FOLLOW_UP);
  const unclear = decisionsFor(offering, "x", "unclear");
  assert.equal(unclear.seen.do, "ask");
  assert.match(unclear.seen.question, new RegExp(QUESTION_MARK));
});

test("every system the package declares gets a stand-in, an address for an address", () => {
  assert.deepEqual(declaredEnv({ systems: [{ env: "IMAGE_API_KEY" }, { settings: [{ env: "STT_ENDPOINT" }, { env: "STT_PROJECT" }] }] }), { IMAGE_API_KEY: "follow-up-check", STT_ENDPOINT: "http://127.0.0.1:9", STT_PROJECT: "follow-up-check" });
});

test("an agent that reads only the newest message fails, one that works on an unclear message fails, and one on the turn step passes", () => {
  const { problems, bad, pressed, good } = selfTest();
  assert.deepEqual(problems, []);
  assert.equal(bad.passed, false);
  assert.match(bad.why, new RegExp(`^asked "${FOLLOW_UP}" after answering "Lantern festivals \\(for the ${MARK} team\\)", it made 1 call out, and none carried the earlier request$`));
  assert.equal(pressed.passed, false);
  assert.match(pressed.why, new RegExp(`^asked "${UNCLEAR.replace("?", "\\?")}" after answering .*, it did the work anyway \\(1 call out after deciding\\)$`));
  assert.equal(good.passed, true);
  assert.equal(good.calls, 6, "the clear turn makes the decision and the work on each host's way; the unclear one only the decision");
});

test("an agent on the turn step that hides the conversation from its model fails, and says so; one that misses a fleet adapter's names fails there", () => {
  const s = sampleAgents();
  try {
    const script = join(s.follows, "scripts", "find.mjs");
    const source = readFileSync(script, "utf8");
    writeFileSync(script, source.replace("readTurn({ jobDir: at(\"--job\"), files, text })", "{ ...readTurn({ jobDir: at(\"--job\"), files, text }), room: \"(nothing)\" }"));
    const hid = checkPackage(s.follows);
    assert.equal(hid.passed, false);
    assert.match(hid.why, /none carried the earlier request \(its model was not shown the conversation\)$/);
    writeFileSync(script, source.replace("readTurn({ jobDir: at(\"--job\"), files, text })", "readTurn({ jobDir: at(\"--job\"), files: files.filter((f) => /[\\\\/]room-conversation\\.md::/.test(f)), text })"));
    const fleet = checkPackage(s.follows);
    assert.equal(fleet.passed, false);
    assert.match(fleet.why, /^where the host saves files under their refs \(a fleet adapter's way\), asked "Make it shorter/);
  } finally { rmSync(s.root, { recursive: true, force: true }); }
});

test("a harness's offering and a process step's are not run", () => {
  const s = sampleAgents();
  try {
    const descPath = join(s.ignores, "agent-descriptor.json");
    const desc = JSON.parse(readFileSync(descPath, "utf8"));
    const put = (o) => writeFileSync(descPath, JSON.stringify({ ...desc, offerings: [{ ...desc.offerings[0], ...o }] }));
    put({ started_by: ["agent"] });
    assert.deepEqual([checkPackage(s.ignores).kind, checkPackage(s.ignores).passed], ["not in rooms", true]);
    put({ id: "chat" });
    assert.deepEqual([checkPackage(s.ignores).kind, checkPackage(s.ignores).passed], ["harness", true], "no run command for the offering: a harness answers it");
    put({});
    assert.deepEqual(followUpProblems([s.ignores, s.follows]).map((p) => p.split(":")[0]), ["Ignores follow-ups (find-pages) ignores a follow-up"]);
  } finally { rmSync(s.root, { recursive: true, force: true }); }
});

test("nothing reaches a network: http and https refuse, and a command that is not node is not run", () => {
  const s = sampleAgents();
  try {
    writeFileSync(join(s.ignores, "scripts", "find.mjs"), `import https from "node:https";
try { https.get("https://example.invalid/"); console.log(JSON.stringify({ reply: "reached it" })); } catch (e) { console.log(JSON.stringify({ reply: e.message })); }
`);
    const r = checkPackage(s.ignores);
    assert.equal(r.passed, false);
    assert.match(r.why, /made 1 call out/);
    const reqPath = join(s.ignores, "agent-runtime-requirements.json");
    const req = JSON.parse(readFileSync(reqPath, "utf8"));
    req.run["find-pages"].command[0] = "python3";
    writeFileSync(reqPath, JSON.stringify(req));
    assert.match(checkPackage(s.ignores).why, /runs python3, and the check runs only node/);
  } finally { rmSync(s.root, { recursive: true, force: true }); }
});
