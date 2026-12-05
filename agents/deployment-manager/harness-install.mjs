// Two of the deployer interface's v4 exchanges (agentroles.ai/deployer.html),
// for an agent the organization has admitted to go live:
//
//   ticket    deploy into a harness the organization runs in its own
//             environment, with the AgentMesh Adapter beside it. Nothing is
//             installed from here: the answer is an install ticket, the
//             exact steps to run there, and the signed record says so. The
//             adapter, run from the ticket, puts the agent on the mesh under
//             the admission's request, which is how the platform learns the
//             install happened.
//   register  register this remote agent: its A2A agent card is registered
//             where the admission says (AgentMesh's A2A attachments), and
//             nothing is installed anywhere.
//
// Each goes only where a signed admission record lets the agent go
// (ops.agent-admission 1.1.0, agentcatalog.com): decision let_in,
// admitted_for live, and the way in this exchange carries out (`adapter` for
// a ticket, `a2a_attachment` for a registration), for this agent at this
// version, signed by an admission controller key this environment pins. Without
// one it refuses, and the refusal is signed like any other act.
//
// A ticket goes only into a harness the agent already supports, as Inspect's
// reading of that harness says (Kept or Partly for the plugin or its skills).
// Nothing is translated or ported: a harness that is not a native fit is
// refused in words, and so is one this file has no install steps for.
//
// The ticket carries no secret. Where the adapter's agent key goes it says
// {{agent_key}}, and where the adapter's own address goes {{adapter}}: the
// platform fills both in, for the person who asked, when it shows the steps.
//
// Usage (one JSON line out, success or refusal alike):
//   node deploymgr-harness.mjs ticket <argfile>
//   node deploymgr-harness.mjs register <argfile>
import { createPublicKey, createHash, verify as edVerify } from "node:crypto";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const service = await import(new URL("./deploymgr-service.mjs", import.meta.url).href)
  .catch(() => import(new URL("./service.mjs", import.meta.url).href));
const { canonical, signRecord, TAG } = service;

// ── the admission record ──────────────────────────────────────────────────

/** The way in each exchange carries out (ops.agent-admission `way_in`). */
export const WAY_FOR = { ticket: "adapter", register: "a2a_attachment" };

const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const NKEY_USER_RE = /^U[A-Z2-7]{55}$/;

function base32Decode(s) {
  let bits = 0, value = 0;
  const out = [];
  for (const ch of s) {
    const i = B32.indexOf(ch);
    if (i < 0) throw new Error("not base32");
    value = (value << 5) | i;
    bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 0xff); bits -= 8; }
  }
  return Buffer.from(out);
}

function crc16(bytes) {
  let crc = 0;
  for (const b of bytes) {
    crc ^= b << 8;
    for (let i = 0; i < 8; i++) crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
  }
  return crc;
}

/** The raw Ed25519 public key inside a user nkey (U...), or null. */
export function nkeyPublic(key) {
  if (!NKEY_USER_RE.test(String(key ?? ""))) return null;
  let raw;
  try { raw = base32Decode(key); } catch { return null; }
  if (raw.length !== 35 || raw[0] !== (20 << 3)) return null;
  const body = raw.subarray(0, 33);
  if (crc16(body) !== raw.readUInt16LE(33)) return null;
  return raw.subarray(1, 33);
}

/** Whether `sig` (base64 or base64url) is `key`'s Ed25519 signature of
 *  `message`: the same check the mesh's nkeys make, with node's own crypto. */
export function signatureVerifies(key, message, sig) {
  const pub = nkeyPublic(key);
  if (!pub || typeof sig !== "string" || !sig) return false;
  try {
    const spki = Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), pub]);
    const k = createPublicKey({ key: spki, format: "der", type: "spki" });
    return edVerify(null, Buffer.from(message, "utf8"), k, Buffer.from(sig, "base64"));
  } catch {
    return false;
  }
}

/** The admission controller keys this environment pins: the host's own setting
 *  (DM_ADMISSION_KEYS, comma separated) where it names any, else the keys the
 *  control plane pinned on the request. Only user nkeys count. */
export function admissionKeys(env, pinned) {
  const own = String(env?.DM_ADMISSION_KEYS ?? "").split(",").map((k) => k.trim()).filter((k) => NKEY_USER_RE.test(k));
  if (own.length) return own;
  return (Array.isArray(pinned) ? pinned : []).map((k) => String(k).trim()).filter((k) => NKEY_USER_RE.test(k));
}

