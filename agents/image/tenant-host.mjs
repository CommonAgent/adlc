#!/usr/bin/env node
// The tenant host: the entrypoint of a person's own agent in the tenant
// project (docs/tenant-isolation-plan.md, "A person's own agent in the tenant
// project"; technical debt 95). Copied into the image as
// /opt/tenant/tenant-host.mjs by the deployment manager's install-package,
// beside the fleet supervisor, on top of the package's one-message image.
//
// ONE CONTAINER, THREE PARTS, THREE USERS.
//
//   root   this file and the fleet supervisor it runs in-process, with a
//          roster of one: it takes each message from the adapter and runs the
//          package's one-message entrypoint for it, here, as a local child.
//   mesh   the mesh adapter (`agentmesh start --inbox`), which holds the
//          agent's own key in a state folder only it may read, registers the
//          agent, keeps its inbox and signs its replies.
//   agent  the package's work. It is handed the message and the job folder
//          and nothing else, never the key: the adapter's own rule, that
//          whatever runs the work can never sign as the agent.
//
// THE KEY arrives once, as AGENTMESH_CREDENTIALS_JSON, the agent's own secret
// in the tenant project, which only the agent's own service account may read.
// It is taken out of this process's environment before anything is started,
// so no child inherits it, and written only into the adapter's state folder.
//
// THE MODEL. The tenant network reaches the mesh and nothing else, so the
// work's model comes through the mesh: this file serves a door on
// http://127.0.0.1:8790 and names it to the work as AGENTMESH_MODEL_URL and
// ANTHROPIC_BASE_URL. Each call is carried whole, through the agent's own
// adapter, as the agent, to the model gateway's model.relay
// (models.platform@agentmesh.ai), which checks whose agent it is, counts the
// account's day, and answers. No model key is in here, and none is needed.
//
// WAKE ON MESSAGE (docs/tenant-isolation-plan.md, "Wake on message"). The
// service scales to zero and costs nothing while nobody writes to the agent:
// the platform holds its mail in its mailbox on the mesh meanwhile. When mail
// waits, the platform, and only the platform (Cloud Run lets through nothing
// but a request signed for the waker's account, TENANT_WAKER, and this checks
// the name again), sends POST /wake. That request is the session: the adapter
// starts, connects, takes its mail, the supervisor runs the work, and the
// request is held open, with a line every fifteen seconds, until nothing has
// happened for TENANT_WAKE_IDLE_SECONDS. Then the adapter is stopped (its
// registration and mailbox stay on the mesh) and the answer names every job
// the session ran, for the platform's run accounting. Cloud Run bills only
// while a request is open, and takes the idle instance away on its own.
//
// HELD AWAKE. A person's own assistant is kept up while its person is there:
// the platform asks for a hold with the wake, and again with a touch as they
// go on, and the idle window starts when the hold ends. A held session ends
// at a quiet moment before the longest it may run, and the platform starts
// the next one at once.
//
// AN OUTSIDE AGENT TRIED ON THE MESH (docs/try-mode-plan.md, "The adapter on
// it") runs on this same host: the deployment manager's adapter layer puts
// node, the adapter and this file in places of their own on the agent's own
// image (tenant.json names them under `adapter`), the work is http-agent.mjs,
// and its user is the image's own when that is not root (tenant.json
// `agent_user`, settled at build by `tenant-host.mjs --settle`).
//
//   needs: node >= 22, the mesh adapter (on the path, or where tenant.json
//          says), the supervisor beside this file, and the users mesh and
//          agent the image made.
//   environment: AGENTMESH_CREDENTIALS_JSON (or AGENTMESH_CREDENTIALS_FILE,
//     the file it is mounted as), TENANT_AGENT_NAME,
//     TENANT_AGENT_HANDLE, TENANT_WAKER (the one account whose wake is
//     taken), optionally TENANT_ADMIT (handles, comma separated),
//     TENANT_MODEL_GATEWAY, TENANT_JOBS_AT_ONCE, TENANT_WAKE_IDLE_SECONDS,
//     TENANT_WAKE_MAX_SECONDS, PORT; and what the package's image already set
//     (AGENT_HOME, AGENT_PACKAGE, AGENT_DIR, ...).
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, chmodSync, chownSync, closeSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { connect as netConnect } from "node:net";
import { createRequire } from "node:module";
import { dirname, join, resolve as resolvePath } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gunzipSync, gzipSync } from "node:zlib";
import { createRequire as amCreateRequire } from "node:module";
import { existsSync as amExists } from "node:fs";
import { dirname as amDirname, join as amJoin } from "node:path";
import { fileURLToPath as amFileURLToPath } from "node:url";

// The AgentMesh environment (env/<AGENTMESH_ENV>.json, default prod) through
// env/load.cjs. This file is copied flat onto hosts, so the loader is looked
// for in AGENTMESH_ENV_DIR, in the repository, beside this file, in
// /opt/fleet/env or /opt/agentmesh/env, then in an env/ above the working
// directory; not finding it is an error that names every place looked.
let amEnvLib;
function amEnv(key) {
  if (!amEnvLib) {
    const here = amDirname(amFileURLToPath(import.meta.url));
    const dirs = [process.env.AGENTMESH_ENV_DIR, amJoin(here, "../../env"), amJoin(here, "env"), "/opt/fleet/env", "/opt/agentmesh/env"].filter(Boolean);
    for (let d = process.cwd(); ; d = amDirname(d)) { dirs.push(amJoin(d, "env")); if (amDirname(d) === d) break; }
    const dir = dirs.find((d) => amExists(amJoin(d, "load.cjs")));
    if (!dir) throw new Error(`the AgentMesh environment loader (env/load.cjs) was not found; looked in ${dirs.join(", ")}`);
    amEnvLib = amCreateRequire(import.meta.url)(amJoin(dir, "load.cjs"));
  }
  return amEnvLib.get(key);
}

const here = dirname(fileURLToPath(import.meta.url));

export const MESH_USER = { name: "mesh", uid: 10002, gid: 10002, home: "/home/mesh" };
export const AGENT_USER = Object.freeze({ name: "agent", uid: 10001, gid: 10001 });
export const STATE_DIR = `${MESH_USER.home}/.agentmesh/adapter`;
export const JOBS_ROOT = "/tmp/mesh";
export const DIRECTORIES_ROOT = "/var/agent-state";
export const MODEL_PORT = 8790;
export const MODEL_URL = `http://127.0.0.1:${MODEL_PORT}`;
export const DEFAULT_GATEWAY = "models.platform@agentmesh.ai";
export const MODEL_RELAY = "model.relay";
/** What ordinary Anthropic clients are given as a key. They insist on one;
 *  the door needs none and passes nothing of it on. */
export const PLACEHOLDER_KEY = "not-a-key-agentmesh-model-door";
/** The line a wake prints once the adapter serves the agent. */
export const READY_LINE = "tenant host: serving";
/** The line the deployment manager waits for in the service's log: the
 *  container started, read its own key, and waits to be woken. */
export const ASLEEP_LINE = "tenant host: asleep";
/** How long a session stays up after the last thing happened, and the most
 *  one session may last (Cloud Run's request limit is an hour). */
export const DEFAULT_IDLE_SECONDS = 120;
export const DEFAULT_MAX_SECONDS = 3300;
const BEAT_MS = 15_000;
/** How often a waking adapter's session interface is asked whether it answers. */
const ADAPTER_POLL_MS = 100;
/**
 * How soon the supervisor asks the agent's inbox again after it did not
 * answer: from a quarter second, never more than half a second apart. Its
 * first ask comes before the adapter has taken the agent on (400 until then,
 * a second or two), and the fleet's own backoff (1 s, doubling) left a first
 * message that came in meanwhile waiting up to 3.4 s more (dev, 2026-12-15).
 * The interface is local, and an adapter that stops ends the wake.
 */
export const SESSION_RETRY = { failFloorMs: 250, failCeilingMs: 500 };

// ── the network, as the container starts ──────────────────────────────────
// WHY. A Cloud Run container that sends through the tenant network (Direct
// VPC egress and Cloud NAT) may reach nothing for its first seconds: Google
// says so of Direct VPC egress, and the dev tenants saw 0.3 to 15 seconds
// (2026-12-14). A connection asked for then is not refused, it goes
// unanswered, and the kernel asks again only after 1, 3 and 7 seconds while
// the adapter's WebSocket gives up on it after 10; an adapter started at once
// connected seconds after the network was up, and that was most of a cold
// first answer. So the host tries the mesh from the moment it starts, with a
// new connection every quarter second (reachable), starts the adapter once
// one is taken, and tells the work (NETWORK_FILE), whose live harness
// connects its MCP servers only then (harness-serve.mjs networkUp).

/** Where the work reads whether the container reaches the network yet
 *  (harness-serve.mjs NETWORK_FILE, the same path): {"waiting": true} as the
 *  container starts, then {"waiting": false, "reached": <bool>, "ms", "tries"}.
 *  Written by root only; readable by every user. */
export const NETWORK_FILE = "/tmp/agentmesh-network.json";
/** The same word for the adapter (its MESH_NETWORK_FILE), written once every
 *  address it reaches first has answered (the mesh and the registrar), where
 *  NETWORK_FILE is written once the mesh has. */
export const ADAPTER_NETWORK_FILE = "/tmp/agentmesh-network-adapter.json";
/** The longest the adapter waits for the mesh to take a connection; after it
 *  the adapter starts anyway, with its own retries. */
export const NETWORK_WAIT_MS = 30_000;

/** The host and port a mesh address connects to, or null. */
export function hostPortOf(url) {
  try {
    const u = new URL(String(url));
    const port = Number(u.port) || ({ "wss:": 443, "https:": 443, "ws:": 80, "http:": 80, "nats:": 4222, "tls:": 4222 })[u.protocol];
    return u.hostname && port ? { host: u.hostname, port } : null;
  } catch { return null; }
}

