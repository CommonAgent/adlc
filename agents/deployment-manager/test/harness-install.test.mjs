// The deployer interface's v4 ticket and register exchanges
// (harness-install.mjs). What is pinned: nothing goes anywhere without a
// signed admission record that lets this agent, at this version, in to go
// live by this exchange's way in, signed by a pinned admission controller key;
// a ticket goes only into a harness Inspect reads as a native fit (Kept or
// Partly), and only where this file has install steps; the ticket carries no
// secret and names the exact commit; a registration installs nothing and is
// registered by the platform from the request it keeps; and every act,
// refusals too, ends in a signed record.
import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign as edSign } from "node:crypto";
import {
  admissionKeys, admissionRefusal, cardRefusal, fitRefusal, harnessTicket, marketplaceEntry, nkeyPublic,
  registerRemote, repositoryAddress, signatureVerifies, skillFolders, ticketFor, RECIPES,
} from "../harness-install.mjs";
import { canonical } from "../service.mjs";

const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
function b32(bytes) {
  let bits = 0, value = 0, out = "";
  for (const b of bytes) {
    value = (value << 8) | b; bits += 8;
    while (bits >= 5) { out += B32[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}
function crc16(bytes) {
  let crc = 0;
  for (const b of bytes) { crc ^= b << 8; for (let i = 0; i < 8; i++) crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff; }
  return crc;
}
/** A user nkey and a signer for it, from node's own Ed25519. */
function keypair() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const raw = publicKey.export({ format: "der", type: "spki" }).subarray(12);
  const body = Buffer.concat([Buffer.from([20 << 3]), raw]);
  const crc = Buffer.alloc(2); crc.writeUInt16LE(crc16(body));
  return { key: b32(Buffer.concat([body, crc])), sign: (m) => edSign(null, Buffer.from(m, "utf8"), privateKey).toString("base64") };
}

const CHECKER = keypair();
const OTHER = keypair();
const DM = keypair();
const COMMIT = "8b2c4a6491fd388f63f5ec84e8a9e78def592e4f";
const AGENT = { repository: "github.com/vercel/vercel-plugin", commit: COMMIT, name: "vercel-plugin", kind: "plugin" };
const TAG = "agent-admission-record-v1";

function admission(over = {}, by = CHECKER) {
  const rec = {
    request: "REQ-AG-2026-0101", agent: "github.com/vercel/vercel-plugin", agent_version: COMMIT, asked_by: "a@example.com",
    asked_on: "2026-11-28", work: "deploys", owner: "a@example.com", runs_in: "code_the_company_controls",
    admitted_for: "live", decision: "let_in", decided_by: "a@example.com", decided_on: "2026-11-28",
    way_in: "adapter", rules: ["reaches only Vercel"], let_in_on: "2026-11-28", ...over,
  };
  const body = { ...rec };
  delete body.signatures;
  return { ...rec, signatures: [{ tag: TAG, by: by.key, sig: by.sign(`${TAG}\n${canonical(body)}`), alg: "ed25519" }] };
}

const READING = { harness: "claude-code", name: "Claude Code", takes: "Installs as it is, as a Claude Code plugin", lines: [{ capability: "plugins", state: "kept" }, { capability: "skills", state: "kept" }] };
const MARKET = JSON.stringify({ name: "vercel", plugins: [{ name: "vercel-plugin", source: "./" }] });

function deps(over = {}) {
  const saved = [];
  const calls = [];
  return {
    saved, calls,
    env: {},
    now: () => "2026-11-28T20:00:00Z",
    signer: () => ({ by: DM.key, sign: DM.sign }),
    bearer: () => "executor-token",
    settings: { control: "https://app.example/v1" },
    saveRecord: (name, act, doc) => saved.push({ name, act, doc }),
    fetch: async (url, opts) => {
      calls.push({ url, opts });
      if (url.includes("raw.githubusercontent.com")) return { ok: true, status: 200, text: async () => MARKET };
      if (url.includes("api.github.com")) return { ok: true, status: 200, json: async () => ({ tree: [{ type: "blob", path: "skills/pdf/SKILL.md" }, { type: "blob", path: "skills/docx/SKILL.md" }, { type: "blob", path: "README.md" }] }) };
      if (url.endsWith("/agent-card.json")) return { ok: true, status: 200, text: async () => JSON.stringify({ name: "Remote helper", url: "https://remote.example/a2a", skills: [] }) };
      if (url.endsWith("/attach")) return { ok: true, status: 200, json: async () => ({ attachment: "att_1", agent_key: OTHER.key }) };
      return { ok: false, status: 404, text: async () => "", json: async () => ({}) };
    },
    ...over,
  };
}

const ticketArgs = (over = {}) => ({ request_id: "dr_TICKET0001", harness: "claude-code", agent: AGENT, admission: admission(), admission_keys: [CHECKER.key], reading: READING, handle: "vercel-plugin.a@example.com", instructed_by: "a@example.com", ...over });

test("a user nkey reads back to its Ed25519 key, and a signature verifies only under it", () => {
  assert.equal(nkeyPublic(CHECKER.key)?.length, 32);
  assert.equal(nkeyPublic("UNOTAKEY"), null);
  const sig = CHECKER.sign("hello");
  assert.equal(signatureVerifies(CHECKER.key, "hello", sig), true);
  assert.equal(signatureVerifies(OTHER.key, "hello", sig), false);
  assert.equal(signatureVerifies(CHECKER.key, "hello!", sig), false);
});

test("the host's admission controller keys stand over the control plane's", () => {
  assert.deepEqual(admissionKeys({ DM_ADMISSION_KEYS: `${OTHER.key}, junk` }, [CHECKER.key]), [OTHER.key]);
  assert.deepEqual(admissionKeys({}, [CHECKER.key, "nope"]), [CHECKER.key]);
  assert.deepEqual(admissionKeys({}, undefined), []);
});

test("an admission lets the agent in only to go live, by this way in, for this agent and version, signed by a pinned key", () => {
  const want = { way: "adapter", agent: AGENT, keys: [CHECKER.key] };
  assert.equal(admissionRefusal(admission(), want), null);
  assert.equal(admissionRefusal(admission({ agent: "https://github.com/Vercel/vercel-plugin", agent_version: COMMIT.slice(0, 7) }), want), null);
  assert.match(admissionRefusal(null, want), /no admission record/);
  assert.match(admissionRefusal(admission({ decision: "turned_away" }), want), /did not let the agent in/);
  assert.match(admissionRefusal(admission({ admitted_for: "trial" }), want), /for a trial, not to go live/);
  assert.match(admissionRefusal(admission({ way_in: "a2a_attachment" }), want), /way in a2a_attachment, not adapter/);
  assert.match(admissionRefusal(admission({ agent: "github.com/someone/else" }), want), /is for github.com\/someone\/else/);
  assert.match(admissionRefusal(admission({ agent_version: "0000000" }), want), /covers version 0000000/);
  assert.match(admissionRefusal(admission({}, OTHER), want), /not signed by an admission controller/);
  assert.match(admissionRefusal(admission(), { ...want, keys: [] }), /pins no admission controller key/);
  const tampered = { ...admission(), way_in: "adapter", rules: ["reaches everything"] };
  assert.match(admissionRefusal(tampered, want), /not signed/);
});

test("the platform's form, the record under admission with its rules check, signed over the two together, is read the same", () => {
  const rec = { ...admission() };
  delete rec.signatures;
  const checks = [{ rule: "no-secrets", result: "passed" }];
  const T = "agentmesh.agent-admission.v1";
  const parts = { admission: rec, checks, signatures: [{ tag: T, by: CHECKER.key, sig: CHECKER.sign(`${T}\n${canonical({ admission: rec, checks })}`), alg: "ed25519" }] };
  const want = { way: "adapter", agent: AGENT, keys: [CHECKER.key] };
  assert.equal(admissionRefusal(parts, want), null);
  assert.match(admissionRefusal({ ...parts, checks: [{ rule: "no-secrets", result: "failed" }] }, want), /not signed/);
  assert.match(admissionRefusal({ ...parts, admission: { ...rec, admitted_for: "trial" } }, want), /for a trial/);
});

test("a harness fits only where Inspect reads the plugin, or a skills repository's skills, as kept or partly", () => {
  assert.equal(fitRefusal(READING, "plugin", "claude-code"), null);
  assert.equal(fitRefusal({ ...READING, lines: [{ capability: "plugins", state: "partly" }] }, "plugin", "claude-code"), null);
  assert.match(fitRefusal({ ...READING, harness: "opencode", name: "opencode", lines: [{ capability: "plugins", state: "lost" }] }, "plugin", "opencode"), /opencode is not a native fit for it: Inspect reads its plugin there as lost.*ports nothing/);
  assert.match(fitRefusal(null, "plugin", "cursor"), /no reading of cursor/);
  assert.match(fitRefusal(READING, "plugin", "opencode"), /no reading of/);
  assert.equal(fitRefusal({ harness: "opencode", name: "opencode", lines: [{ capability: "skills", state: "kept" }] }, "skills", "opencode"), null);
});

test("the marketplace entry gives the one plugin, or the one named, and refuses in words otherwise", () => {
  assert.deepEqual(marketplaceEntry(MARKET), { ok: true, marketplace: "vercel", plugin: "vercel-plugin" });
  const two = JSON.stringify({ name: "anthropic-agent-skills", plugins: [{ name: "document-skills" }, { name: "example-skills" }] });
  assert.match(marketplaceEntry(two).why, /lists 2 plugins/);
  assert.deepEqual(marketplaceEntry(two, "document-skills"), { ok: true, marketplace: "anthropic-agent-skills", plugin: "document-skills" });
  assert.match(marketplaceEntry(two, "nope").why, /not nope/);
  assert.match(marketplaceEntry("{").why, /not JSON/);
});

test("skill folders come from the git tree, every folder with a SKILL.md", () => {
  assert.deepEqual(skillFolders([{ type: "blob", path: "skills/pdf/SKILL.md" }, { type: "blob", path: "SKILL.md" }, { type: "tree", path: "skills/x/SKILL.md" }, { type: "blob", path: "a/b/../SKILL.md" }]), ["skills/pdf"]);
});

test("a Claude Code ticket names the exact commit, installs at project scope, and carries no secret", () => {
  const t = ticketFor({ harness: "claude-code", admission: "REQ-1", handle: "h", repository: "github.com/vercel/vercel-plugin", commit: COMMIT, marketplace: "vercel", plugin: "vercel-plugin" });
  assert.equal(t.command, "npx {{adapter}} install {{agent_key}}");
  assert.equal(t.steps[0].run, `claude plugin marketplace add vercel/vercel-plugin#${COMMIT} --scope project`);
  assert.equal(t.steps[1].run, "claude plugin install vercel-plugin@vercel --scope project");
  assert.equal(t.steps[2].run, 'npx {{adapter}} up {{agent_key}} --admission REQ-1 --harness claude-code --cmd "claude -p"');
  assert.equal(t.brain, RECIPES["claude-code"].brain);
  assert.doesNotMatch(JSON.stringify(t), /am_[A-Za-z0-9_-]{8,}/);
});

test("ticket: a fitting harness with a signed live admission gives a ticket and a signed record that installed nothing", async () => {
  const d = deps();
  const r = await harnessTicket(ticketArgs(), d);
  assert.equal(r.ok, true, r.error);
  assert.equal(r.act, "ticket");
  assert.equal(r.ticket.plugin, "vercel-plugin");
  assert.equal(r.ticket.marketplace, "vercel");
  assert.equal(r.ticket.admission, "REQ-AG-2026-0101");
  assert.ok(d.calls[0].url.includes(`/vercel/vercel-plugin/${COMMIT}/.claude-plugin/marketplace.json`));
  assert.equal(r.record.act, "ticket");
  assert.deepEqual(r.record.installed, []);
  assert.equal(r.record.target.harness, "claude-code");
  assert.equal(r.record.signatures[0].by, DM.key);
  const body = { ...r.record }; delete body.signatures;
  assert.ok(signatureVerifies(DM.key, `agent-deployment-record-v1\n${canonical(body)}`, r.record.signatures[0].sig));
  assert.equal(d.saved[0].act, "ticket");
});

test("ticket: without an admission record it refuses, signed, and reads nothing from GitHub", async () => {
  const d = deps();
  const r = await harnessTicket(ticketArgs({ admission: null }), d);
  assert.equal(r.ok, false);
  assert.equal(r.step, "admission");
  assert.match(r.error, /no admission record/);
  assert.equal(r.record.act, "refuse");
  assert.equal(r.record.refused.attempted, "ticket");
  assert.equal(r.record.signatures.length, 1);
  assert.equal(d.calls.length, 0);
});

test("ticket: an admission for the platform's way in, or a trial, does not open a harness", async () => {
  assert.equal((await harnessTicket(ticketArgs({ admission: admission({ way_in: "package_maker" }) }), deps())).step, "admission");
  assert.equal((await harnessTicket(ticketArgs({ admission: admission({ admitted_for: "trial" }) }), deps())).step, "admission");
});

test("ticket: a harness that is not a native fit, or has no install steps here, is refused in words", async () => {
  const lost = await harnessTicket(ticketArgs({ harness: "opencode", reading: { harness: "opencode", name: "opencode", lines: [{ capability: "plugins", state: "lost" }] } }), deps());
  assert.equal(lost.step, "harness");
  assert.match(lost.error, /not a native fit/);
  const cursor = await harnessTicket(ticketArgs({ harness: "cursor", reading: { harness: "cursor", name: "Cursor", lines: [{ capability: "plugins", state: "kept" }] } }), deps());
  assert.equal(cursor.step, "harness");
  assert.match(cursor.error, /no install steps for Cursor/);
});

test("ticket: a repository with no marketplace entry at the commit has nothing for Claude Code", async () => {
  const d = deps({ fetch: async () => ({ ok: false, status: 404 }) });
  const r = await harnessTicket(ticketArgs(), d);
  assert.equal(r.step, "source");
  assert.match(r.error, /no Claude Code marketplace entry/);
});

test("ticket: opencode takes a skills repository's skills, copied where it reads them", async () => {
  const r = await harnessTicket(ticketArgs({ harness: "opencode", agent: { ...AGENT, kind: "skills" }, reading: { harness: "opencode", name: "opencode", lines: [{ capability: "skills", state: "kept" }] } }), deps());
  assert.equal(r.ok, true, r.error);
  assert.deepEqual(r.ticket.skills, ["skills/docx", "skills/pdf"]);
  assert.equal(r.ticket.into, ".opencode/skills");
});

test("ticket: the request must name a full commit and what Inspect read it as", async () => {
  assert.equal((await harnessTicket(ticketArgs({ agent: { ...AGENT, commit: "abc1234" } }), deps())).step, "validate");
  assert.equal((await harnessTicket(ticketArgs({ agent: { ...AGENT, kind: undefined } }), deps())).step, "validate");
});

const regArgs = (over = {}) => ({ request_id: "dr_REGISTER01", card_url: "https://remote.example/agent-card.json", agent: { name: "https://remote.example/agent-card.json" }, admission: admission({ agent: "https://remote.example/agent-card.json", agent_version: "1.0.0", way_in: "a2a_attachment", runs_in: "remote_service" }), admission_keys: [CHECKER.key], ...over });

test("register: the card is read, the platform registers it from its own request, and the record says nothing was installed", async () => {
  const d = deps();
  const r = await registerRemote({ ...regArgs(), agent: { name: "https://remote.example/agent-card.json", version: "1.0.0" } }, d);
  assert.equal(r.ok, true, r.error);
  assert.equal(r.attachment, "att_1");
  const attach = d.calls.find((c) => c.url.endsWith("/attach"));
  assert.equal(attach.url, "https://app.example/v1/deploy-requests/dr_REGISTER01/attach");
  assert.equal(attach.opts.headers.authorization, "Bearer executor-token");
  assert.deepEqual(Object.keys(JSON.parse(attach.opts.body)), ["card_sha256"]);
  assert.equal(r.record.act, "register");
  assert.deepEqual(r.record.installed, []);
  assert.equal(r.record.card.name, "Remote helper");
});

test("register: no admission, or one for a harness, registers nothing", async () => {
  const d = deps();
  const none = await registerRemote(regArgs({ admission: null }), d);
  assert.equal(none.step, "admission");
  assert.equal(d.calls.length, 0);
  const wrong = await registerRemote({ ...regArgs({ admission: admission({ agent: "https://remote.example/agent-card.json", agent_version: "1.0.0", way_in: "adapter" }) }), agent: { name: "https://remote.example/agent-card.json", version: "1.0.0" } }, deps());
  assert.equal(wrong.step, "admission");
  assert.match(wrong.error, /not a2a_attachment/);
});

test("register: a card without a name or an https address is not registered", () => {
  assert.match(cardRefusal({ url: "https://x" }), /no name/);
  assert.match(cardRefusal({ name: "x", url: "http://x" }), /no https address/);
  assert.equal(cardRefusal({ name: "x", supportedInterfaces: [{ url: "https://x/a2a" }] }), null);
});

test("repository addresses are spelled one way", () => {
  assert.equal(repositoryAddress("https://github.com/Vercel/vercel-plugin.git"), "github.com/vercel/vercel-plugin");
  assert.equal(repositoryAddress("gitlab.com/x/y"), null);
});
