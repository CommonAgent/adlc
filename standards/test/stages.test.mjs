// stages.json holds the lifecycle's stages as data: the site checks its
// stages page against it (agenticdevelopment.ai, tools/check-stages.mjs), and
// the auditor and the console read it. This checks its shape, that the stages are
// there once each, numbered 0 to 26 in order, and that every stage the
// auditor checks a record for is one of them. From 1.1.0 it also checks the
// roles that hold the stages and the evidence formats, and from 1.3.0 each
// stage's cadence. From 1.4.0 it checks Reverse engineering (number 0, before
// Requirements), the as-built record it hands back, the stages that may be
// given parts of it, and the starting points. From 1.9.0 it checks Inspection
// and Admission, the one way in for every agent, and the stages numbered again.
//   node --test standards/test/*.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, "..", "..");
const json = (...p) => JSON.parse(readFileSync(join(REPO, ...p), "utf8"));
const data = json("standards", "stages.json");

const PHASES = ["define", "make", "ship", "prove", "use", "run", "change"];
// Other agents key on these ids; a change to one is a change to them.
const IDS = ["reverse-engineering", "inspection", "requirements", "architecture", "impact", "source", "test", "code", "review", "security", "package", "release", "admission", "deploy","conformance", "acceptance", "docs", "publish", "retract", "monitor", "eval", "incident", "cost", "update", "reconfigure", "rollback", "decommission"];
const TEXT = ["name", "role", "given", "hands_back", "done_when", "why"];

const nonEmpty = (v) => typeof v === "string" && v.trim().length > 0;

test("the file has a version, the seven phases in order, and 27 stages", () => {
  assert.match(data.version, /^\d+\.\d+\.\d+$/);
  assert.ok(nonEmpty(data.about));
  assert.deepEqual(data.phases.map((p) => p.id), PHASES);
  for (const p of data.phases) assert.ok(nonEmpty(p.name), `phase ${p.id} has no name`);
  assert.equal(data.stages.length, 27);
});

test("the ids are the 27 named ones, once each, in order, numbered 0 to 26", () => {
  const ids = data.stages.map((s) => s.id);
  assert.equal(new Set(ids).size, ids.length, "an id is listed twice");
  assert.deepEqual(ids, IDS);
  assert.deepEqual(data.stages.map((s) => s.number), IDS.map((_, i) => i));
  const names = data.stages.map((s) => s.name);
  assert.equal(new Set(names).size, names.length, "a name is listed twice");
});

test("every stage carries every member, of the right kind", () => {
  for (const s of data.stages) {
    for (const k of TEXT) assert.ok(nonEmpty(s[k]), `${s.id}: ${k} is empty`);
    assert.ok(PHASES.includes(s.phase), `${s.id}: phase ${s.phase}`);
    assert.equal(typeof s.person_gate, "boolean", `${s.id}: person_gate`);
    for (const k of ["reference_holders", "assets", "aliases"]) {
      assert.ok(Array.isArray(s[k]) && s[k].every(nonEmpty), `${s.id}: ${k} is not a list of words`);
    }
    assert.equal(s.reference_holder, s.reference_holders[0] ?? null, `${s.id}: reference_holder is the first of reference_holders, or null`);
    assert.equal(s.asset, s.assets[0] ?? null, `${s.id}: asset is the first of assets, or null`);
    for (const h of s.reference_holders) assert.match(h, /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/, `${s.id}: holder ${h}`);
    for (const p of s.parts ?? []) for (const k of ["name", "role", "given", "hands_back"]) assert.ok(nonEmpty(p[k]), `${s.id}: part ${p.name}: ${k}`);
  }
  const aliases = data.stages.flatMap((s) => s.aliases);
  assert.ok(aliases.every((a) => !IDS.includes(a)) && new Set(aliases).size === aliases.length, "an alias repeats or names a stage");
});