/**
 * Whether host:port takes a TCP connection yet, tried until it does or
 * `capMs` runs out: a new connection every `everyMs` for the first
 * `fastMs`, then every `slowEveryMs`, each given `tryMs`; the first to
 * connect wins and every other is dropped. Nothing is sent on it. Resolves
 * { ok, ms, tries, failed }, `failed` counting the tries that got no answer
 * in time ("no answer") and those refused, by their error code; never
 * rejects.
 *
 * Why slower after the first seconds: every try holds one of the 64 ports
 * Cloud NAT gives an instance for one address and port, for 30 s after a try
 * that got no answer and two minutes after one that did. A quarter second
 * apart for half a minute is 120 tries, and the tries after the 64th were
 * refused at once (EHOSTUNREACH) on dev's tenant network, 2026-12-15, the
 * same refusal the adapter's own connection to that address would then meet.
 */
export function reachable(host, port, { everyMs = 250, fastMs = 4000, slowEveryMs = 1000, tryMs = 3000, capMs = NETWORK_WAIT_MS, connect = netConnect } = {}) {
  const began = Date.now();
  return new Promise((resolve) => {
    const open = new Set();
    const failed = {};
    let tries = 0;
    let done = false;
    let again = null;
    let cap = null;
    const finish = (ok) => {
      if (done) return;
      done = true;
      clearTimeout(again);
      clearTimeout(cap);
      for (const s of open) { try { s.destroy(); } catch { /* gone */ } }
      resolve({ ok, ms: Date.now() - began, tries, failed });
    };
    const attempt = () => {
      if (done) return;
      tries += 1;
      let s;
      try { s = connect({ host, port }); } catch { return; }
      open.add(s);
      let t = null;
      const drop = (why) => {
        clearTimeout(t);
        if (!open.delete(s)) return;
        try { s.destroy(); } catch { /* gone */ }
        if (why && !done) failed[why] = (failed[why] ?? 0) + 1;
      };
      t = setTimeout(() => drop("no answer"), tryMs);
      s.once("connect", () => { drop(null); finish(true); });
      s.once("error", (e) => drop(String(e?.code ?? "refused")));
    };
    const next = () => {
      attempt();
      if (!done) again = setTimeout(next, Date.now() - began < fastMs ? everyMs : slowEveryMs);
    };
    cap = setTimeout(() => finish(false), capMs);
    next();
  });
}

/** What came of the tries that failed, in a few words: "12 no answer, 1 EHOSTUNREACH". */
export function failedWords(failed) {
  return Object.entries(failed ?? {}).filter(([, n]) => n > 0).map(([why, n]) => `${n} ${why}`).join(", ");
}

/** How far apart the adapter opens its mesh connections while none has
 *  opened (MESH_CONNECT_RACE_MS): a settled path answers in about 40 ms from
 *  us-east1, so a connection with no answer after this is taken for one on a
 *  path not yet set up. */
export const CONNECT_RACE_MS = 300;

/** Whether this layer's adapter waits for the host's network word itself
 *  (MESH_NETWORK_FILE), so it can be started before the network answers; an
 *  older one connects as it starts and is started only after the word. */
export function adapterTakesNetworkWord(places, read = (f) => readFileSync(f, "utf8")) {
  try { return read(join(places.modules, "..", "mesh-adapter.mjs")).includes("MESH_NETWORK_FILE"); } catch { return false; }
}

/** The adapter commands that settle who may reach the agent at first: none
 *  when there is nobody to admit and no roster on file, because then the
 *  adapter's defaults hold (a roster that is not there is its defaults, and
 *  they keep everyone outside the mesh out: a2a block since 2026-09-08), and
 *  each command is a whole adapter start, about a second of a starting
 *  container's one CPU. Otherwise the default first, then each handle. */
export function contactsToSettle(admit, rosterPresent) {
  const handles = String(admit ?? "").split(",").map((h) => h.trim().toLowerCase()).filter(Boolean);
  if (!handles.length && !rosterPresent) return [];
  return [["contacts", "default", "a2a", "block"], ...handles.map((h) => ["contacts", "admit", h])];
}

/** NETWORK_FILE written whole (a reader never sees half of it), readable by all. */
export function writeNetworkFile(said, file = NETWORK_FILE) {
  try {
    writeFileSync(`${file}.next`, `${JSON.stringify(said)}\n`, { mode: 0o644 });
    renameSync(`${file}.next`, file);
  } catch (err) {
    log(`tenant host: the work could not be told about the network (${err?.message ?? err}); its live harness goes on without the word`);
  }
}

/**
 * The mesh tried from now on: the work told to wait (NETWORK_FILE), then told
 * what came of it. The adapter's other first connections (`also`: the
 * registrar it checks in with before it takes any mail) are tried beside it:
 * a new instance can reach one address seconds before another (dev,
 * 2026-12-15: in 2 of 8 cold wakes the check-in came 3.7 and 4.2 s after the
 * adapter started, against 0.5 to 1 s in the others, as a connection asked for
 * too early waits out the kernel's retries). Resolves the mesh's reachable()
 * answer once every address has answered or run out of time, or { ok: null }
 * for a mesh address it cannot read, which nothing waits for.
 */
export function watchNetwork(url, { also = [], probe = reachable, write = writeNetworkFile, say = log } = {}) {
  const at = hostPortOf(url);
  if (!at) return Promise.resolve({ ok: null, ms: 0, tries: 0 });
  write({ waiting: true });
  const said = (what, a, r) => {
    const why = failedWords(r.failed);
    say(r.ok
      ? `tenant host: ${what} (${a.host}:${a.port}) took a connection ${r.ms} ms after the host started trying (${r.tries} ${r.tries === 1 ? "try" : "tries"}${why ? `; before it: ${why}` : ""})`
      : `tenant host: ${what} (${a.host}:${a.port}) took no connection in ${Math.round(r.ms / 1000)} s (${r.tries} tries${why ? `: ${why}` : ""}); the adapter is started anyway, with its own retries`);
  };
  const mesh = probe(at.host, at.port).then((r) => {
    write({ waiting: false, reached: r.ok, ms: r.ms, tries: r.tries });
    said("the mesh", at, r);
    return r;
  });
  const seen = new Set([`${at.host}:${at.port}`]);
  const others = [];
  for (const [what, url2] of also) {
    const a = hostPortOf(url2);
    if (!a || seen.has(`${a.host}:${a.port}`)) continue;
    seen.add(`${a.host}:${a.port}`);
    others.push(probe(a.host, a.port).then((r) => { said(what, a, r); return r; }));
  }
  return Promise.all([mesh, ...others]).then(([r]) => r);
}
export const TENANT_FILE = join(here, "tenant.json");
export const DESCRIPTOR_TAG = "descriptor-statement-v1";
const RELAY_HEADERS = ["anthropic-version", "anthropic-beta", "accept", "content-type"];
const NKEY_SEED = /^SU[A-Z2-7]{56}$/;

const log = (line) => console.log(`${new Date().toISOString()} ${line}`);

// ── what arrives ──────────────────────────────────────────────────────────

export const CREDENTIALS_JSON_ENV = "AGENTMESH_CREDENTIALS_JSON";
export const CREDENTIALS_FILE_ENV = "AGENTMESH_CREDENTIALS_FILE";

/** The credential bundle's text: AGENTMESH_CREDENTIALS_JSON when it is set,
 *  else the file AGENTMESH_CREDENTIALS_FILE names (a secret mounted as a
 *  file). Says where it came from; never what it holds. */
export function credentialText(env, read = (f) => readFileSync(f, "utf8")) {
  const inline = env?.[CREDENTIALS_JSON_ENV];
  if (typeof inline === "string" && inline.trim()) return { text: inline, from: CREDENTIALS_JSON_ENV };
  const file = String(env?.[CREDENTIALS_FILE_ENV] ?? "").trim();
  if (!file) throw new Error(`neither ${CREDENTIALS_JSON_ENV} nor ${CREDENTIALS_FILE_ENV} is set, so this agent has no key to serve it with`);
  try { return { text: read(file), from: file }; } catch (err) {
    throw new Error(`the credential file ${CREDENTIALS_FILE_ENV} names (${file}) could not be read: ${err?.code ?? err?.message ?? err}`);
  }
}

/** The credential bundle, checked. It carries the agent's seed, the mesh
 *  credential, the mesh's addresses and the API's; nothing is printed. */
export function readBundle(text) {
  let d;
  try { d = JSON.parse(String(text ?? "")); } catch { throw new Error("the credential bundle is not JSON"); }
  const seed = String(d?.agent_seed ?? "").trim();
  if (!NKEY_SEED.test(seed)) throw new Error("the credential bundle carries no agent seed");
  const creds = String(d?.mesh_creds ?? "");
  if (!/BEGIN NATS USER JWT/.test(creds) || !/BEGIN USER NKEY SEED/.test(creds)) throw new Error("the credential bundle carries no mesh credential");
  const servers = (Array.isArray(d?.servers) ? d.servers : []).map(String).filter(Boolean);
  return { seed, creds, servers, apiBase: String(d?.api_base || amEnv("urls.api")).replace(/\/+$/, "") };
}

/** The mesh address the adapter dials: the WebSocket one, over 443, which
 *  the tenant network allows; the first address otherwise. */
