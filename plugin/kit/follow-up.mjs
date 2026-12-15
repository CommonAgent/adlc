// Follow-ups: what a message is to the work an agent did before it.
//
// Every message is one job, but a conversation is more than one message. A
// person who asked for a search and then says "only from the last week" wants
// the last search narrowed, not a search for the words "only from the last
// week"; "what's the third one about?" asks about the list there; "thanks"
// asks for nothing. Until this module only Media Maker (0.1.5) and Brief
// coach read the conversation, and every other scripted agent took each
// message as a new job.
//
// WHAT IT READS: THE TURN CONTEXT. Every turn in a work room comes with
// (AgentMesh docs/harness-contract.md, rule 2):
//   room-conversation.md   every word said in the room, oldest first (a file)
//   conversation.json      the agent's own earlier exchanges there: each
//                          request said to it and each answer it gave, with
//                          the files it delivered. Two hosts hand it two
//                          ways: the container runner puts it at
//                          MESH_JOB_DIR/conversation.json, and the files the
//                          turns carried under conversation/, each with its
//                          path written into its turn; a fleet adapter saves
//                          it among the message's files, with the files its
//                          turns carried beside it, each under the last 8
//                          characters of its ref and a dash, and the turns
//                          name refs (conversationIn reads both)
//   run-context.json       a process step's context (a file), when the
//                          message is a step of a process run; one that
//                          comes with the room's conversation is a file on
//                          the room's drive, which a room sends again with
//                          every message, and the message is not a step
// A later turn of a conversation outside a room (a reply into a job) carries
// conversation.json the same way; a one-shot call carries none of them.
// readTurnContext reads them into one shape: the exchanges, oldest first, and
// the last output with the request behind it and every change asked since.
//
// WHAT IT SAYS: ONE OF FIVE.
//   change   a change to the last output: redo it from the original request
//            with the change (withChange hands over both)
//   new      a new request, worked as if nothing came before
//   about    a question about the last output: answer it from that output
//   chat     thanks, or words that ask for nothing the agent does
//   status   how the work stands
// A process step is always `new`: its run context says what it is, and a step
// works exactly as it did before this module. A message with nothing before
// it is `new` unless it is thanks, a status question, or (for an agent whose
// questions are not requests) a question.
//
// RULES, NOT A MODEL. These are Media Maker 0.1.5's rules for a follow-up
// after a picture (packages/makers/media-maker/scripts/route.mjs, rules.md
// "Follow-ups"), with the words that name a picture made a vocabulary each
// agent gives (wordsFor): what its output is called, the verbs that ask for a
// new one, the words that say a change. The same words always go the same way,
// choosing costs nothing, and a wrong choice is fixed by saying it plainly
// ("a new search of ..."), which a model call would not make cheaper or
// surer. A change the words do not signal is still taken as one, with
// `sure: false`, and the agent says in one line how it took it.
//
// WHERE IT LIVES. The master is this file in the ADLC
// (agents/package-maker/shared/follow-up.mjs). A package carries it byte for
// byte as scripts/follow-up.mjs, listed under each skill that runs it in
// plugin.json's build entry, because a package carries its own scripts and the
// host packs only the package's folder. A test in each repository that uses it
// holds every copy to the master, and the ADLC kit carries it as
// .adlc/follow-up.mjs for a new build to copy.
//
// Pure: nothing here reaches a network or a model; readTurnContext reads files.
//
//   needs: node >= 22
//   import { readTurnContext, classify, wordsFor, withChange } from "./follow-up.mjs";

import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";

export const FOLLOW_UP_VERSION = "1.0.0";
export const KINDS = ["change", "new", "about", "chat", "status"];
export const ROOM_CONVERSATION = "room-conversation.md";
export const CONVERSATION_FILE = "conversation.json";
export const RUN_CONTEXT = "run-context.json";
export const CONVERSATION_FORMAT = "agentmesh-conversation-v1";

// ── the words: Media Maker 0.1.5's, with what names a picture as vocabulary ──