test("the phases run in order, each stage inside its own", () => {
  const order = data.stages.map((s) => PHASES.indexOf(s.phase));
  for (let i = 1; i < order.length; i++) assert.ok(order[i] >= order[i - 1], `${data.stages[i].id} is in ${data.stages[i].phase}, after a later phase`);
  for (const p of PHASES) assert.ok(order.includes(PHASES.indexOf(p)), `phase ${p} has no stage`);
});

test("a person approves or decides at Requirements, Impact, Admission and Acceptance", () => {
  const gate = Object.fromEntries(data.stages.map((s) => [s.id, s.person_gate]));
  for (const id of ["requirements", "impact", "admission", "acceptance"]) assert.equal(gate[id], true, id);
});

// The auditor names a stage by the record it checks. Most of its keys are a
// stage's id or alias; these name the stage that makes the record.
const RECORD_STAGE = { "build-record": "release", descriptor: "deploy", "deployment-record": "deploy" };
// Usability is a stage the reference repository adds in Prove (optional);
// it is not one of the lifecycle's stages, so the auditor's line for it maps to none.
const OUTSIDE_THE_STAGES = new Set(["usability"]);

test("every stage the auditor checks maps to one of the stages, with the same name and asset", () => {
  const holders = json("agents", "agent-auditor", "references", "stage-holders.json").stages;
  const byKey = new Map();
  for (const s of data.stages) for (const k of [s.id, ...s.aliases]) byKey.set(k, s);
  for (const [key, h] of Object.entries(holders)) {
    if (OUTSIDE_THE_STAGES.has(key)) continue;
    const s = RECORD_STAGE[key] ? data.stages.find((x) => x.id === RECORD_STAGE[key]) : byKey.get(key);
    assert.ok(s, `the auditor's stage ${key} is not in stages.json`);
    assert.equal(h.made_at, s.name, `the auditor's ${key} is made at "${h.made_at}"; stages.json calls ${s.id} "${s.name}"`);
    assert.ok(s.assets.includes(h.asset), `the auditor's ${key} checks "${h.asset}"; ${s.id} makes ${JSON.stringify(s.assets)}`);
  }
  // The stage-holders list and the auditor's order name the same stages, and
  // its order follows the lifecycle's.
  const src = readFileSync(join(REPO, "agents", "agent-auditor", "scripts", "stages.mjs"), "utf8");
  const order = JSON.parse(src.match(/export const STAGE_ORDER = (\[[^\]]*\])/)[1]);
  assert.deepEqual([...order].sort(), Object.keys(holders).sort());
  const numbers = order.filter((k) => !OUTSIDE_THE_STAGES.has(k)).map((k) => (RECORD_STAGE[k] ? data.stages.find((x) => x.id === RECORD_STAGE[k]) : byKey.get(k)).number);
  for (let i = 1; i < numbers.length; i++) assert.ok(numbers[i] >= numbers[i - 1], `the auditor checks ${order[i]} before an earlier stage`);
});

// Version 1.1.0 adds the roles that hold the stages, so an organization can
// choose who holds each one, and the open formats outside holders hand their
// evidence back in.
const ROLE_ID = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;

test("every role has an id, a name, its contract page, its offering and the stages it holds", () => {
  assert.ok(Array.isArray(data.roles) && data.roles.length > 0, "the file lists no roles");
  const ids = data.roles.map((r) => r.id);
  assert.equal(new Set(ids).size, ids.length, "a role is listed twice");
  for (const r of data.roles) {
    assert.match(r.id, ROLE_ID, `role ${r.id}`);
    assert.ok(nonEmpty(r.name), `${r.id}: no name`);
    assert.equal(r.contract, `https://agentroles.ai/${r.id}.html`, `${r.id}: contract`);
    assert.equal(r.offering, `role-${r.id}`, `${r.id}: offering`);
    assert.ok(Array.isArray(r.stages) && r.stages.length > 0, `${r.id}: holds no stage`);
    for (const s of r.stages) assert.ok(IDS.includes(s), `${r.id}: holds "${s}", which is not a stage`);
    assert.equal(new Set(r.stages).size, r.stages.length, `${r.id}: a stage is listed twice`);
  }
});

