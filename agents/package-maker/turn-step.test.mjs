// The turn step (shared/turn-step.mjs): what the model is told, how its answer
// is checked, the second try and the plain line after it, and the turns that
// make no call at all.
//
//   node --test agents/package-maker/turn-step.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CONVERSATION_BUDGET, SEE_MAX, TURN_FORMAT, checkDecision, decideTurn, fileOf, newestPart, parseAnswer, promptFor, readTurn, skillsOf, unclearLine, writeQuestion,
} from "./shared/turn-step.mjs";

const DESCRIPTOR = { name: "Picture maker", offerings: [
  { id: "make-a-picture", name: "Make a picture", inputs: [{ name: "the description", kind: "text", required: true }] },
  { id: "change-a-picture", name: "Change a picture", inputs: [{ name: "the change", kind: "text", required: true }, { name: "the picture", kind: "document", required: false }] },
] };
const SKILLS = skillsOf(DESCRIPTOR, { "change-a-picture": "works on your last picture" });
const ROOM = `# The conversation in "Launch"\n\nWork room: room-1\n\n**Jun Park (who asked)** (2026-12-15T10:00:00Z):\n> @Picture maker a mother and her daughter in a kitchen\n\n**Picture maker** (2026-12-15T10:01:00Z):\n> Here is the picture.\n\n- Picture maker attached Picture.jpg, as an output (2026-12-15T10:01:00Z).\n`;

function job() {
  const root = mkdtempSync(join(tmpdir(), "turn-step-"));
  const dir = join(root, "job");
  mkdirSync(dir, { recursive: true });
  return { root, dir, close: () => rmSync(root, { recursive: true, force: true }) };
}
const inRoom = (j, text) => {
  const room = join(j.root, "room-conversation.md");
  writeFileSync(room, ROOM);
  return readTurn({ jobDir: j.dir, files: [`${room}::text/markdown`], text });
};
const answers = (...list) => { const asked = []; const ask = async (p) => { asked.push(p); const a = list[Math.min(asked.length - 1, list.length - 1)]; if (a instanceof Error) throw a; return typeof a === "string" ? a : JSON.stringify(a); }; return { ask, asked }; };

test("a change runs the skill with everything asked so far merged in, as the model wrote it", async () => {
  const j = job();
  try {
    const turn = inRoom(j, "they should be standing");
    const m = answers({ format: TURN_FORMAT, do: "run", skill: "change-a-picture", inputs: { "the change": "a mother and her daughter in a kitchen, both standing" }, request: "a mother and her daughter in a kitchen, both standing", said: "I took that as a change to the last picture." });
    const d = await decideTurn({ turn, me: { name: "Picture maker", does: "makes and changes pictures" }, skills: SKILLS, ask: m.ask });
    assert.deepEqual(d, { do: "run", skill: "change-a-picture", inputs: { "the change": "a mother and her daughter in a kitchen, both standing" }, request: "a mother and her daughter in a kitchen, both standing", said: "I took that as a change to the last picture.", tries: 1, problems: [] });
    const p = m.asked[0];
    assert.match(p, /a mother and her daughter in a kitchen/, "the model reads the conversation");
    assert.match(p, /The new message:\nthey should be standing$/);
    assert.match(p, /- change-a-picture \("Change a picture"\): works on your last picture\n {2}inputs: the change \(text, required\); the picture \(document\)/);
    assert.match(p, /"do":"ask"/, "a question back is allowed in a room");
  } finally { j.close(); }
});

test("an answer in words and a question back come through as the model said them", async () => {
  const j = job();
  try {
    const turn = inRoom(j, "what colour is her sweater?");
    assert.deepEqual(await decideTurn({ turn, skills: SKILLS, ask: answers({ do: "answer", text: "Her sweater is green." }).ask }), { do: "answer", text: "Her sweater is green.", tries: 1, problems: [] });
    assert.deepEqual(await decideTurn({ turn, skills: SKILLS, ask: answers("```json\n{\"do\":\"ask\",\"question\":\"Which picture do you mean?\"}\n```").ask }), { do: "ask", question: "Which picture do you mean?", tries: 1, problems: [] });
    writeQuestion(j.dir, "Which picture do you mean?");
    assert.equal(readFileSync(join(j.dir, "question.md"), "utf8"), "Which picture do you mean?\n");
  } finally { j.close(); }
});