export function meshUrlOf(servers) {
  return servers.find((s) => /^wss:\/\//.test(s)) ?? servers.find((s) => /^wss?:\/\//.test(s)) ?? servers[0] ?? amEnv("broker.wss");
}

/** The facts about the package the deployment manager wrote at build time. */
export function readTenantFile(text) {
  const t = JSON.parse(String(text ?? "{}"));
  return {
    descriptor: typeof t.descriptor === "string" ? t.descriptor : null,
    answer_piece: typeof t.answer_piece === "string" && t.answer_piece ? t.answer_piece : null,
    verify: typeof t.verify === "string" && t.verify ? t.verify : null,
    wants_replies: t.wants_replies === true,
    job_seconds: Number.isInteger(t.job_seconds) && t.job_seconds > 0 ? t.job_seconds : null,
    directories: (() => {
      const d = (Array.isArray(t.directories) ? t.directories : []).filter((n) => typeof n === "string" && /^[a-z][a-z0-9_-]{0,40}$/.test(n));
      return d.length ? d : ["records", "work"];
    })(),
    kind: typeof t.kind === "string" && t.kind ? t.kind : "program",
    agent_user: workUserOf(t.agent_user),
    adapter: {
      bin: absPath(t.adapter?.bin),
      modules: absPath(t.adapter?.modules),
    },
  };
}

const absPath = (p) => (typeof p === "string" && p.startsWith("/") && !p.split("/").includes("..") ? p : null);
const ID_MAX = 2 ** 31 - 1;

/** The user the work runs as, from tenant.json's `agent_user`: the agent
 *  user (10001) unless it names another, and never root, by user or group. */
export function workUserOf(u) {
  const id = (v) => Number.isInteger(v) && v > 0 && v <= ID_MAX;
  if (!u || typeof u !== "object" || !id(u.uid) || !id(u.gid)) return { ...AGENT_USER };
  return { name: typeof u.name === "string" && /^[a-z_][a-z0-9_.-]{0,31}$/i.test(u.name) ? u.name : AGENT_USER.name, uid: u.uid, gid: u.gid };
}

/**
 * Where the agent's draft Descriptor is: tenant.json's `descriptor` (or the
 * usual names) in the agent's folder. On the adapter layer (an outside
 * agent tried with the adapter on its own image: tenant.json names the
 * layer's adapter) that folder is AGENT_DIR, where the layer copies the
 * platform's files, whatever the image says AGENT_PACKAGE is: a harness base
 * sets AGENT_PACKAGE to the plugin's own absolute path (/opt/agent/plugin),
 * which joined under AGENT_HOME named no folder at all, so a plugin tried
 * under a harness served the adapter's minimal Descriptor instead of the one
 * its install filed. A person's package is AGENT_PACKAGE under AGENT_HOME;
 * an absolute AGENT_PACKAGE is taken as it is.
 */
export function draftPathOf(tenant, env = process.env, exists = existsSync) {
  const layer = !!(tenant?.adapter?.bin || tenant?.adapter?.modules);
  const pkg = String(env?.AGENT_PACKAGE ?? "");
  const dir = layer ? (absPath(env?.AGENT_DIR) ?? "/opt/agent")
    : pkg.startsWith("/") ? pkg : join(env?.AGENT_HOME ?? "/home/agent", pkg);
  if (tenant?.descriptor) return join(dir, tenant.descriptor);
  return ["agent-descriptor.json", "descriptor.json"].map((n) => join(dir, n)).find((p) => exists(p)) ?? join(dir, "descriptor.json");
}

/** Where the mesh adapter is: its command and its node_modules folder (whose
 *  nkeys.js reads the agent's key). A person's package has it on the path
 *  from the tenant base; the adapter layer on an outside agent's image puts
 *  it in a place of its own and tenant.json says where. TENANT_ADAPTER_BIN
 *  and TENANT_ADAPTER_MODULES win over both. */
export const ADAPTER_BIN = "agentmesh";
export const ADAPTER_MODULES = "/usr/local/lib/node_modules/mesh-adapter/node_modules/";
export function adapterPlaces(tenant, env = process.env) {
  const modules = absPath(env?.TENANT_ADAPTER_MODULES) ?? tenant?.adapter?.modules ?? ADAPTER_MODULES;
  return {
    bin: absPath(env?.TENANT_ADAPTER_BIN) ?? tenant?.adapter?.bin ?? ADAPTER_BIN,
    modules: modules.endsWith("/") ? modules : `${modules}/`,
  };
}

export const directoryVar = (name) => "AGENT_DIRECTORY_" + name.toUpperCase().replace(/[^A-Z0-9]/g, "_");

// ── the descriptor ────────────────────────────────────────────────────────

/** Canonical JSON: sorted keys, no whitespace (the form the deployment
 *  manager's records and bound descriptors are signed over). */
export function canonical(v) {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object") return `{${Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(",")}}`;
  return JSON.stringify(v);
}

/** The package's draft descriptor bound to this agent, as the host install
 *  binds it (deploymgr steps.py bind_descriptor, Common Agent 0.41.0,
 *  4.9, 6.2, 6.6): the subject filled in, what the install decides stated
 *  (interaction, acts_for, fleet), and signed by the agent's own key. Every
 *  agent serves a bound, signed Descriptor, so a binding that cannot be
 *  signed is no binding: null, and the caller installs nothing. `shape` was
 *  removed from the format in 0.28.0-draft and is never written, a draft's
 *  own included; what it said about how this runs goes to data use through
 *  bindingRecord below. `actsFor` is person: every agent this host serves is
 *  a person's own package, installed for the account that approved it, and
 *  that person is its owner (Common Agent 6.2, 6.9). The adapter is told the
 *  same through actsForRecord below, because it starts --unattended, which
 *  its default would otherwise read as organization. */
export function bindDescriptor(draft, { key, handle, version, interaction = "service", actsFor = "person" }, sign) {
  if (!draft || draft.format !== "agent-descriptor-v1") return null;
  const d = JSON.parse(JSON.stringify(draft));
  delete d.signatures;
  delete d.shape;
  d.subject = { id: key, ...(handle ? { handle } : {}) };
  if (!String(d.agent_version ?? "").trim()) d.agent_version = String(version ?? "");
  d.interaction = interaction;
  d.acts_for = actsFor;
  if (actsFor !== "organization") delete d.organization_name;
  if (typeof d.fleet !== "boolean") d.fleet = false;
  let sig = null;
  try { sig = sign ? sign(`${DESCRIPTOR_TAG}\n${canonical(d)}`) : null; } catch { sig = null; }
  if (typeof sig !== "string" || !sig) return null;
  d.signatures = [{ tag: DESCRIPTOR_TAG, by: key, sig, alg: "ed25519" }];
  return d;
}

/** The adapter's acts-for.json for this agent (mesh-adapter actsForDecide:
 *  the agent's own file is read first), so the Descriptor the adapter serves
 *  and rebinds at start says the same as the one bound here: person. */
export function actsForRecord({ at = new Date().toISOString() } = {}) {
  return { acts_for: "person", set_at: at, by: "tenant-host" };
}

/** What the former shape said about how this runs, carried to data use
 *  (Common Agent 6.12) the way the adapter reads it: descriptor-binding.json
 *  beside descriptor.json, keyed by the digest of the bytes written, so the
 *  adapter carries it onto the registration's data use while that is the
 *  descriptor it serves. One container job per message: memory starts clean. */
export function bindingRecord(bytes, { at = new Date().toISOString() } = {}) {
  return {
    format: "descriptor-binding-v1", at, by: "tenant-host",
    digest: createHash("sha256").update(bytes).digest("hex"),
    changed: [], carried: { memory: "starts-clean-each-job" },
  };
}

// ── the model door ────────────────────────────────────────────────────────

/** One call to the door, as model.relay carries it. */
export function relayRequestOf(method, path, headers, body) {
  const kept = {};
  for (const k of RELAY_HEADERS) {
    const v = headers?.[k];
    if (typeof v === "string" && v.length < 300) kept[k] = v;
  }
  return { relay: "v1", api: "anthropic", method: method === "GET" ? "GET" : "POST", path: String(path || "/"), headers: kept, body_gz_b64: gzipSync(Buffer.from(body ?? "", "utf8")).toString("base64") };
}

/** An answer in Anthropic's error shape, so an ordinary client reads it. */
export function doorError(status, message) {
  return { status, content_type: "application/json", body: JSON.stringify({ type: "error", error: { type: status === 429 ? "rate_limit_error" : "api_error", message } }) };
}

/** What the gateway's answer, as the adapter's /send gives it back, becomes
 *  for the client: its status, its type and its body, or a refusal in words. */
export function doorAnswer(sent) {
  const pay = sent?.payload;
  if (sent?.ok === false || !pay) {
    const why = String(sent?.error ?? sent?.message ?? "the model gateway did not answer").slice(0, 300);
    return doorError(sent?.code === "AGENT_UNAVAILABLE" ? 503 : 502, `The model door could not reach AgentMesh's model gateway: ${why}.`);
  }
  if (pay.queued) return doorError(503, "The model gateway is not answering right now. Try again in a minute.");
  if (typeof pay.body_gz_b64 !== "string" || !Number.isInteger(pay.status)) {
    const why = pay.refused ?? pay.error?.message ?? pay.message ?? "it answered in a shape the door does not read";
    return doorError(502, `The model gateway refused the call: ${String(why).slice(0, 300)}`);
  }
  let body;
  try { body = gunzipSync(Buffer.from(pay.body_gz_b64, "base64")).toString("utf8"); } catch { return doorError(502, "The model gateway's answer could not be unpacked."); }
  return { status: pay.status, content_type: typeof pay.content_type === "string" ? pay.content_type : "application/json", body };
}

/** The door: an HTTP server on loopback that carries each call through `send`
 *  (the adapter's /send, as the agent) and writes back what came. */
/** The gateway's key, from its handle, kept ten minutes. The adapter's /send
 *  takes a key and not a handle, so the handle is resolved first (through the
 *  adapter, which checks the naming service's signature); a key is used as it
 *  is. Null when it does not resolve. */
export function gatewayKey(resolve, gateway = DEFAULT_GATEWAY, { ttlMs = 600_000, now = Date.now } = {}) {
  let kept = null;
  return async () => {
    if (/^U[A-Z2-7]{55}$/.test(gateway)) return gateway;
    if (kept && now() - kept.at < ttlMs) return kept.key;
    const key = await resolve(gateway).catch(() => null);
    if (key) kept = { key, at: now() };
    return key ?? null;
  };
}

export function modelDoor({ send, to, timeoutMs = 200_000, log: say = log }) {
  return createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (d) => { body += d; if (body.length > 1_000_000) req.destroy(); });
    req.on("end", async () => {
      const began = Date.now();
      let out;
      try {
        const relay = relayRequestOf(req.method, req.url, req.headers, body);
        const key = await to();
        out = key
          ? doorAnswer(await send({ to: key, kind: MODEL_RELAY, text: JSON.stringify(relay), timeout_ms: timeoutMs }))
          : doorError(503, "The model door could not find AgentMesh's model gateway on the mesh just now. Try again in a minute.");
      } catch (err) {
        out = doorError(502, `The model door could not reach AgentMesh's model gateway: ${String(err?.message ?? err).slice(0, 200)}.`);
      }
      // A call the door could not carry, or the gateway refused, is said in
      // the log in one line (status and reason, never the call's words), so
      // an agent that reports its model "unavailable" can be read from here.
      if (out.status >= 400) say(`tenant host: model door: ${out.status} ${modelDoorWhy(out.body)}`);
      // Each call's length, through the mesh and back, in one line (never its
      // words): against the gateway's own time for the call and the harness's
      // turn, it says where a turn's time goes.
      else say(`tenant host: model door: ${out.status} in ${Date.now() - began} ms`);
      res.writeHead(out.status, { "content-type": out.content_type });
      res.end(out.body);
    });
  });
}