/** Words that make it one more, not the one there. */
const ONE_MORE = "(?:a|an|another|one|some|two|three|four|a few|several|new|a new|a second|a different|a fresh|one more)";
/** "another one of a cat", "now one for the bake sale". */
export const ONE_OF = /(?:\b(?:another|a new|a different|a second|one more)(?:\s+(?:one|version))?|(?:^|\b(?:now|next|then|and)\s+)one)\s+(?:of|about|for|showing)\s+\S/i;
/** Make it again ("try again", "redo it", "another version"), with any change after. */
export const AGAIN = /^\s*(?:(?:can|could|would) you\s+|please\s+)?(?:try (?:it |that )?again|again|redo(?: it| that)?|do (?:it|that) again|one more(?: time)?|another (?:one|version|take|go)|make (?:it |that )?again|start over|regenerate(?: it)?|re-?make(?: it)?)\b/i;
/** Thanks or praise, with nothing to change. */
export const THANKS = /^\s*(?:(?:thanks?|thank you|ty|great|perfect|awesome|nice|cool|love it|looks (?:great|good|nice)|ok(?:ay)?|good|lovely|excellent|amazing|wonderful|beautiful|brilliant|fantastic)(?: so much| a lot| very much)?[\s!.,]*)+$/i;

// A question, by how it starts: a question word with a verb after it ("what
// is she holding", "who are you"), or a verb that opens a question and a
// question mark ("is it too dark?", "can you tell me a joke?"). Words that
// suggest rather than ask ("what about a beach?", "how about outdoors",
// "what if she wore a hat") and a few words with a question mark ("outdoors?",
// "red hair?") are not questions: after an output they are changes to it.
export const ASKS = /^\s*(?:(?:ok(?:ay)?|so|and|but|hey|hi|also|btw|quick question|one question)[,:]?\s+)*(?:(?:what|what's|whats|who|who's|whose|whom|where|where's|when|which|why)\b(?!\s+(?:about|if|a|an|not|don't|dont|do not)\b)|how(?:'s|\s+(?:do|does|did|is|are|was|were|can|could|would|will|should|many|much|long|old|come|big|far|often|tall|old)\b))/i;
export const ASKS_AUX = /^\s*(?:(?:ok(?:ay)?|so|and|but|hey|hi|also|btw)[,:]?\s+)*(?:is|are|am|was|were|do|does|did|has|have|had|can|could|will|would|should|shall|may|might|isn't|aren't|doesn't|don't|didn't|won't|wouldn't|can't|couldn't|shouldn't)\b[^]*\?\s*$/i;
/** A question that asks for a request to be done: "can you…", "could you…". */
export const REQUEST_FORM = /^\s*(?:please\s+)?(?:(?:can|could|would|will|won't)\s+(?:you|u)\b|(?:can|could|may)\s+(?:i|we)\s+(?:get|have)\b|would you mind\b)/i;
/** Asking to be told about something: "tell me about the third one", "explain #2". */
export const TELL_ABOUT = /^\s*(?:please\s+)?(?:(?:can|could|would) you\s+)?(?:tell me (?:more )?about|explain|describe|summari[sz]e|say more about)\b/i;
/** "it", "this" and "that", and the phrases where "it" points at nothing made. */
export const POINTS_IT = /\b(?:it|its|it's|this|that)\b/i;
export const NOT_IT = /\bwhat time is it\b|\bhow(?:'s| is| was) it going\b|\bis it (?:raining|sunny|snowing|cold|hot) (?:out|outside|today)\b|\b(?:cost|costs|price|pay|charge|charged)\b/i;

/** Words that say a message is a change to the output there (Media Maker 0.1.5's, whole). */
const CHANGE_WORDS = "change|edit|make (?:it|her|him|them|the|this|that|his|their|everyone|everything|both|she|he|they)|instead|rather|should(?:n't| not)? (?:be|have|look|wear|stand|sit|hold|face)|needs? to be|remove|delete|replace|swap|add|put|turn|move|crop|recolou?r|fix|adjust|give (?:her|him|them|it)|have (?:her|him|them|it)|without|no more|not so|too|keep|zoom|flip|rotate|shift|more|less|brighter|darker|bigger|smaller|larger|lighter|warmer|cooler|colder|softer|sharper|clearer|happier|sadder|older|younger|taller|shorter|wider|narrower|closer|further|farther|higher|lower|simpler|busier|calmer|bolder|richer|deeper|thinner|thicker|longer|funnier|cuter|scarier|prettier|nicer|better";
/** Words that point at nothing in particular, left out when a question's words are matched to what was asked. */
const STOP_WORDS = "about after again also another based because before being between both called could each every from have here into just like make made more most much need only other over please same show some such than that their them then there these they this those through very want were what when where which while will with would your";

/** What an agent's output is called when someone asks for one, by default: the words a text or a list goes by. */
export const OUTPUT_NOUNS = "(?:one|result|list|answer|search|draft|version|copy|output|report|page|link|item|entry|file|document|summary|table|brief|post|section|paragraph)";
/** The verbs a new request opens with, by default. */
export const ASKING_VERBS = "make|create|write|draft|do|produce|generate|find|deliver|give me|show me|send me|get me|i want|i need|i'd like|i would like|can i (?:get|have)|could i (?:get|have)";
/** The verbs that make one more of something new, by default. */
export const MAKING_VERBS = "write|draft|make|create|generate|produce|find";
/** The parts of an output named with the, this or that, by default: "the list", "this draft". */
export const PLACED_NOUNS = "list|draft|result|results|answer|report|summary|search|copy|version|intro|ending|title";
/** Who and what a question about an output can point at, by default. */
export const WHO_WORDS = "she|he|they|her|him|them|his|hers|their|those|these";
/** What can be asked about in an output, by default: its parts and its order. */
export const SEEN_WORDS = /\b(?:first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|last|top|bottom|title|titles|link|links|source|sources|date|dates|item|items|entry|entries|line|lines|section|part|mean|means|say|says)\b/i;
/** Words that ask for work to be done, whatever the form, by default. */
export const DOING_WORDS = /\b(?:make|create|write|draft|redo|rewrite|change|edit|find|search|look (?:up|for)|give me|show me|send me|generate|produce)\b/i;

/**
 * The words an agent's follow-ups are read with: Media Maker 0.1.5's rules,
 * with what names its output given by the agent. Strings are regular
 * expression sources; `seen` and `doing` are regular expressions.
 *   nouns     what the output is called, as "(?:a|b|c)"
 *   asking    the verbs a new request opens with ("make", "give me")
 *   making    the verbs that make one more of something new ("draw a ...")
 *   placed    the parts of an output named with the, this or that
 *   who       who and what a question about the output points at
 *   cues      more words that say a message is a change (added to Media Maker's)
 *   seen      what can be asked about in an output
 *   doing     words that ask for work, so a question with them is a request
 *   stop      more words that point at nothing in particular
 *   opens     words a new request opens with, as a regular expression (a searcher's "search for ..."), or null
 *   thanks    what thanks is, as a regular expression, when it is more than THANKS (an agent may add "thanks for the list")
 *   overlap   whether a question that shares words with what was asked is about the output
 *   questionsAreRequests  whether a question not about the output is a request (a searcher's)
 */
export function wordsFor({
  nouns = OUTPUT_NOUNS, asking = ASKING_VERBS, making = MAKING_VERBS, placed = PLACED_NOUNS, who = WHO_WORDS,
  cues = "", seen = SEEN_WORDS, doing = DOING_WORDS, stop = "", opens = null, thanks = THANKS, overlap = true, questionsAreRequests = false,
} = {}) {
  return {
    nouns,
    NEW_ASK: new RegExp(`\\b(?:${asking})\\b(?:[\\s:]+(?:me|us|please|just|now|also|then))*[\\s:]+${ONE_MORE}\\s+(?:[\\w'-]+\\s+){0,4}?${nouns}s?\\b`, "i"),
    START_NEW: new RegExp(`^\\s*(?:(?:ok(?:ay)?|now|next|also|and|please|great|thanks|perfect|cool|nice)[,!.]?\\s+)*(?:a|an|another|one more|a new|new|a different|a second)\\s+(?:[\\w'-]+\\s+){0,3}?${nouns}s?\\b`, "i"),
    ONE_OF,
    DRAW_NEW: new RegExp(`\\b(?:${making})(?:\\s+(?:me|us))?\\s+(?:a|an|another|some|two|three|a few|several)\\b`, "i"),
    PLACED: new RegExp(`\\b(?:on|onto|to|into|beside|behind|next to|around|over|under|for|with|in front of)\\s+(?:him|her|them|it|his|their|its|each|both|everyone)\\b|\\b(?:the|this|that)\\s+(?:${placed})\\b`, "i"),
    LEANS_BACK: new RegExp(`\\b${nouns}s?\\s+(?:of|where|with|showing|in which|so that|so)\\s+(?:they|them|their|she|her|he|him|his|it|its|those|these|both|the same)\\b|\\bthe same\\b|\\bthis time\\b|\\blike (?:the|that|this) (?:last |first )?(?:one|${nouns})\\b`, "i"),
    CHANGE_CUE: new RegExp(`\\b(?:${CHANGE_WORDS}${cues ? `|${cues}` : ""})\\b|^\\s*(?:they|she|he|it|her|his|their|both|everyone|everybody|the \\w+)\\b|\\b(?:they|she|he)(?:'re|'s| are| is| should)\\b`, "i"),
    POINTS: new RegExp(`\\b(?:${who}|(?:the|this|that|your|my) (?:[\\w'-]+ )?${nouns}s?)\\b`, "i"),
    SEEN: seen,
    DOING: doing,
    OPENS: opens,
    THANKS: thanks,
    STOP: new Set(`${STOP_WORDS}${stop ? ` ${stop}` : ""}`.split(" ")),
    overlap,
    questionsAreRequests,
  };
}

/** The words for an agent that names its output nothing in particular. */
export const DEFAULT_WORDS = wordsFor();

/** Whether words ask for a new one of their own (Media Maker's asksNewPicture). */
export function asksNew(text, words = DEFAULT_WORDS) {
  const t = String(text ?? "");
  return (words.NEW_ASK.test(t) || words.START_NEW.test(t) || words.ONE_OF.test(t) || words.DRAW_NEW.test(t) || !!words.OPENS?.test(t)) && !words.PLACED.test(t);
}

/** The question, when the message is one and asks for no work; null when it is not one (Media Maker's plainQuestion). */
export function plainQuestion(text, words = DEFAULT_WORDS) {
  const t = String(text ?? "").trim();
  if (!t) return null;
  if (!(ASKS.test(t) || ASKS_AUX.test(t))) return null;
  if (words.DOING.test(t) || asksNew(t, words)) return null;
  return t;
}

/** The words of what was asked for an output and of its name, that a question may share. */
function askedWords(last, words) {
  const asked = [...(Array.isArray(last?.asked) ? last.asked : []), String(last?.name ?? "").replace(/^[^:]*:\s*/, "").replace(/\.\w+$/, "")].join(" ").toLowerCase();
  return new Set((asked.match(/[a-z][a-z'-]{3,}/g) ?? []).filter((w) => !words.STOP.has(w)));
}

/**
 * Whether a question points at the last output: who or what is in it, a part
 * of it, or (with `overlap`) the words that were asked for it (Media Maker's
 * aboutPicture). `last` is {asked, name}. `it` also counts "it", "this" and
 * "that", except where they point at nothing made ("what time is it").
 */
export function pointsAt(text, last, words = DEFAULT_WORDS, { it = false } = {}) {
  if (!last) return false;
  const t = String(text ?? "");
  if (words.POINTS.test(t) || words.SEEN.test(t)) return true;
  if (it && POINTS_IT.test(t) && !NOT_IT.test(t)) return true;
  if (!words.overlap) return false;
  const asked = askedWords(last, words);
  return (t.toLowerCase().match(/[a-z][a-z'-]{3,}/g) ?? []).some((w) => asked.has(w) || asked.has(w.replace(/s$/, "")));
}

/** Which one of a list a question names: 3 for "the third one", "#3",
 *  "number 3" or "the 3rd"; -1 for "the last one"; null when it names none. */
export function itemOf(text) {
  const t = String(text ?? "").toLowerCase();
  const ORD = { first: 1, second: 2, third: 3, fourth: 4, fifth: 5, sixth: 6, seventh: 7, eighth: 8, ninth: 9, tenth: 10, eleventh: 11, twelfth: 12, last: -1 };
  const w = /\b(first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|eleventh|twelfth|last)\b/.exec(t);
  if (w) return ORD[w[1]];
  const n = /\b(\d{1,3})(?:st|nd|rd|th)\b/.exec(t) || /(?:#\s*|\bnumber\s+|\bno\.\s*|\b(?:item|result|entry|link|page|one)\s+)(\d{1,3})\b/.exec(t);
  return n ? Number(n[1]) : null;
}

// ── how the work stands: the platform's own rules (services room-work.ts) ──
//
// The platform answers "is it running?" in a room itself, from the job's
// record, and does not ask the agent. Where a status question still reaches
// the agent (a conversation, a call), the agent answers it in words and does
// no work. These are the same rules, line for line; a test in AgentMesh holds
// the two to one answer.

const ABOUT = String.raw`(?:it|this|that|you|they|the (?:search|job|work|task|request|agent|answer|results?)|(?:my|our) (?:search|job|work|task|request)|search|searching|work|job|task|anything|something)`;
const DOING = String.raw`(?:running|working|going|happening|moving|busy|on it|in progress|done|finished|ready|complete|completed|stuck|started|alive|there)`;
const STATUS_QUESTIONS = [
  new RegExp(String.raw`^(?:is|are|has|have)\s+${ABOUT}\s+(?:still\s+|even\s+|actually\s+)?(?:been\s+)?${DOING}(?:\s+(?:on it|on this|yet|now|at all))?$`),
  new RegExp(String.raw`^(?:did|has|have)\s+${ABOUT}\s+(?:start|started|stop|stopped|finish|finished|end|ended|begin|begun|run|ran|fail|failed|crash|crashed|die|died)(?:\s+(?:yet|already))?$`),
  new RegExp(String.raw`^how (?:long|much longer|much more time)(?:\s+(?:will|does|is|has|should|would)\s+${ABOUT}(?:\s+(?:take|taking|be|been|going to take|need|run|running|left))*)?(?:\s+(?:now|left|still))?$`),
  /^(?:status|any status|status update|update|any updates?|any news|news|progress|any progress|eta|anything yet|done yet|ready yet|finished yet|still working|still running|still going|still there|still on it|working|running|are we there yet|where are we|where are we at|where is it|where's it at)$/,
  new RegExp(String.raw`^(?:what(?:'s| is| are)|whats|how(?:'s| is| are)|hows)\s+(?:the\s+)?(?:status|progress|eta|state|going|it going|things going|that going|this going|${ABOUT} going|${ABOUT} doing|happening)(?:\s+(?:now|on it|on this|so far))?$`),
  /^what(?:'s| is) taking (?:so long|this long|it so long)$/,
  /^(?:can you |could you )?(?:give me |get me )?(?:a |an )?(?:status|progress) (?:update|report|check)$/,
];

/** Whether a message asks how the work stands ("is it running?", "status?"). `names`: the agent's, to read "@Web searcher is it done?". */
export function isStatusQuestion(text, names = []) {
  let t = String(text ?? "").trim().toLowerCase();
  if (!t || t.length > 90 || /\n/.test(t)) return false;
  for (const n of [...names].map((x) => String(x).toLowerCase().trim()).filter(Boolean).sort((a, b) => b.length - a.length)) {
    const esc = n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    t = t.replace(new RegExp(`^@?${esc}[\\s,:-]*`), "").replace(new RegExp(`(?:^|\\s)@?${esc}(?=\\s|$|[?!.,])`, "g"), " it");
  }
  t = t.replace(/^@\S+\s*/, "")
    .replace(/[’`]/g, "'")
    .replace(/^(?:hey|hi|so|ok|okay|and|but|um|hmm|quick question|just checking|sorry)[\s,:-]+/g, "")
    .replace(/[\s,]+(?:please|pls|then|now\?)$/g, "")
    .replace(/[?!.…\s]+$/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!t) return false;
  return STATUS_QUESTIONS.some((re) => re.test(t));
}

// ── what a message is ──────────────────────────────────────────────────────

/**
 * What a message after an output asks of it, once questions are settled
 * (Media Maker's followUpOf, whole): thanks is chat; "again" is a change made
 * again; words that ask for a new one are new, unless they lean on the last
 * ("an image where they are standing", "the same at night"), which is a change
 * that starts again; anything else is a change, `sure` when the words say so.
 */
export function followUpKind(text, words = DEFAULT_WORDS) {
  const t = String(text ?? "").trim();
  if (!t) return { kind: "chat", sure: true, empty: true };
  if ((words.THANKS ?? THANKS).test(t)) return { kind: "chat", sure: true, thanks: true };
  if (AGAIN.test(t)) return { kind: "change", sure: true, again: true };
  if (asksNew(t, words)) return words.LEANS_BACK.test(t) ? { kind: "change", sure: true, leansBack: true } : { kind: "new", sure: true };
  return { kind: "change", sure: words.CHANGE_CUE.test(t) || words.PLACED.test(t) };
}

/**
 * What a message is: {kind, sure, ...} with kind one of change, new, about,
 * chat, status. `last` is the last output (readTurnContext's `last`, or any
 * {asked, name}), null when there is none. `process` (a process step, a work
 * order) is always new. `item` names the one of a list an `about` question
 * asks about. `names` are the agent's, for a status question that names it.
 */
export function classify(text, { last = null, words = DEFAULT_WORDS, process = false, names = [] } = {}) {
  const t = String(text ?? "").trim();
  if (process) return { kind: "new", sure: true, process: true };
  if (!t) return { kind: "chat", sure: true, empty: true };
  if (isStatusQuestion(t, names)) return { kind: "status", sure: true };
  if ((words.THANKS ?? THANKS).test(t)) return { kind: "chat", sure: true, thanks: true };
  if (TELL_ABOUT.test(t) && pointsAt(t, last, words, { it: true })) return { kind: "about", sure: true, item: itemOf(t) };
  if (plainQuestion(t, words)) {
    // "it" in a question points at the output, except for an agent whose
    // questions are requests ("is it legal to fly drones here?").
    const on = pointsAt(t, last, words, { it: !words.questionsAreRequests });
    const elsewise = { kind: words.questionsAreRequests ? "new" : "chat", sure: false, question: true };
    if (!REQUEST_FORM.test(t)) return on ? { kind: "about", sure: true, item: itemOf(t) } : elsewise;
    // A request put as a question ("could you make it shorter?") about the
    // output there is a change to it; any other is not about it.
    if (!on) return elsewise;
  }
  if (!last) return { kind: "new", sure: true };
  return followUpKind(t, words);
}

/** The original request with every change asked since and this one, for the
 *  agent to work from: {request, changes, asked}. */
export function withChange(last, text) {
  const asked = [...(last?.asked ?? []).map((a) => String(a ?? "").trim()).filter(Boolean), ...(String(text ?? "").trim() ? [String(text).trim()] : [])];
  return { request: asked[0] ?? "", changes: asked.slice(1), asked };
}

// ── the turn context ───────────────────────────────────────────────────────

/** The name a file was sent with, from the name a host saved it under. A
 *  fleet adapter saves what a message brings as "<the last 8 characters of
 *  its ref>-<its name>" (mesh-adapter receiveFiles); this reads it back by
 *  the rule Brief coach and Media Maker use (namedFiles). */
export function sentName(saved) {
  const raw = basename(String(saved ?? ""));
  return raw.length > 9 && raw[8] === "-" ? raw.slice(9) : raw;
}

/** A file as the command line names it ("path::media/type"), or as a turn
 *  carries it, as {path, name, media_type}: the name it was sent with. */
export function fileOf(f) {
  if (f && typeof f === "object") return { path: f.path ?? null, name: f.name ?? (f.path ? sentName(f.path) : ""), media_type: f.media_type ?? null };
  const [path, media_type] = String(f ?? "").split("::");
  return { path, name: sentName(path), media_type: media_type || null };
}

const SAID = /^\*\*(.+?)\*\*(?: \(([^)]*)\))?:$/;
const ATTACHED = /^- (.+?) attached (.+?)(?:, as (an input|an output|a working version))?(?: \(([^)]*)\))?\.$/;

/**
 * room-conversation.md read back (Brief coach's readConversation, whole):
 * { room, title, said: [{ who, when, text }], attached: [{ who, file, role,
 * when }] }, in order. Words are every line of the quote under their speaker,
 * the "> " taken off.
 */
export function readRoomConversation(text) {
  const lines = String(text ?? "").replace(/\r\n?/g, "\n").split("\n");
  const title = (/^# The conversation in "(.*)"$/.exec(lines[0] ?? "") ?? [])[1] ?? null;
  const room = (lines.map((l) => /^Work room: (\S+)$/.exec(l)).find(Boolean) ?? [])[1] ?? null;
  const said = [];
  const attached = [];
  let cur = null;
  for (const line of lines) {
    if (cur && (line === ">" || line.startsWith("> "))) { cur.lines.push(line === ">" ? "" : line.slice(2)); continue; }
    if (cur) { said.push({ who: cur.who, when: cur.when, text: cur.lines.join("\n").trim() }); cur = null; }
    const s = SAID.exec(line);
    if (s) { cur = { who: s[1], when: s[2] ?? null, lines: [] }; continue; }
    const a = ATTACHED.exec(line);
    if (a) attached.push({ who: a[1], file: a[2], role: a[3] === "an input" ? "input" : a[3] === "an output" ? "output" : a[3] ? "interim" : null, when: a[4] ?? null });
  }
  if (cur) said.push({ who: cur.who, when: cur.when, text: cur.lines.join("\n").trim() });
  return { room, title, said, attached };
}

const readJson = (path) => { try { return JSON.parse(readFileSync(path, "utf8").replace(/^﻿/, "")); } catch { return null; } };

/**
 * conversation.json as the host handed it, each file its turns carried with
 * the path it is at (null where it did not come), or null when there is none.
 * The container runner puts it at MESH_JOB_DIR/conversation.json with every
 * path written in. A fleet adapter saves it among the message's files, and
 * each file a turn carried beside it under the last 8 characters of its ref
 * and a dash, so a turn's file is found by its ref.
 */
export function conversationIn({ jobDir = "", files = [] } = {}) {
  const given = (files ?? []).map(fileOf).filter((f) => f.path && existsSync(f.path));
  const path = [jobDir ? join(jobDir, CONVERSATION_FILE) : null, given.find((f) => f.name === CONVERSATION_FILE)?.path ?? null].find((p) => p && existsSync(p));
  const conv = path ? readJson(path) : null;
  if (conv?.format !== CONVERSATION_FORMAT || !Array.isArray(conv.turns)) return null;
  const byRef = (ref) => {
    if (typeof ref !== "string" || ref.length < 8) return null;
    const saved = `${ref.slice(-8)}-`; // cut-ok: the adapter saves a file under its ref's last 8 characters (mesh-adapter receiveFiles); this matches that name and drops nothing
    return given.find((g) => basename(String(g.path)).startsWith(saved))?.path ?? null;
  };
  const placed = (f) => (f?.path && existsSync(f.path) ? f : { ...f, path: byRef(f?.ref) });
  return { ...conv, turns: conv.turns.map((t) => (t && Array.isArray(t.files) ? { ...t, files: t.files.map(placed) } : t)) };
}

/**
 * The files that came with the message itself, each as it was given: `files`
 * without conversation.json and the files its turns carried. A fleet adapter
 * saves those among the message's files, where an agent would take its own
 * earlier output for one the person sent; the container runner takes them
 * out before the agent runs, so there this drops only a conversation.json.
 */
export function messageFiles({ jobDir = "", files = [] } = {}) {
  const conv = conversationIn({ jobDir, files });
  const carried = new Set((conv?.turns ?? []).flatMap((t) => (Array.isArray(t?.files) ? t.files : []).map((f) => f?.path).filter(Boolean)));
  return (files ?? []).filter((f) => { const g = fileOf(f); return g.name !== CONVERSATION_FILE && !carried.has(g.path); });
}
const sameName = (a, b) => String(a ?? "").replace(/\s+\(who asked\)$/, "").trim().toLowerCase() === String(b ?? "").trim().toLowerCase();

/** The exchanges in conversation.json's turns: the requester's words since
 *  the last answer, then the answer with its files. */
function exchangesOfTurns(turns) {
  const out = [];
  let asked = [];
  for (const t of turns ?? []) {
    if (!t || typeof t.text !== "string") continue;
    if (t.from === "requester") { if (t.text.trim()) asked.push({ text: t.text.trim(), by: t.by ?? null, at: t.at ?? null }); continue; }
    if (t.from !== "agent") continue;
    const files = (Array.isArray(t.files) ? t.files : []).map((f) => ({ name: f?.name ?? "", media_type: f?.media_type ?? null, path: f?.path && existsSync(f.path) ? f.path : null }));
    out.push({ asked, answer: { text: t.text, files, at: t.at ?? null, asks: t.asks === true } });
    asked = [];
  }
  return out;
}

/** The exchanges in the room's conversation, for a host that sends no
 *  conversation.json: what others said since this agent last answered, then
 *  its answer, with the files it attached after it named (they are not here). */
function exchangesOfRoom(room, me) {
  if (!room || !me) return [];
  const out = [];
  let asked = [];
  for (const s of room.said) {
    if (sameName(s.who, me)) { out.push({ asked, answer: { text: s.text, files: [], at: s.when ?? null } }); asked = []; }
    else if (s.text) asked.push({ text: s.text.replace(new RegExp(`^@${String(me).replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "[\\s_-]+")}(?![\\p{L}\\p{N}])[\\s,:;.-]*`, "iu"), "").trim(), by: s.who, at: s.when ?? null });
  }
  for (const a of room.attached) {
    if (!sameName(a.who, me)) continue;
    const at = out.findLast((x) => !a.when || !x.answer.at || x.answer.at <= a.when);
    if (at) at.answer.files.push({ name: a.file, media_type: null, path: null });
  }
  return out;
}

/**
 * The last output and the requests behind it, from the exchanges in order:
 * each request read as a change or a new one against the output before it.
 * An answer to a question about the output, to thanks or to a status
 * question leaves the last output as it was. Null when there is none.
 */
export function lastOutput(exchanges, words = DEFAULT_WORDS) {
  let chain = null;
  for (const x of exchanges ?? []) {
    const said = x.asked.map((a) => a.text).join("\n").trim();
    if (!said) { if (x.answer.files.length) chain = { asked: [], output: x.answer }; continue; }
    const k = classify(said, { last: chain ? { asked: chain.asked, name: chain.output.files[0]?.name } : null, words }).kind;
    if (k === "change" && chain) chain = { asked: [...chain.asked, said], output: x.answer };
    else if (k === "new" || (k === "change" && !chain)) chain = { asked: [said], output: x.answer };
  }
  if (!chain) return null;
  return { request: chain.asked[0] ?? "", changes: chain.asked.slice(1), asked: chain.asked, output: chain.output, name: chain.output.files[0]?.name ?? null };
}

/**
 * Everything the platform handed this turn about what came before it:
 *   room       room-conversation.md read (readRoomConversation), or null
 *   turns      conversation.json's turns, each file with its path, or []
 *   run        run-context.json, or null; `process` when there is one and no room conversation
 *   exchanges  the agent's own, oldest first: {asked: [{text, by, at}], answer: {text, files, at}}
 *   last       the last output and the requests behind it (lastOutput), or null
 *   files      the files that came with the message itself (messageFiles):
 *              read these, not `files`, for what the person sent
 * `jobDir` is MESH_JOB_DIR, where the container runner puts conversation.json;
 * `files` the files that came with the message ("path::type", or {path, name,
 * media_type}), where a fleet adapter puts it (conversationIn);
 * `me` the agent's name as the room names it, used only when there is no
 * conversation.json; `words` the agent's vocabulary (wordsFor).
 */
export function readTurnContext({ jobDir = "", files = [], me = "", words = DEFAULT_WORDS } = {}) {
  const given = (files ?? []).map(fileOf).filter((f) => f.path);
  const roomFile = given.find((f) => f.name === ROOM_CONVERSATION);
  const room = roomFile && existsSync(roomFile.path) ? readRoomConversation(readFileSync(roomFile.path, "utf8")) : null;
  const turns = conversationIn({ jobDir, files })?.turns ?? [];
  const runFile = given.find((f) => f.name === RUN_CONTEXT);
  const run = runFile && existsSync(runFile.path) ? readJson(runFile.path) : null;
  const exchanges = turns.length ? exchangesOfTurns(turns) : exchangesOfRoom(room, me);
  return { room, turns, run, process: !!run && !room, exchanges, last: lastOutput(exchanges, words), files: messageFiles({ jobDir, files }) };
}

// ── what to say when there is no work to do ────────────────────────────────

/** The line for thanks, a status question or nothing said, naming what the
 *  agent makes (`noun`, "picture", "search"). An agent with words of its own
 *  says those instead. */
export function chatReply(said, { noun = "work", example = "", last = null } = {}) {
  if (said?.kind === "status") return last ? `Nothing is running for this now: my last ${noun} is done, and it is above.` : "Nothing is running for this now.";
  if (said?.empty) return `What would you like? Say what you want, and I will do it.`;
  return `Glad it helps. To change the ${noun}, say what to change${example ? ` (for example "${example}")` : ""}; for a new one, say what you want.`;
}
