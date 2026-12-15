// The shared follow-up module (shared/follow-up.mjs): every kind of message
// it tells apart, the turn context it reads, and the cases that must not
// change: a process step is always new, and a message with nothing before it
// (a one-shot call, a first message) is read as a request.
//
//   node --test follow-up.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_WORDS, KINDS, asksNew, chatReply, classify, fileOf, followUpKind, isStatusQuestion, itemOf, lastOutput, messageFiles, plainQuestion,
  pointsAt, readRoomConversation, readTurnContext, withChange, wordsFor,
} from "./shared/follow-up.mjs";

const LAST = { asked: ["A one-page brief for the spring launch, for buyers"], name: "brief.md" };
const kind = (t, opts = {}) => classify(t, { last: LAST, ...opts }).kind;

test("the five kinds, after an output", () => {
  assert.deepEqual(KINDS, ["change", "new", "about", "chat", "status"]);
  for (const t of ["make it shorter", "less formal", "add a line about pricing", "the title should be bolder", "without the second paragraph", "try again", "keep the rest but cut the intro"]) assert.equal(kind(t), "change", t);
  for (const t of ["write a new brief for the summer sale", "now one for the bake sale", "a new draft about hiring", "make another summary of the board meeting"]) assert.equal(kind(t), "new", t);
  for (const t of ["what's the second section about?", "what does the title mean?", "is it too long?", "which line is the call to action?", "tell me about the first section"]) assert.equal(kind(t), "about", t);
  for (const t of ["thanks", "perfect, thank you", "great!", "who are you?", "what time is it?"]) assert.equal(kind(t), "chat", t);
  for (const t of ["is it running?", "status?", "any update?", "how long will it take?", "is it done yet"]) assert.equal(kind(t), "status", t);
});

test("an unclear change is still a change, and says it is not sure; a clear one is sure", () => {
  assert.deepEqual(classify("summer vibes", { last: LAST }), { kind: "change", sure: false });
  assert.equal(classify("make it shorter", { last: LAST }).sure, true);
  assert.deepEqual(classify("try again but warmer", { last: LAST }), { kind: "change", sure: true, again: true });
  assert.equal(classify("a new one like the last one", { last: LAST }).leansBack, true);
});

test("a process step is always new, whatever its words; so is a request with nothing before it", () => {
  for (const t of ["make it shorter", "thanks", "what's the second section about?", ""]) {
    assert.deepEqual(classify(t, { last: LAST, process: true }), { kind: "new", sure: true, process: true }, t);
  }
  for (const t of ["make it shorter", "A one-page brief for the spring launch", "summer vibes"]) assert.equal(classify(t).kind, "new", t);
  // Nothing before it: thanks and a status question still cost nothing, and a question is not a request unless the agent says its questions are.
  assert.equal(classify("thanks").kind, "chat");
  assert.equal(classify("is it running?").kind, "status");
  assert.equal(classify("what are the best AI agents?").kind, "chat");
  assert.equal(classify("what are the best AI agents?", { words: wordsFor({ questionsAreRequests: true }) }).kind, "new");
  assert.deepEqual(classify(""), { kind: "chat", sure: true, empty: true });
});

test("an agent's own words: its output's names, its verbs, its change words", () => {
  const words = wordsFor({ nouns: "(?:quiz|question)", asking: "make|write|give me", making: "make|write", cues: "harder|easier", opens: /^\s*quiz me\b/i });
  const last = { asked: ["a quiz on the solar system"] };
  assert.equal(classify("make it harder", { last, words }).kind, "change");
  assert.equal(classify("easier", { last, words }).sure, true);
  assert.equal(classify("make a new quiz on volcanoes", { last, words }).kind, "new");
  assert.equal(classify("quiz me on rivers", { last, words }).kind, "new");
  assert.equal(classify("what's the answer to the third question?", { last, words }).kind, "about");
  assert.equal(asksNew("give me another quiz about oceans", words), true);
  assert.equal(asksNew("put a hint on this question", words), false, "a part of the one there is placed, not new");
  // Thanks is Media Maker's by default; an agent may say more.
  assert.equal(classify("thanks for the quiz", { last, words }).kind, "change", "by default, thanks is thanks alone");
  const thanked = wordsFor({ nouns: "(?:quiz|question)", thanks: /^\s*thanks(?: for the quiz)?[!.]*$/i });
  assert.equal(classify("thanks for the quiz", { last, words: thanked }).kind, "chat");
});