test("a role's reference agent is null or an agent in this repository", () => {
  for (const r of data.roles) {
    assert.ok(r.reference_agent === null || nonEmpty(r.reference_agent), `${r.id}: reference_agent`);
    if (r.reference_agent) assert.ok(existsSync(join(REPO, "agents", r.reference_agent)), `${r.id}: there is no agents/${r.reference_agent}`);
  }
});

test("every stage names the roles that hold it, and they agree with the roles' own lists", () => {
  const roles = new Map(data.roles.map((r) => [r.id, r]));
  for (const s of data.stages) {
    assert.ok(Array.isArray(s.role_ids) && s.role_ids.length > 0, `${s.id}: no role_ids`);
    for (const id of s.role_ids) {
      assert.ok(roles.has(id), `${s.id}: role ${id} is not in roles`);
      assert.ok(roles.get(id).stages.includes(s.id), `${s.id} names ${id}, but ${id} does not list ${s.id}`);
    }
  }
  for (const r of data.roles) for (const st of r.stages) {
    assert.ok(data.stages.find((s) => s.id === st).role_ids.includes(r.id), `${r.id} lists ${st}, but ${st} does not name ${r.id}`);
  }
});

test("the requester holds Acceptance, alone, and holds nothing else", () => {
  const req = data.roles.find((r) => r.id === "requester");
  assert.ok(req, "there is no requester role");
  assert.deepEqual(req.stages, ["acceptance"]);
  assert.equal(req.reference_agent, null, "the requester is a person, so no agent holds it for reference");
  assert.deepEqual(data.stages.find((s) => s.id === "acceptance").role_ids, ["requester"]);
});

test("the evidence formats are listed once each, with a name and what each is read for", () => {
  const formats = data.evidence_formats;
  assert.ok(Array.isArray(formats) && formats.length > 0, "the file lists no evidence formats");
  const ids = formats.map((f) => f.id);
  assert.equal(new Set(ids).size, ids.length, "a format is listed twice");
  for (const f of formats) {
    assert.match(f.id, ROLE_ID, `format ${f.id}`);
    assert.ok(nonEmpty(f.name) && nonEmpty(f.read_for), `${f.id}: name or read_for is empty`);
  }
  for (const id of ["sarif", "cyclonedx", "spdx", "slsa", "in-toto", "otel-genai", "pact"]) assert.ok(ids.includes(id), `${id} is not listed`);
});

// Version 1.3.0 adds each stage's cadence, so a client can show a build by
// what runs on it: the routine on every build, the stages set up once per
// product and carried forward, and the actions run when something happens.
const CADENCES = ["every_build", "setup", "when_needed"];
const EVERY_BUILD = ["requirements", "test", "code", "review", "security", "package", "release", "admission", "deploy", "conformance", "acceptance", "docs"];
const SETUP = ["architecture", "source", "publish", "monitor", "eval", "incident", "cost", "update"];
const WHEN_NEEDED = ["reverse-engineering", "inspection", "impact","retract", "reconfigure", "rollback", "decommission"];

test("the three cadences are listed once each, in order, with a name and what each means", () => {
  assert.ok(Array.isArray(data.cadences), "the file lists no cadences");
  assert.deepEqual(data.cadences.map((c) => c.id), CADENCES);
  for (const c of data.cadences) assert.ok(nonEmpty(c.name) && nonEmpty(c.about), `${c.id}: name or about is empty`);
});

test("every stage has one of the three cadences, grouped as the lifecycle runs them", () => {
  for (const s of data.stages) assert.ok(CADENCES.includes(s.cadence), `${s.id}: cadence ${JSON.stringify(s.cadence)}`);
  const of = (c) => data.stages.filter((s) => s.cadence === c).map((s) => s.id);
  assert.deepEqual(of("every_build"), EVERY_BUILD);
  assert.deepEqual(of("setup"), SETUP);
  assert.deepEqual(of("when_needed"), WHEN_NEEDED);
});

