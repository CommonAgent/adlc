// The live harness (harness-serve.mjs makeLive, opencode-live.mjs, the Claude
// Agent SDK's startLive; docs/harness-contract.md in the AgentMesh
// repository, rule 2): one harness while the agent is awake, one session per
// conversation, a message that continues the conversation goes into its
// session, anything else into a new one, and only the final words come back.
// The real harnesses are proved in their images by the contract check; here a
// harness stands in, so every rule of the bookkeeping has a test.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { EventEmitter } from "node:events";
import { createServer } from "node:http";
import { FILE_MAX_BYTES, unreadableWhat, FILES_DIR, SHOW_MAX_BYTES, answerOne, filesForTurn, kindOf, makeLive, mediaTypeOf, networkUp, nextTurnPrompt, saveFiles, serve, sizeWords, takeAttached, turnTiming } from "../bases/tenant-harness/harness-serve.mjs";
import { finalWordsOf, liveConfig, modelOf, partsOf, startLive as startOpencode, toConnect, warmReads } from "../bases/tenant-harness/opencode-live.mjs";
import { contentOf, inputQueue, liveSession, startLive as startSdk } from "../bases/tenant-harness/claude-agent-sdk-run.mjs";
import { timingLine } from "../http-agent.mjs";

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

// ── waking: the network first, then the first conversation's session ─────

/** The test's clock moved on a step at a time, each step's work done before the next (no reading of the machine's clock against a timer). */
async function advance(t, ms, step) {
  for (let gone = 0; gone < ms; gone += step) {
    t.mock.timers.tick(step);
    await new Promise((r) => setImmediate(r));
  }
}
/** Until something has happened, however long that takes (the test's own timeout bounds it). */
async function until(happened) {
  while (!happened()) await new Promise((r) => setImmediate(r));
}

test("the live harness waits for the tenant host's word on the network; with no word, nothing waits", async (t) => {
  const dir = tmp("network-");
  const file = join(dir, "agentmesh-network.json");
  assert.deepEqual((await networkUp({ file })).up, null, "no tenant host: no wait");
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  writeFileSync(file, JSON.stringify({ waiting: true }));
  let n = null;
  const said = networkUp({ file, everyMs: 20 }).then((x) => { n = x; });
  await advance(t, 140, 20);
  assert.equal(n, null, "still waiting while the host says it is");
  writeFileSync(file, JSON.stringify({ waiting: false, reached: true, ms: 900, tries: 4 }));
  await advance(t, 20, 20);
  await said;
  assert.deepEqual(n, { up: true, waitedMs: 160 }, "it went on at its next look after the word");
  writeFileSync(file, JSON.stringify({ waiting: true }));
  let gaveUp = null;
  const silent = networkUp({ file, everyMs: 20, waitMs: 100 }).then((x) => { gaveUp = x; });
  await advance(t, 80, 20);
  assert.equal(gaveUp, null);
  await advance(t, 20, 20);
  await silent;
  assert.deepEqual(gaveUp, { up: false, waitedMs: 100 }, "a host that never says goes on after the wait");
});

