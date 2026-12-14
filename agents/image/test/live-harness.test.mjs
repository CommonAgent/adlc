// The live harness (harness-serve.mjs makeLive, opencode-live.mjs, the Claude
// Agent SDK's startLive; docs/harness-contract.md in the AgentMesh
// repository, rule 2): one harness while the agent is awake, one session per
// conversation, a message that continues the conversation goes into its
// session, anything else into a new one, and only the final words come back.
// The real harnesses are proved in their images by the contract check; here a
// harness stands in, so every rule of the bookkeeping has a test.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { answerOne, makeLive, nextTurnPrompt } from "../bases/tenant-harness/harness-serve.mjs";
import { finalWordsOf, liveConfig, modelOf } from "../bases/tenant-harness/opencode-live.mjs";
import { inputQueue, liveSession } from "../bases/tenant-harness/claude-agent-sdk-run.mjs";

const tmp = (p) => mkdtempSync(join(process.env.TEMP || tmpdir(), p));

/** A harness that stands in: counts its starts and sessions, records each
 *  prompt, and answers with `answer(prompt, session)`. */
function standIn(answer = () => ({ ok: true, text: "an answer" })) {
  const log = { starts: 0, opened: 0, closed: 0, prompts: [] };
  const start = async () => {
    log.starts += 1;
    return {
      harness: "stand-in", startedMs: 1, alive: () => true, stop() {},
      async open() {
        log.opened += 1;
        const id = log.opened;
        return {
          id,
          async send(prompt) { log.prompts.push({ session: id, prompt }); return { steps: 1, tools: [], errors: [], firstStepMs: 1, ...(await answer(prompt, id)) }; },
          async close() { log.closed += 1; },
        };
      },
    };
  };
  return { log, start };
}

function envFor(extra = {}) {
  const root = tmp("live-harness-");
  const pkg = join(root, "plugin");
  mkdirSync(join(pkg, "skills", "s"), { recursive: true });
  writeFileSync(join(pkg, "skills", "s", "SKILL.md"), "---\nname: s\ndescription: a skill\n---\nSay hello.\n");
  const bin = join(root, "harness");
  writeFileSync(bin, "#!/bin/sh\n");
  return { AGENT_PACKAGE: pkg, AGENT_HARNESS_BIN: bin, HARNESS_JOBS: join(root, "jobs-root"), AGENT_JOB_SECONDS: "120", ...extra };
}

const conv = (...texts) => ({ format: "agentmesh-conversation-v1", turns: texts.map((text, i) => ({ from: i % 2 ? "agent" : "requester", text, files: [] })) });

test("a conversation's second message goes into the session its first made; the harness starts once", async () => {
  const env = envFor({ HARNESS_CHAT: "1" });
  const s = standIn((p) => ({ ok: true, text: p.includes("second") ? "the second answer" : "the first answer" }));
  const live = makeLive({ env, start: s.start });
  const a = await answerOne("the first message, with WORD-1", env, { key: "peer:A|ctx:1", live });
  const b = await answerOne("the second message", env, { key: "peer:A|ctx:1", live, conversation: conv("the first message, with WORD-1", "the first answer") });
  assert.equal(a.body.reply, "the first answer");
  assert.equal(b.body.reply, "the second answer");
  assert.equal(s.log.starts, 1);
  assert.equal(s.log.opened, 1, "one session for the conversation");
  assert.deepEqual(s.log.prompts.map((p) => p.session), [1, 1]);
  // The continuing prompt carries the new message only: the session holds the rest.
  assert.ok(!s.log.prompts[1].prompt.includes("WORD-1"));
  assert.ok(s.log.prompts[1].prompt.includes("the second message"));
  assert.ok(s.log.prompts[0].prompt.includes("Its skills are already in your starting instructions"), "the first message is given the whole framed prompt");
});

test("a message whose conversation the session did not follow turn for turn gets a new session, given the conversation so far", async () => {
  const env = envFor({ HARNESS_CHAT: "1" });
  const s = standIn();
  const live = makeLive({ env, start: s.start });
  await answerOne("first", env, { key: "k", live });
  // Four earlier turns where the session followed two: something happened it did not see.
  await answerOne("third", env, { key: "k", live, conversation: conv("first", "an answer", "second, elsewhere", "another answer") });
  assert.equal(s.log.opened, 2);
  assert.equal(s.log.closed, 1, "the old session is closed");
  assert.ok(s.log.prompts[1].prompt.includes("second, elsewhere"), "the new session is given the conversation so far");
});

test("the first message after a wake, with a conversation behind it, seeds a new session with it", async () => {
  const env = envFor({ HARNESS_CHAT: "1" });
  const s = standIn();
  const live = makeLive({ env, start: s.start });
  await answerOne("go on", env, { key: "k", live, conversation: conv("before the wake", "an answer from before") });
  assert.equal(s.log.opened, 1);
  assert.ok(s.log.prompts[0].prompt.includes("before the wake"));
});

test("a message with no conversation key (a process step) gets a session of its own, closed after", async () => {
  const env = envFor();
  const s = standIn();
  const live = makeLive({ env, start: s.start });
  await answerOne("step one", env, { live });
  await answerOne("step two", env, { live });
  assert.equal(s.log.starts, 1, "the same running harness");
  assert.equal(s.log.opened, 2);
  assert.equal(s.log.closed, 2);
  assert.equal(live.live(), 0);
});