test("the rules are Media Maker 0.1.5's: its change words whole, and its order", () => {
  // 0.1.5's own pattern, as it was written in route.mjs.
  const CHANGE_CUE = /\b(?:change|edit|make (?:it|her|him|them|the|this|that|his|their|everyone|everything|both|she|he|they)|instead|rather|should(?:n't| not)? (?:be|have|look|wear|stand|sit|hold|face)|needs? to be|remove|delete|replace|swap|add|put|turn|move|crop|recolou?r|fix|adjust|give (?:her|him|them|it)|have (?:her|him|them|it)|without|no more|not so|too|keep|zoom|flip|rotate|shift|more|less|brighter|darker|bigger|smaller|larger|lighter|warmer|cooler|colder|softer|sharper|clearer|happier|sadder|older|younger|taller|shorter|wider|narrower|closer|further|farther|higher|lower|simpler|busier|calmer|bolder|richer|deeper|thinner|thicker|longer|funnier|cuter|scarier|prettier|nicer|better)\b|^\s*(?:they|she|he|it|her|his|their|both|everyone|everybody|the \w+)\b|\b(?:they|she|he)(?:'re|'s| are| is| should)\b/i;
  assert.equal(DEFAULT_WORDS.CHANGE_CUE.source, CHANGE_CUE.source);
  assert.deepEqual(followUpKind("thanks!"), { kind: "chat", sure: true, thanks: true });
  assert.deepEqual(followUpKind("redo it"), { kind: "change", sure: true, again: true });
  assert.equal(plainQuestion("what about a beach?"), null, "a suggestion is not a question");
  assert.equal(plainQuestion("can you write me a draft?"), null, "a request put as a question asks for work");
  assert.equal(pointsAt("is the spring launch on Friday?", LAST), true, "the words asked for it");
  assert.equal(pointsAt("is the spring launch on Friday?", LAST, wordsFor({ overlap: false })), false);
});

test("which one of a list a question names", () => {
  for (const [t, n] of [["what's the third one about?", 3], ["tell me about #2", 2], ["number 4 please", 4], ["the 5th", 5], ["the last one", -1], ["result 7", 7], ["what is it about?", null]]) assert.equal(itemOf(t), n, t);
});

test("a status question, as the platform reads one", () => {
  for (const t of ["is it running?", "@Web searcher is it done?", "Web searcher, how's it going", "status", "any news?", "what's taking so long"]) assert.equal(isStatusQuestion(t, ["Web searcher"]), true, t);
  for (const t of ["is it too long?", "status of the launch in Europe", "how long is the brief?", "running shoes for the launch"]) assert.equal(isStatusQuestion(t), false, t);
});

test("the change hands over the original request and every change since", () => {
  assert.deepEqual(withChange({ asked: ["a brief for the launch", "less formal"] }, "shorter"), { request: "a brief for the launch", changes: ["less formal", "shorter"], asked: ["a brief for the launch", "less formal", "shorter"] });
  assert.deepEqual(withChange(null, "shorter"), { request: "shorter", changes: [], asked: ["shorter"] });
  assert.equal(chatReply({ kind: "chat", thanks: true }, { noun: "brief" }), "Glad it helps. To change the brief, say what to change; for a new one, say what you want.");
  assert.equal(chatReply({ kind: "status" }, { noun: "brief", last: LAST }), "Nothing is running for this now: my last brief is done, and it is above.");
});

function job() {
  const root = mkdtempSync(join(tmpdir(), "follow-up-"));
  const dir = join(root, "job");
  mkdirSync(join(dir, "conversation"), { recursive: true });
  return { root, dir, close: () => rmSync(root, { recursive: true, force: true }) };
}

test("the turn context in a room: the exchanges, and the last output with the request behind it and each change since", () => {
  const j = job();
  try {
    const v2 = join(j.dir, "conversation", "4-brief.md");
    writeFileSync(v2, "# Brief v2");
    writeFileSync(join(j.dir, "conversation.json"), JSON.stringify({ format: "agentmesh-conversation-v1", context_id: null, turns: [
      { from: "requester", by: "Jun Park", text: "A one-page brief for the spring launch", files: [] },
      { from: "agent", text: "Here is the brief.", files: [{ name: "brief.md", media_type: "text/markdown", ref: "r1" }] },
      { from: "requester", by: "Jun Park", text: "less formal", files: [] },
      { from: "agent", text: "Changed.", files: [{ name: "brief.md", media_type: "text/markdown", path: v2 }] },
      { from: "requester", by: "Jun Park", text: "what's the second section about?", files: [] },
      { from: "agent", text: "It is about pricing.", files: [] },
      { from: "requester", by: "Jun Park", text: "thanks", files: [] },
      { from: "agent", text: "Glad it helps.", files: [] },
    ] }));
    const room = join(j.root, "room-conversation.md");
    writeFileSync(room, "# The conversation in \"Launch\"\n\nWork room: room-1\n\n**Jun Park (who asked)** (2026-12-15T10:00:00Z):\n> A one-page brief for the spring launch\n");
    const ctx = readTurnContext({ jobDir: j.dir, files: [`${room}::text/markdown`] });
    assert.equal(ctx.room.room, "room-1");
    assert.equal(ctx.process, false);
    assert.equal(ctx.exchanges.length, 4);
    assert.deepEqual(ctx.last.asked, ["A one-page brief for the spring launch", "less formal"], "the question and the thanks left the last output as it was");
    assert.equal(ctx.last.request, "A one-page brief for the spring launch");
    assert.deepEqual(ctx.last.changes, ["less formal"]);
    assert.equal(ctx.last.output.files[0].path, v2);
    assert.equal(ctx.exchanges[0].answer.files[0].path, null, "a file that did not come has no path");
    assert.equal(classify("shorter", { last: ctx.last }).kind, "change");
  } finally { j.close(); }
});

test("a fleet adapter's turn context: conversation.json and its turns' files among the message's files, each under its ref's tail", () => {
  const j = job();
  try {
    // mesh-adapter receiveFiles saves each file as "<last 8 of its ref>-<name>".
    const at = (ref, name) => join(j.root, `${ref.slice(-8)}-${name}`);
    const v2 = at("art_0000000000brief0002", "brief.md");
    writeFileSync(v2, "# Brief v2");
    const conv = at("art_00000000conversat", "conversation.json");
    writeFileSync(conv, JSON.stringify({ format: "agentmesh-conversation-v1", context_id: null, turns: [
      { from: "requester", by: "Jun Park", text: "A one-page brief for the spring launch", files: [] },
      { from: "agent", text: "Here is the brief.", files: [{ name: "brief.md", media_type: "text/markdown", ref: "art_0000000000brief0001" }] },
      { from: "requester", by: "Jun Park", text: "less formal", files: [] },
      { from: "agent", text: "Changed.", files: [{ name: "brief.md", media_type: "text/markdown", ref: "art_0000000000brief0002" }] },
    ] }));
    const room = at("art_000000000roomconv", "room-conversation.md");
    writeFileSync(room, "# The conversation in \"Launch\"\n\nWork room: room-1\n\n**Jun Park (who asked)** (2026-12-15T10:00:00Z):\n> A one-page brief for the spring launch\n");
    const ctx = readTurnContext({ jobDir: j.dir, files: [`${room}::text/markdown`, `${conv}::application/json`, `${v2}::text/markdown`] });
    assert.equal(ctx.room?.room, "room-1", "the room's conversation is found under its saved name");
    assert.equal(ctx.exchanges.length, 2);
    assert.deepEqual(ctx.last.asked, ["A one-page brief for the spring launch", "less formal"]);
    assert.equal(ctx.last.output.files[0].path, v2, "the newest file is found by its ref");
    assert.equal(ctx.exchanges[0].answer.files[0].path, null, "a file that did not come has no path");
    assert.equal(fileOf(`${conv}::application/json`).name, "conversation.json");
    assert.equal(fileOf("/in/notes.md").name, "notes.md");
    const sent = join(j.root, "logo.png");
    writeFileSync(sent, "png");
    const given = [`${room}::text/markdown`, `${conv}::application/json`, `${v2}::text/markdown`, `${sent}::image/png`];
    assert.deepEqual(messageFiles({ jobDir: j.dir, files: given }), [`${room}::text/markdown`, `${sent}::image/png`], "the conversation and its turns' files are not what the person sent");
    assert.deepEqual(readTurnContext({ jobDir: j.dir, files: given }).files, messageFiles({ jobDir: j.dir, files: given }));
  } finally { j.close(); }
});

test("with no conversation.json, the room's conversation gives the exchanges by the agent's name", () => {
  const j = job();
  try {
    const room = join(j.root, "room-conversation.md");
    writeFileSync(room, [
      "# The conversation in \"Launch\"", "", "Work room: room-2", "",
      "**Jun Park (who asked)** (2026-12-15T10:00:00Z):", "> @Brief writer A brief for the launch", "",
      "**Brief writer** (2026-12-15T10:01:00Z):", "> Here it is.", "",
      "- Brief writer attached brief.md, as an output (2026-12-15T10:01:00Z).", "",
      "**Jun Park (who asked)** (2026-12-15T10:02:00Z):", "> shorter", "",
    ].join("\n"));
    const ctx = readTurnContext({ jobDir: j.dir, files: [{ path: room, name: "room-conversation.md" }], me: "Brief writer" });
    assert.equal(ctx.exchanges.length, 1);
    assert.deepEqual(ctx.last.asked, ["A brief for the launch"]);
    assert.deepEqual(ctx.last.output.files, [{ name: "brief.md", media_type: null, path: null }]);
  } finally { j.close(); }
});

test("a process step's run context, a reply into a job outside a room, and a one-shot call", () => {
  const j = job();
  try {
    const rc = join(j.root, "run-context.json");
    writeFileSync(rc, JSON.stringify({ "run-context": "v2", answers: [] }));
    assert.equal(readTurnContext({ jobDir: j.dir, files: [`${rc}::application/json`] }).process, true);
    // A run context that comes with a room's conversation is a file on the room's drive, and the message is not a step.
    const room = join(j.root, "room-conversation.md");
    writeFileSync(room, "# The conversation in \"Launch\"\n\nWork room: r\n");
    assert.equal(readTurnContext({ jobDir: j.dir, files: [`${rc}::application/json`, `${room}::text/markdown`] }).process, false);
    // Outside a room: conversation.json alone.
    writeFileSync(join(j.dir, "conversation.json"), JSON.stringify({ format: "agentmesh-conversation-v1", turns: [{ from: "requester", text: "A brief for the launch", files: [] }, { from: "agent", text: "Here.", files: [] }] }));
    const reply = readTurnContext({ jobDir: j.dir });
    assert.equal(reply.room, null);
    assert.deepEqual(reply.last.asked, ["A brief for the launch"]);
    // One-shot: nothing at all.
    const none = readTurnContext({ jobDir: join(j.root, "nowhere") });
    assert.deepEqual([none.room, none.turns, none.run, none.process, none.exchanges, none.last], [null, [], null, false, [], null]);
    // A conversation in another format is not read.
    writeFileSync(join(j.dir, "conversation.json"), JSON.stringify({ format: "something-else", turns: [{ from: "agent", text: "x" }] }));
    assert.equal(readTurnContext({ jobDir: j.dir }).last, null);
  } finally { j.close(); }
});

test("the room's conversation is read as Brief coach reads it", () => {
  const conv = readRoomConversation("# The conversation in \"Launch\"\n\nWork room: abc\n\n**Dana (who asked)** (2026-12-01T00:00:00Z):\n> line one\n>\n> line two\n\n- Brief coach attached brief.md, as a working version (2026-12-01T00:01:00Z).\n");
  assert.deepEqual(conv, { room: "abc", title: "Launch", said: [{ who: "Dana (who asked)", when: "2026-12-01T00:00:00Z", text: "line one\n\nline two" }], attached: [{ who: "Brief coach", file: "brief.md", role: "interim", when: "2026-12-01T00:01:00Z" }] });
  assert.deepEqual(fileOf("/a/b/c.md::text/markdown"), { path: "/a/b/c.md", name: "c.md", media_type: "text/markdown" });
  assert.equal(lastOutput([]), null);
});