test("an answer that does not fit the skills is never run: one more try, then a plain line and the reasons", async () => {
  const j = job();
  try {
    const turn = inRoom(j, "do the thing");
    const good = { do: "run", skill: "make-a-picture", inputs: { "the description": "a dog" }, request: "a dog" };
    const second = answers({ do: "run", skill: "paint-a-wall", inputs: {} }, good);
    const d = await decideTurn({ turn, skills: SKILLS, ask: second.ask });
    assert.equal(d.do, "run");
    assert.equal(d.tries, 2);
    assert.deepEqual(d.problems, ['the model chose the skill "paint-a-wall", which this agent does not have']);
    const none = answers("I think you want a picture", { do: "run", skill: "make-a-picture", inputs: {} });
    const u = await decideTurn({ turn, skills: SKILLS, ask: none.ask, noun: "picture" });
    assert.equal(u.do, "unclear");
    assert.equal(u.text, unclearLine("picture"));
    assert.equal(u.tries, 2);
    assert.deepEqual(u.problems, ["the model's answer is not a JSON object", "the model chose make-a-picture and left its required input the description empty"]);
    const down = answers(new Error("503 from the model"), new Error("503 from the model"));
    assert.equal((await decideTurn({ turn, skills: SKILLS, ask: down.ask })).do, "unclear");
  } finally { j.close(); }
});

test("a process step and a one-off message with nothing before it make no call; a step may not ask", async () => {
  const j = job();
  try {
    const ctx = join(j.root, "run-context.json");
    writeFileSync(ctx, JSON.stringify({ "run-context": "v2", answers: {} }));
    const never = async () => { throw new Error("no call"); };
    const step = readTurn({ jobDir: j.dir, files: [`${ctx}::application/json`], text: "make it shorter" });
    assert.equal(step.process, true);
    assert.deepEqual(await decideTurn({ turn: step, skills: SKILLS, ask: never }), { do: "as-before" });
    const once = readTurn({ jobDir: j.dir, files: [], text: "a dog on a beach" });
    assert.equal(once.before, false);
    assert.deepEqual(await decideTurn({ turn: once, skills: SKILLS, ask: never }), { do: "as-before" });
    assert.doesNotMatch(promptFor({ turn: inRoom(j, "x"), skills: SKILLS, allowAsk: false }), /"do":"ask"/);
    // A step run in a room is decided, but may not ask its runner; its run context is never the person's file.
    const room = join(j.root, "room-conversation.md");
    writeFileSync(room, ROOM);
    const named = join(j.root, "abcd1234-step-run-context.json");
    writeFileSync(named, JSON.stringify({ "run-context": "v2" }));
    const inStep = readTurn({ jobDir: j.dir, files: [`${room}::text/markdown`, `${named}::application/vnd.agentmesh.run-context+json`], text: "x" });
    assert.deepEqual([inStep.process, inStep.before, inStep.files], [false, true, []]);
    const asks = answers({ do: "ask", question: "Which?" }, { do: "answer", text: "Done." });
    assert.deepEqual(await decideTurn({ turn: inStep, skills: SKILLS, ask: asks.ask }), { do: "answer", text: "Done.", tries: 2, problems: ["the model asked a question where none may be asked"] });
    assert.doesNotMatch(asks.asked[0], /"do":"ask"/);
    assert.deepEqual(checkDecision({ do: "ask", question: "Which?" }, SKILLS, { allowAsk: false }), { ok: false, why: "the model asked a question where none may be asked" });
  } finally { j.close(); }
});

test("outside a room, a continuing turn's conversation.json is the conversation; on a fleet adapter it and its files come among the message's files and are not the person's", () => {
  const j = job();
  try {
    const at = (ref, name) => join(j.root, `${ref.slice(-8)}-${name}`);
    const pic = at("art_0000000000pict0001", "Picture.jpg");
    writeFileSync(pic, "jpg");
    const conv = at("art_00000000conversat", "conversation.json");
    writeFileSync(conv, JSON.stringify({ format: "agentmesh-conversation-v1", turns: [
      { from: "requester", by: "Jun Park", text: "a mother and her daughter", files: [] },
      { from: "agent", text: "Here it is.", files: [{ name: "Picture.jpg", media_type: "image/jpeg", ref: "art_0000000000pict0001" }] },
    ] }));
    const sent = join(j.root, "logo.png");
    writeFileSync(sent, "png");
    const turn = readTurn({ jobDir: j.dir, files: [`${conv}::application/json`, `${pic}::image/jpeg`, `${sent}::image/png`], text: "brighter" });
    assert.equal(turn.before, true);
    assert.equal(turn.turns[1].files[0].path, pic, "a turn's file is found by its ref");
    assert.deepEqual(turn.files, [`${sent}::image/png`], "what the person sent, without the conversation and its files");
    const p = promptFor({ turn, skills: SKILLS });
    assert.match(p, /Jun Park: a mother and her daughter\n\nYou: Here it is\.\n\[attached: Picture\.jpg\]/);
    assert.equal(fileOf(`${conv}::application/json`).name, "conversation.json");
  } finally { j.close(); }
});

