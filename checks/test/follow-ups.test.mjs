// The follow-up check: which offering a work room reaches, what the first
// turn and the earlier answer carry, and the verdicts. An agent that reads
// only the newest message fails, one on the shared module passes, a harness's
// offering and a process step's are not run, and an offering may say it takes
// no follow-up only with why.
//   node --test checks/test/follow-ups.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FOLLOW_UP, MARK, checkPackage, declaredEnv, declaredFollowUps, earlierOutput, firstRequest, followUpProblems, roomOffering, sampleAgents, selfTest } from "../follow-ups.mjs";

test("the offering a work room reaches: the conversation, else the first; none when only agents start it", () => {
  const a = { id: "a" }, b = { id: "b", works_as: "conversation" }, step = { id: "s", started_by: ["agent"] };
  assert.equal(roomOffering({ offerings: [a, b] }), b);
  assert.equal(roomOffering({ offerings: [a] }), a, "no started_by is offered to a person (Common Agent 6.13.2)");
  assert.equal(roomOffering({ offerings: [{ id: "p", started_by: ["agent", "person"] }] }).id, "p");
  assert.equal(roomOffering({ offerings: [step] }), null);
  assert.equal(roomOffering({}), null);
});

test("the first turn is the offering's example with the mark; the earlier answer carries a file of its first output kind", () => {
  assert.equal(firstRequest({ example: { inputs: { topic: "Lantern festivals" } } }), `Lantern festivals (for the ${MARK} team)`);
  assert.equal(firstRequest({ inputs: [{ name: "b", required: true }], example: { inputs: { a: "one", b: "two" } } }), `b: two (for the ${MARK} team)\na: one`);
  assert.match(firstRequest({ name: "Write a brief" }), new RegExp(`^A first piece of work for the ${MARK} team: Write a brief$`));
  const pic = earlierOutput({ outputs: [{ name: "the image", kind: "image/jpeg" }] }, "x");
  assert.deepEqual([pic.name, pic.media_type, pic.bytes[0], pic.bytes[1]], ["the-image.jpg", "image/jpeg", 0xff, 0xd8]);
  const doc = earlierOutput({ outputs: [{ name: "search-results", kind: "application/vnd.agentmesh.web-search+json" }] }, `y ${MARK}`);
  assert.equal(JSON.parse(doc.bytes).about, `y ${MARK}`);
  assert.equal(earlierOutput({ outputs: [{ name: "notes", kind: "text" }] }, "z").media_type, "text/markdown", "a kind that is not a media type is sent as markdown");
  assert.equal(doc.name.includes(MARK), false, "the mark is never in a file's name");
});

test("every system the package declares gets a stand-in, an address for an address", () => {
  assert.deepEqual(declaredEnv({ systems: [{ env: "IMAGE_API_KEY" }, { settings: [{ env: "STT_ENDPOINT" }, { env: "STT_PROJECT" }] }] }), { IMAGE_API_KEY: "follow-up-check", STT_ENDPOINT: "http://127.0.0.1:9", STT_PROJECT: "follow-up-check" });
});

test("an agent that reads only the newest message fails, and one on the shared module passes", () => {
  const { problems, bad, good } = selfTest();
  assert.deepEqual(problems, []);
  assert.equal(bad.passed, false);
  assert.match(bad.why, new RegExp(`^asked "${FOLLOW_UP}" after answering "Lantern festivals \\(for the ${MARK} team\\)", it made 1 call out, and none carried the earlier request`));
  assert.equal(good.passed, true);
  assert.equal(good.calls, 2, "one call on each host's layout");
});

test("an agent that reads the turn context only in the job folder fails where a fleet adapter hands it among the files", () => {
  const s = sampleAgents();
  try {
    const script = join(s.follows, "scripts", "find.mjs");
    writeFileSync(script, readFileSync(script, "utf8").replace("readTurnContext({ jobDir: at(\"--job\"), files,", "readTurnContext({ jobDir: at(\"--job\"), files: [],"));
    const r = checkPackage(s.follows);
    assert.equal(r.passed, false);
    assert.match(r.why, new RegExp(`^where the turn context comes among the message's files \\(a fleet adapter's way\\), asked "${FOLLOW_UP}" after answering "Lantern festivals`));
  } finally { rmSync(s.root, { recursive: true, force: true }); }
});

test("a harness's offering and a process step's are not run; an offering may say it takes none only with why", () => {
  const s = sampleAgents();
  try {
    const descPath = join(s.ignores, "agent-descriptor.json");
    const desc = JSON.parse(readFileSync(descPath, "utf8"));
    const put = (o) => writeFileSync(descPath, JSON.stringify({ ...desc, offerings: [{ ...desc.offerings[0], ...o }] }));
    put({ follow_ups: { handled: false, why: "It answers one lookup per message and keeps nothing." } });
    assert.deepEqual([checkPackage(s.ignores).kind, checkPackage(s.ignores).passed], ["declares none", true]);
    put({ follow_ups: { handled: false } });
    assert.equal(checkPackage(s.ignores).passed, false);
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

test("declaredFollowUps reads only a declared refusal", () => {
  assert.equal(declaredFollowUps({}), null);
  assert.equal(declaredFollowUps({ follow_ups: { handled: true } }), null);
  assert.deepEqual(declaredFollowUps({ follow_ups: { handled: false, why: " one-shot " } }), { handled: false, why: "one-shot" });
});