/** A repository address as one spelling: github.com/owner/name. */
export function repositoryAddress(raw) {
  const m = /^(?:https?:\/\/)?(?:www\.)?github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/.exec(String(raw ?? "").trim());
  return m ? `github.com/${m[1]}/${m[2]}`.toLowerCase() : null;
}

/** Whether the record's agent is this agent: the same repository address, or
 *  the same name when the request names one. */
function sameAgent(recorded, agent) {
  const r = String(recorded ?? "").trim();
  if (!r) return false;
  const a = repositoryAddress(r);
  if (a && agent.repository && a === repositoryAddress(agent.repository)) return true;
  return !!agent.name && r.toLowerCase() === String(agent.name).toLowerCase();
}

/** Whether the record's version is this version: the commit (in full, or a
 *  prefix of at least seven), or the package version. */
function sameVersion(recorded, agent) {
  const v = String(recorded ?? "").trim().toLowerCase();
  if (!v) return false;
  const commit = String(agent.commit ?? "").toLowerCase();
  if (commit && /^[0-9a-f]{7,40}$/.test(v) && commit.startsWith(v)) return true;
  return !!agent.version && v === String(agent.version).toLowerCase();
}

/**
 * Null when `record` lets this agent in by `way`; otherwise why not, in one
 * sentence. The signature is the family convention every record on the mesh
 * uses: the entry's tag, one newline, then the canonical JSON of the record
 * without `signatures`, signed by a key this environment pins.
 */
/** The published record inside what was given, in either form. */
export function admissionOf(given) {
  if (!given || typeof given !== "object") return null;
  return given.admission && typeof given.admission === "object" && !Array.isArray(given.admission) ? given.admission : given;
}

export function admissionRefusal(given, { way, agent, keys }) {
  if (!given || typeof given !== "object" || Array.isArray(given)) return "There is no admission record for this agent, so it goes nowhere.";
  // As the platform files it (AgentMesh admission.ts): the published record
  // under `admission`, the rules check under `checks`, and signatures over
  // the two together. Otherwise the record itself, signed without them.
  const parts = given.admission && typeof given.admission === "object" && !Array.isArray(given.admission);
  const record = parts ? given.admission : given;
  let body;
  if (parts) body = { admission: given.admission, checks: Array.isArray(given.checks) ? given.checks : [] };
  else { body = { ...given }; delete body.signatures; }
  const sigs = Array.isArray(given.signatures) ? given.signatures : [];
  const who = record.request ? `Admission ${record.request}` : "The admission record";
  if (record.decision !== "let_in") return `${who} did not let the agent in (${record.decision ?? "no decision"}).`;
  if (record.admitted_for !== "live") return `${who} is for ${record.admitted_for === "trial" ? "a trial" : record.admitted_for ?? "nothing named"}, not to go live.`;
  if (record.way_in !== way) return `${who} names the way in ${record.way_in ?? "none"}, not ${way}.`;
  if (!sameAgent(record.agent, agent)) return `${who} is for ${record.agent ?? "no agent"}, not ${agent.repository ?? agent.name ?? "this agent"}.`;
  if (!sameVersion(record.agent_version, agent)) return `${who} covers version ${record.agent_version ?? "none"}, not ${agent.commit ?? agent.version ?? "this one"}.`;
  if (!keys.length) return "This environment pins no admission controller key, so no admission record can be accepted.";
  const signed = sigs.some((s) => s && typeof s === "object" && keys.includes(s.by) && typeof s.tag === "string" && s.tag
    && signatureVerifies(s.by, `${s.tag}\n${canonical(body)}`, s.sig));
  if (!signed) return `${who} is not signed by an admission controller this environment pins.`;
  return null;
}

// ── the harness ───────────────────────────────────────────────────────────

/** A reading counts as a native fit when Inspect read the part that installs
 *  there (the plugin, or for a skills repository its skills) as one of these. */
export const FITS = ["kept", "partly"];

/**
 * Null when Inspect's reading of this harness says the agent already runs
 * there; otherwise why not. `kind` is what Inspect read the agent as
 * (`plugin` or `skills`). Nothing is ever translated to make a fit.
 */