/** The reason in a door error's body, or in the gateway's own error body,
 *  in a line: its type and message, cut to 300 characters. */
export function modelDoorWhy(body) {
  try {
    const e = JSON.parse(String(body ?? ""))?.error ?? {};
    return `${e.type ?? "error"}: ${String(e.message ?? "").replace(/\s+/g, " ").slice(0, 300)}`; // cut-ok: a log line's reason; the agent gets the whole body
  } catch {
    return String(body ?? "").replace(/\s+/g, " ").slice(0, 300); // cut-ok: a log line's reason; the agent gets the whole body
  }
}

/** The adapter's address settings this host passes on: the control base
 *  (through the guest address), the naming service and the app. */
export const ADAPTER_ADDRESS_VARS = ["MESH_GUEST_URL", "PAN_REGISTRAR", "MESH_CONSOLE"];
export function adapterAddresses(env) {
  return Object.fromEntries(ADAPTER_ADDRESS_VARS.filter((k) => /^https:\/\//.test(String(env?.[k] ?? ""))).map((k) => [k, String(env[k])]));
}

// ── the work, here ────────────────────────────────────────────────────────

/** The environment the work is given: the image's own settings with nothing
 *  secret in them, the model door, the directories, and what the supervisor
 *  set for this one message. Never the credential bundle. */
const TRY_PROXY_RE = /^http:\/\/try:[A-Za-z0-9_-]{16,64}@[a-z0-9.-]{3,253}:[0-9]{2,5}$/;
const TRY_ENV_RE = /^[A-Z][A-Z0-9_]{1,63}$/;
const TRY_RESERVED_RE = /^(AGENTMESH_|TENANT_|K_|MESH_|HTTPS?_PROXY$|NO_PROXY$)|^(PORT|ANTHROPIC_BASE_URL|ANTHROPIC_API_KEY|HOME|PATH|LD_LIBRARY_PATH|NODE_OPTIONS|PYTHONPATH)$/i;

/** What the person connected to a try, from its own secret's text: the
 *  egress door's address with the try's credential, and the settings its keys
 *  go in. Null when nothing is connected ("{}") or the text is not that. */
export function readTryConnect(text) {
  let c;
  try { c = JSON.parse(String(text ?? "")); } catch { return null; }
  if (!c || typeof c !== "object" || !TRY_PROXY_RE.test(String(c.proxy ?? ""))) return null;
  const env = {};
  for (const [k, v] of Object.entries(c.env && typeof c.env === "object" ? c.env : {})) {
    if (TRY_ENV_RE.test(k) && !TRY_RESERVED_RE.test(k) && typeof v === "string" && v.length <= 4096) env[k] = v;
  }
  // A host connected to it, which the tenant host asks the door about once.
  const check = typeof c.check === "string" && TRY_HOST_RE.test(c.check) ? c.check : null;
  return { proxy: c.proxy, env, ...(check ? { check } : {}) };
}
const TRY_HOST_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;

/** What the egress door answers a CONNECT for each host, through the try's
 *  proxy address: the status line only. The credential is sent to the door
 *  and never written down. */
export async function egressCheck(proxy, hosts, { connect = netConnect, timeoutMs = 8000 } = {}) {
  const m = /^http:\/\/try:([A-Za-z0-9_-]+)@([a-z0-9.-]+):([0-9]+)$/.exec(String(proxy ?? ""));
  if (!m) return ["tenant host: egress door: no door address to check"];
  const auth = Buffer.from(`try:${m[1]}`).toString("base64");
  const one = (host) => new Promise((done) => {
    const sock = connect({ host: m[2], port: Number(m[3]) });
    let got = "";
    const end = (w) => { try { sock.destroy(); } catch { /* gone */ } done(`tenant host: egress door: ${host}: ${w}`); };
    const timer = setTimeout(() => end("no answer"), timeoutMs);
    sock.on("connect", () => sock.write(`CONNECT ${host}:443 HTTP/1.1\r\nHost: ${host}:443\r\nProxy-Authorization: Basic ${auth}\r\n\r\n`));
    sock.on("data", (b) => { got += b.toString("latin1"); const i = got.indexOf("\r\n"); if (i >= 0) { clearTimeout(timer); end(got.slice(0, i)); } });
    sock.on("error", (e) => { clearTimeout(timer); end(`could not reach the door (${e.code ?? e.message})`); });
  });
  const out = [];
  for (const h of hosts) out.push(await one(h));
  return out;
}

export function workEnv(base, spec, tenant) {
  const env = {};
  for (const [k, v] of Object.entries(base ?? {})) {
    if (k === "AGENTMESH_CREDENTIALS_JSON" || /^(K_|TENANT_)/.test(k)) continue;
    env[k] = v;
  }
  return {
    ...env,
    HOME: base?.AGENT_HOME ?? "/home/agent",
    AGENTMESH_MODEL_URL: MODEL_URL,
    ANTHROPIC_BASE_URL: MODEL_URL,
    ANTHROPIC_API_KEY: PLACEHOLDER_KEY,
    ...Object.fromEntries((tenant?.directories ?? []).map((d) => [directoryVar(d), `${DIRECTORIES_ROOT}/${d}`])),
    ...(spec?.env ?? {}),
  };
}

/** Everything under a folder, handed to the agent's user. */
export function chownTree(path, uid, gid, chown = chownSync) {
  chown(path, uid, gid);
  let st;
  try { st = lstatSync(path); } catch { return; }
  if (!st.isDirectory()) return;
  for (const e of readdirSync(path)) {
    const p = join(path, e);
    if (lstatSync(p).isSymbolicLink()) continue;
    chownTree(p, uid, gid, chown);
  }
}

/** The supervisor's launcher, for work that runs in this container: the
 *  package's one-message entrypoint as a child, as the agent's user, in the
 *  job folder the supervisor staged. Same handle as a container execution:
 *  { finished, kill }. */
export function localExecution({ entrypoint, baseEnv, tenant, spawnImpl = spawn, chown = chownSync, user = AGENT_USER }) {
  return (spec) => {
    try {
      chownTree(spec.hostDir, user.uid, user.gid, chown);
    } catch (err) {
      return { finished: Promise.resolve({ code: 127, error: `the job folder could not be handed to the work: ${err?.message ?? err}` }), kill() {} };
    }
    let child;
    try {
      child = spawnImpl(process.execPath, [entrypoint], {
        cwd: spec.hostDir, env: workEnv(baseEnv, spec, tenant), stdio: ["ignore", "inherit", "pipe"],
        ...(process.getuid?.() === 0 ? { uid: user.uid, gid: user.gid } : {}),
      });
    } catch (err) {
      return { finished: Promise.resolve({ code: 127, error: `the work could not be started: ${err?.message ?? err}` }), kill() {} };
    }
    let err = "";
    child.stderr?.on("data", (d) => { err = (err + d).slice(-4000); process.stderr.write(d); });
    const finished = new Promise((resolve) => {
      child.on("error", (e) => resolve({ code: 127, error: `the work could not be started: ${e?.message ?? e}` }));
      child.on("close", (code) => resolve({ code: code ?? 0, error: err.trim().slice(-2000) }));
    });
    return { finished, kill() { try { child.kill("SIGTERM"); } catch { /* already gone */ } } };
  };
}

/**
 * The work's own server started as the agent wakes, beside the adapter, rather
 * than by its first message: an outside agent tried on the mesh, whose work is
 * http-agent.mjs (it has answers.json beside it), is run once with `--warm`,
 * as the work's user and with the work's environment, which starts its server
 * and exits. A harness image's server (harness-serve.mjs) starts its live
 * harness as it starts, so the harness is up, or on its way, while the adapter
 * connects. Any other work has no server to start: nothing is run. Returns
 * the child, or null.
 */
export function warmWork({ entrypoint, baseEnv, tenant, agentDir, cwd = JOBS_ROOT, spawnImpl = spawn, user = AGENT_USER }) {
  if (!existsSync(join(agentDir, "answers.json"))) return null;
  try {
    const child = spawnImpl(process.execPath, [entrypoint, "--warm"], {
      cwd, env: workEnv(baseEnv, null, tenant), stdio: ["ignore", "inherit", "inherit"],
      ...(process.getuid?.() === 0 ? { uid: user.uid, gid: user.gid } : {}),
    });
    child.on?.("error", (e) => log(`the work's own server could not be started ahead of its first message: ${e?.message ?? e}`));
    return child;
  } catch (err) {
    log(`the work's own server could not be started ahead of its first message: ${err?.message ?? err}`);
    return null;
  }
}

/**
 * The work's updates, carried into the adapter's own job folder while the job
 * runs. The work writes status lines to updates.jsonl in its folder under
 * /tmp/mesh, and the supervisor copies that folder into the adapter's only
 * when the job ends; the adapter reads its own folder's updates.jsonl about
 * once a second and streams each whole line to the sender. So every second
 * the bytes the work added, up to its last line end, are appended to the
 * adapter's file exactly as written: the copy at the end then writes the same
 * file again, nothing shrinks, and the adapter sends nothing twice. Once the
 * adapter's file is not the length this wrote (the copy at the end, or
 * anything else), the relay stops.
 */
export function relayUpdates(from, to, { everyMs = 1000 } = {}) {
  const size = (f) => { try { return statSync(f).size; } catch { return 0; } };
  let written = size(to);
  let read = written;
  let stopped = false;
  const tick = () => {
    if (stopped) return;
    try {
      if (size(to) !== written) { stopped = true; return; }
      const fd = openSync(from, "r");
      let chunk = null;
      try {
        const end = fstatSync(fd).size;
        if (end > read) {
          const buf = Buffer.alloc(Math.min(end - read, 1024 * 1024));
          const got = readSync(fd, buf, 0, buf.length, read);
          const cut = buf.subarray(0, got).lastIndexOf(0x0a);
          if (cut >= 0) chunk = buf.subarray(0, cut + 1);
        }
      } finally { closeSync(fd); }
      if (chunk) {
        appendFileSync(to, chunk);
        written += chunk.length;
        read += chunk.length;
      }
    } catch { /* no updates file yet, or the folder went: tried again */ }
  };
  const timer = setInterval(tick, everyMs);
  timer.unref?.();
  return { tick, stop() { stopped = true; clearInterval(timer); } };
}

/** The supervisor's worker, with the adapter's own job folder handed back to
 *  the adapter's user once the work's pieces are copied into it (the copy is
 *  made by this process, as root, before `finished` resolves), so the adapter
 *  can write the delivery's manifest beside them. When `workDirOf` names the
 *  work's own folder for a job and it is not the adapter's, the work's status
 *  lines are relayed into the adapter's folder while it runs (relayUpdates). */
export function handBackToAdapter(startWorker, { chown = chownSync, user = MESH_USER, workDirOf = null, everyMs = 1000 } = {}) {
  return (agent, entry, ctx) => {
    const h = startWorker(agent, entry, ctx);
    const dir = entry?.job?.dir;
    let from = null;
    try { from = dir && workDirOf ? workDirOf(agent, entry) : null; } catch { from = null; }
    const relay = from && resolvePath(from) !== resolvePath(dir) ? relayUpdates(join(from, "updates.jsonl"), join(dir, "updates.jsonl"), { everyMs }) : null;
    return {
      kind: h.kind, pid: h.pid, kill: () => h.kill(),
      finished: h.finished.then((r) => {
        relay?.stop();
        try { if (dir && existsSync(dir)) chownTree(dir, user.uid, user.gid, chown); } catch { /* the reply still goes; the adapter reads what it can */ }
        return r;
      }, (err) => { relay?.stop(); throw err; }),
    };
  };
}

/** The roster of one the supervisor is given. */
export function rosterRow({ name, handle, key, tenant, jobsAtOnce = 2 }) {
  return {
    name, home: MESH_USER.home, brain: "/bin/false", agent_key: key, handle,
    // The user the work runs as (tenant.json's agent_user, the agent user
    // unless it names another, never root). The supervisor, running as root,
    // refuses a row with no uid rather than run anything as root; the
    // launcher runs the work as this user in any case.
    uid: (tenant.agent_user ?? AGENT_USER).uid, gid: (tenant.agent_user ?? AGENT_USER).gid,
    job_seconds: tenant.job_seconds ?? undefined,
    ...(tenant.wants_replies ? { wants_replies: true } : {}),
    ...(tenant.answer_piece ? { answer_piece: tenant.answer_piece } : {}),
    ...(tenant.verify ? { verify: tenant.verify } : {}),
    // Work runs in this container and nowhere else: marked, with a "job" that
    // is only this file's launcher, never a Cloud Run execution.
    container: { job: "this-container" },
    container_only: true,
    jobs_at_once: jobsAtOnce,
  };
}

// ── the wake ──────────────────────────────────────────────────────────────

/** Whether a wake came from the platform's waker. Cloud Run has already
 *  refused anything not signed for an account allowed to call this service,
 *  and passes the token on with its signature taken off; this reads whose it
 *  was, so no other account that may someday be allowed to call can wake it.
 *  With no waker named, nothing is taken. */
export function wakeCaller(authorization, waker) {
  const want = String(waker ?? "").trim().toLowerCase();
  if (!want) return { ok: false, why: "this agent names no waker, so no wake is taken" };
  const m = /^Bearer\s+[A-Za-z0-9_-]+\.([A-Za-z0-9_-]+)\.[A-Za-z0-9_-]*$/.exec(String(authorization ?? "").trim());
  if (!m) return { ok: false, why: "a wake is a signed request from the platform" };
  let claims = null;
  try { claims = JSON.parse(Buffer.from(m[1], "base64url").toString("utf8")); } catch { /* said below */ }
  if (String(claims?.email ?? "").trim().toLowerCase() !== want) return { ok: false, why: "only the platform's waker may wake this agent" };
  return { ok: true };
}

/** What the supervisor is doing, as one string: it changes whenever a job
 *  starts or ends, a reply is settled, or the adapter's inbox changes. */
export function activityOf(a) {
  if (!a) return "";
  return [a.jobs?.size ?? 0, a.replying?.size ?? 0, a.startRetries?.size ?? 0, a.started ?? 0, a.finished ?? 0, (a.pendingIds ?? []).join(",")].join("|");
}

/** Whether work is under way: a job running, a reply being settled, or a
 *  start waiting to be tried again. A session never ends on one of these. */
export function busyOf(a) {
  return !!a && ((a.jobs?.size ?? 0) > 0 || (a.replying?.size ?? 0) > 0 || (a.startRetries?.size ?? 0) > 0);
}

/** How long before the longest a session may run a held one ends, at a moment with nothing under way, to be started again: its person's next message never meets the limit. */
export const RENEW_BEFORE_MS = 10 * 60_000;

/** Why a session ends now, or null: nothing has happened for the idle
 *  window and nothing is under way, it has run as long as one may, or it is
 *  held and near that, with nothing under way ("renew"). */
export function sessionEnd({ busy, held = false, sinceChangeMs, sinceStartMs, idleMs, maxMs }) {
  if (sinceStartMs >= maxMs) return "limit";
  if (held && !busy && sinceStartMs >= maxMs - RENEW_BEFORE_MS && sinceStartMs > RENEW_BEFORE_MS) return "renew";
  if (!busy && sinceChangeMs >= idleMs) return "idle";
  return null;
}

/** The two windows, from the environment, held to sane bounds. */
export function wakeWindows(env = process.env) {
  const n = (v, d, lo, hi) => { const x = Number(v); return Number.isFinite(x) && x > 0 ? Math.min(hi, Math.max(lo, Math.round(x))) : d; };
  return {
    idleMs: n(env.TENANT_WAKE_IDLE_SECONDS, DEFAULT_IDLE_SECONDS, 30, 900) * 1000,
    maxMs: n(env.TENANT_WAKE_MAX_SECONDS, DEFAULT_MAX_SECONDS, 120, 3300) * 1000,
  };
}

/**
 * One session: open (the adapter up, the supervisor watching), then look
 * every tick until the session ends, then close (the job summaries taken,
 * the supervisor stopped, the adapter stopped). `open` answers
 * { agent(), readyMs, died (a promise of why the adapter stopped), close(why) }.
 * `beat` is called every beatMs with where it stands; `abandoned()` says the
 * platform stopped waiting, which ends it as soon as nothing is under way.
 * `heldUntil()` is how long the platform asked for it to stay up with nothing
 * happening, while its person is there: the idle window starts after that. The
 * longest a session may run (maxMs) is not moved by it.
 */
export async function runSession({ open, now = Date.now, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), idleMs, maxMs, tickMs = 2000, beatMs = BEAT_MS, beat = () => {}, ready = () => {}, abandoned = () => false, heldUntil = () => 0 }) {
  const t0 = now();
  let s;
  try {
    s = await open();
  } catch (err) {
    return { ok: false, ended: "could not start", error: String(err?.message ?? err).slice(0, 300), session_ms: now() - t0, jobs: [] };
  }
  // The adapter is up: said to the waker as the wake host says it, so a
  // caller waiting on it (the keep check, docs/try-mode-plan.md) acts while
  // the agent is awake rather than after the session ends.
  try { ready({ ready: true, ready_ms: s.readyMs ?? now() - t0 }); } catch { /* a listener gone */ }
  let died = null;
  s.died?.then((why) => { died = why ?? "it stopped"; }, () => { died = "it stopped"; });
  let sig = activityOf(s.agent());
  let changed = now();
  let lastBeat = now();
  let ended = null;
  for (;;) {
    await sleep(tickMs);
    if (died) { ended = `the adapter stopped (${died})`; break; }
    const a = s.agent();
    const next = activityOf(a);
    if (next !== sig) { sig = next; changed = now(); }
    if (heldUntil() > changed) changed = Math.min(heldUntil(), now());
    const busy = busyOf(a);
    ended = sessionEnd({ busy, held: heldUntil() > now(), sinceChangeMs: abandoned() ? Infinity : now() - changed, sinceStartMs: now() - t0, idleMs, maxMs });
    if (ended) break;
    if (now() - lastBeat >= beatMs) {
      lastBeat = now();
      try { beat({ beat: Math.round((now() - t0) / 1000), busy }); } catch { /* a listener gone is not the session's problem */ }
    }
  }
  // Whether the adapter stopped on its own is read before closing: closing
  // stops it too, and that is the session ending as it should.
  const failed = died !== null;
  let jobs = [];
  try { jobs = (await s.close(ended)) ?? []; } catch { /* the session is over either way */ }
  return { ok: !failed, ended, ready_ms: s.readyMs ?? null, session_ms: now() - t0, jobs };
}

/** The longest one hold may ask for: a person's quiet half hour. Asked again while they are there. */
export const HOLD_MAX_MS = 30 * 60_000;
/** How long a wake's address asks the session to be held, in ms; null when it does not say. */
export function holdOf(url) {
  const m = /[?&]hold=(\d{1,6})(&|$)/.exec(String(url ?? ""));
  return m ? Math.min(HOLD_MAX_MS, Number(m[1]) * 1000) : null;
}

/**
 * The wake door on $PORT: GET answers the state (Cloud Run's own checks), POST
 * /wake from the waker joins the session in progress or starts one, and is
 * answered in lines (x-ndjson): one when it is taken, one every beat, and the
 * last with what the session did. `hold=<seconds>` keeps the session up that
 * long with nothing happening. POST /wake?touch=1&hold=<seconds> sets the same
 * on a session under way, or lets it go with 0; it never starts one, and
 * answers whether there was one. Anything else is refused.
 */
export function wakeServer({ waker, session, state = () => "asleep", log: say = log, now = Date.now }) {
  let current = null;
  let held = 0;
  let readyLine = null;
  const listeners = new Set();
  return createServer((req, res) => {
    if (req.method === "GET" && (req.url === "/" || req.url === "/healthz")) {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end(`${state()}\n`);
      return;
    }
    if (req.method !== "POST" || !/^\/wake(\?|$)/.test(req.url ?? "")) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "nothing here but the wake" }));
      return;
    }
    const who = wakeCaller(req.headers.authorization, waker);
    if (!who.ok) {
      say(`tenant host: a wake was refused: ${who.why}`);
      res.writeHead(403, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: who.why }));
      return;
    }
    req.resume();
    const hold = holdOf(req.url);
    if (/[?&]touch=1(&|$)/.test(req.url)) {
      if (current && hold !== null) held = now() + hold;
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify({ touched: !!current }));
      return;
    }
    if (hold !== null) held = now() + hold;
    res.writeHead(200, { "content-type": "application/x-ndjson", "cache-control": "no-store" });
    const line = (o) => { try { res.write(`${JSON.stringify(o)}\n`); } catch { /* gone */ } };
    const joined = !!current;
    line({ taken: true, joined, at: new Date().toISOString() });
    if (joined && readyLine) line(readyLine);
    const me = { line, open: true };
    listeners.add(me);
    res.on("close", () => { me.open = false; listeners.delete(me); });
    current ??= (readyLine = null, session({
      beat: (o) => { for (const l of listeners) l.line(o); },
      ready: (o) => { readyLine = o; for (const l of listeners) l.line(o); },
      abandoned: () => listeners.size === 0,
      heldUntil: () => held,
    }).finally(() => { current = null; readyLine = null; held = 0; }));
    current.then((r) => { line({ done: true, ...r }); res.end(); }, (err) => { line({ done: true, ok: false, error: String(err?.message ?? err).slice(0, 300), jobs: [] }); res.end(); });
  });
}