test("makeLive hands the start the network to wait on, and a turn says where its time went in numbers only", async () => {
  const env = envFor();
  let given = null;
  const s = standIn();
  const live = makeLive({ env, network: Promise.resolve({ up: true, waitedMs: 7 }), start: async (e, o) => { given = o.network; return s.start(e, o); } });
  const a = await answerOne("hi", env, { key: "k", live });
  assert.ok(given && typeof given.then === "function");
  assert.equal(live.stats.networkMs, 7);
  assert.equal(a.body.timing.session, "new");
  assert.equal(a.body.timing.first_step_ms, 1);
  assert.equal(a.body.timing.network_wait_ms, 7);
  assert.ok(Object.values(a.body.timing).every((v) => v === null || Number.isFinite(v) || /^[a-z' ]+$/.test(v)));
  assert.deepEqual(turnTiming(12.4, null, null), { turn_ms: 12, session: "run once" });
});

/** A stand-in opencode server: what startLive asks of it, recorded. */
async function fakeOpencode(mcp = {}, { slowMs = 0 } = {}) {
  const asked = [];
  let sessions = 0;
  const server = createServer((req, res) => {
    asked.push(`${req.method} ${req.url}`);
    let body = "";
    req.on("data", (d) => { body += d; }).on("end", () => {
      res.setHeader("content-type", "application/json");
      if (req.url === "/event") { res.setHeader("content-type", "text/event-stream"); res.write("\n"); return; }
      if (req.method === "POST" && req.url === "/session") { sessions += 1; res.end(JSON.stringify({ id: `ses_${sessions}` })); return; }
      if (req.url === "/mcp") { res.end(JSON.stringify(mcp)); return; }
      const m = /^\/mcp\/([^/]+)\/connect$/.exec(req.url);
      if (m) { if (mcp[m[1]].back !== false) mcp[m[1]].status = "connected"; res.end(String(mcp[m[1]].back !== false)); return; }
      if (slowMs && req.method === "POST" && req.url.endsWith("/message")) { setTimeout(() => res.end("{}"), slowMs); return; }
      res.end("{}");
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${server.address().port}`;
  const spawnImpl = () => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    setTimeout(() => child.stdout.emit("data", `opencode server listening on ${url}\n`), 5);
    return child;
  };
  return { asked, spawnImpl, close: () => { server.closeAllConnections?.(); server.close(); } };
}

const opencodeEnv = { AGENT_MODEL: "model-gateway/house-stack", MODEL_PROTOCOL: "anthropic-messages", MODEL_ENDPOINT: "http://127.0.0.1:8790", AGENT_HOME: tmp("oc-home-") };

test("opencode: the first conversation's session and opencode's lazy parts are made as it wakes, once the network is up; the first open takes that session", { timeout: 20_000 }, async () => {
  const oc = await fakeOpencode();
  let up;
  const network = new Promise((r) => { up = r; });
  const h = await startOpencode(opencodeEnv, { spawnImpl: oc.spawnImpl, bin: "opencode", network, log: () => {} });
  await new Promise((r) => setTimeout(r, 100));
  assert.ok(!oc.asked.some((a) => a.startsWith("POST /session") || a.includes("/mcp")), "nothing that reaches the MCP servers before the network is up");
  up({ up: true, waitedMs: 1 });
  const first = await h.open({ title: "conversation" });
  assert.equal(first.id, "ses_1", "the session made ahead");
  await until(() => h.warm.ms !== null);
  for (const p of warmReads(modelOf(opencodeEnv))) assert.ok(oc.asked.includes(`GET ${p}`), `read ${p} while waking`);
  assert.ok(warmReads(modelOf(opencodeEnv)).includes("/mcp") && warmReads(modelOf(opencodeEnv)).some((p) => p.startsWith("/find/file")));
  assert.equal(h.warm.reads, warmReads(modelOf(opencodeEnv)).length);
  const second = await h.open({ title: "conversation" });
  assert.equal(second.id, "ses_2", "taken once: the next conversation makes its own");
  assert.equal(oc.asked.filter((a) => a === "POST /session").length, 2);
  h.stop();
  oc.close();
});

test("opencode: a turn is not asked for with fetch, which gives up on an answer that has not begun in five minutes, and the caller's time still ends it", { timeout: 20_000 }, async () => {
  const oc = await fakeOpencode({}, { slowMs: 600 }), was = globalThis.fetch;
  globalThis.fetch = (u, ...a) => (/\/message$/.test(String(u)) ? Promise.reject(new Error("asked with fetch")) : was(u, ...a));
  try {
    const h = await startOpencode(opencodeEnv, { spawnImpl: oc.spawnImpl, bin: "opencode", network: Promise.resolve({ up: true }), log: () => {}, refreshMs: 0 });
    const s = await h.open({ title: "conversation" }), r = await s.send("take your time");
    assert.deepEqual(r.errors, []);
    const late = await s.send("too long", { timeoutMs: 150 });
    assert.equal(late.timedOut, true);
    assert.ok(oc.asked.includes("POST /session/ses_1/abort"));
    h.stop();
  } finally { globalThis.fetch = was; oc.close(); }
});

test("opencode: an MCP server that did not answer as it started is connected before the next message, and every server's tools are read again now and then", { timeout: 20_000 }, async () => {
  assert.deepEqual(toConnect({ a: { status: "failed" }, b: { status: "connected" }, c: { status: "disabled" }, d: { status: "needs_auth" } }), ["a"]);
  assert.deepEqual(toConnect({ a: { status: "failed" }, b: { status: "connected" }, c: { status: "disabled" } }, true), ["a", "b"]);
  assert.deepEqual(toConnect(null), []);
  const mcp = { systems: { status: "failed" }, other: { status: "connected" } }, oc = await fakeOpencode(mcp), lines = [];
  const h = await startOpencode(opencodeEnv, { spawnImpl: oc.spawnImpl, bin: "opencode", network: Promise.resolve({ up: true }), log: (l) => lines.push(l), refreshMs: 0 });
  const s = await h.open({ title: "conversation" });
  await s.send("hi");
  assert.equal(mcp.systems.status, "connected");
  const at = (x) => oc.asked.indexOf(x);
  assert.ok(at("POST /mcp/systems/connect") >= 0 && at("POST /mcp/systems/connect") < at("POST /session/ses_1/message"), "connected before the message goes in");
  assert.ok(!oc.asked.includes("POST /mcp/other/connect"), "one that stands is left alone");
  assert.ok(lines.some((l) => /systems had not connected; it is connected now/.test(l)));
  await s.send("again");
  assert.equal(oc.asked.filter((a) => a === "POST /mcp/systems/connect").length, 1);
  h.stop();
  oc.close();
  const later = await fakeOpencode({ systems: { status: "connected" } });
  const h2 = await startOpencode(opencodeEnv, { spawnImpl: later.spawnImpl, bin: "opencode", network: Promise.resolve({ up: true }), log: () => {}, refreshMs: 40 });
  await until(() => later.asked.includes("POST /mcp/systems/connect"));
  h2.stop();
  later.close();
});

/** A stand-in for the Agent SDK's prewarm and query: what is asked of it is
 *  recorded in `events`, and a claimed session answers each message it reads
 *  from its prompt. `setMcp: false` stands in for an SDK whose sessions
 *  cannot take servers. */
function fakeSdk(events, { setMcp = true, failOnce = [] } = {}) {
  const session = (prompt) => {
    const q = (async function* () {
      for await (const m of prompt) {
        events.push(`turn:${m.message.content}`);
        yield { type: "assistant", message: { content: [{ type: "text", text: `Answer to ${m.message.content}` }] } };
        yield { type: "result", subtype: "success", is_error: false };
      }
    })();
    let failing = [...failOnce];
    if (setMcp) q.setMcpServers = async (servers) => { events.push(`setMcpServers:${Object.keys(servers).join(",")}`); const errors = Object.fromEntries(failing.map((n) => [n, "not reached"])); failing = []; return { added: Object.keys(servers), removed: [], errors }; };
    q.close = () => events.push("close");
    return q;
  };
  return {
    query: ({ prompt, options }) => { events.push(`query:${Object.keys(options.mcpServers ?? {}).join(",")}`); return session(prompt); },
    prewarm: async ({ options }) => {
      events.push(`prewarm:${Object.keys(options.mcpServers ?? {}).join(",")}`);
      return {
        claimed: Promise.resolve({}),
        claim: ({ prompt, options: o }) => { events.push(`claim:${o.model}`); return session(prompt); },
        close: () => events.push("spare closed"),
      };
    },
  };
}
const sdkPackage = ({ mcp = true, claudePlugin = false } = {}) => {
  const pkg = tmp("sdk-pkg-");
  if (mcp) writeFileSync(join(pkg, "mcp.json"), JSON.stringify({ mcpServers: { agentmesh: { type: "http", url: "https://api.dev.agentmesh.ai/v1/mcp" } } }));
  if (claudePlugin) { mkdirSync(join(pkg, ".claude-plugin")); writeFileSync(join(pkg, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "p" })); }
  return { ANTHROPIC_BASE_URL: "http://127.0.0.1:8790", AGENT_PACKAGE: pkg, HARNESS_MODEL: "house-stack" };
};

test("Claude Agent SDK: the first spare starts at once without the MCP servers; once the network is up the first conversation is opened ahead and given them", async () => {
  const events = [];
  let up;
  const network = new Promise((r) => { up = r; });
  const laters = [];
  const h = await startSdk(sdkPackage(), { sdk: fakeSdk(events), network, log: () => {}, later: (ms, fn) => laters.push({ ms, fn }) });
  assert.deepEqual(events, ["prewarm:"], "the spare started before the network, with no server to reach");
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(events, ["prewarm:"], "nothing that reaches out before the network");
  events.push("network");
  up({ up: true, waitedMs: 4500 });
  const s = await h.open();
  assert.deepEqual(events, ["prewarm:", "network", "claim:house-stack", "setMcpServers:agentmesh"], "claimed and given its servers once the network was up, before the first message");
  const a = await s.send("Hi");
  assert.equal(a.text, "Answer to Hi");
  assert.equal(laters.length, 1, "the next spare is asked for once the first turn has ended");
  assert.equal(laters[0].ms, 2000, "a moment after it, not during it");
  assert.ok(!events.includes("prewarm:agentmesh"), "and not before");
  await s.send("Thanks");
  assert.equal(laters.length, 1, "once per session");
  laters[0].fn();
  await new Promise((r) => setImmediate(r));
  assert.equal(events.filter((e) => e === "prewarm:agentmesh").length, 1, "the next spare carries every server");
  const second = await h.open();
  assert.equal(events.at(-1), "claim:house-stack", "the next conversation claims it");
  assert.equal((await second.send("Again")).text, "Answer to Again");
  h.stop();
});

test("Claude Agent SDK: a server that did not connect ahead is asked for again when the conversation opens", async () => {
  const events = [];
  const lines = [];
  const h = await startSdk(sdkPackage(), { sdk: fakeSdk(events, { failOnce: ["agentmesh"] }), network: Promise.resolve({ up: true }), log: (l) => lines.push(l), later: () => {} });
  const s = await h.open();
  assert.deepEqual(events.filter((e) => e.startsWith("setMcpServers")), ["setMcpServers:agentmesh", "setMcpServers:agentmesh"]);
  assert.match(lines.join("\n"), /agentmesh did not connect and are asked for again when it is used/);
  assert.equal((await s.send("Hi")).text, "Answer to Hi");
  h.stop();
});

test("Claude Agent SDK: an SDK whose sessions cannot take servers starts the first conversation with them, after the network", async () => {
  const events = [];
  const h = await startSdk(sdkPackage(), { sdk: fakeSdk(events, { setMcp: false }), network: Promise.resolve({ up: true }), log: () => {}, later: () => {} });
  const s = await h.open();
  assert.deepEqual(events, ["prewarm:", "claim:house-stack", "close", "query:agentmesh"], "the claimed spare is let go and the session started with every server");
  assert.equal((await s.send("Hi")).text, "Answer to Hi");
  h.stop();
});

test("Claude Agent SDK: with no MCP servers the spare needs no network; a package made for Claude Code still waits for it", async () => {
  const events = [];
  let up;
  const never = new Promise(() => {});
  const plain = await startSdk(sdkPackage({ mcp: false }), { sdk: fakeSdk(events), network: never, log: () => {}, later: () => {} });
  assert.deepEqual(events, ["prewarm:"], "started at once, whatever the network");
  const s = await plain.open();
  assert.equal(events.at(-1), "claim:house-stack");
  assert.equal((await s.send("Hi")).text, "Answer to Hi");
  plain.stop();
  const pluginEvents = [];
  const network = new Promise((r) => { up = r; });
  const started = startSdk(sdkPackage({ claudePlugin: true }), { sdk: fakeSdk(pluginEvents), network, log: () => {}, later: () => {} });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(pluginEvents, [], "a plugin's own servers start with the process, so nothing before the network");
  pluginEvents.push("network");
  up({ up: true });
  (await started).stop();
  assert.deepEqual(pluginEvents.slice(0, 2), ["network", "prewarm:agentmesh"], "its spare after the network, with every server");
});

test("http-agent logs how long the agent's own server took, with its timing in numbers and plain words only", () => {
  const lines = [];
  timingLine(1234.4, { turn_ms: 1200, first_step_ms: 640, session: "new", leaked: "the person's words: Hi!", "Bad Key": 3, nested: { a: 1 } }, (l) => lines.push(l));
  const m = JSON.parse(lines[0]);
  assert.equal(m.severity, "INFO");
  assert.equal(m.message, "[http-agent] the agent's own server answered in 1234 ms (turn_ms 1200, first_step_ms 640, session new)");
  timingLine(10, undefined, (l) => lines.push(l));
  assert.equal(JSON.parse(lines[1]).message, "[http-agent] the agent's own server answered in 10 ms");
});

// ── the files a message carries (harness-serve.mjs /attach) ─────────────────

const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8cfc0f01f0005000201a5b1e8a30000000049454e44ae426082", "hex");
const fileRec = (dir, name, bytes, media_type) => saveFiles(dir, [{ name, media_type, bytes }])[0];

test("files are saved in the workspace under their own names, a number in front when the name is taken, and one too large is not saved", () => {
  const home = tmp("files-");
  const a = saveFiles(home, [{ name: "meme.jpg", media_type: "image/jpeg", bytes: Buffer.from("one") }, { name: "meme.jpg", media_type: "", bytes: Buffer.from("two") }]);
  assert.deepEqual(a.map((f) => basename(f.path)), ["meme.jpg", "2-meme.jpg"]);
  assert.equal(readFileSync(a[1].path, "utf8"), "two");
  assert.equal(a[1].media_type, "image/jpeg", "a file sent with no type is known by its name");
  assert.equal(a[0].kind, "picture");
  const later = saveFiles(home, [{ name: "meme.jpg", media_type: "image/jpeg", bytes: Buffer.from("three") }]);
  assert.equal(basename(later[0].path), "3-meme.jpg", "an earlier message's file is never overwritten");
  assert.equal(readFileSync(a[0].path, "utf8"), "one");
  const big = saveFiles(home, [{ name: "huge.zip", media_type: "application/zip", bytes: Buffer.alloc(FILE_MAX_BYTES + 1) }])[0];
  assert.equal(big.error, "too large");
  assert.equal(existsSync(big.path), false);
  assert.deepEqual(["report.pdf", "notes.csv", "a.json", "deck.pptx", "x.svg"].map((n) => kindOf(mediaTypeOf(n, ""))), ["pdf", "text", "text", "other", "text"]);
});

test("the words' last line names the files /attach saved; it is taken off only when every file it names is one", () => {
  const pending = new Map([["/w/files/a.png", { path: "/w/files/a.png" }], ["/w/files/b.pdf", { path: "/w/files/b.pdf" }]]);
  const t = takeAttached("what is this?\n\nAttached files: /w/files/a.png, /w/files/b.pdf", pending);
  assert.equal(t.text, "what is this?");
  assert.deepEqual(t.files.map((f) => f.path), ["/w/files/a.png", "/w/files/b.pdf"]);
  assert.equal(pending.size, 0, "each file goes with one message");
  const alone = takeAttached("Attached file: /w/files/c.png", new Map([["/w/files/c.png", { path: "/w/files/c.png" }]]));
  assert.equal(alone.text, "");
  assert.equal(alone.files.length, 1);
  const theirs = takeAttached("my list\n\nAttached file: /etc/passwd", new Map());
  assert.equal(theirs.text, "my list\n\nAttached file: /etc/passwd", "a line naming no saved file is the person's words");
  assert.equal(theirs.files.length, 0);
});

test("a turn is told about each file: pictures and PDFs attached up to the most, a large PDF's text, text to read, the rest unreadable, each one not given said in a line", () => {
  const home = tmp("files-");
  const pic = fileRec(home, "meme.png", PNG, "image/png");
  const pdf = fileRec(home, "small.pdf", Buffer.from("%PDF-1.4 small"), "application/pdf");
  const bigPdf = fileRec(home, "big.pdf", Buffer.alloc(2000, 1), "application/pdf");
  const bigPic = fileRec(home, "photo.jpg", Buffer.alloc(3000, 1), "image/jpeg");
  const txt = fileRec(home, "notes.txt", Buffer.from("hello"), "text/plain");
  const deck = fileRec(home, "deck.pptx", Buffer.from("PK"), "application/vnd.openxmlformats-officedocument.presentationml.presentation");
  const ft = filesForTurn([pic, pdf, bigPdf, bigPic, txt, deck], { showMax: 1000, textOf: (p) => (p.endsWith("big.pdf") ? `${p}.txt` : null) });
  assert.deepEqual(ft.shown.map((f) => [f.name, f.media_type]), [["meme.png", "image/png"], ["small.pdf", "application/pdf"]]);
  assert.equal(ft.shown[0].data, PNG.toString("base64"));
  assert.equal(ft.shownBytes, PNG.length + 14);
  const words = ft.lines.join("\n");
  assert.match(words, new RegExp(`${pic.path.replace(/\\/g, "\\\\")}, a picture \\(\\d+ bytes\\): attached to this message, so you can see it here`));
  assert.match(words, /its text was taken out into .*big\.pdf\.txt\. Read that with your read tool/);
  assert.match(words, /photo\.jpg, a picture \(3 KB\): too large to give you here, so you cannot see it/);
  assert.match(words, /notes\.txt, text \(5 bytes\): read it with your read tool/);
  assert.match(words, /deck\.pptx \(2 bytes\): a PowerPoint presentation, which you cannot open here\. Tell the person plainly/);
  assert.match(words, /never ask for them to be sent or described again/);
  assert.deepEqual(ft.notes, [
    "photo.jpg is 3 KB, more than the 1000 bytes a picture may be for the agent to see it, so it did not see it.",
  ]);
  const once = filesForTurn([pic], { attach: false });
  assert.equal(once.shown.length, 0, "run once, the prompt carries words only");
  assert.match(once.lines.join("\n"), /open it with your read tool to see it/);
  assert.equal(sizeWords(400 * 1024), "400 KB");
  assert.equal(SHOW_MAX_BYTES, 400 * 1024);
});

test("a message's pictures go into the session's turn with its words; a reply says which files the agent was not given; one that would take the session over the most opens a new session", async () => {
  const env = envFor({ HARNESS_CHAT: "1", HARNESS_SHOW_MAX_BYTES: String(PNG.length * 2 + 10) });
  const home = tmp("files-");
  const s = standIn(() => ({ ok: true, text: "A small picture." }));
  const live = makeLive({ env, start: s.start });
  const pic = fileRec(home, "meme.png", PNG, "image/png");
  const deck = fileRec(home, "deck.pptx", Buffer.from("PK"), "");
  const a = await answerOne("what is this?", env, { key: "k", live, files: [pic, deck] });
  const sent = s.log.prompts[0].prompt;
  assert.equal(typeof sent, "object");
  assert.deepEqual(sent.files, [{ name: "meme.png", media_type: "image/png", data: PNG.toString("base64") }]);
  assert.match(sent.text, /Files sent with this message, saved in your workspace under their own names:[\s\S]*The person's new message:\nwhat is this\?$/);
  assert.equal(a.body.reply, "A small picture.", "the reply gets no fixed line about the deck: the agent says it, from the turn's instructions");
  assert.match(sent.text, /deck\.pptx \(2 bytes\): a PowerPoint presentation, which you cannot open here\. Tell the person plainly in your answer, naming the file, that you cannot open it/);
  const pic2 = fileRec(home, "meme.png", PNG, "image/png");
  await answerOne("and this?", env, { key: "k", live, conversation: conv("what is this?", "A small picture."), files: [pic2] });
  assert.equal(s.log.prompts[1].session, 1, "two pictures fit the session");
  const pic3 = fileRec(home, "meme.png", PNG, "image/png");
  await answerOne("and this one?", env, { key: "k", live, conversation: conv("what is this?", "A small picture.", "and this?", "Another."), files: [pic3] });
  assert.equal(s.log.prompts[2].session, 2, "a third would take the session over the most: a new session, given the conversation so far");
  assert.match(s.log.prompts[2].prompt.text, /conversation so far/);
  const none = await answerOne("hi", env, { key: "j", live });
  assert.equal(typeof s.log.prompts.at(-1).prompt, "string", "a message of words alone is words");
  assert.equal(none.body.reply, "A small picture.");
  await live.stop();
});

test("harness-serve takes the files on /attach, and the message that names them carries them into the turn", async () => {
  const root = tmp("serve-files-");
  const bin = join(root, "harness.mjs");
  // Run once (no live harness here): the harness prints the prompt's file lines back.
  writeFileSync(bin, "const p = process.argv[2]; process.stdout.write(p.split('\\n').filter((l) => l.startsWith('- ')).join('\\n'));\n");
  const env = { ...envFor(), AGENT_HARNESS_BIN: bin, HARNESS_JOBS: join(root, "jobs"), HARNESS_PORT: String(20000 + Math.floor(Math.random() * 20000)) };
  const server = serve(env);
  await new Promise((r) => server.once("listening", r));
  const base = `http://127.0.0.1:${env.HARNESS_PORT}`;
  try {
    const form = new FormData();
    form.append("file", new Blob([PNG], { type: "image/png" }), "meme.png");
    form.append("file", new Blob(["a,b\n1,2\n"], { type: "text/csv" }), "sheet.csv");
    const at = await fetch(`${base}/attach`, { method: "POST", body: form });
    assert.equal(at.status, 200);
    const { files } = await at.json();
    assert.deepEqual(files.map((f) => basename(f)), ["meme.png", "sheet.csv"]);
    assert.ok(files[0].startsWith(join(root, "jobs", "home", FILES_DIR)), "in the harness's workspace");
    assert.deepEqual(readFileSync(files[0]), PNG);
    const m = await fetch(`${base}/message`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: `Attached files: ${files.join(", ")}` }) });
    assert.equal(m.status, 200);
    const reply = (await m.json()).reply;
    assert.match(reply, /meme\.png, a picture \(\d+ bytes\): open it with your read tool to see it/);
    assert.match(reply, /sheet\.csv, text \(8 bytes\): read it with your read tool/);
    const again = await fetch(`${base}/message`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: `Attached files: ${files.join(", ")}` }) });
    assert.doesNotMatch((await again.json()).reply, /read tool/, "a file goes with one message only");
  } finally {
    server.close();
  }
});

