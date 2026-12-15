// The two phases, on the Hacker News digest. In the spec, the check holds the
// approved spec on its missing empty case and failure case; with both stated
// it waits on the person, whose approval fixes the spec. In the build, every
// gate is checked together, the code is judged only once the tests pass, and
// from then on the tests are fixed. Sending back reopens the spec or the build.
//
//   node --test plugin/test/
import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { checkFolder } from "../kit/check.mjs";
import { approve, sendBackTo } from "../kit/approve.mjs";
import { architectureProblems, buildGates, codeProblems, coverageProblems, filesProblems, lockOf, ownerOf, phaseOf, pinProblems, sendBack, testProblems, unchangedSinceSentBack } from "../kit/stages.mjs";
import { filesFrom, recordFrom, standardTestsOf } from "../kit/generate.mjs";
import { answerValues } from "../kit/answers.mjs";

const AT = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "hn-digest");
const spec = JSON.parse(readFileSync(join(AT, "spec.json"), "utf8"));

/** The digest's spec with the empty case and the failure case stated. */
function complete() {
  const s = structuredClone(spec);
  const f = s.features[0];
  f.requirements.push(
    { id: "F1.R7", shall: "The agent shall say in one sentence that no top story is about the topic when none is, and list nothing.", kind: "behavior", priority: "must", source: { said: "the ones about a topic the caller names" }, verify: "test" },
    { id: "F1.R8", shall: "The agent shall stop and say that Hacker News could not be read when the API fails, and write no digest.", kind: "error", priority: "must", source: { said: "Writing about stories it did not read from Hacker News" }, verify: "test" },
  );
  f.acceptance.push(
    { id: "F1.A3", gherkin: "Scenario: No story is about the topic\n  Given a topic no top story is about\n  When the agent reads the current top stories on Hacker News\n  Then it says in one sentence that none is about the topic", checks: ["F1.R7"] },
    { id: "F1.A4", gherkin: "Scenario: Hacker News cannot be read\n  Given the Hacker News API fails\n  When the agent tries to read the top stories\n  Then it says Hacker News could not be read and writes no digest", checks: ["F1.R8"] },
  );
  return s;
}

function folder(s = spec) {
  const dir = mkdtempSync(join(tmpdir(), "adlc-stages-"));
  writeFileSync(join(dir, "spec.json"), JSON.stringify(s, null, 2) + "\n");
  copyFileSync(join(AT, "request.md"), join(dir, "request.md"));
  writeFileSync(join(dir, "answers.json"), JSON.stringify({ name: "hn-digest", price: "Free" }) + "\n");
  return dir;
}