// ── settling the adapter layer, at build ──────────────────────────────────
//
// The adapter layer on an outside agent's image (the deployment manager's
// adapterDockerfile) runs `tenant-host.mjs --settle` once, as root, at build:
// it makes the adapter's user (mesh, 10002) and, when the image's own user is
// root or none, the agent user (10001), the folders the tenant host uses, and
// writes the work's user into tenant.json. Users are written into /etc/passwd
// and /etc/group directly, so the layer needs no useradd from the image.

const passwdRows = (text) => String(text ?? "").split("\n").map((l) => l.split(":")).filter((f) => f.length >= 7)
  .map((f) => ({ name: f[0], uid: Number(f[2]), gid: Number(f[3]), home: f[5] }));
const groupRows = (text) => String(text ?? "").split("\n").map((l) => l.split(":")).filter((f) => f.length >= 3)
  .map((f) => ({ name: f[0], gid: Number(f[2]) }));

/** The user the work runs as, from the image's own (`docker inspect`'s
 *  .Config.User: name, uid, name:group or uid:gid). Root, or none, is the
 *  agent user (10001), made when the image has no such uid. The root group is
 *  never kept: a gid of 0 becomes the agent group's. Refused in words when the
 *  image names a user or group its own files do not have. */
export function resolveWorkUser(user, passwd, group) {
  const users = passwdRows(passwd);
  const groups = groupRows(group);
  const said = String(user ?? "").trim();
  const [u, g] = said.split(":");
  const agent = () => {
    const has = users.find((x) => x.uid === AGENT_USER.uid);
    return has ? { name: has.name, uid: has.uid, gid: has.gid > 0 ? has.gid : AGENT_USER.gid, make: false } : { ...AGENT_USER, make: true };
  };
  if (!u) return agent();
  const numeric = /^\d+$/.test(u);
  const row = numeric ? users.find((x) => x.uid === Number(u)) : users.find((x) => x.name === u);
  if (!numeric && !row) throw new Error(`the image runs as ${said}, and its /etc/passwd has no user ${u}`);
  const uid = numeric ? Number(u) : row.uid;
  if (uid === 0) return agent();
  let gid = row?.gid ?? uid;
  if (g) {
    const grow = /^\d+$/.test(g) ? { gid: Number(g) } : groups.find((x) => x.name === g);
    if (!grow) throw new Error(`the image runs as ${said}, and its /etc/group has no group ${g}`);
    gid = grow.gid;
  }
  if (gid === 0) gid = AGENT_USER.gid;
  return { name: row?.name ?? `uid-${uid}`, uid, gid, make: false };
}