test("opencode and the Claude Agent SDK each put a turn's pictures and PDFs in front of the model in their own shape", () => {
  const prompt = { text: "look", files: [{ name: "a.png", media_type: "image/png", data: "QUJD" }, { name: "r.pdf", media_type: "application/pdf", data: "UERG" }] };
  assert.deepEqual(partsOf("hi"), [{ type: "text", text: "hi" }]);
  assert.deepEqual(partsOf(prompt), [
    { type: "text", text: "look" },
    { type: "file", mime: "image/png", filename: "a.png", url: "data:image/png;base64,QUJD" },
    { type: "file", mime: "application/pdf", filename: "r.pdf", url: "data:application/pdf;base64,UERG" },
  ]);
  assert.equal(contentOf("hi"), "hi");
  assert.deepEqual(JSON.parse(JSON.stringify(contentOf(prompt))), [
    { type: "text", text: "look" },
    { type: "image", source: { type: "base64", media_type: "image/png", data: "QUJD" } },
    { type: "document", source: { type: "base64", media_type: "application/pdf", data: "UERG" }, title: "r.pdf" },
  ]);
  const c = liveConfig({ AGENT_MODEL: "model-gateway/house-stack", MODEL_ENDPOINT: "http://127.0.0.1:8790", MODEL_PROTOCOL: "anthropic-messages" });
  assert.deepEqual(c.provider["model-gateway"].models["house-stack"].modalities, { input: ["text", "image", "pdf"], output: ["text"] }, "opencode is told its model reads pictures and PDFs");
});

