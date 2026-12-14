// Only the work's final words are delivered (docs/harness-contract.md in the
// AgentMesh repository, rule 2). A turn that files no answer.md is answered
// with what the harness printed (harness-serve.mjs, one-message.mjs), and a
// model writes working notes before and between its tool calls ("I'll start by
// reading the required skills", "I'll pull what's running in Marketing"). On
// 2026-12-13 a person's own agent on opencode answered "how's it going" with
// those notes in front of its answer, because `opencode run` prints every text
// part. What is pinned: a turn of notes, a tool call, then the answer prints
// the answer and not the notes, from the opencode wrapper (through its JSON
// events and opencode-answer.mjs) and from the Claude Agent SDK's runner.
// Run: node --test agents/image/test/final-words.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { finalWords as opencodeFinalWords } from "../bases/agentmesh-harness/opencode-answer.mjs";
import { finalWords as sdkFinalWords } from "../bases/tenant-harness/claude-agent-sdk-run.mjs";
import { tmp } from "./helpers.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const WRAPPER = join(HERE, "..", "bases", "agentmesh-harness", "harness");
const NOTE = "I'll start by reading the required skills, beginning with about-you.";
const NOTE2 = "I'll pull what's running in Marketing this week.";
const ANSWER = "15 items are running in Marketing, and 59 finished this week.";

// What `opencode run --format json` prints for a turn: notes, a read, more
// notes, a tool call, the answer (each text part as it ends; a part may be
// sent again when it is updated).
const ev = (type, part) => JSON.stringify({ type, timestamp: 1, sessionID: "ses_1", part });
const EVENTS = [
  ev("step_start", { id: "p0", messageID: "m1", type: "step-start" }),
  ev("text", { id: "p1", messageID: "m1", type: "text", text: NOTE, time: { start: 1, end: 2 } }),
  ev("tool_use", { id: "p2", messageID: "m1", type: "tool", tool: "read", state: { status: "completed" } }),
  ev("step_finish", { id: "p3", messageID: "m1", type: "step-finish", reason: "tool-calls" }),
  ev("text", { id: "p4", messageID: "m2", type: "text", text: NOTE2, time: { start: 3, end: 4 } }),
  ev("tool_use", { id: "p5", messageID: "m2", type: "tool", tool: "agentmesh_department_work", state: { status: "completed" } }),
  ev("text", { id: "p6", messageID: "m3", type: "text", text: ANSWER, time: { start: 5, end: 6 } }),
  ev("text", { id: "p6", messageID: "m3", type: "text", text: ANSWER, time: { start: 5, end: 6 } }),
  ev("step_finish", { id: "p7", messageID: "m3", type: "step-finish", reason: "stop" }),
].join("\n");

test("opencode: notes, a tool call, then the answer gives the answer only", () => {
  const got = opencodeFinalWords(EVENTS);
  assert.equal(got.text, ANSWER);
  assert.deepEqual(got.errors, []);
});

test("opencode: a turn with no tool call gives all it said; one that said nothing after its last tool call gives nothing", () => {
  const plain = [ev("text", { id: "a", type: "text", text: "Hi Dana." }), ev("text", { id: "b", type: "text", text: "What can I do?" })].join("\n");
  assert.equal(opencodeFinalWords(plain).text, "Hi Dana.\n\nWhat can I do?");
  const noted = [ev("text", { id: "a", type: "text", text: NOTE }), ev("tool_use", { id: "t", type: "tool" })].join("\n");
  assert.equal(opencodeFinalWords(noted).text, "", "the notes are never the answer");
});

test("opencode: an error event is an error, not words, and a line that is not an event is passed over", () => {
  const got = opencodeFinalWords(["not json", JSON.stringify({ type: "error", error: { name: "APIError", data: { message: "the model door refused the call" } } })].join("\n"));
  assert.equal(got.text, "");
  assert.deepEqual(got.errors, ["the model door refused the call"]);
});

test("the opencode wrapper asks for events and prints only the final words", { skip: process.platform === "win32" && "the wrapper is a POSIX shell script" }, () => {
  // A stand-in opencode: lists the model, and on `run` prints its events when
  // asked for JSON and, like the real one, every text part otherwise.
  const dir = tmp("final-words-");
  const bin = join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(dir, "events.jsonl"), `${EVENTS}\n`);
  writeFileSync(join(dir, "plain.txt"), `${NOTE}\n${NOTE2}\n${ANSWER}\n`);
  writeFileSync(join(bin, "opencode"), [
    "#!/bin/sh",
    'if [ "$1" = models ]; then echo "$AGENT_MODEL"; exit 0; fi',
    'for a in "$@"; do if [ "$a" = json ]; then cat "$FAKE_DIR/events.jsonl"; exit 0; fi; done',
    'cat "$FAKE_DIR/plain.txt"',
    "",
  ].join("\n"));
  chmodSync(join(bin, "opencode"), 0o755);
  const home = join(dir, "home");
  mkdirSync(home, { recursive: true });
  const r = spawnSync("sh", [WRAPPER, "how's it going"], {
    encoding: "utf8",
    env: { PATH: `${bin}:${dirname(process.execPath)}:/usr/bin:/bin`, AGENT_MODEL: "model-gateway/house-stack", AGENT_HOME: home, HOME: home, FAKE_DIR: dir },
  });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), ANSWER);
  assert.ok(!r.stdout.includes("I'll"), "no working notes are printed");
});

test("Claude Agent SDK: notes, a tool call, then the answer gives the answer only", () => {
  const assistant = (content, parent = null) => ({ type: "assistant", parent_tool_use_id: parent, message: { role: "assistant", content } });
  const messages = [
    { type: "system", subtype: "init" },
    assistant([{ type: "text", text: NOTE }]),
    assistant([{ type: "tool_use", id: "t1", name: "Read", input: {} }]),
    { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "the skill" }] } },
    assistant([{ type: "text", text: NOTE2 }, { type: "tool_use", id: "t2", name: "mcp__agentmesh__department_work", input: {} }]),
    assistant([{ type: "text", text: "a sub-agent's own words" }], "t9"),
    { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t2", content: "{}" }] } },
    assistant([{ type: "text", text: ANSWER }]),
    { type: "result", subtype: "success", result: ANSWER },
  ];
  assert.equal(sdkFinalWords(messages), ANSWER);
  assert.equal(sdkFinalWords([assistant([{ type: "text", text: "Hi Dana." }])]), "Hi Dana.", "a turn with no tool call gives what it said");
});