/** The lines /etc/passwd and /etc/group need for the adapter's user and, when
 *  it is made, the agent user. Refused in words when the image already uses
 *  the adapter's name or ids for something else. */
export function usersToAdd(passwd, group, work) {
  const users = passwdRows(passwd);
  const groups = groupRows(group);
  const add = { passwd: [], group: [] };
  const want = (who, gecos, home) => {
    const byName = users.find((x) => x.name === who.name);
    const byId = users.find((x) => x.uid === who.uid);
    if (byName && byName.uid !== who.uid) throw new Error(`the image already has a user ${who.name} with uid ${byName.uid}, and the adapter layer needs ${who.name} to be ${who.uid}`);
    if (byId && byId.name !== who.name) throw new Error(`uid ${who.uid} is ${byId.name} in this image, and the adapter layer needs it for ${who.name}`);
    if (!byName) add.passwd.push(`${who.name}:x:${who.uid}:${who.gid}:${gecos}:${home}:/usr/sbin/nologin`);
    const gName = groups.find((x) => x.name === who.name);
    const gId = groups.find((x) => x.gid === who.gid);
    if (gName && gName.gid !== who.gid) throw new Error(`the image already has a group ${who.name} with gid ${gName.gid}, and the adapter layer needs ${who.gid}`);
    if (!gName && !gId) add.group.push(`${who.name}:x:${who.gid}:`);
  };
  want(MESH_USER, "AgentMesh adapter", MESH_USER.home);
  if (work.make) {
    // The agent user's name, unless the image already gives it to someone.
    add.work_name = users.some((x) => x.name === AGENT_USER.name) ? `agent-${AGENT_USER.uid}` : AGENT_USER.name;
    want({ name: add.work_name, uid: AGENT_USER.uid, gid: AGENT_USER.gid }, "the agent's work", "/home/agent");
  }
  return add;
}

/** The folders never handed to the work, whatever the image names as its
 *  working folder: the system's, and the adapter layer's own. */
const NEVER_HANDED = ["/", "/bin", "/boot", "/dev", "/etc", "/home", "/home/mesh", "/lib", "/lib32", "/lib64", "/libx32", "/media", "/mnt", "/opt", "/opt/agent", "/opt/mesh", "/opt/tenant", "/proc", "/root", "/run", "/sbin", "/srv", "/sys", "/tmp", "/usr", "/usr/bin", "/usr/lib", "/usr/local", "/usr/local/bin", "/usr/local/lib", "/var", "/var/lib"];

/** The image's working folder when it may be handed to the work: absolute,
 *  with nothing that climbs, and not a system folder or one of the layer's;
 *  else null. */
export function workdirToHand(workdir) {
  const w = String(workdir ?? "").trim().replace(/\/+$/, "");
  if (!w.startsWith("/") || w.split("/").some((p) => p === "..")) return null;
  if (!w || NEVER_HANDED.includes(w)) return null;
  const inside = ["/opt/agent/", "/opt/mesh/", "/opt/tenant/", "/home/mesh/", "/proc/", "/sys/", "/dev/", "/etc/", "/usr/", "/bin/", "/sbin/", "/lib/", "/lib64/", "/boot/", "/run/"];
  // A folder under /usr/src (Node's images work in /usr/src/app) is an app's.
  if (/^\/usr\/src\/[^/]+/.test(w)) return w;
  return inside.some((p) => `${w}/`.startsWith(p)) ? null : w;
}

/** The settle step itself, under `root` (/ in the image; a folder in a test).
 *  Ownership is set only when this runs as root. */