test("from 1.3.0 the file says what a cadence is", () => {
  const [major, minor] = data.version.split(".").map(Number);
  assert.ok(major > 1 || (major === 1 && minor >= 3), `version ${data.version} carries cadences, so it is 1.3.0 or later`);
  assert.match(data.about, /cadence/);
});

// Version 1.4.0 adds Reverse engineering, run when needed: when a codebase
// that already exists is adopted, or when it drifts. It is numbered 0. From
// 1.9.0 the stages after it are numbered again, with Inspection at 1.
const byId = (id) => data.stages.find((s) => s.id === id);
const AS_BUILT_PARTS = ["behaviors", "architecture as built", "interfaces", "dependencies", "existing tests and gaps"];

// From 1.4.1 the reverse engineer role names its reference agent,
// agents/reverse-engineer. The stage's own reference_holder stays null until
// the stage card on the site names it, as the Impact stage's does.
test("Reverse engineering is stage 0, in Define before Requirements, run when needed, held by the reverse engineer", () => {
  const s = byId("reverse-engineering");
  assert.deepEqual([s.number, s.phase, s.name, s.cadence], [0, "define", "Reverse engineering", "when_needed"]);
  assert.equal(data.stages[0], s, "it comes first");
  assert.equal(byId("inspection").number, 1, "Inspection is beside it");
  assert.equal(byId("requirements").number, 2, "Requirements follows the two entry stages");
  assert.deepEqual(s.role_ids, ["reverse-engineer"]);
  assert.equal(s.reference_holder, null, "the stage card names no reference holder yet");
  const role = data.roles.find((r) => r.id === "reverse-engineer");
  assert.deepEqual([role.name, role.stages, role.reference_agent], ["Reverse engineer", ["reverse-engineering"], "reverse-engineer"]);
});

test("it runs on adoption or on drift, never by routine, and on drift covers only what changed", () => {
  const s = byId("reverse-engineering");
  assert.match(s.given, /adoption, when the codebase is taken on/);
  assert.match(s.given, /drift, when the code changed outside the lifecycle/);
  assert.match(s.given, /its commit differs from the last one any build knew/);
  assert.match(s.given, /the last as-built record/);
  assert.match(s.hands_back, /on drift only what changed since the last record/);
  assert.match(s.why, /on drift each changed behavior goes there to be approved, flagged as a bug for the backlog, or dropped/);
  assert.match(s.why, /lives fully inside the lifecycle never needs it again/);
  assert.match(s.why, /never runs by routine/);
  assert.equal(data.starting_points.find((p) => p.id === "existing-code").enters, "reverse-engineering", "adoption is a starting point");
});

test("it has no gate of its own: the person decides at Requirements", () => {
  assert.equal(byId("reverse-engineering").person_gate, false);
  assert.match(byId("requirements").given, /as-built record/);
  assert.match(byId("requirements").given, /approves, flags as a bug for the backlog, or drops/);
});

test("it hands back the as-built record in five parts, tied to its source, and is done when nothing goes past the evidence", () => {
  const s = byId("reverse-engineering");
  assert.deepEqual(s.assets, ["As-built record"]);
  assert.match(s.given, /named commit/);
  assert.match(s.hands_back, /^the as-built record, tied to its source \(the repository, the commit digest, and whether the code was only read or also run\)/);
  const parts = s.hands_back.split("\n").filter((l) => l.startsWith("- ")).map((l) => l.slice(2).split(":")[0]);
  assert.deepEqual(parts, AS_BUILT_PARTS);
  assert.match(s.hands_back, /CycloneDX or SPDX/);
  for (const f of ["cyclonedx", "spdx"]) assert.ok(data.evidence_formats.some((e) => e.id === f), `${f} is an evidence format`);
  assert.match(s.done_when, /every claim names its evidence/);
  assert.match(s.done_when, /every gap is marked/);
  assert.match(s.done_when, /nothing is inferred beyond the evidence/);
});

