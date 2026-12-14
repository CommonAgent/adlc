// An agent a person chats with (HARNESS_CHAT=1, harness-serve.mjs): its
// skills are the harness's starting instructions, the conversation so far is
// in the prompt, and its reply is its final words, so no turn reads a skill or
// the conversation with a tool call or writes answer.md (2026-12-14: a
// person's own agent on opencode took 24 s to answer "hi"). And the opencode
// wrapper no longer asks `opencode models` about the gateway's model, which
// its own configuration names (5 s of every message on one CPU).
// Run: node --test agents/image/test/chat-agent.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CHAT_INLINE_MAX_BYTES, answerOne, conversationInline, framedPrompt, skillsAsInstructions } from "../bases/tenant-harness/harness-serve.mjs";
import { configFor, namesModel } from "../bases/agentmesh-harness/opencode-config.mjs";
import { timingOf } from "../bases/agentmesh-harness/opencode-answer.mjs";
import { instructionsFrom, optionsFor } from "../bases/tenant-harness/claude-agent-sdk-run.mjs";
import { tmp } from "./helpers.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const WRAPPER = join(HERE, "..", "bases", "agentmesh-harness", "harness");

const skill = (name, description, body) => `---\nname: ${name}\ndescription: ${description}\n---\n\n${body}\n`;
function plugin() {
  const pkg = tmp("chat-agent-");
  for (const [name, description, body] of [
    ["understand-the-request", "Use first on every message.", "# Understand the request\n\nEvery message is one of four things. Use the answer-questions skill."],
    ["answer-questions", "Answer a question about the work.", "# Answer questions\n\nCall about_me first."],
  ]) {
    mkdirSync(join(pkg, "skills", name), { recursive: true });
    writeFileSync(join(pkg, "skills", name, "SKILL.md"), skill(name, description, body));
  }
  writeFileSync(join(pkg, "plugin.json"), "{}");
  return pkg;
}