export function settleImage({ root = "/", tenantFile = join(root, "opt", "tenant", "tenant.json"), log: say = log, check = true } = {}) {
  const at = (...p) => join(root, ...p);
  const asRoot = process.getuid?.() === 0;
  const own = (p, uid, gid) => { if (asRoot) chownSync(p, uid, gid); };
  const passwd = existsSync(at("etc", "passwd")) ? readFileSync(at("etc", "passwd"), "utf8") : "";
  const group = existsSync(at("etc", "group")) ? readFileSync(at("etc", "group"), "utf8") : "";
  let command = {};
  try { command = JSON.parse(readFileSync(at("opt", "agent", "command.json"), "utf8")); } catch (err) {
    throw new Error(`the image's own command (/opt/agent/command.json) could not be read: ${err?.message ?? err}`);
  }
  const work = resolveWorkUser(command.user, passwd, group);
  const add = usersToAdd(passwd, group, work);
  const appendLines = (file, lines) => {
    if (!lines.length) return;
    const before = existsSync(file) ? readFileSync(file, "utf8") : "";
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${before}${before && !before.endsWith("\n") ? "\n" : ""}${lines.join("\n")}\n`);
  };
  appendLines(at("etc", "passwd"), add.passwd);
  appendLines(at("etc", "group"), add.group);
  mkdirSync(at("home", "mesh"), { recursive: true, mode: 0o700 });
  own(at("home", "mesh"), MESH_USER.uid, MESH_USER.gid);
  if (work.make) { mkdirSync(at("home", "agent"), { recursive: true, mode: 0o755 }); own(at("home", "agent"), work.uid, work.gid); }
  for (const d of [DIRECTORIES_ROOT, JOBS_ROOT]) mkdirSync(at(...d.split("/").filter(Boolean)), { recursive: true, mode: 0o755 });
  // The image's working folder is the work's to write while it runs (an
  // agent's own files, a local sandbox, a SQLite file beside its code): an
  // image made for a developer's checkout writes there, and the try runs it
  // as a user the image may not have given that folder. Never a system folder.
  const workdir = workdirToHand(command.workdir);
  if (workdir && existsSync(at(...workdir.split("/").filter(Boolean))) && asRoot) chownTree(at(...workdir.split("/").filter(Boolean)), work.uid, work.gid);
  const t = JSON.parse(readFileSync(tenantFile, "utf8"));
  t.agent_user = { name: add.work_name ?? work.name, uid: work.uid, gid: work.gid };
  writeFileSync(tenantFile, `${JSON.stringify(t, null, 2)}\n`);
  if (check) {
    const places = adapterPlaces(readTenantFile(JSON.stringify(t)), {});
    if (places.bin.startsWith("/") && !existsSync(at(...places.bin.split("/").filter(Boolean)))) throw new Error(`the adapter's command is not at ${places.bin}`);
    const modules = at(...places.modules.split("/").filter(Boolean));
    let found = "";
    try { found = createRequire(join(modules, "x.js")).resolve("nkeys.js"); } catch { /* said below */ }
    if (!resolvePath(found).startsWith(resolvePath(modules))) {
      throw new Error(`the adapter's nkeys.js is not under ${places.modules}, so the agent's key could not be read`);
    }
    const entry = at("opt", "agent", "entrypoint.mjs");
    if (existsSync(entry)) {
      const r = spawnSync(process.execPath, ["--check", entry], { encoding: "utf8" });
      if (r.status !== 0) throw new Error(`the work's entrypoint does not load on this node: ${(r.stderr || "").trim().split("\n").pop()}`);
    }
  }
  say(`tenant host: settled: the work runs as ${t.agent_user.name} (${work.uid}:${work.gid}), the adapter as mesh (${MESH_USER.uid})`);
  return { work: t.agent_user, added: add };
}

// ── start ─────────────────────────────────────────────────────────────────

/** An adapter command, as mesh, without holding up the host: resolves its
 *  exit status and the end of what it said. */
function asMesh(bin, args, env) {
  return new Promise((resolve) => {
    let said = "";
    let child;
    try { child = spawn(bin, args, { env, uid: MESH_USER.uid, gid: MESH_USER.gid, stdio: ["ignore", "pipe", "pipe"] }); } catch (err) { resolve({ status: 127, said: String(err?.message ?? err) }); return; }
    const timer = setTimeout(() => { try { child.kill("SIGKILL"); } catch { /* gone */ } }, 60_000);
    const take = (d) => { said = (said + d).slice(-4000); };
    child.stdout?.on("data", take);
    child.stderr?.on("data", take);
    child.on("error", (err) => { clearTimeout(timer); resolve({ status: 127, said: String(err?.message ?? err) }); });
    child.on("close", (code) => { clearTimeout(timer); resolve({ status: code, said }); });
  });
}