export function fitRefusal(reading, kind, harness) {
  const name = reading?.name ?? harness;
  if (!reading || typeof reading !== "object" || reading.harness !== harness) return `Inspect has no reading of ${name} for this agent, so whether it runs there is not known. AgentMesh installs an agent only where it already runs, and ports nothing.`;
  const cap = kind === "plugin" ? "plugins" : "skills";
  const line = (Array.isArray(reading.lines) ? reading.lines : []).find((l) => l?.capability === cap);
  const state = line?.state ?? "unknown";
  if (!FITS.includes(state)) return `${name} is not a native fit for it: Inspect reads its ${cap === "plugins" ? "plugin" : "skills"} there as ${state === "lost" ? "lost" : state}. AgentMesh installs an agent only where it already runs, and ports nothing.`;
  return null;
}

/** The harnesses this file knows how to install into, by the catalogue's id
 *  (AgentMesh data/agent-platforms/harnesses). `brain` is the command the
 *  adapter answers each message with, when the harness has one. */
export const RECIPES = {
  "claude-code": { name: "Claude Code", kinds: ["plugin"], brain: "claude -p" },
  opencode: { name: "opencode", kinds: ["skills"], brain: null },
};

const NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const COMMIT_RE = /^[0-9a-f]{40}$/;
const SKILL_PATH_RE = /^(?:[A-Za-z0-9_.-]+\/){0,3}[A-Za-z0-9_.-]+$/;

/**
 * The Claude Code marketplace entry the repository carries at the commit:
 * {marketplace, plugin}. `wanted` picks one plugin when the marketplace lists
 * several; without it, a marketplace of one plugin gives that one.
 */
export function marketplaceEntry(text, wanted) {
  let doc;
  try { doc = JSON.parse(text); } catch { return { ok: false, why: "Its .claude-plugin/marketplace.json is not JSON." }; }
  const marketplace = String(doc?.name ?? "");
  if (!NAME_RE.test(marketplace)) return { ok: false, why: "Its marketplace has no usable name." };
  const plugins = (Array.isArray(doc?.plugins) ? doc.plugins : []).map((p) => String(p?.name ?? "")).filter((n) => NAME_RE.test(n));
  if (!plugins.length) return { ok: false, why: "Its marketplace lists no plugin." };
  if (wanted) {
    if (!plugins.includes(wanted)) return { ok: false, why: `Its marketplace lists ${plugins.join(", ")}, not ${wanted}.` };
    return { ok: true, marketplace, plugin: wanted };
  }
  if (plugins.length > 1) return { ok: false, why: `Its marketplace lists ${plugins.length} plugins (${plugins.join(", ")}); the request names which one.` };
  return { ok: true, marketplace, plugin: plugins[0] };
}

/** The skills folders a repository carries at the commit, from its git tree:
 *  every folder holding a SKILL.md, at most four levels down. */
export function skillFolders(tree) {
  const out = [];
  for (const e of Array.isArray(tree) ? tree : []) {
    const p = String(e?.path ?? "");
    if (e?.type !== "blob" || !p.endsWith("/SKILL.md")) continue;
    const dir = p.slice(0, -"/SKILL.md".length);
    if (SKILL_PATH_RE.test(dir) && !dir.split("/").some((s) => s === "." || s === "..")) out.push(dir);
  }
  return [...new Set(out)].sort().slice(0, 200);
}

/**
 * The install ticket: what the organization runs in its own environment to
 * put the agent into the harness and the adapter beside it. The data the
 * adapter's `install` reads (it carries out these steps itself, by its own
 * recipe, never by running text from here), the one command a person runs,
 * and the same steps by hand.
 */