test("skillsAsInstructions: every skill whole, under its name and what it is for, with no front matter", () => {
  const pkg = plugin();
  const text = skillsAsInstructions(pkg);
  for (const body of ["# Understand the request\n\nEvery message is one of four things. Use the answer-questions skill.", "# Answer questions\n\nCall about_me first."]) {
    assert.ok(text.includes(body), `the skill's words are there as they are: ${body.slice(0, 30)}`);
  }
  assert.match(text, /## Skill: understand-the-request\n\nWhat it is for: Use first on every message\./);
  assert.match(text, /never open a SKILL\.md file to read one/);
  assert.ok(!text.includes("\n---\n"), "no front matter");
});

test("skillsAsInstructions: none when the plugin carries no skills or they are too large to carry on every call", () => {
  assert.equal(skillsAsInstructions(tmp("chat-agent-empty-")), null);
  const pkg = plugin();
  writeFileSync(join(pkg, "skills", "answer-questions", "SKILL.md"), skill("answer-questions", "Big.", "x".repeat(CHAT_INLINE_MAX_BYTES)));
  assert.equal(skillsAsInstructions(pkg), null);
});

test("framedPrompt as a chat: skills in the instructions, the conversation inline, the reply in words, no answer file", () => {
  const conversation = { turns: [{ from: "requester", text: "what's running in Marketing?", files: [] }, { from: "agent", text: "Fifteen items.", files: [] }] };
  const inline = conversationInline("/tmp/j", conversation);
  const p = framedPrompt({ label: "Jun's agent", pkg: "/opt/agent/plugin", jobDir: "/tmp/j", text: "Which finishes first?", skills: [{ name: "a", description: "" }], turns: 2, chat: { instructions: true, conversation: inline } });
  assert.match(p, /already in your starting instructions/);
  assert.ok(!/read the SKILL\.md/.test(p), "it is not told to read the skills");
  assert.ok(p.includes("--- turn 1, the person ---\nwhat's running in Marketing?") && p.includes("--- turn 2, you ---\nFifteen items."));
  assert.ok(!/Read it before you answer/.test(p), "it is not told to read the conversation file");
  assert.match(p, /question\.md/, "it may still end its turn with a question");
  assert.match(p, /Write no answer file/);
  assert.ok(!p.includes("answer.md"));
  assert.ok(p.endsWith("The person's new message:\nWhich finishes first?"));
});

test("framedPrompt as a chat: the earlier turns are the conversation, not claims to check, and only the new message is answered", () => {
  // 2026-12-14, dev: asked "Which of those finishes first?", a person's own agent audited its earlier reply against the tools, out loud.
  const conversation = { turns: [{ from: "requester", text: "what's running in Marketing this week?", files: [] }, { from: "agent", text: "Three items: Webinar kit, Copywriter 2, audience-manager.", files: [] }] };
  const inline = conversationInline("/tmp/j", conversation);
  const p = framedPrompt({ label: "Jun's agent", pkg: "/opt/agent/plugin", jobDir: "/tmp/j", text: "Which of those finishes first?", skills: [], turns: 2, chat: { instructions: true, conversation: inline } });
  assert.match(p, /conversation so far: what you and the person writing to you have already said to each other, 2 turns, oldest first/);
  assert.match(p, /Your turns are replies you already gave: they stand as said, and are not claims to check\./);
  assert.match(p, /Answer only the person's new message, below, as your next turn/);
  assert.match(p, /Don't repeat, re-check or comment on your earlier replies unless the new message asks you to\./);
  assert.match(p, /Not the steps you took or what you checked, and nothing about your earlier replies\./);
  assert.ok(!/keep to what was asked and answered/.test(p), "nothing asks it to hold the new answer against the earlier one");
  // The earlier turns come before the rules for the reply, and the new message last, after them.
  assert.ok(p.indexOf("--- end of the conversation so far ---") < p.indexOf("Answer only the person's new message"));
  assert.ok(p.lastIndexOf("Three items") < p.indexOf("The person's new message:"));
});

test("framedPrompt: a chat agent is the person's own agent on AgentMesh; a plugin is being tried", () => {
  const chat = framedPrompt({ label: "Jun's agent", pkg: "/opt/agent/plugin", jobDir: "/tmp/j", text: "hi", skills: [], turns: 0, chat: { instructions: true, conversation: [] } });
  assert.ok(chat.startsWith("You are Jun's agent, the person's own agent on AgentMesh: you work for the person writing to you."));
  assert.ok(!/being tried/.test(chat));
  const tried = framedPrompt({ label: "Brief writer", pkg: "/p", jobDir: "/tmp/j", text: "hi", skills: [], turns: 0 });
  assert.ok(tried.startsWith("You are Brief writer, being tried on AgentMesh."));
  assert.ok(tried.endsWith("The request:\nhi"));
});

test("framedPrompt as before when not a chat, and a chat whose skills or conversation do not fit falls back to reading them", () => {
  const plain = framedPrompt({ label: "x", pkg: "/p", jobDir: "/tmp/j", text: "hi", skills: [{ name: "a", description: "d" }], turns: 2 });
  assert.match(plain, /read the SKILL\.md of each skill/);
  assert.match(plain, /answer\.md/);
  assert.match(plain, /Read it before you answer/);
  const long = { turns: [{ from: "requester", text: "y".repeat(CHAT_INLINE_MAX_BYTES), files: [] }] };
  assert.equal(conversationInline("/tmp/j", long), null);
  const fell = framedPrompt({ label: "x", pkg: "/p", jobDir: "/tmp/j", text: "hi", skills: [], turns: 1, chat: { instructions: false, conversation: null } });
  assert.match(fell, /Read it before you answer/);
  assert.match(fell, /Each folder has a SKILL\.md/);
});

test("answerOne as a chat writes the instructions and names them to the harness; not a chat, it names none", async () => {
  const pkg = plugin();
  const root = tmp("chat-agent-jobs-");
  const bin = join(root, "harness.mjs");
  writeFileSync(bin, "");
  let seen = null;
  const run = async (_bin, prompt, env) => { seen = { prompt, env }; return { code: 0, stdout: "Hi Jun.\n", stderr: "timing: opencode's first step began 900 ms in\n" }; };
  const a = await answerOne("hi", { AGENT_PACKAGE: pkg, AGENT_HARNESS_BIN: bin, HARNESS_JOBS: root, HARNESS_CHAT: "1" }, { run });
  assert.equal(a.status, 200);
  assert.equal(a.body.reply, "Hi Jun.");
  assert.ok(existsSync(seen.env.HARNESS_INSTRUCTIONS_FILE));
  assert.ok(readFileSync(seen.env.HARNESS_INSTRUCTIONS_FILE, "utf8").includes("Call about_me first."));
  assert.match(seen.prompt, /already in your starting instructions/);
  await answerOne("hi", { AGENT_PACKAGE: pkg, AGENT_HARNESS_BIN: bin, HARNESS_JOBS: root }, { run });
  assert.equal(seen.env.HARNESS_INSTRUCTIONS_FILE, undefined);
  assert.match(seen.prompt, /read the SKILL\.md/);
});

test("opencode: the instructions file is in its configuration, and the gateway's model is named by it", () => {
  const env = { AGENT_MODEL: "model-gateway/house-stack", MODEL_ENDPOINT: "http://127.0.0.1:8790", MODEL_PROTOCOL: "anthropic-messages", HARNESS_INSTRUCTIONS_FILE: "/tmp/harness/instructions.md" };
  const c = configFor(env);
  assert.deepEqual(c.instructions, ["/tmp/harness/instructions.md"]);
  assert.equal(configFor({}).instructions, undefined);
  assert.equal(namesModel(c, "model-gateway/house-stack"), true);
  assert.equal(namesModel(c, "model-gateway/another"), false);
  assert.equal(namesModel(configFor({ AGENT_MODEL: "model-gateway/house-stack" }), "model-gateway/house-stack"), false, "no endpoint, no provider block: it is asked as before");
  assert.equal(namesModel(c, "anthropic/claude-haiku-5-5"), false);
});

test("Claude Agent SDK: the instructions file is its system prompt, and there is none without one", () => {
  const dir = tmp("chat-agent-sdk-");
  const file = join(dir, "instructions.md");
  writeFileSync(file, "# Your skills\n\nCall about_me first.\n");
  assert.equal(instructionsFrom({ HARNESS_INSTRUCTIONS_FILE: file }), "# Your skills\n\nCall about_me first.");
  assert.equal(optionsFor({ HARNESS_INSTRUCTIONS_FILE: file, AGENT_PACKAGE: dir }).systemPrompt, "# Your skills\n\nCall about_me first.");
  assert.equal(optionsFor({ AGENT_PACKAGE: dir }).systemPrompt, undefined);
  assert.equal(instructionsFrom({ HARNESS_INSTRUCTIONS_FILE: join(dir, "missing.md") }), null);
});

test("timingOf: when opencode's first step began, its steps and tool calls", () => {
  const ev = (type, timestamp, part) => JSON.stringify({ type, timestamp, part });
  const events = [ev("step_start", 1900, {}), ev("tool_use", 2500, { tool: "agentmesh_about_me" }), ev("step_start", 2600, {}), ev("text", 3200, { text: "Hi." })].join("\n");
  assert.equal(timingOf(events, 1000), "opencode's first step began 900 ms in, the last event came at 2200 ms; 2 steps, tool calls: agentmesh_about_me");
  assert.equal(timingOf(events, 0), "");
  assert.equal(timingOf("", 1000), "");
});

test("the opencode wrapper does not ask opencode about the gateway's model", { skip: process.platform === "win32" && "the wrapper is a POSIX shell script" }, () => {
  // A stand-in opencode whose `models` lists nothing: asked, the wrapper would refuse.
  const dir = tmp("chat-agent-wrapper-");
  const bin = join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(dir, "asked"), "");
  writeFileSync(join(bin, "opencode"), [
    "#!/bin/sh",
    'if [ "$1" = models ]; then echo models >> "$FAKE_DIR/asked"; exit 0; fi',
    `echo '${JSON.stringify({ type: "text", timestamp: 1, part: { id: "a", text: "Hi Jun." } })}'`,
    "",
  ].join("\n"));
  chmodSync(join(bin, "opencode"), 0o755);
  const home = join(dir, "home");
  mkdirSync(home, { recursive: true });
  const base = { PATH: `${bin}:${dirname(process.execPath)}:/usr/bin:/bin`, AGENT_HOME: home, HOME: home, FAKE_DIR: dir, AGENT_MODEL: "model-gateway/house-stack" };
  const r = spawnSync("sh", [WRAPPER, "hi"], { encoding: "utf8", env: { ...base, MODEL_ENDPOINT: "http://127.0.0.1:8790", MODEL_PROTOCOL: "anthropic-messages" } });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), "Hi Jun.");
  assert.equal(readFileSync(join(dir, "asked"), "utf8"), "", "opencode models was not run");
  // With no gateway written into the configuration it is asked, and refuses a model it does not list.
  const asked = spawnSync("sh", [WRAPPER, "hi"], { encoding: "utf8", env: base });
  assert.equal(asked.status, 3);
  assert.match(readFileSync(join(dir, "asked"), "utf8"), /models/);
});
