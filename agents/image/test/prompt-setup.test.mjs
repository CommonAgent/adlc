// The prompt the harness writes for an agent at work (agent cleanup contract,
// section 7): its setup whole and never to be read, skills listed once, one
// way to read a skill, and "being tried" only for a real try. Fakes only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SETUP_WARN_BYTES, agentSetupOf, framedPrompt, skillsOf } from "../bases/tenant-harness/harness-serve.mjs";
import { tmp } from "./helpers.mjs";

const SETUP_BODY = "# Who you are\nYou are Page Checker for Larkmoor Foods.\n\n## How you work\nFinish the job.";
const setupText = (fm) => `---\nname: agent-setup\ndescription: Who this agent is.\n${fm}---\n${SETUP_BODY}\n`;

function pkgWith(setup) {
  const pkg = tmp("prompt-setup-");
  const put = (name, text) => { mkdirSync(join(pkg, "skills", name), { recursive: true }); writeFileSync(join(pkg, "skills", name, "SKILL.md"), text); };
  put("check-a-page", "---\nname: check-a-page\ndescription: Checks a page before it goes live.\n---\nCheck it.\n");
  if (setup !== null) put("agent-setup", setup);
  return pkg;
}
const args = (pkg, extra = {}) => ({ label: "Page Checker", pkg, jobDir: "/tmp/j", text: "Check the page.", skills: skillsOf(pkg), turns: 0, ...extra });

test("agentSetupOf: the body without its front matter, and whether skills are read with read_skill", () => {
  const a = agentSetupOf(pkgWith(setupText('metadata:\n  reads-skills: "read_skill"\n')));
  assert.equal(a.body, SETUP_BODY);
  assert.equal(a.readSkill, true);
  const b = agentSetupOf(pkgWith(setupText("")));
  assert.equal(b.readSkill, false);
  assert.equal(agentSetupOf(pkgWith(null)), null, "no setup skill: none");
  assert.equal(agentSetupOf(pkgWith("---\nname: agent-setup\n---\n")), null, "an empty body: none");
});

test("an agent at work: setup whole, told who it is, not a try, never sent to read the setup; read_skill lists the skills, so the prompt lists none and names no folder", () => {
  const pkg = pkgWith(setupText('metadata:\n  reads-skills: "read_skill"\n'));
  const p = framedPrompt(args(pkg, { setup: agentSetupOf(pkg) }));
  assert.ok(p.includes(SETUP_BODY), "the setup body is in the prompt whole");
  assert.equal(p.split("You are Page Checker for Larkmoor Foods.").length, 2, "said once");
  assert.ok(p.startsWith("You are Page Checker. You work for the organization your setup names."));
  assert.ok(!/being tried/.test(p));
  assert.match(p, /Read a skill with read_skill before you work from it\./);
  assert.ok(!/SKILL\.md|\/skills|Its skills:|check-a-page|agent-setup/.test(p), "no list, no folder, no file to read");
  assert.ok(p.endsWith("The request:\nCheck the page."));
});

test("an agent at work without read_skill: the folder and the list stay, without the setup, which is already whole in the prompt", () => {
  const pkg = pkgWith(setupText(""));
  const p = framedPrompt(args(pkg, { setup: agentSetupOf(pkg) }));
  assert.ok(p.includes(SETUP_BODY));
  assert.match(p, /read the SKILL\.md of each skill that fits the request/);
  assert.match(p, /- check-a-page: Checks a page before it goes live\./);
  assert.ok(!/- agent-setup/.test(p), "the setup is not listed as a skill to read");
  assert.ok(!/being tried/.test(p));
});

test("no setup: a real try, as before", () => {
  const pkg = pkgWith(null);
  const p = framedPrompt(args(pkg, { setup: agentSetupOf(pkg) }));
  assert.ok(p.startsWith("You are Page Checker, being tried on AgentMesh."));
  assert.match(p, /- check-a-page: /);
  assert.match(p, /read the SKILL\.md of each skill/);
});

test("a chat agent is as before (skills in its instructions); only its fallback to reading skills follows read_skill; a setup is never inlined into a chat", () => {
  const pkg = pkgWith(setupText('metadata:\n  reads-skills: "read_skill"\n'));
  const setup = agentSetupOf(pkg);
  const inst = framedPrompt(args(pkg, { setup, chat: { instructions: true, conversation: [] } }));
  assert.match(inst, /already in your starting instructions, whole/);
  assert.ok(!inst.includes(SETUP_BODY) && !/read_skill/.test(inst));
  assert.ok(inst.startsWith("You are Page Checker, the person's own agent on AgentMesh"));
  const fell = framedPrompt(args(pkg, { setup, chat: { instructions: false, conversation: [] } }));
  assert.match(fell, /Read a skill with read_skill/);
  assert.ok(!fell.includes(SETUP_BODY));
});

test("a large setup is kept whole (the warning is in the log, where it is read)", () => {
  const big = `---\nname: agent-setup\n---\n${"x".repeat(SETUP_WARN_BYTES + 10)}\n`;
  const pkg = pkgWith(big);
  const setup = agentSetupOf(pkg);
  assert.ok(setup.bytes > SETUP_WARN_BYTES);
  assert.ok(framedPrompt(args(pkg, { setup })).includes("x".repeat(SETUP_WARN_BYTES + 10)));
});