test("a new session is given the pictures the earlier turns carried, newest first, within the most; the person's new files come first", async () => {
  const env = envFor({ HARNESS_CHAT: "1" });
  const home = tmp("files-");
  const meme = join(home, "meme.jpg");
  writeFileSync(meme, PNG);
  const s = standIn(() => ({ ok: true, text: "A cat in sunglasses." }));
  const live = makeLive({ env, start: s.start });
  const conversation = { format: "agentmesh-conversation-v1", turns: [
    { from: "requester", text: "make a meme", files: [] },
    { from: "agent", text: "Media Maker answered.", files: [{ name: "Meme: Deal with it.jpg", media_type: "image/jpeg", path: meme }] },
  ] };
  await answerOne("Describe the picture Media Maker made.", env, { key: "k", live, conversation });
  const seed = s.log.prompts[0].prompt;
  assert.deepEqual(seed.files.map((f) => [f.name, f.media_type, f.data]), [["Meme: Deal with it.jpg", "image/jpeg", PNG.toString("base64")]]);
  assert.match(seed.text, /Files the earlier turns of this conversation carried, newest first[\s\S]*2-Meme_Deal_with_it\.jpg, a picture \(\d+ bytes\): attached to this message[\s\S]*The person's new message:/);
  const next = await answerOne("Thanks!", env, { key: "k", live, conversation: { ...conversation, turns: [...conversation.turns, { from: "requester", text: "Describe the picture Media Maker made.", files: [] }, { from: "agent", text: "A cat in sunglasses.", files: [] }] } });
  assert.equal(s.log.prompts[1].session, 1, "the session goes on");
  assert.equal(typeof s.log.prompts[1].prompt, "string", "a session that has seen the picture is not given it again");
  assert.equal(next.status, 200);
  await live.stop();
});

/** A ZIP of the given names, stored with no compression (enough for its listing). */
function zipOf(names) {
  const locals = [], centrals = [];
  let offset = 0;
  for (const name of names) {
    const nb = Buffer.from(name), data = Buffer.from("x");
    const l = Buffer.alloc(30); l.writeUInt32LE(0x04034b50, 0); l.writeUInt32LE(1, 18); l.writeUInt32LE(1, 22); l.writeUInt16LE(nb.length, 26);
    const c = Buffer.alloc(46); c.writeUInt32LE(0x02014b50, 0); c.writeUInt32LE(1, 20); c.writeUInt32LE(1, 24); c.writeUInt16LE(nb.length, 28); c.writeUInt32LE(offset, 42);
    locals.push(l, nb, data); centrals.push(c, nb); offset += 30 + nb.length + 1;
  }
  const cd = Buffer.concat(centrals), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(names.length, 8); end.writeUInt16LE(names.length, 10); end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

test("a file the harness cannot open is named for what it is, with its full name, never as a bare 'could not be opened'", () => {
  const home = tmp("files-");
  const pics = fileRec(home, "pictures.zip", zipOf(Array.from({ length: 12 }, (_, i) => `figure-${i + 1}.png`)), "application/zip");
  const mixed = fileRec(home, "bundle.zip", zipOf(["a.png", "notes.txt", "folder/"]), "");
  const one = fileRec(home, "one.zip", zipOf(["only.jpg"]), "application/zip");
  const broken = fileRec(home, "broken.zip", Buffer.from("not a zip"), "application/zip");
  const song = fileRec(home, "song.mp3", Buffer.from("ID3"), "audio/mpeg");
  const odd = fileRec(home, "thing.bin", Buffer.from("x"), "");
  assert.equal(unreadableWhat(pics), "an archive of 12 pictures");
  assert.equal(unreadableWhat(mixed), "an archive of 2 files");
  assert.equal(unreadableWhat(one), "an archive of 1 picture");
  assert.equal(unreadableWhat(broken), "an archive");
  assert.equal(unreadableWhat(song), "an audio recording");
  const ft = filesForTurn([pics, mixed, song, odd]);
  assert.deepEqual(ft.notes, [], "nothing is appended to the reply: the turn's instructions carry the reason");
  assert.match(ft.lines.join("\n"), /pictures\.zip \(\d+ (?:bytes|KB)\): an archive of 12 pictures, which you cannot open here\. Tell the person plainly/);
  assert.match(ft.lines.join("\n"), /bundle\.zip \(\d+ (?:bytes|KB)\): an archive of 2 files, which you cannot open here\./);
  assert.match(ft.lines.join("\n"), /song\.mp3 \(\d+ (?:bytes|KB)\): an audio recording, which you cannot open here\./);
  assert.match(ft.lines.join("\n"), /thing\.bin \(\d+ (?:bytes|KB)\): a file of a kind that cannot be opened here\./);
  assert.equal(mediaTypeOf("pictures.zip", ""), "application/zip");
});