test("the fleet's job runner saves a file as <place>-<ref's last 8>-<name>, and the room's conversation is still found under it", () => {
  const j = job();
  try {
    const room = join(j.dir, "0-yh1NUCqA-room-conversation.md");
    writeFileSync(room, ROOM);
    const pic = join(j.dir, "1-pict0001-Picture.jpg");
    writeFileSync(pic, "jpg");
    const turn = readTurn({ jobDir: j.dir, files: [`${room}::text/markdown`, `${pic}::image/jpeg`], text: "thanks" });
    assert.equal(turn.before, true, "the room's conversation is found");
    assert.match(turn.room, /Work room: room-1/);
    assert.deepEqual(turn.files, [`${pic}::image/jpeg`]);
    assert.equal(fileOf(pic).name, "Picture.jpg");
    assert.equal(fileOf(join(j.dir, "yh1NUCqA-room-conversation.md")).name, "room-conversation.md", "the adapter's own form still reads");
    assert.equal(fileOf(join(j.dir, "3-notes.txt")).name, "3-notes.txt", "a name that only starts with a number is left as it is");
  } finally { j.close(); }
});

test("a picture to see goes as a part; a long conversation is cut at its start, and says so", () => {
  const j = job();
  try {
    const parts = promptFor({ turn: inRoom(j, "what colour is her sweater?"), skills: SKILLS, see: [{ media_type: "image/jpeg", bytes: Buffer.from("jpg") }], earlier: ["Picture.jpg, made from: a mother and her daughter in a kitchen"] });
    assert.equal(parts[0].type, "text");
    assert.match(parts[0].text, /Your own earlier outputs and the requests behind them, oldest first:\n- Picture\.jpg, made from: a mother and her daughter in a kitchen/);
    assert.deepEqual(parts[1], { type: "image", media_type: "image/jpeg", data: Buffer.from("jpg").toString("base64") });
    const long = "x".repeat(CONVERSATION_BUDGET + 10) + "the end";
    const cut = newestPart(long);
    assert.match(cut, /^\(The start of the conversation is left out here: 17 characters\. The newest part follows\.\)/);
    assert.ok(cut.endsWith("the end"));
  } finally { j.close(); }
});