test("a turn that failed drops its session; the next message starts a new one", async () => {
  const env = envFor();
  let n = 0;
  const s = standIn(() => (++n === 1 ? { ok: false, text: "", errors: ["the model door refused"] } : { ok: true, text: "fine" }));
  const live = makeLive({ env, start: s.start });
  const a = await answerOne("one", env, { key: "k", live });
  assert.equal(a.status, 502);
  await answerOne("two", env, { key: "k", live, conversation: conv("one", "x") });
  assert.equal(s.log.opened, 2);
});

test("at most HARNESS_LIVE_SESSIONS conversations are kept live: the least recently used idle one is closed", async () => {
  const env = envFor({ HARNESS_LIVE_SESSIONS: "2" });
  const s = standIn();
  const live = makeLive({ env, start: s.start });
  for (const k of ["a", "b", "c"]) await answerOne("hi", env, { key: k, live });
  assert.equal(live.live(), 2);
  assert.equal(s.log.closed, 1);
  // "a" was closed, so its next message gets a new session.
  await answerOne("again", env, { key: "a", live, conversation: conv("hi", "an answer") });
  assert.equal(s.log.opened, 4);
});

test("a question written to question.md comes back as needs_input, live as run once", async () => {
  const env = envFor();
  const s = standIn((p) => {
    const file = /(\S+question\.md)/.exec(p)[1];
    writeFileSync(file, "Which one?\n");
    return { ok: true, text: "I asked." };
  });
  const live = makeLive({ env, start: s.start });
  const a = await answerOne("paint it", env, { key: "k", live });
  assert.equal(a.body.needs_input, true);
  assert.equal(a.body.reply, "Which one?");
});

test("when the live harness cannot start, each message runs the harness once", async () => {
  const env = envFor();
  const live = makeLive({ env, start: async () => { throw new Error("no opencode here"); }, log: () => {} });
  const ran = [];
  const r = await answerOne("hello", env, { live, run: async (bin, prompt) => { ran.push(prompt); return { code: 0, stdout: "run once", stderr: "" }; } });
  assert.equal(r.body.reply, "run once");
  assert.equal(ran.length, 1);
  assert.equal(live.stats.failed, "no opencode here");
});

test("the continuing prompt: the job folder, how to ask, where the answer goes, and the message", () => {
  const slash = (s) => s.replace(/\\/g, "/");
  const chat = slash(nextTurnPrompt({ jobDir: "/tmp/harness/jobs/j2", text: "and Friday?", chat: true }));
  assert.ok(chat.includes("/tmp/harness/jobs/j2"));
  assert.ok(chat.includes("/tmp/harness/jobs/j2/question.md"));
  assert.ok(chat.includes("Write no answer file"));
  assert.ok(chat.endsWith("The person's new message:\nand Friday?"));
  const work = slash(nextTurnPrompt({ jobDir: "/j", text: "change it", chat: false }));
  assert.ok(work.includes("/j/answer.md"));
});

test("opencode: the final words are the text after the turn's last tool call, over all its messages", () => {
  const messages = [
    { info: { id: "u0", role: "user" }, parts: [] },
    { info: { id: "a0", role: "assistant" }, parts: [{ type: "text", text: "an earlier turn's answer" }] },
    { info: { id: "u1", role: "user" }, parts: [{ type: "text", text: "the prompt" }] },
    { info: { id: "a1", role: "assistant", time: { created: 100 } }, parts: [{ type: "step-start" }, { type: "text", text: "I'll look it up." }, { type: "tool", tool: "read" }] },
    { info: { id: "a2", role: "assistant", time: { created: 200 } }, parts: [{ type: "step-start" }, { type: "text", text: "The answer." }, { type: "text", text: "x", synthetic: true }] },
  ];
  const out = finalWordsOf(messages, "u1");
  assert.equal(out.text, "The answer.");
  assert.equal(out.steps, 2);
  assert.deepEqual(out.tools, ["read"]);
  assert.equal(out.firstAt, 100);
  assert.deepEqual(finalWordsOf([{ info: { id: "u", role: "user" } }, { info: { role: "assistant", error: { name: "APIError", data: { message: "refused" } } }, parts: [] }], "u").errors, ["refused"]);
});

test("opencode: the live configuration denies its question tool and keeps every grant; the model is the gateway's", () => {
  const c = liveConfig({ MESH_JOB_DIR: "/tmp/harness/jobs", AGENT_MODEL: "model-gateway/house-stack", MODEL_ENDPOINT: "http://127.0.0.1:8790", MODEL_PROTOCOL: "anthropic-messages" });
  assert.equal(c.permission.question, "deny");
  assert.equal(c.permission.external_directory["/tmp/harness/jobs/**"], "allow");
  assert.equal(Object.keys(c.permission.external_directory)[0], "*");
  assert.deepEqual(modelOf({ AGENT_MODEL: "model-gateway/house-stack" }), { providerID: "model-gateway", modelID: "house-stack" });
});

test("Claude Agent SDK: one session takes each message as it comes, and each turn ends at its result with the final words", async () => {
  const q = inputQueue();
  const fed = [];
  async function* fakeQuery() {
    yield { type: "system", subtype: "init" };
    for await (const m of q) {
      fed.push(m.message.content);
      yield { type: "assistant", message: { content: [{ type: "text", text: "Let me check." }, { type: "tool_use", name: "Read" }] } };
      yield { type: "assistant", message: { content: [{ type: "text", text: `Answer to ${m.message.content}` }] } };
      yield { type: "result", subtype: "success", is_error: false };
    }
  }
  const s = liveSession(fakeQuery(), q);
  const a = await s.send("one");
  const b = await s.send("two");
  assert.equal(a.text, "Answer to one");
  assert.equal(b.text, "Answer to two");
  assert.deepEqual(a.tools, ["Read"]);
  assert.deepEqual(fed, ["one", "two"]);
  await s.close();
});