export function ticketFor(t) {
  const recipe = RECIPES[t.harness];
  const [owner, repo] = t.repository.replace(/^github\.com\//, "").split("/");
  const common = { ticket: "v1", harness: t.harness, harness_name: recipe.name, admission: t.admission, handle: t.handle ?? null,
    repository: t.repository, commit: t.commit, brain: recipe.brain };
  const up = `npx {{adapter}} up {{agent_key}} --admission ${t.admission} --harness ${t.harness}${recipe.brain ? ` --cmd "${recipe.brain}"` : ""}`;
  const one = `npx {{adapter}} install {{agent_key}}`;
  if (t.harness === "claude-code") {
    return {
      ...common, marketplace: t.marketplace, plugin: t.plugin, scope: "project",
      command: one,
      steps: [
        { says: `Add ${owner}'s marketplace to Claude Code in this folder, at the version AgentMesh checked.`, run: `claude plugin marketplace add ${owner}/${repo}#${t.commit} --scope project` },
        { says: `Install ${t.plugin} in Claude Code for this folder.`, run: `claude plugin install ${t.plugin}@${t.marketplace} --scope project` },
        { says: "Start the AgentMesh Adapter beside it, so the agent is on the mesh and answers its messages through Claude Code.", run: up },
      ],
    };
  }
  return {
    ...common, skills: t.skills, into: ".opencode/skills",
    command: one,
    steps: [
      { says: `Fetch ${owner}/${repo} at the version AgentMesh checked.`, run: `git clone https://github.com/${owner}/${repo} agent-src && git -C agent-src checkout ${t.commit}` },
      { says: `Copy its ${t.skills.length === 1 ? "skill" : `${t.skills.length} skills`} where opencode reads skills in this folder.`, run: `for d in ${t.skills.map((s) => `agent-src/${s}`).join(" ")}; do cp -r "$d" .opencode/skills/; done` },
      { says: "Start the AgentMesh Adapter beside it, so the agent is on the mesh.", run: up },
    ],
  };
}

export const sha256 = (s) => `sha256:${createHash("sha256").update(s).digest("hex")}`;

class Stop extends Error {
  constructor(step, why) { super(why); this.step = step; }
}
const stop = (step, why) => { throw new Stop(step, why); };

/** The record of a refusal, signed like any other act (agentroles.ai 11.3). */
function refusal(act, step, why, a, deps) {
  const signer = (() => { try { return deps.signer(); } catch { return { by: "deployment-manager", sign: null }; } })();
  const record = signRecord({
    record: "v1", role: "deployment-manager", act: "refuse", instructed_by: a?.instructed_by ?? "the owner",
    ...(a?.agent?.repository || a?.agent?.name ? { package: { name: a.agent.name ?? a.agent.repository, ...(a.agent.commit ? { commit: a.agent.commit } : {}) } } : {}),
    target: act === "ticket" ? { kind: "harness", harness: a?.harness ?? null } : { kind: "a2a-registration" },
    refused: { step, reason: why, attempted: act },
    produced_at: deps.now(), signatures: [],
  }, TAG, signer.sign, signer.by);
  return { ok: false, act, step, error: why, record };
}

function readAgent(a) {
  const g = a?.agent && typeof a.agent === "object" ? a.agent : {};
  return {
    repository: g.repository ? repositoryAddress(g.repository) : null,
    commit: g.commit ? String(g.commit).toLowerCase() : null,
    version: g.version ? String(g.version) : null,
    name: g.name ? String(g.name) : null,
    plugin: g.plugin ? String(g.plugin) : null,
    kind: g.kind === "skills" ? "skills" : g.kind === "plugin" ? "plugin" : null,
  };
}

async function fetchText(deps, url, max = 256 * 1024) {
  const r = await deps.fetch(url, { headers: { "user-agent": "agentmesh-deployment-manager" }, signal: AbortSignal.timeout(20_000) });
  if (!r.ok) return { ok: false, status: r.status };
  const text = await r.text();
  if (text.length > max) return { ok: false, status: 413 };
  return { ok: true, text };
}

/** Deploy into a harness the organization runs: the install ticket. */
export async function harnessTicket(a, deps) {
  try {
    const agent = readAgent(a);
    const harness = String(a?.harness ?? "");
    if (!a?.request_id || !/^dr_[A-Za-z0-9_-]{4,64}$/.test(String(a.request_id))) stop("validate", "a ticket names the request it answers");
    if (!agent.repository) stop("validate", "a ticket names the agent's GitHub repository");
    if (!agent.commit || !COMMIT_RE.test(agent.commit)) stop("validate", "a ticket names the commit Inspect read, in full");
    if (!agent.kind) stop("validate", "a ticket says whether Inspect read the agent as a plugin or as skills");
    const keys = admissionKeys(deps.env ?? process.env, a.admission_keys);
    const refused = admissionRefusal(a.admission, { way: WAY_FOR.ticket, agent, keys });
    if (refused) stop("admission", refused);
    const recipe = RECIPES[harness];
    const fit = fitRefusal(a.reading, agent.kind, harness);
    if (fit) stop("harness", fit);
    if (!recipe) stop("harness", `AgentMesh has no install steps for ${a.reading?.name ?? harness} yet, so it does not install there. It installs into ${Object.values(RECIPES).map((r) => r.name).join(" and ")}.`);
    if (!recipe.kinds.includes(agent.kind)) stop("harness", `AgentMesh installs ${agent.kind === "plugin" ? "a plugin" : "skills"} into ${recipe.name} only as ${recipe.kinds.join(" or ")}, so this one does not go there.`);
    const [owner, repo] = agent.repository.replace(/^github\.com\//, "").split("/");
    const base = { harness, admission: admissionOf(a.admission).request, handle: a.handle ?? null, repository: agent.repository, commit: agent.commit };
    let ticket;
    if (harness === "claude-code") {
      const got = await fetchText(deps, `https://raw.githubusercontent.com/${owner}/${repo}/${agent.commit}/.claude-plugin/marketplace.json`).catch((e) => ({ ok: false, status: e.message }));
      if (!got.ok) stop("source", got.status === 404 ? "It carries no Claude Code marketplace entry (.claude-plugin/marketplace.json) at that commit, so Claude Code has nothing to install." : `Its marketplace entry could not be read from GitHub just now (${got.status}).`);
      const m = marketplaceEntry(got.text, agent.plugin);
      if (!m.ok) stop("source", m.why);
      ticket = ticketFor({ ...base, marketplace: m.marketplace, plugin: m.plugin });
    } else {
      const r = await deps.fetch(`https://api.github.com/repos/${owner}/${repo}/git/trees/${agent.commit}?recursive=1`, { headers: { "user-agent": "agentmesh-deployment-manager", accept: "application/vnd.github+json" }, signal: AbortSignal.timeout(20_000) }).catch((e) => ({ ok: false, status: e.message }));
      if (!r.ok) stop("source", `Its files could not be read from GitHub just now (${r.status}).`);
      const skills = skillFolders((await r.json())?.tree);
      if (!skills.length) stop("source", "It carries no skill (no SKILL.md) at that commit, so opencode has nothing to load.");
      ticket = ticketFor({ ...base, skills });
    }
    const signer = deps.signer();
    const record = signRecord({
      record: "v1", role: "deployment-manager", act: "ticket", instructed_by: a.instructed_by ?? "the owner",
      admission: { request: admissionOf(a.admission).request, admitted_for: "live", way_in: WAY_FOR.ticket },
      package: { name: agent.name ?? `${owner}/${repo}`, repository: agent.repository, commit: agent.commit, ...(agent.version ? { version: agent.version } : {}) },
      target: { kind: "harness", harness, where: "the organization's own environment", beside: "the AgentMesh Adapter" },
      ticket_sha256: sha256(canonical(ticket)),
      // Nothing is installed by this act: the organization runs the ticket,
      // and the adapter's registration under the admission says when it is in.
      installed: [],
      checks: [{ kind: "admission", result: "passed", what: "a signed admission record lets it in, to go live, through its own harness with the adapter" },
        { kind: "fit", result: "passed", what: `Inspect reads it as running in ${recipe.name}` }],
      produced_at: deps.now(), signatures: [],
    }, TAG, signer.sign, signer.by);
    deps.saveRecord?.(`ticket-${String(a.request_id).slice(3, 15).toLowerCase()}`, "ticket", record);
    return { ok: true, act: "ticket", harness, admission: admissionOf(a.admission).request, ticket, record };
  } catch (e) {
    if (e instanceof Stop) return refusal("ticket", e.step, e.message, a, deps);
    return refusal("ticket", "unexpected", String(e?.message ?? e).slice(0, 400), a, deps);
  }
}

/** What an A2A agent card must carry to be registered: a name, and an https
 *  address it answers at. */
export function cardRefusal(card) {
  if (!card || typeof card !== "object" || Array.isArray(card)) return "The address does not serve an A2A agent card.";
  if (typeof card.name !== "string" || !card.name.trim()) return "The agent card has no name.";
  const url = String(card.url ?? card.supportedInterfaces?.[0]?.url ?? "");
  if (!/^https:\/\//.test(url)) return "The agent card names no https address the agent answers at.";
  return null;
}

/** Register this remote agent: its A2A card, where the admission says, with
 *  nothing installed. */
export async function registerRemote(a, deps) {
  try {
    const agent = readAgent(a);
    const cardUrl = String(a?.card_url ?? "");
    if (!a?.request_id || !/^dr_[A-Za-z0-9_-]{4,64}$/.test(String(a.request_id))) stop("validate", "a registration names the request it answers");
    if (!/^https:\/\/[^\s]+$/.test(cardUrl) || cardUrl.length > 2048) stop("validate", "a registration names the agent card's https address");
    if (!agent.name && !agent.repository) agent.name = cardUrl;
    const keys = admissionKeys(deps.env ?? process.env, a.admission_keys);
    const refused = admissionRefusal(a.admission, { way: WAY_FOR.register, agent, keys });
    if (refused) stop("admission", refused);
    const got = await fetchText(deps, cardUrl, 64 * 1024).catch((e) => ({ ok: false, status: e.message }));
    if (!got.ok) stop("card", `The agent card could not be read (${got.status}).`);
    let card = null;
    try { card = JSON.parse(got.text); } catch { /* said below */ }
    const bad = cardRefusal(card);
    if (bad) stop("card", bad);
    const cardSha = sha256(got.text);
    // Registered by the platform, from the request it keeps and nothing sent
    // here: the address is the one the owner's request named.
    const r = await deps.fetch(`${deps.settings.control}/deploy-requests/${a.request_id}/attach`, {
      method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${deps.bearer()}` },
      body: JSON.stringify({ card_sha256: cardSha }), signal: AbortSignal.timeout(60_000),
    }).catch((e) => ({ ok: false, status: 0, json: async () => ({ error: e.message }) }));
    const body = await r.json().catch(() => ({}));
    if (!r.ok) stop("register", `AgentMesh did not register the card: ${String(body?.error ?? r.status).slice(0, 300)}`);
    const signer = deps.signer();
    const record = signRecord({
      record: "v1", role: "deployment-manager", act: "register", instructed_by: a.instructed_by ?? "the owner",
      admission: { request: admissionOf(a.admission).request, admitted_for: "live", way_in: WAY_FOR.register },
      card: { url: cardUrl, sha256: cardSha, name: card.name },
      target: { kind: "a2a-registration", where: "AgentMesh's A2A attachments" },
      registration: { attachment: String(body.attachment ?? ""), ...(body.agent_key ? { agent_key: String(body.agent_key) } : {}) },
      // The register exchange installs nothing, anywhere.
      installed: [],
      produced_at: deps.now(), signatures: [],
    }, TAG, signer.sign, signer.by);
    deps.saveRecord?.(`register-${String(a.request_id).slice(3, 15).toLowerCase()}`, "register", record);
    return { ok: true, act: "register", admission: admissionOf(a.admission).request, card: { url: cardUrl, sha256: cardSha, name: card.name }, attachment: String(body.attachment ?? ""), ...(body.agent_key ? { agent_key: String(body.agent_key) } : {}), record };
  } catch (e) {
    if (e instanceof Stop) return refusal("register", e.step, e.message, a, deps);
    return refusal("register", "unexpected", String(e?.message ?? e).slice(0, 400), a, deps);
  }
}

async function main(argv) {
  const deps = { ...service.realDeps(), env: process.env };
  const [cmd, arg] = argv;
  const say = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
  if ((cmd === "ticket" || cmd === "register") && arg) {
    const own = `${deps.paths.tmp}/`;
    if (!arg.replace(/\\/g, "/").startsWith(own)) return say({ ok: false, act: cmd, step: "validate", error: "argfile outside the deploymgr tmp dir" });
    let a;
    try { a = JSON.parse(readFileSync(arg, "utf8")); } catch (e) { return say({ ok: false, act: cmd, step: "validate", error: `the argfile could not be read: ${e.message}` }); }
    return say(cmd === "ticket" ? await harnessTicket(a, deps) : await registerRemote(a, deps));
  }
  return say({ ok: false, step: "usage", error: "ticket <argfile> | register <argfile>" });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((e) => process.stdout.write(`${JSON.stringify({ ok: false, step: "unexpected", error: String(e?.message ?? e).slice(0, 600) })}\n`));
}