test("the stages after it may be given parts of the record, and each keeps the words it had", () => {
  const given = {
    requirements: ["somebody's account of what they want, with whatever they have", /the as-built record/],
    architecture: ["the spec, and the organization's stack", /part 2 of the as-built record/],
    impact: ["the change, the running version, and what depends on it", /parts 2 and 4 of the as-built record/],
    test: ["the spec, and the agent's own files from Design", /parts 1 and 5 of the as-built record\), from which it writes characterization tests that pin today's behavior until Requirements says otherwise/],
    security: ["the architecture record and the design, the programs, and everything the package will ask for", /parts 2 and 4 of the as-built record/],
  };
  for (const [id, [before, added]] of Object.entries(given)) {
    const s = byId(id);
    assert.ok(s.given.startsWith(`${before}; where code already exists, `), `${id}: the given starts with its old words`);
    assert.match(s.given, added, id);
  }
  assert.equal(byId("architecture").parts[0].given, byId("architecture").given, "the Architecture part is given the same");
});

// The starting points: what someone brings, and the stage it enters at.
test("every starting point names what it brings, the stage it enters at, the stages it skips ahead to, and why", () => {
  const points = data.starting_points;
  assert.ok(Array.isArray(points) && points.length > 0, "the file lists no starting points");
  const ids = points.map((p) => p.id);
  assert.equal(new Set(ids).size, ids.length, "a starting point is listed twice");
  const num = (id) => byId(id).number;
  for (const p of points) {
    assert.match(p.id, ROLE_ID, `starting point ${p.id}`);
    assert.ok(nonEmpty(p.brings) && nonEmpty(p.why), `${p.id}: brings or why is empty`);
    assert.ok(IDS.includes(p.enters), `${p.id}: enters "${p.enters}", which is not a stage`);
    assert.ok(Array.isArray(p.then), `${p.id}: then is not a list`);
    const path = [p.enters, ...p.then];
    for (const s of p.then) assert.ok(IDS.includes(s), `${p.id}: then names "${s}", which is not a stage`);
    for (let i = 1; i < path.length; i++) assert.ok(num(path[i]) > num(path[i - 1]), `${p.id}: ${path[i]} comes before ${path[i - 1]}`);
  }
  for (const [id, enters] of Object.entries({ "existing-code": "reverse-engineering", "outside-agent": "inspection", skill: "security", "business-process": "source", "working-code": "security", package: "security" })) {
    assert.equal(points.find((p) => p.id === id)?.enters, enters, `${id} enters at ${enters}`);
  }
});

test("every starting point that gets credentials passes Security review first, or Inspection when it is let in as it is, and every one ends in a valid package", () => {
  const num = (id) => byId(id).number;
  for (const p of data.starting_points) {
    // The named stages come first; after the last one the lifecycle runs in
    // its order, so a path that stops before Security review still reaches it.
    const path = [p.enters, ...p.then];
    const last = num(path[path.length - 1]);
    assert.ok(path.includes("security") || path.includes("inspection") || last < num("security"), `${p.id} skips Security review`);
  }
  assert.ok(Array.isArray(data.starting_point_rules) && data.starting_point_rules.every(nonEmpty));
  assert.match(data.starting_point_rules.join("\n"), /gets credentials passes Security review first/);
  assert.match(data.starting_point_rules.join("\n"), /An outside agent let in as it is passes Inspection in its place/);
  assert.match(data.starting_point_rules.join("\n"), /ends in a valid package/);
});

// Version 1.9.0: one way in for every agent. Inspection reads an outside
// agent without running it; Admission, between Release and Deploy, checks and
// records, and Deploy carries out what it records.
test("from 1.9.0 every starting point passes Admission before Deploy", () => {
  const num = (id) => byId(id).number;
  for (const p of data.starting_points) {
    const path = [p.enters, ...p.then];
    const last = num(path[path.length - 1]);
    assert.ok(path.includes("admission") || last < num("admission"), `${p.id} skips Admission`);
  }
  assert.match(data.starting_point_rules.join("\n"), /Every starting point passes Admission before Deploy/);
  const outside = data.starting_points.find((p) => p.id === "outside-agent");
  assert.deepEqual([outside.enters, outside.then], ["inspection", ["admission", "deploy"]]);
  assert.deepEqual(data.starting_points.find((p) => p.id === "package").then, ["release", "admission", "deploy"]);
});

