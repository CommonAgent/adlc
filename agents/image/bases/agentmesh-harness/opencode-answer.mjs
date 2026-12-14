#!/usr/bin/env node
// opencode's final words, out of what `opencode run --format json` printed.
//
// WHY THIS FILE EXISTS. Piped, `opencode run` prints every text part the model
// writes as it goes, so what it printed is the model's working notes ("I'll
// start by reading the skills", "I'll pull what's running in Marketing") with
// the answer at the end. A person asking their own agent "how's it going" got
// all of it as the reply (2026-12-13), because a turn that files no answer.md
// is answered with what the harness printed (harness-serve.mjs, one-message.mjs).
// The contract (docs/harness-contract.md in the AgentMesh repository, rule 2)
// asks for the work's final words only: so the wrapper asks opencode for its
// events instead, and this prints the text the model wrote after its last tool
// call, and nothing it said before or between tool calls.
//
// Only the session the wrapper started is in the events (opencode filters out
// a sub-agent's parts itself). An error event is said on stderr, where the
// wrapper's other diagnostics go, so it never becomes the reply.
//
//   node opencode-answer.mjs <file of JSON events>   prints the final words
import { readFileSync } from "node:fs";

/** The words of an error event, as opencode names them. */
const errorWords = (e) => String(e?.data?.message ?? e?.message ?? e?.name ?? JSON.stringify(e ?? "an error with no words"));

/**
 * Read opencode's JSON events (one per line): `{ text, errors }`, where text
 * is what the model wrote after its last tool call, its parts in order and
 * each once, and errors the words of every error event. A line that is not an
 * event is passed over.
 */
export function finalWords(events) {
  let said = new Map();
  const errors = [];
  for (const line of String(events ?? "").split(/\r?\n/)) {
    if (!line.trim()) continue;
    let ev;
    try { ev = JSON.parse(line); } catch { continue; }
    if (!ev || typeof ev !== "object") continue;
    if (ev.type === "tool_use") said = new Map();
    else if (ev.type === "text" && typeof ev.part?.text === "string") said.set(ev.part.id ?? `part-${said.size}`, ev.part.text.trim());
    else if (ev.type === "error") errors.push(errorWords(ev.error));
  }
  return { text: [...said.values()].filter(Boolean).join("\n\n"), errors };
}

/**
 * Where a turn's time went, from the same events: when opencode's first step
 * began after the harness did (`startedMs`, epoch ms; everything before it is
 * the harness and opencode starting), how many steps (each one model call)
 * and which tool calls, and when the last event came. One line, for the
 * container's log (harness-serve.mjs prints the harness's "timing:" lines);
 * "" when the events carry no times.
 */
export function timingOf(events, startedMs) {
  const times = [];
  let steps = 0;
  const tools = [];
  for (const line of String(events ?? "").split(/\r?\n/)) {
    let ev;
    try { ev = JSON.parse(line); } catch { continue; }
    if (!ev || typeof ev !== "object") continue;
    if (Number.isFinite(ev.timestamp)) times.push(ev.timestamp);
    if (ev.type === "step_start") steps += 1;
    else if (ev.type === "tool_use") tools.push(String(ev.part?.tool ?? "a tool"));
  }
  const start = Number(startedMs);
  if (!times.length || !Number.isFinite(start) || start <= 0) return "";
  return `opencode's first step began ${Math.min(...times) - start} ms in, the last event came at ${Math.max(...times) - start} ms; `
    + `${steps} step${steps === 1 ? "" : "s"}, ${tools.length ? `tool calls: ${tools.join(", ")}` : "no tool calls"}`;
}

const thisFile = process.argv[1] ? process.argv[1].replace(/\\/g, "/").split("/").pop() : "";
if (thisFile && import.meta.url.endsWith(thisFile)) {
  let raw = "";
  try { raw = readFileSync(process.argv[2], "utf8"); } catch (e) {
    process.stderr.write(`opencode-answer: what opencode printed could not be read (${e.message})\n`);
    process.exit(3);
  }
  const { text, errors } = finalWords(raw);
  for (const e of errors) process.stderr.write(`opencode: ${e}\n`);
  const timing = timingOf(raw, process.env.HARNESS_STARTED_MS);
  if (timing) process.stderr.write(`timing: ${timing}\n`);
  if (text) process.stdout.write(`${text}\n`);
}
