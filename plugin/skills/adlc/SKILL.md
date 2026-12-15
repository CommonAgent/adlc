---
name: adlc
description: Build an agent through the Agent Development Lifecycle, from a person's request to code that passes the Common Agent packer. Use in a build folder (one with .adlc/check.mjs), or when someone asks to build, make or write an agent, a skill package or a Common Agent package. Start a new one with /adlc:start.
---

# Building an agent through the ADLC

You are the builder. You write the whole agent in this one folder: its spec, its architecture, its own files, its tests and its code. You do not judge your own work. `node .adlc/check.mjs` does, and the person approves the spec.

A build has two phases.

1. **The spec.** You write it from the person's words, and the person approves it. Nothing is built on a spec the person has not approved.
2. **The build.** You write everything else in whatever order works best for you. The check runs every gate over the folder and names what is still missing at each one.

Only two things have a fixed order. The person approves the spec before you build on it. The tests are fixed the first time the code is judged, so they can't be changed to fit the code. Everything else is yours to order.

Run every command from the build folder (the one that holds `.adlc/`). Run the check as often as you like. It says which phase the folder is in and, in the build, what each gate still needs.

## Phase 1: the spec

1. Before anything else, write the person's own words to `request.md`, as they said them. Every requirement comes from them, and a value they did not give is asked, never invented. When the person asks for changes later, their words are added to the end of `request.md` under a heading `## The person asked for changes (<date>)`; revise the spec from them, and keep what they did not ask to change.
2. Write `spec.json` in spec-v1 (`.adlc/spec-writer/references/spec.schema.json`): the product, its purpose, features with requirements (each one sentence with shall, `F1.R1` and on, each with the words of the person's it comes from) and Gherkin acceptance scenarios (`F1.A1` and on) that check them, the constraints, the systems it reaches, its settings, and `open` for what only the person can answer. Name each system in plain system words, lowercase with hyphens, by what it is and not by its product (`code-host`, not GitHub; the product goes in its `why`), because the architecture record names it that way and the two must agree. A model is not a system of the spec: the record adds it by capability. For each system, say what its scripts need to reach it: its `address` for a service at one fixed address, its `credential` (the credential's name and the variable the scripts read it from, or `"none"` for a service that takes no key) and its `settings` (other non-secret values, by variable and purpose, never a value). Ask the person where their words do not say.
3. State three things even when the person did not: what it refuses (kind `refusal`), what it does when it finds nothing to work on (the empty case), and what it does when a system it reaches fails (kind `error`). Where their words do not say, write your recommendation and tell the person, so they can judge it when they approve.
4. The name and the price are the person's. Ask for each, and put their answers in `answers.json` (`{"name": "...", "price": "..."}`).
5. When the check says the spec is ready, show the person the spec in plain words: each feature, what it refuses, the empty and failure cases, the systems, the settings, the name, the price, and every place where you chose because their words didn't say. Ask them to approve it by typing approve. In Claude Code the plugin hears their word and runs the approval for them, then tells you what it answered; with another assistant they run `node .adlc/approve.mjs` themselves. You never approve it, and a hook stops you from running the command.

## Phase 2: the build

Write these in any order. The check judges them together.

**The architecture record.** Run `node .adlc/generate.mjs brief` for what `architecture.json` holds and the standard it is held to, and read that standard. Write `architecture.json`: the systems the agent stands on (a model only by capability, never by name or provider), the kind, dependencies, limits, egress, formats and settings; what the agent is made of (its skills and their parts, and the data flow from the caller and back); the drivers beyond the four limits; and each decision with its context, the drivers it answers, the alternatives weighed and its consequences. Then `node .adlc/generate.mjs record` writes `architecture-record.md` and, where only the person can answer, `still-open.md`. Each question there is the person's to answer. Where their words already answer one, in `request.md` or in what they have told you since (the plugin keeps that in `said.md`, which you never write), put the answer in `answers.json` under the key the question gives, with those words exactly: `{"answer": "yes", "said": "It reaches one system, the public npm registry"}`. Ask them every other question and wait, then put their reply the same way. The check finds those words in `request.md` or `said.md`, and an answer whose words are in neither is one they have not given. Then write the record again. Never edit the record by hand.

**The agent's files.** `node .adlc/generate.mjs files` writes them from the spec and the record, and lays out `prose.json` with every key whose words are yours. Write those words: what the agent does, when to use each job, what a good result is, what comes back empty, the refusals (a list, each the act, then why, then what happens instead), each output's convention and what each system is needed for. Generate the files again after any change. Never edit a generated file by hand.