test("from 1.9.0 Inspection is stage 1, beside Reverse engineering, run when needed, held by the inspector, and it runs nothing and gives no verdict", () => {
  const [major, minor] = data.version.split(".").map(Number);
  assert.ok(major > 1 || (major === 1 && minor >= 9), `version ${data.version} carries Inspection, so it is 1.9.0 or later`);
  const s = byId("inspection");
  assert.deepEqual([s.number, s.phase, s.name, s.cadence, s.person_gate], [1, "define", "Inspection", "when_needed", false]);
  assert.deepEqual(s.role_ids, ["inspector"]);
  assert.deepEqual(s.assets, ["Inspection report"]);
  assert.match(s.given, /code at a named commit, and its agent card if it has one/);
  assert.match(s.hands_back, /with no verdict/);
  const parts = s.hands_back.split("\n").filter((l) => l.startsWith("- ")).map((l) => l.slice(2).split(":")[0]);
  assert.deepEqual(parts, ["what it does", "systems", "risks", "tests", "portability"]);
  assert.match(s.hands_back, /Required, Optional, or any one of these, with what the company must supply/);
  assert.match(s.done_when, /every system the code reads is listed with what it needs, every risk names its place in the code, and nothing was run/);
  assert.match(s.why, /skips it, because Review and Security review already say the same/);
  const role = data.roles.find((r) => r.id === "inspector");
  assert.deepEqual([role.name, role.stages, role.reference_agent], ["Inspector", ["inspection"], null]);
});

test("from 1.9.0 Admission is between Release and Deploy, a person decides at it, and it checks and records but does not deploy", () => {
  const s = byId("admission");
  assert.deepEqual([s.phase, s.name, s.cadence, s.person_gate], ["ship", "Admission", "every_build", true]);
  assert.equal(s.number, byId("release").number + 1);
  assert.equal(byId("deploy").number, s.number + 1);
  assert.deepEqual(s.role_ids, ["admission-checker"]);
  assert.deepEqual(s.assets, ["Admission record"]);
  assert.match(s.given, /the inspection report, or for an agent built in this lifecycle its review findings and security statement/);
  assert.match(s.given, /the company's admission rules; and the agent owner's decision/);
  const kinds = s.hands_back.split("\n").filter((l) => l.startsWith("- ")).map((l) => l.slice(2).split(":")[0]);
  assert.deepEqual(kinds, ["for a trial", "to go live"]);
  assert.match(s.hands_back, /stays out at that version/);
  assert.match(s.done_when, /every admission rule is marked passed or failed, with the line of the report behind it/);
  assert.match(s.done_when, /recorded with who and when/);
  assert.match(s.why, /admitted twice, first for a trial and then to go live/);
  assert.match(s.why, /Deploy carries out the result/);
  const role = data.roles.find((r) => r.id === "admission-checker");
  assert.deepEqual([role.name, role.stages, role.reference_agent], ["Admission controller", ["admission"], null]);
  assert.ok(!data.roles.find((r) => r.id === "deployment-manager").stages.includes("admission"), "the deployment manager does not hold Admission");
});