test("the approved digest spec is held on its empty case and its failure case, and on nothing else", async () => {
  const dir = folder();
  try {
    const r = await checkFolder(dir);
    assert.equal(r.phase, "spec");
    assert.equal(r.code, 1);
    assert.equal(r.problems.length, 2);
    assert.match(r.problems[0], /^the empty case is not stated/);
    assert.match(r.problems[1], /^the failure case is not stated/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a requirement no scenario checks is named", () => {
  const s = complete();
  s.features[0].acceptance.pop();
  assert.deepEqual(coverageProblems(s), ["requirement F1.R8 is checked by no scenario; every requirement has a scenario a test can be written from"]);
});

test("a spec the check passes waits on the person, and the person's approval fixes it and starts the build", async () => {
  const dir = folder(complete());
  try {
    const waiting = await checkFolder(dir);
    assert.equal(waiting.code, 4);
    assert.equal(waiting.waiting, true);
    assert.equal(phaseOf(lockOf(dir)), "spec");
    const ok = await approve(dir);
    assert.equal(ok.code, 0);
    const lock = lockOf(dir);
    assert.deepEqual(Object.keys(lock.digests), ["request.md", "spec.json"]);
    assert.equal(lock.gates.spec.by, "the person");
    assert.equal(phaseOf(lock), "build");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a spec the check holds is not approved", async () => {
  const dir = folder();
  try {
    const r = await approve(dir);
    assert.equal(r.code, 1);
    assert.equal(lockOf(dir).gates.spec, undefined);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("an approved spec that changes stops the check, and sending back to the spec reopens it", async () => {
  const dir = folder(complete());
  try {
    await approve(dir);
    appendFileSync(join(dir, "spec.json"), " ");
    const moved = await checkFolder(dir);
    assert.equal(moved.code, 3);
    assert.match(moved.problems[0], /^spec\.json can no longer change, and it changed/);
    assert.equal(sendBackTo(dir, "test").code, 2, "send back is to the spec or the build only");
    assert.equal(sendBackTo(dir, "spec").code, 0);
    const lock = lockOf(dir);
    assert.deepEqual(lock.digests, {});
    assert.deepEqual(lock.gates, {});
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

/** A folder in the build, with the record written from the builder's
 *  facts and the person's yes to the one service. */
async function approvedFolder() {
  const dir = folder(complete());
  await approve(dir);
  copyFileSync(join(AT, "architecture.json"), join(dir, "architecture.json"));
  const named = JSON.parse(readFileSync(join(AT, "architecture.json"), "utf8"));
  const request = readFileSync(join(AT, "request.md"), "utf8");
  const answers = { name: "hn-digest", price: "Free", "egress-1": { answer: "yes", said: "It reaches one system, the public Hacker News API (read only, no key)." } };
  writeFileSync(join(dir, "answers.json"), JSON.stringify(answers) + "\n");
  writeFileSync(join(dir, "architecture-record.md"), (await recordFrom({ spec: complete(), named, request, answers: answerValues(answers) })).text);
  return dir;
}

test("an answer given after the spec stands on the person's words, from request.md or said.md, never the builder's", async () => {
  const dir = await approvedFolder();
  try {
    const answersAre = (a) => writeFileSync(join(dir, "answers.json"), JSON.stringify({ name: "hn-digest", price: "Free", ...a }) + "\n");
    answersAre({ "egress-1": "yes" });
    assert.match((await architectureProblems(dir))[0], /^answers\.json: egress-1 has no words from the person under it/);
    answersAre({ "egress-1": { answer: "yes", said: "You may reach the Hacker News API." } });
    assert.match((await architectureProblems(dir))[0], /^answers\.json: the words under egress-1 are not in request\.md or said\.md/);
    writeFileSync(join(dir, "said.md"), "# What the person said\n\n## 2026-11-12T19:00:00Z\n\nYes, you may reach the Hacker   News API.\n\n");
    assert.deepEqual(await architectureProblems(dir), [], "the words are the person's, whatever the spacing");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

const writeFiles = (dir, prose) => {
  writeFileSync(join(dir, "prose.json"), JSON.stringify(prose, null, 2) + "\n");
  const r = filesFrom({ spec: complete(), recordText: readFileSync(join(dir, "architecture-record.md"), "utf8"), prose });
  for (const [rel, text] of Object.entries(r.files)) { mkdirSync(dirname(join(dir, rel)), { recursive: true }); writeFileSync(join(dir, rel), text); }
};

test("a spec system the record knows under another name is named at Architecture, not at the agent's files", async () => {
  const dir = await approvedFolder();
  try {
    const s = complete();
    s.systems.push({ name: "GitHub", reach: "read", why: "To read the merged pull requests." });
    writeFileSync(join(dir, "spec.json"), JSON.stringify(s, null, 2) + "\n");
    const p = await architectureProblems(dir);
    assert.ok(p.some((x) => /^the spec's system "github" is github in the files, and the record names no github \(it names text-reasoning, hacker-news\)/i.test(x)), p.join("\n"));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("in the build every gate is checked together: the record passes while the rest say what they need, and nothing more is fixed", async () => {
  const dir = await approvedFolder();
  try {
    assert.deepEqual(await architectureProblems(dir), []);
    const r = await checkFolder(dir);
    assert.equal(r.phase, "build");
    assert.equal(r.passed, false);
    assert.deepEqual(r.gates.architecture, []);
    assert.ok(r.gates.files.length > 0, "the agent's files are not written yet");
    assert.match(r.gates.test[0], /^waits for the agent's files/);
    assert.match(r.gates.code[0], /^waits for the tests to pass their gate/);
    assert.deepEqual(Object.keys(lockOf(dir).digests), ["request.md", "spec.json"], "only the approved spec is fixed");
    assert.equal(lockOf(dir).tests_fixed, undefined);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a record edited by hand, or with a question open, does not pass", async () => {
  const dir = await approvedFolder();
  try {
    appendFileSync(join(dir, "architecture-record.md"), "\nOne more line.\n");
    assert.match((await architectureProblems(dir))[0], /^architecture-record\.md is not what the generator writes/);
    writeFileSync(join(dir, "answers.json"), "{}\n");
    const first = await recordFrom({ spec: complete(), named: JSON.parse(readFileSync(join(AT, "architecture.json"), "utf8")), request: readFileSync(join(AT, "request.md"), "utf8") });
    writeFileSync(join(dir, "architecture-record.md"), first.text);
    assert.ok((await architectureProblems(dir)).some((p) => /^the person has not answered egress-1/.test(p)));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the agent's files pass when generated with every word written, and the packer's refusal is quoted", async () => {
  const dir = await approvedFolder();
  try {
    await checkFolder(dir);
    const prose = JSON.parse(readFileSync(join(AT, "prose.json"), "utf8"));
    writeFiles(dir, prose);
    const accepts = () => ({ ok: true, ran: true, refused: null, warnings: [] });
    assert.deepEqual(await filesProblems(dir, null, { packer: accepts }), []);
    const refuses = () => ({ ok: false, ran: true, refused: "plugin.json: no name", warnings: [] });
    assert.match((await filesProblems(dir, null, { packer: refuses }))[0], /refuses the folder: plugin\.json: no name$/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a file edited by hand or a word left out is named before the packer runs", async () => {
  const dir = await approvedFolder();
  try {
    await checkFolder(dir);
    const prose = JSON.parse(readFileSync(join(AT, "prose.json"), "utf8"));
    writeFiles(dir, prose);
    appendFileSync(join(dir, "plugin.json"), " ");
    let ran = false;
    const spy = () => { ran = true; return { ok: true }; };
    assert.match((await filesProblems(dir, null, { packer: spy }))[0], /^plugin\.json is not what the generators write/);
    writeFiles(dir, { ...prose, "job:topic-digest.empty": "" });
    assert.deepEqual(await filesProblems(dir, null, { packer: spy }), ["prose.json: job:topic-digest.empty is empty"]);
    assert.equal(ran, false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

/** A folder with the agent's files written and the standard checks laid
 *  down, ready for the builder's suite. */
async function suiteFolder() {
  const dir = await approvedFolder();
  writeFiles(dir, JSON.parse(readFileSync(join(AT, "prose.json"), "utf8")));
  for (const [rel, text] of Object.entries(standardTestsOf(complete()))) { mkdirSync(dirname(join(dir, rel)), { recursive: true }); writeFileSync(join(dir, rel), text); }
  return dir;
}
const SUITE = readFileSync(join(AT, "suite", "f1-topic-digest.test.mjs"), "utf8");

test("Test passes a suite with a test for every scenario that fails against empty stand-ins", async () => {
  const dir = await suiteFolder();
  try {
    writeFileSync(join(dir, "test", "f1-topic-digest.test.mjs"), SUITE);
    assert.deepEqual(testProblems(dir), []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a scenario with no test, a test named for nothing, and a changed standard check are each named", async () => {
  const dir = await suiteFolder();
  try {
    const without = SUITE.replace(/test\("\[F1\.A4\][\s\S]*?\n\}\);\n/, "").replace("[F1.A2] a request", "a request");
    writeFileSync(join(dir, "test", "f1-topic-digest.test.mjs"), without);
    appendFileSync(join(dir, "test", "worked-values.test.mjs"), "\n");
    const p = testProblems(dir);
    assert.ok(p.some((x) => /^test\/worked-values\.test\.mjs is the test writer's standard check/.test(x)), p.join("\n"));
    assert.ok(p.some((x) => /the test "a request to comment is refused" is named for nothing approved/.test(x)), p.join("\n"));
    assert.ok(p.some((x) => /no test is named for the acceptance scenario F1\.A4/.test(x)), p.join("\n"));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a suite that passes against empty stand-ins asserts nothing, and is held", async () => {
  const dir = await suiteFolder();
  try {
    const empty = ["F1.A1", "F1.A2", "F1.A3", "F1.A4", "C1"].map((id) => `test("[${id}] nothing", () => {});`).join("\n");
    writeFileSync(join(dir, "test", "f1-topic-digest.test.mjs"), `import { test } from "node:test";\n${empty}\n`);
    const p = testProblems(dir);
    assert.ok(p.some((x) => /^against empty stand-ins for the 1 script the suite passes/.test(x)), p.join("\n"));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a test carrying a control character, an escape lost through a shell, is named at Test", async () => {
  const dir = await suiteFolder();
  try {
    writeFileSync(join(dir, "test", "f1-topic-digest.test.mjs"), SUITE.replace("/120 points/", "/\b120 points\b/"));
    const p = testProblems(dir);
    assert.ok(p.some((x) => /^test\/f1-topic-digest\.test\.mjs, line \d+, carries the control character U\+0008/.test(x)), p.join("\n"));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a test that stops on a name it never defines is named at Test, not left for Code", async () => {
  const dir = await suiteFolder();
  try {
    writeFileSync(join(dir, "test", "f1-topic-digest.test.mjs"), SUITE.replace('const out = await runJob({ topic: "gardening"', 'const out = await runJob({ topic: "gardening" + i'));
    const p = testProblems(dir);
    assert.ok(p.some((x) => /^the test "\[F1\.A3\] no story about the topic says so in one sentence" uses i, which it never defines/.test(x)), p.join("\n"));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

const SCRIPT = readFileSync(join(AT, "code", "topic-digest.mjs"), "utf8");
const accepts = () => ({ ok: true, ran: true, refused: null, warnings: [] });

/** A folder with the suite written, ready for the code. */
async function codeFolder() {
  const dir = await suiteFolder();
  writeFileSync(join(dir, "test", "f1-topic-digest.test.mjs"), SUITE);
  mkdirSync(join(dir, "scripts"), { recursive: true });
  return dir;
}

/** The follow-up check, answered as passed: the digest's own tests are about the rest of the gate. */
const followsUp = () => [];

test("Code passes when the suite passes, every script is noticed blanked, the packer accepts, and the agent takes a follow-up", async () => {
  const dir = await codeFolder();
  try {
    writeFileSync(join(dir, "scripts", "topic-digest.mjs"), SCRIPT);
    assert.deepEqual(codeProblems(dir, null, { packer: accepts, followUps: followsUp }), []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("an agent people start that does each message alone does not pass Code, and is told to use the shared follow-up module", async () => {
  const dir = await codeFolder();
  try {
    writeFileSync(join(dir, "scripts", "topic-digest.mjs"), SCRIPT);
    const p = codeProblems(dir, null, { packer: accepts });
    assert.equal(p.length, 1, p.join("\n"));
    assert.match(p[0], /^hn-digest \(topic-digest\) ignores a follow-up: asked "Make it shorter, and keep the rest as it was\." after answering "A first piece of work for the Quillmere team: Topic digest", it answered "A digest about Make it shorter/);
    assert.match(p[0], /Copy \.adlc\/follow-up\.mjs into scripts\/ as it stands and import it/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a script not written, and a suite that fails, are named, with each failing test", async () => {
  const dir = await codeFolder();
  try {
    assert.deepEqual(codeProblems(dir, null, { packer: accepts }), ["scripts/topic-digest.mjs is not written; the agent's files name it, and the code is yours to write"]);
    writeFileSync(join(dir, "scripts", "topic-digest.mjs"), SCRIPT.replace("could not be read", "was unreachable"));
    const [p] = codeProblems(dir, null, { packer: accepts });
    assert.match(p, /^the suite fails over the scripts: 1 of \d+\./);
    assert.match(p, /not ok: \[F1\.A4\] Hacker News cannot be read/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a script the suite does not notice blanked sends the build back to Test, and the packer's refusal is quoted", async () => {
  const dir = await codeFolder();
  try {
    writeFileSync(join(dir, "scripts", "topic-digest.mjs"), SCRIPT);
    // A suite that only checks the command's reply would not notice runJob go.
    const fake = (calls) => (cmd, args) => { calls.push(args.join(" ")); return { status: 0, stdout: "# tests 3\n# pass 3\n# fail 0\n", stderr: "" }; };
    const calls = [];
    const p = codeProblems(dir, null, { packer: accepts, spawn: fake(calls) });
    assert.match(p[0], /^scripts\/topic-digest\.mjs, blanked, is not noticed by the suite/);
    assert.match(p[0], /--send-back build/);
    assert.equal(calls.length, 2);
    const refuses = () => ({ ok: false, ran: true, refused: "skills/topic-digest: the script is missing", warnings: [] });
    assert.match(codeProblems(dir, null, { packer: refuses })[0], /refuses the folder with its scripts: skills\/topic-digest: the script is missing$/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a fixed file git checked out with CRLF line ends is still the fixed file", async () => {
  const dir = folder(complete());
  try {
    await approve(dir);
    writeFileSync(join(dir, "spec.json"), readFileSync(join(dir, "spec.json"), "utf8").replace(/\n/g, "\r\n"));
    assert.notEqual((await checkFolder(dir)).code, 3);
    writeFileSync(join(dir, "spec.json"), readFileSync(join(dir, "spec.json"), "utf8").replace(/\r\n/g, "\n") + " ");
    assert.equal((await checkFolder(dir)).code, 3);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a script that reads a variable the files do not declare, or a run setting from the environment, does not pass Code", async () => {
  const dir = await codeFolder();
  try {
    writeFileSync(join(dir, "scripts", "topic-digest.mjs"), SCRIPT + "\nconst t = process.env.HN_TOKEN; const n = process.env.STORIES_IN_DIGEST; const m = process.env.MODEL_NAME; const h = process.env.HACKER_NEWS_ADDRESS;\n");
    const p = codeProblems(dir, null, { packer: accepts });
    assert.equal(p.length, 2, p.join("\n"));
    assert.match(p[0], /reads HN_TOKEN from the environment: the agent's files do not declare it/);
    assert.match(p[1], /reads STORIES_IN_DIGEST from the environment: it is a declared run setting/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the code is judged only once the tests pass; then the tests are fixed, and a changed test is caught", async () => {
  const dir = await codeFolder();
  try {
    writeFileSync(join(dir, "scripts", "topic-digest.mjs"), SCRIPT);
    const r = await buildGates(dir, lockOf(dir), { packer: accepts, followUps: followsUp });
    assert.deepEqual(r.problems, [], r.problems.join("\n"));
    assert.ok(r.lock.tests_fixed, "the tests became fixed when the code was judged");
    assert.ok(`test/f1-topic-digest.test.mjs` in r.lock.digests);
    appendFileSync(join(dir, "test", "f1-topic-digest.test.mjs"), "\n// changed to fit the code\n");
    assert.match(pinProblems(dir, r.lock)[0], /^test\/f1-topic-digest\.test\.mjs can no longer change, and it changed; .*--send-back build/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("each file belongs to the phase that fixes it", () => {
  assert.equal(ownerOf("spec.json"), "spec");
  assert.equal(ownerOf("request.md"), "spec");
  assert.equal(ownerOf("architecture-record.md"), "build");
  assert.equal(ownerOf("skills/topic-digest/SKILL.md"), "build");
  assert.equal(ownerOf("test/f1.test.mjs"), "build");
  assert.equal(ownerOf("scripts/topic-digest.mjs"), "build");
  assert.equal(ownerOf(".adlc/check.mjs"), null);
});

test("a build sent back is not passed again, nor its tests fixed, until something in it has changed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "adlc-sent-back-"));
  try {
    mkdirSync(join(dir, "scripts"), { recursive: true });
    mkdirSync(join(dir, "test"), { recursive: true });
    writeFileSync(join(dir, "scripts", "a.mjs"), "export const a = 1;\n");
    writeFileSync(join(dir, "test", "a.test.mjs"), "// [F1.A1]\n");
    const passed = { build_lock: "v1", digests: {}, gates: { spec: { passed: true }, build: { passed: true } }, tests_fixed: { at: "2026-11-12" } };
    const back = sendBack(dir, passed, "build");
    assert.deepEqual(Object.keys(back.gates), ["spec"]);
    assert.equal(back.tests_fixed, undefined);
    assert.ok(back.sent_back?.files["scripts/a.mjs"] && back.sent_back.files["test/a.test.mjs"], "the build's files as they were");
    const held = await buildGates(dir, back);
    assert.match(held.problems[0], /^Architecture: the person sent the build back, and nothing in it has changed since/);
    assert.equal(held.lock, back, "nothing is fixed or passed");
    writeFileSync(join(dir, "test", "a.test.mjs"), "// [F1.A1] and the empty passage\n");
    assert.equal(unchangedSinceSentBack(dir, back), false, "a changed test opens the build to the check again");
    assert.equal(sendBack(dir, passed, "spec").sent_back, undefined, "a spec sent back waits on the person's approval instead");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