test("a message about an earlier output, not the newest, is answered about that one; the model sees each by its id, and asks when it cannot tell", async () => {
  const j = job();
  try {
    const pic = (n) => ({ media_type: "image/jpeg", bytes: Buffer.from(`jpg${n}`) });
    const earlier = [
      { id: "p1", line: "Picture: Mother and daughter.jpg, made from: a mother in a green sweater and her daughter, standing", image: pic(1) },
      { id: "p2", line: "Picture: Image of a dog.jpg, made from: another of a dog", image: pic(2) },
      "How your last piece here was made: a model, to say only when asked.",
    ];
    const turn = inRoom(j, "what colour is her sweater?");
    const parts = promptFor({ turn, skills: SKILLS, earlier });
    assert.match(parts[0].text, /- \[p1\] Picture: Mother and daughter\.jpg[^\n]*\n- \[p2\] Picture: Image of a dog\.jpg[^\n]*\n- How your last piece/);
    assert.match(parts[0].text, /Attached, so you can see them, in this order: \[p1\], \[p2\]\./);
    assert.match(parts[0].text, /"about":"<the id of the earlier output/);
    assert.match(parts[0].text, /need not be the newest/);
    assert.deepEqual(parts.slice(1).map((x) => Buffer.from(x.data, "base64").toString()), ["jpg1", "jpg2"]);
    const { ask } = answers({ format: TURN_FORMAT, do: "answer", about: "p1", text: "Her sweater is green." });
    const d = await decideTurn({ turn, skills: SKILLS, earlier, ask });
    assert.deepEqual([d.do, d.about, d.text], ["answer", "p1", "Her sweater is green."]);
    const run = await decideTurn({ turn: inRoom(j, "make her sweater red"), skills: SKILLS, earlier, ask: answers({ format: TURN_FORMAT, do: "run", skill: "change-a-picture", about: "[p1]", inputs: { "the change": "make her sweater red" } }).ask });
    assert.deepEqual([run.do, run.skill, run.about], ["run", "change-a-picture", "p1"], "the id is read with or without its brackets");
    // An id that was never shown is not used: one more try, then a plain line.
    const bad = await decideTurn({ turn, skills: SKILLS, earlier, ask: answers({ format: TURN_FORMAT, do: "answer", about: "p9", text: "Green." }).ask });
    assert.equal(bad.do, "unclear");
    assert.match(bad.problems[0], /"p9", which is not one of the earlier outputs shown/);
    const q = await decideTurn({ turn: inRoom(j, "do the same with the other one"), skills: SKILLS, earlier, ask: answers({ format: TURN_FORMAT, do: "ask", question: "Which picture do you mean?" }).ask });
    assert.deepEqual([q.do, q.question], ["ask", "Which picture do you mean?"]);
    // Only the newest SEE_MAX pictures are shown; every line still is.
    const many = Array.from({ length: SEE_MAX + 2 }, (_, i) => ({ id: `p${i + 1}`, line: `Picture ${i + 1}`, image: pic(i + 1) }));
    const capped = promptFor({ turn, skills: SKILLS, earlier: many });
    assert.equal(capped.length, 1 + SEE_MAX);
    assert.equal(Buffer.from(capped[1].data, "base64").toString(), "jpg3");
    assert.match(capped[0].text, /\[p1\] Picture 1/);
    // Lines alone, as an agent without pictures keeps them, read as before.
    assert.equal(typeof promptFor({ turn, skills: SKILLS, earlier: ["Your last search: heat pumps"] }), "string");
  } finally { j.close(); }
});

test("answers are read fenced, with words around them, or not at all", () => {
  assert.deepEqual(parseAnswer('Sure: {"do":"answer","text":"Yes."} hope that helps'), { do: "answer", text: "Yes." });
  assert.deepEqual(parseAnswer({ text: '{"do":"answer","text":"Yes."}' }), { do: "answer", text: "Yes." });
  assert.equal(parseAnswer("no json here"), null);
  assert.deepEqual(checkDecision({ do: "run", skill: "Make a picture", inputs: { "The Description": "a dog", extra: "x" } }, SKILLS), { ok: true, decision: { do: "run", skill: "make-a-picture", inputs: { "the description": "a dog" }, request: "a dog", said: "" } });
  assert.equal(existsSync(join(tmpdir(), "nothing-written-here")), false);
});

test("an input the model names shortly, or leaves empty beside its whole request, is still filled", () => {
  const change = { ok: true, decision: { do: "run", skill: "change-a-picture", inputs: { "the change": "Make them stand." }, request: "Make them stand.", said: "" } };
  assert.deepEqual(checkDecision({ do: "run", skill: "change-a-picture", inputs: { change: "Make them stand." } }, SKILLS), change);
  assert.deepEqual(checkDecision({ do: "run", skill: "change-a-picture", inputs: { The_Change: "Make them stand." } }, SKILLS), change);
  assert.deepEqual(checkDecision({ do: "run", skill: "change-a-picture", inputs: {}, request: "Make them stand." }, SKILLS), change);
  assert.deepEqual(checkDecision({ do: "run", skill: "change-a-picture", inputs: { picture: "x" } }, SKILLS), { ok: false, why: "the model chose change-a-picture and left its required input the change empty" });
  assert.match(promptFor({ turn: { text: "x", room: ROOM, turns: [] }, me: { name: "Picture maker" }, skills: SKILLS }).text ?? JSON.stringify(promptFor({ turn: { text: "x", room: ROOM, turns: [] }, me: { name: "Picture maker" }, skills: SKILLS })), /each under its name exactly as listed/);
});

test("the module carries no hidden character, as the packer refuses one in a package", () => {
  const source = readFileSync(new URL("./shared/turn-step.mjs", import.meta.url), "utf8");
  const hidden = [...source].map((c, i) => [c.codePointAt(0), i]).filter(([n]) => n === 0xfeff || (n >= 0x200b && n <= 0x200f) || (n >= 0x202a && n <= 0x202e) || (n >= 0x2060 && n <= 0x2064));
  assert.deepEqual(hidden, [], "write a byte order mark or a zero-width character as an escape");
});