test("from 1.9.0 Deploy carries out the admission record, in four kinds of place; Eval may grade a trial; Update follows a new Admission; Decommission waits on the owner", () => {
  const deploy = byId("deploy");
  assert.match(deploy.given, /the signed admission record/);
  const where = deploy.given.split("\n").filter((l) => l.startsWith("- ")).map((l) => l.slice(2));
  assert.equal(where.length, 4);
  assert.match(where[0], /^a test environment, for a trial$/);
  assert.match(where[1], /harness the company runs in its own environment, with the AgentMesh Adapter beside it/);
  assert.match(where[2], /^the platform$/);
  assert.match(where[3], /registration of its A2A agent card, where nothing is installed/);
  assert.match(deploy.done_when, /it went only where the admission record lets it/);
  assert.match(byId("eval").why, /grade a trial deployment, in a test environment beside the agent in use, before the live Admission/);
  assert.match(byId("update").given, /passes Admission again first, and Inspection too when it comes from outside/);
  assert.match(byId("decommission").given, /^the owner's yes/);
  assert.match(byId("decommission").given, /an incident, or a retirement in an approved plan/);
});

test("from 1.4.0 the file says what Reverse engineering and a starting point are", () => {
  const [major, minor] = data.version.split(".").map(Number);
  assert.ok(major > 1 || (major === 1 && minor >= 4), `version ${data.version} carries Reverse engineering, so it is 1.4.0 or later`);
  assert.match(data.about, /Reverse engineering/);
  assert.match(data.about, /starting_points/);
});

// Version 1.5.0 adds the starting point as-built-record: the as-built record of
// code kept elsewhere, built again without taking that code on.
test("from 1.5.0 an as-built record of code kept elsewhere is a starting point, entering at Requirements, with nothing adopted", () => {
  const [major, minor] = data.version.split(".").map(Number);
  assert.ok(major > 1 || (major === 1 && minor >= 5), `version ${data.version} carries as-built-record, so it is 1.5.0 or later`);
  const p = data.starting_points.find((x) => x.id === "as-built-record");
  assert.ok(p, "as-built-record is a starting point");
  assert.deepEqual([p.enters, p.then], ["requirements", []]);
  assert.match(p.brings, /as-built record of code kept elsewhere/);
  assert.match(p.brings, /a rewrite, a port, or a clean-room rebuild/);
  assert.match(p.why, /nothing is adopted, so Code writes the code fresh/);
  assert.match(data.about, /as-built-record/);
  // The givens of Requirements and Test cover a build that starts from the record too.
  assert.match(byId("requirements").given, /where code already exists, or where a build starts from the as-built record of code kept elsewhere, the as-built record/);
  assert.match(byId("test").given, /where a build starts from the as-built record of code kept elsewhere, the same parts and the interfaces \(part 3\)/);
});

// Version 1.7.0: one holder may hold several stages, and each writing stage
// names the check that decides it.
test("from 1.7.0 one holder may hold several stages, and each writing stage names the check that decides it", () => {
  const [major, minor] = data.version.split(".").map(Number);
  assert.ok(major > 1 || (major === 1 && minor >= 7), `version ${data.version} carries checked_by, so it is 1.7.0 or later`);
  assert.match(data.about, /one holder may hold several stages: what must be separate is each stage's check, not its author/);
  // From 1.8.0 the writing stages are in two phases: the spec, then the build,
  // whose gates are checked together. A check names its phase and its gate,
  // never a stage it answers for alone, and nothing is fixed stage by stage.
  assert.match(data.about, /two phases by one builder: the spec \(Requirements\), which the person approves before anything is built on it; and the build/);
  const want = { requirements: [["spec", "spec"]], architecture: [["build", "architecture"], ["build", "files"]], test: [["build", "test"]], code: [["build", "code"]] };
  for (const [id, gates] of Object.entries(want)) {
    const s = byId(id);
    assert.deepEqual(s.checked_by.map((c) => [c.phase, c.gate]), gates, id);
    for (const c of s.checked_by) {
      assert.equal(c.check, "node .adlc/check.mjs", id);
      assert.equal(c.stage, undefined, `${id}: a check names its phase and gate, not a stage`);
      assert.ok(c.asks.length > 40, `${id}: what the check asks is said`);
      assert.doesNotMatch(c.asks, /pinned|Then the pull request opens/, `${id}: nothing is fixed stage by stage`);
    }
  }
  assert.match(byId("code").done_when, /the approved spec and the tests, once fixed, have not changed/);
  assert.match(byId("requirements").done_when, /the refusals|what the agent refuses/);
  assert.match(byId("requirements").done_when, /the person has approved the spec$/);
  assert.match(byId("code").done_when, /read only the settings the agent's files declare/);
  for (const s of data.stages) if (!want[s.id]) assert.equal(s.checked_by, undefined, `${s.id} names no check of the plugin`);
});