async function main() {
  // The key's text, and both of the variables that may carry it taken out of
  // this process's environment before anything is started, so no child
  // inherits either.
  let got;
  try { got = credentialText(process.env); } finally {
    delete process.env[CREDENTIALS_JSON_ENV];
    delete process.env[CREDENTIALS_FILE_ENV];
  }
  // What the person connected to a try (the try's own secret, TRY_CONNECT):
  // taken out of this process's environment, and handed to the work alone as
  // AGENT_TRY_CONNECT, which http-agent gives the agent's server. The adapter
  // is started with an environment of its own and never sees it.
  const connected = readTryConnect(process.env.TRY_CONNECT);
  delete process.env.TRY_CONNECT;
  if (connected) process.env.AGENT_TRY_CONNECT = JSON.stringify(connected);
  // Once a container, what the door answers this try for a host connected to
  // it and for one that is not: one log line each, never the credential.
  if (connected?.check) {
    void egressCheck(connected.proxy, [connected.check, "example.com"]).then((lines) => { for (const l of lines) log(l); }, () => {});
  }
  const raw = got.text;
  if (got.from !== CREDENTIALS_JSON_ENV) {
    // A secret mounted as a file is readable by whoever its mode lets; the
    // work runs as another user, and is told nothing of where it is.
    try { if (statSync(got.from).mode & 0o004) log(`the credential file ${got.from} can be read by every user in this container; a person's agent is better given its key as ${CREDENTIALS_JSON_ENV}`); } catch { /* read already */ }
  }
  const name = String(process.env.TENANT_AGENT_NAME ?? "").trim();
  const handle = String(process.env.TENANT_AGENT_HANDLE ?? "").trim().toLowerCase();
  const gateway = String(process.env.TENANT_MODEL_GATEWAY ?? DEFAULT_GATEWAY).trim();
  const waker = String(process.env.TENANT_WAKER ?? "").trim();
  const windows = wakeWindows(process.env);
  // The container's start, as near as this process knows it: its own.
  const bornAt = Date.now() - Math.round(process.uptime() * 1000);
  let state = "starting";
  if (process.getuid?.() !== 0) throw new Error("the tenant host runs as root, so the key and the work can be kept apart");
  if (!name || !handle) throw new Error("TENANT_AGENT_NAME and TENANT_AGENT_HANDLE are the deployment manager's to set, and are not set");
  if (!waker) throw new Error("TENANT_WAKER is the deployment manager's to set, and is not set, so nothing could wake this agent");
  const bundle = readBundle(raw);
  // The mesh and the registrar, tried from now on (watchNetwork): a wake
  // starts the adapter once both take a connection.
  const network = watchNetwork(meshUrlOf(bundle.servers), { also: [["the registrar", process.env.PAN_REGISTRAR]] });
  // The adapter's word: waiting until both have answered (an adapter started
  // before then waits for it, mesh-adapter networkWord).
  writeNetworkFile({ waiting: true }, ADAPTER_NETWORK_FILE);
  void network.then((r) => writeNetworkFile({ waiting: false, reached: r.ok, ms: r.ms, tries: r.tries }, ADAPTER_NETWORK_FILE));
  const tenant = readTenantFile(existsSync(TENANT_FILE) ? readFileSync(TENANT_FILE, "utf8") : "{}");
  const places = adapterPlaces(tenant, process.env);
  const workUser = tenant.agent_user;

  // The key, into the adapter's folder, which only the mesh user may read.
  const require = createRequire(places.modules);
  const nk = (() => { const m = require("nkeys.js"); return m.default ?? m; })();
  const kp = nk.fromSeed(new TextEncoder().encode(bundle.seed));
  const key = kp.getPublicKey();
  mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
  writeFileSync(join(STATE_DIR, "identity.json"), JSON.stringify({ public_key: key, seed: bundle.seed, created_at: new Date().toISOString() }), { mode: 0o600 });
  writeFileSync(join(STATE_DIR, "mesh.creds"), bundle.creds, { mode: 0o600 });
  const draftPath = draftPathOf(tenant, process.env);
  if (existsSync(draftPath)) {
    const bound = bindDescriptor(JSON.parse(readFileSync(draftPath, "utf8")),
      { key, handle, version: process.env.AGENT_PACKAGE_VERSION },
      (m) => Buffer.from(kp.sign(new TextEncoder().encode(m))).toString("base64"));
    if (bound) {
      const bytes = Buffer.from(`${JSON.stringify(bound, null, 2)}\n`, "utf8");
      writeFileSync(join(STATE_DIR, "descriptor.json"), bytes, { mode: 0o600 });
      writeFileSync(join(STATE_DIR, "descriptor-binding.json"), `${JSON.stringify(bindingRecord(bytes))}\n`, { mode: 0o600 });
    } else {
      log("the package's descriptor could not be bound and signed with this agent's key, so none is installed; the adapter serves its own minimal one");
    }
  }
  writeFileSync(join(STATE_DIR, "acts-for.json"), `${JSON.stringify(actsForRecord())}
`, { mode: 0o600 });
  chownTree(`${MESH_USER.home}/.agentmesh`, MESH_USER.uid, MESH_USER.gid);
  chmodSync(STATE_DIR, 0o700);

  // Where the work keeps what outlives one message, for as long as this
  // container lives, and where each message's folder goes.
  for (const d of tenant.directories) mkdirSync(`${DIRECTORIES_ROOT}/${d}`, { recursive: true });
  mkdirSync(JOBS_ROOT, { recursive: true });
  chownTree(DIRECTORIES_ROOT, workUser.uid, workUser.gid);

  // Who may reach it at first, settled before the adapter ever starts. Its
  // owner's own agents are admitted by the adapter without asking; nobody
  // outside the mesh reaches it. A handle in TENANT_ADMIT is let in with
  // `contacts admit` (its old name, `contacts allow`, refuses since
  // 2026-11-04).
  const meshEnv = {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin", HOME: MESH_USER.home,
    MESH_ADAPTER_STATE: STATE_DIR, MESH_URL: meshUrlOf(bundle.servers),
    // The environment's own addresses, when the deployment manager names them
    // (a try carries the public adapter, whose built-in ones are prod's).
    ...adapterAddresses(process.env),
    // The mesh connection opened a few times a little apart and the first to
    // open kept (an adapter that reads it: mesh-adapter racing-websocket.mjs):
    // a new instance's first seconds behind Cloud NAT are patchy.
    MESH_CONNECT_RACE_MS: String(CONNECT_RACE_MS),
  };
  // Whether this layer's adapter waits for the host's network word itself
  // (MESH_NETWORK_FILE, mesh-adapter networkWord; ADAPTER_NETWORK_FILE);
  // read from its file once.
  const takesWord = adapterTakesNetworkWord(places);
  // Each is a whole adapter command, about a second on a starting container:
  // run while the host goes on and the network is tried, and waited for
  // before the adapter starts. None at all when there is nobody to admit and
  // no roster yet (contactsToSettle): the adapter's own defaults already keep
  // everyone outside the mesh out.
  const contacts = contactsToSettle(process.env.TENANT_ADMIT, existsSync(join(STATE_DIR, "admission.json")));
  const prepared = (async () => {
    for (const args of contacts) {
      const r = await asMesh(places.bin, args, meshEnv);
      if (r.status !== 0) log(`agentmesh ${args.join(" ")} did not take: ${(r.said || "").trim().split("\n").pop()}`);
    }
  })();

  const sup = await import(pathToFileURL(join(here, "supervisor.mjs")).href);
  const api = async () => {
    const a = sup.readSessionApi(MESH_USER.home);
    if (!a) throw new Error("the adapter has not written its session file yet");
    return a;
  };
  const send = async (body) => {
    const a = await api();
    const r = await sup.fetchLocal(sup.dialOf(a, "/send"), {
      method: "POST", headers: { authorization: `Bearer ${a.token}`, "content-type": "application/json" }, body: JSON.stringify(body),
    });
    return r.json();
  };
  const resolve = async (h) => {
    const a = await api();
    const r = await sup.fetchLocal(sup.dialOf(a, `/diag/resolve?handle=${encodeURIComponent(h)}`), { headers: { authorization: `Bearer ${a.token}` }, signal: AbortSignal.timeout(20_000) });
    const j = await r.json();
    return j?.result?.resolved && typeof j.result.agentId === "string" ? j.result.agentId : null;
  };
  // The model door answers only while the adapter is up; between wakes a
  // call has nothing to go through, and nothing is running to make one.
  modelDoor({ send, to: gatewayKey(resolve, gateway) }).listen(MODEL_PORT, "127.0.0.1");
  const entrypoint = join(process.env.AGENT_DIR ?? "/opt/agent", "entrypoint.mjs");
  const jobsAtOnce = Math.min(10, Math.max(1, Number(process.env.TENANT_JOBS_AT_ONCE) || 2));
  let wakes = 0;

  /** One session's start: the adapter as mesh, answering, then the supervisor
   *  with a roster of one, whose job summaries are kept for the answer. */
  const open = async () => {
    wakes += 1;
    const cold = wakes === 1;
    const t0 = Date.now();
    state = "waking";
    // The work's own server, started at once (warmWork): what it reaches out
    // for waits for the network itself (NETWORK_FILE).
    warmWork({ entrypoint, baseEnv: process.env, tenant, agentDir: process.env.AGENT_DIR ?? "/opt/agent", user: workUser });
    // The adapter, once its contacts are set and the mesh takes a connection;
    // an adapter that waits for this host's word itself (takesWord) is
    // started at once, so its own start is done while the network is tried.
    await prepared;
    if (!takesWord) await network;
    const waitedMs = Date.now() - t0;
    const adapter = spawn(places.bin, ["start", "--inbox", "--name", name, "--unattended"], {
      env: { ...meshEnv, ...(takesWord ? { MESH_NETWORK_FILE: ADAPTER_NETWORK_FILE } : {}) }, uid: MESH_USER.uid, gid: MESH_USER.gid, stdio: ["ignore", "inherit", "inherit"],
    });
    const networkMs = takesWord ? network.then((r) => r?.ms ?? null, () => null) : null;
    let exited = null;
    const died = new Promise((r) => adapter.on("exit", (code, signal) => { exited = String(signal ?? code); r(exited); }));
    const stopAdapter = async () => {
      if (exited !== null) return;
      try { adapter.kill("SIGTERM"); } catch { /* gone */ }
      const done = await Promise.race([died.then(() => true), new Promise((r) => setTimeout(() => r(false), 10_000))]);
      if (!done) { try { adapter.kill("SIGKILL"); } catch { /* gone */ } await died; }
    };
    try {
      for (let i = 0; ; i++) {
        if (exited !== null) throw new Error(`the adapter stopped as it started (${exited})`);
        try {
          const a = await api();
          if (!sup.pidAlive(a.pid)) throw new Error("an earlier adapter's session file");
          const r = await sup.fetchLocal(sup.dialOf(a, "/version"), { headers: { authorization: `Bearer ${a.token}` }, signal: AbortSignal.timeout(5000) });
          if (r.ok) break;
        } catch { /* not yet */ }
        if (Date.now() - t0 - waitedMs > 120_000) throw new Error("the adapter did not answer its session interface in two minutes");
        await new Promise((r) => setTimeout(r, ADAPTER_POLL_MS));
      }
    } catch (err) {
      await stopAdapter();
      state = "asleep";
      throw err;
    }
    const jobs = [];
    const mount = { hostRoot: JOBS_ROOT, containerRoot: JOBS_ROOT };
    // The work's own folder for a job, when the supervisor puts it apart from
    // the adapter's, so its status lines are carried across while it runs.
    const workDirOf = typeof sup.containerJobPlacement === "function"
      ? (agent, entry) => { const p = sup.containerJobPlacement(agent, entry, mount); return p.collectDir ? p.hostDir : null; }
      : null;
    const supervisor = new sup.Supervisor({
      agents: [rosterRow({ name, handle, key, tenant, jobsAtOnce })],
      startWorker: handBackToAdapter(sup.containerWorker({
        execute: localExecution({ entrypoint, baseEnv: process.env, tenant, user: workUser }),
        mount,
        report: async () => ({ ok: true }),
      }), { workDirOf }),
      fileDeployRequest: async () => ({ ok: false, error: "a person's agent cannot file a deploy request from the tenant sandbox" }),
      fileStepCharge: async () => ({ ok: false, error: "a person's agent files no step charges from the tenant sandbox" }),
      // The job summaries go back in the wake's answer, not over the network.
      fileJobs: async (body) => { jobs.push(...(body?.jobs ?? [])); return { ok: true }; },
      jobsReportMs: 3_600_000,
      ...SESSION_RETRY,
    }).start();
    const readyMs = Date.now() - t0;
    state = "serving";
    const netMs = networkMs ? await networkMs : null;
    log(`${READY_LINE} ${handle} (${cold ? `cold, ${Date.now() - bornAt} ms since the container started` : "warm"}; the adapter answered in ${readyMs} ms${waitedMs >= 50 ? `, ${waitedMs} ms of it waiting for its contacts${takesWord ? "" : " and the network"}` : ""}${netMs !== null && cold ? `; it was started beside the wait for the network, which took ${netMs} ms` : ""})`);
    return {
      readyMs,
      died,
      agent: () => supervisor.agent(name),
      close: async (why) => {
        try { await supervisor.sendJobReports(); } catch { /* what was kept is what goes */ }
        supervisor.stop();
        await stopAdapter();
        state = "asleep";
        log(`${ASLEEP_LINE} ${handle} (${why}; ${jobs.length} job${jobs.length === 1 ? "" : "s"} this wake)`);
        return jobs;
      },
    };
  };

  const server = wakeServer({
    waker,
    state: () => state,
    session: ({ beat, ready, abandoned, heldUntil }) => {
      const cold = wakes === 0;
      return runSession({ open, ...windows, beat, ready, abandoned, heldUntil }).then((r) => ({ ...r, cold, container_ms: Date.now() - bornAt }));
    },
  });
  server.requestTimeout = 0;
  server.headersTimeout = 0;
  server.listen(Number(process.env.PORT || 8080), "0.0.0.0");
  state = "asleep";
  log(`${ASLEEP_LINE} ${handle}: waiting to be woken by ${waker} (${Date.now() - bornAt} ms after the container started)`);
  process.on("SIGTERM", () => process.exit(0));
  process.on("SIGINT", () => process.exit(0));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href && process.argv[2] === "--settle") {
  try { settleImage(); } catch (err) {
    log(`the adapter layer could not be settled: ${String(err?.message ?? err).slice(0, 400)}`);
    process.exit(1);
  }
} else if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    log(`the tenant host could not start: ${String(err?.message ?? err).slice(0, 400)}`);
    process.exit(1);
  });
}