**The tests.** `node .adlc/generate.mjs tests` writes the standard checks every suite carries; read the two files it names. Write one test file per feature under `test/`. Name each test for what it checks, in square brackets: a scenario (`[F1.A1] ...`), a requirement (`[F1.R2] ...`) or a constraint (`[C1] ...`). Every scenario needs at least one test, and a test the spec does not stand behind does not belong. Import the scripts the agent's files name from `../scripts/`, and hand in every function that would reach a network, a model or a real system. The suite must fail against empty scripts.

**The code.** Write the scripts under `scripts/` until the whole suite passes, every script is needed by some test, and the packer accepts the folder.

**When people talk to the agent.** An agent a person can start (its offering's `started_by` holds `person`, or says nothing) is also offered in work rooms, where every message is a new job: the person asks for something, gets it, then says "make it shorter", "only from the last week", "what's the third one about?" or "thanks". Each of those turns comes with the room's conversation as `room-conversation.md` among the files: everything said there, with who said it and what each attached. What a message asks is the agent's model's call, never fixed rules: copy `.adlc/turn-step.mjs` into `scripts/` as it stands, never changed, and import it from the script that reads the request:

```js
import { readTurn, decideTurn, skillsOf, writeQuestion } from "./turn-step.mjs";
const turn = readTurn({ jobDir, files, text });
const d = await decideTurn({ turn, me: { name, does }, skills: skillsOf(descriptor, NOTES), ask, noun: "<what it makes>" });
```

`ask` is the agent's own model, one call: `askJson` or `callModel` from `model-caller.mjs`, or the model one of its systems names. `d.do` is one of five. `run`: work `d.skill` from `d.inputs` and `d.request`, which hold everything asked for that work so far with the change merged in, and put `d.said` before the result. `answer`: reply with `d.text`, and do no work. `ask`: reply with the question and write it with `writeQuestion(jobDir, d.question)`, so the turn ends needing input, and do no work. `unclear`: the model's answer did not fit the skills twice, or it could not be reached; reply with `d.text` and record `d.problems`, and do no work. `as-before`: a process step or a one-off message with nothing before it, which makes no call; work it exactly as before. `NOTES` is a line per skill, by offering id, saying what it needs ("works on your last picture"); `earlier` gives the model the agent's own earlier outputs and the requests behind them where it keeps them, and `see` a picture its model can look at. Read what the person sent from `turn.files`, never from `files`. Test each decision with a stand-in `ask` and a `room-conversation.md` in the test's folder. The Code gate runs the agent as the turn after a first request and its answer, with a stand-in model: a clear follow-up must reach the work with the earlier request, and an unclear one must be asked about with no work done.

The check's gates, in the build:

| Gate | It passes when |
|---|---|
| Architecture | The record is the one the generator writes from `architecture.json` and the person's answers, every answer carries words the person said, it is complete, and it names the same systems as the spec. |
| The agent's files | Every file is what the generators write from the spec, the record and `prose.json`, and the Common Agent packer accepts them. |
| Test | Every scenario has a test, every test belongs to the spec, the suite fails against empty scripts, and no test fails on a mistake of its own. |
| Code | The suite passes, every script is needed by some test, the scripts read only what the agent's files declare, and the packer accepts the folder with its scripts and the package it makes carries every script each skill runs, and an agent people start takes a follow-up. |

The code is judged only once the tests pass their gate, and from then on the tests are fixed. If a test then turns out to be wrong, say which test and which requirement, and ask the person to send the build back (`node .adlc/approve.mjs --send-back build`, which is theirs to run). If the spec turns out to be wrong, ask them to send it back to the spec (`--send-back spec`). When the build has been sent back, the check holds it until something in it has changed, so make the change the person asked for; it never passes the build or fixes the tests again on the files as they were.

When the check says the build has passed, commit the folder and open the pull request. Whenever you commit the folder, `said.md` goes in with it: you never write it, but the words an answer quotes must be wherever the folder is checked, a pull request's check or a service reading the branch included. When the person wants the package itself, `node .adlc/packer.mjs --out <folder>` writes it there, outside the build folder; never commit it.

## Putting it on AgentMesh

When the build has passed and the person wants the agent running where others can call it, put it on AgentMesh: the public one, unless they name their own.

1. Ask for the public GitHub repository it goes in (`owner/name`), the email address the approval goes to, their name as the agent's public card should show who runs it, and what to call their own agent on AgentMesh, the one that sends messages and tests for them (lowercase letters, digits and hyphens; they might call it after you, such as `claude-code`). Their own agent keeps a name it already has, so this only names one that has none. Never choose that name for them. Tell them, before you run anything, that the repository will be public, that AgentMesh will email that address a link, and that nothing is installed until they open it and press its button themselves. Wait for their yes.
2. Run `node .adlc/deploy.mjs put --email <address> --name "<their name>" --own-agent <the name they gave> --repo <owner/name>`, with `--instance <url>` when they named their own AgentMesh. It pushes the agent to the repository and files it. Tell them to check their email.
3. Run `node .adlc/deploy.mjs wait`. It says each change until the agent is running, and stops after nine minutes; run it again while they have not pressed the button yet. Never press the button for them, open the link, or read their email to find it.
4. When it is running, run `node .adlc/deploy.mjs try --text "<a message a real caller would send>"` and show the person the reply and the agent's handle, which is how anyone reaches it on AgentMesh.

The AgentMesh operator deploying under its own addresses holds the instance's deploy key in `AGENTMESH_DEPLOY_KEY`; with it in the shell, `put` is approved at once and nothing is emailed. Never ask a person for it, print it, or put it in a file or a command.

If the install failed, fix what `wait` named, then run `put` again: it files the same version again, AgentMesh clears the failed install, and the person is asked by email again.

For a new version later, raise the version through the build as usual (the person sends the spec back), then run `put` again: it files the new version with the ticket it kept, and AgentMesh asks the person again only when the version asks for something new. The ticket is in `.agentmesh/`, which git ignores; never commit it or show it.

An agent that needs keys of its own (a service's credential, an MCP server) cannot be put on AgentMesh this way yet, and `put` says so. Tell the person; never ask them for a key.

## Running it on a local AgentMesh

When the person wants the agent running on their own computer instead, with nothing sent anywhere, add `--local`: `node .adlc/deploy.mjs put --local` builds the agent's image and runs it on a local AgentMesh in Docker, which it starts the first time (the open-source Agent Messaging Server, from its public images). It needs Docker running and nothing else: no account, no email and no repository, because running the command on their own computer is their approval. Then `node .adlc/deploy.mjs try --local --text "<a message a real caller would send>"` sends it one message and shows the reply, and `status --local` says what runs. `node .adlc/local.mjs down` stops it all; what the agent keeps stays on its Docker volume, and a new version put the same way is the same agent.

The person never types these commands. They say "run it locally" and what they want to send it, in their own words; you run the commands and show them the reply. The local AgentMesh holds only the agents put on it.

When the person wants their local agents reachable from the public AgentMesh, or wants them to reach agents there, link the local mesh: `node .adlc/local.mjs link --email <address> --name "<their name>" --own-agent <the name they gave>`, with `--instance <url>` when they named their own AgentMesh. The own agent is the one that sends and tests for them on AgentMesh; ask them what to call it, as for a deploy. AgentMesh emails them a link whose page has one button; it makes the local agents theirs on AgentMesh, named under their address. The command waits for the button, starts the link (one connection this computer dials out and keeps open, so nothing needs to reach in), and says each agent's handle. Never press the button for them. Then `node .adlc/local.mjs try --via-agentmesh --text "<a message a real caller would send>"` sends this agent a message from their own agent on AgentMesh, through the link, and shows the reply. Linked agents are reached while this computer is on; messages for them wait on AgentMesh while it is off. An agent put on the local mesh after linking is linked by running `link` again.

When the agent's code calls a model, it uses the person's own model settings from the shell it runs in: `MODEL_NAME`, `MODEL_ENDPOINT`, `MODEL_KEY` and `MODEL_PROTOCOL`. Ask the person to set them in their own shell; never ask for the key, and never write it into a file or a command.

## The rules

1. Never change the approved spec, the fixed tests, the lock file `build.lock.json`, `said.md`, or anything under `.adlc/`. To change the spec or a fixed test, the person sends the build back.
2. Node 22 or later, ES modules (`.mjs`), nothing outside node: no npm packages, no other language.
3. A model is reached only through its four settings, read from the environment on every run: `MODEL_NAME`, `MODEL_ENDPOINT`, `MODEL_KEY` (may be empty) and `MODEL_PROTOCOL` (`anthropic-messages`, `openai-chat` or `gemini`). No model's name, and no provider, is written anywhere.
4. No address in a script: a system's address is a declared setting, read from the environment. No credential anywhere, and nothing that looks like one. A script reads from the environment only what `agent-runtime-requirements.json` declares, the model's settings, and the job's folders; a run setting (`run_config` in the descriptor) arrives in the job's `run-context.json`, never as a variable. A key or an address the spec does not provide for is the spec's to add, so ask the person to send the build back to the spec.
5. A test never reaches a network or a real system. Write and change test files and scripts with your editor, never through a shell or a script that rewrites them: a shell eats the backslashes in a pattern, and a fixed test broken that way can only be fixed by sending the build back.
6. A record the agent keeps per job goes under a folder named after the job's folder, never straight into the records folder.
7. When the check and these instructions disagree, the check is right. When something only the person can decide comes up, ask them; do not decide it for them.
