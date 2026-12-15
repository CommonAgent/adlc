#!/usr/bin/env python3
"""The deploy executor runs each approved request once.

What is worth pinning (2026-09-25): a request whose result post was refused
stays approved, and the next poll used to run it again as an update of the
name the first run had bound, which could only refuse. Now the outcome is kept
before the post; a request the queue hands back is answered with that outcome
and never run twice; a "not now" (429, 502, 503) on the post is waited out and
asked again, anything else is left to the next poll; a 429 on the queue read
waits the slow POLL like any other error; kept outcomes go after a day unless
the queue still asks for them; a run's gate is answered once; and a kept file
this process does not own is not believed.

Nothing here reaches a network or runs the procedure: the control plane and
run_one are answered through their seams.

Run: python3 -m unittest discover -s fleet-manager/deploymgr -p "test_*.py"
"""
import email.message
import importlib.util
import io
import json
import os
import shutil
import tempfile
import time
import unittest
import urllib.error
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
_spec = importlib.util.spec_from_file_location("deploy_executor", os.path.join(HERE, "deploy-executor.py"))
ex = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(ex)

REQ = {"id": "dr_H-B8test", "args": {"name": "story-editor", "harness": "opencode"},
       "boot_token": "am_x", "package_url": "https://app.agentmesh.ai/v1/deploy-requests/dr_H-B8test/package.tar.gz"}
FAILED_AT_FETCH = {"ok": False, "result": {"ok": False, "step": "fetch", "error": "could not fetch the package: HTTP Error 429"}}
DEPLOYED = {"ok": True, "result": {"ok": True, "act": "deploy", "handle": "story-editor.platform@agentmesh.ai"}}


def http_error(code, retry_after_ms=None):
    body = json.dumps({"error": "Too many requests", **({"retry_after_ms": retry_after_ms} if retry_after_ms is not None else {})})
    return urllib.error.HTTPError("https://app.agentmesh.ai/v1/x", code, "refused", email.message.Message(), io.BytesIO(body.encode()))


class Plane:
    """The control plane as the executor sees it: the queue answers with
    `queue` (or raises it), and each result post takes the next of `results`
    (None means accepted)."""

    def __init__(self, queue, results=()):
        self.queue = queue
        self.results = list(results)
        self.posted = []

    def call(self, path, method="GET", body=None, timeout=30):
        if path == "/deploy-requests/host":
            return {"ok": True}
        if path.startswith("/deploy-requests/queue"):
            if isinstance(self.queue, Exception):
                raise self.queue
            return {"requests": [dict(r) for r in self.queue]}
        if path.endswith("/result"):
            nxt = self.results.pop(0) if self.results else None
            if isinstance(nxt, Exception):
                raise nxt
            self.posted.append((path, body))
            return {"ok": True}
        raise AssertionError(f"unexpected call {method} {path}")


class Harness(unittest.TestCase):

    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix="dm-executor-test-")
        self.addCleanup(shutil.rmtree, self.dir, True)
        self.sleeps = []
        self.runs = []
        for p in (mock.patch.object(ex, "OUTCOMES", os.path.join(self.dir, "executor-outcomes.json")),
                  mock.patch.object(ex, "host_report", return_value={"host": "t"}),
                  mock.patch.object(ex.time, "sleep", side_effect=lambda s: self.sleeps.append(s))):
            p.start()
            self.addCleanup(p.stop)
        self.state = {"last_report": None, "reported_at": 0.0}

    def round(self, plane, outcome=DEPLOYED):
        def run_one(r):
            self.runs.append(r["id"])
            return outcome
        with mock.patch.object(ex, "call", plane.call), mock.patch.object(ex, "run_one", run_one), \
                mock.patch("builtins.print"):
            return ex.one_round(self.state)


class AResultThatDidNotLandIsPostedNotRunAgain(Harness):

    def test_the_second_poll_posts_the_kept_outcome_and_runs_nothing(self):
        refused = Plane([REQ], [http_error(429), http_error(429), http_error(429)])
        slept = self.round(refused, FAILED_AT_FETCH)
        self.assertEqual(self.runs, ["dr_H-B8test"])
        self.assertEqual(refused.posted, [])
        self.assertEqual(slept, ex.POLL, "a refused post waits the slow POLL before the queue is asked again")
        self.assertEqual(ex.load_outcomes()["dr_H-B8test"]["outcome"], FAILED_AT_FETCH)

        accepted = Plane([REQ])
        slept = self.round(accepted)
        self.assertEqual(self.runs, ["dr_H-B8test"], "run once, never as an update of its own half-made agent")
        self.assertEqual(accepted.posted, [("/deploy-requests/dr_H-B8test/result", FAILED_AT_FETCH)])
        self.assertEqual(slept, 1)

    def test_a_run_gate_is_answered_by_the_round_that_ran_it_and_not_again(self):
        gated = {**REQ, "run_gate": {"run": "r-1", "phase": "deploy", "runner": "runner.platform@agentmesh.ai"}}
        with mock.patch.object(ex, "answer_the_run") as answered:
            self.round(Plane([gated], [http_error(503), http_error(503), http_error(503)]))
            self.round(Plane([gated]))
        self.assertEqual(answered.call_count, 1)


class ANotNowIsAskedAgainAndNothingElseIs(Harness):

    def test_a_429_is_waited_out_for_as_long_as_the_limiter_said(self):
        plane = Plane([REQ], [http_error(429, retry_after_ms=2000)])
        self.assertEqual(self.round(plane), 1)
        self.assertEqual(len(plane.posted), 1)
        self.assertEqual(self.sleeps, [2.0])

    def test_no_wait_is_longer_than_a_minute(self):
        plane = Plane([REQ], [http_error(429, retry_after_ms=600_000), http_error(502)])
        self.round(plane)
        self.assertEqual(self.sleeps, [60, 15])

    def test_a_refusal_or_a_dropped_connection_is_left_to_the_next_poll(self):
        for err in (http_error(404), urllib.error.URLError("connection reset")):
            self.sleeps.clear()
            plane = Plane([REQ], [err, None])
            self.assertEqual(self.round(plane), ex.POLL)
            self.assertEqual(plane.posted, [], "asked once: the post may have landed, and the queue will say")
            self.assertEqual(self.sleeps, [])


class AQueueReadThatIsRefusedWaitsTheSlowPoll(Harness):

    def test_a_429_on_the_queue_is_an_error_like_any_other(self):
        self.assertEqual(self.round(Plane(http_error(429))), ex.POLL)
        self.assertEqual(self.runs, [])


class KeptOutcomesGoAfterADay(Harness):

    def test_old_ones_go_unless_the_queue_still_asks(self):
        now = time.time()
        kept = {"old": {"at": now - 2 * 86400, "outcome": DEPLOYED},
                "old-still-asked": {"at": now - 2 * 86400, "outcome": DEPLOYED},
                "new": {"at": now - 60, "outcome": DEPLOYED}}
        self.assertEqual(set(ex.prune_outcomes(kept, {"old-still-asked"}, now)), {"old-still-asked", "new"})

    def test_a_round_prunes_the_file(self):
        ex.save_outcomes({"old": {"at": time.time() - 2 * 86400, "outcome": DEPLOYED}})
        self.round(Plane([]))
        self.assertEqual(ex.load_outcomes(), {})


@unittest.skipUnless(hasattr(os, "geteuid") and hasattr(os, "symlink"), "ownership and links are POSIX facts")
class AFileThisProcessDoesNotWriteIsNotBelieved(Harness):

    def test_a_link_is_not_followed(self):
        real = os.path.join(self.dir, "elsewhere.json")
        with open(real, "w") as f:
            json.dump({"dr_x": {"at": time.time(), "outcome": DEPLOYED}}, f)
        os.symlink(real, ex.OUTCOMES)
        self.assertEqual(ex.load_outcomes(), {})

    def test_a_file_others_may_write_is_not_read(self):
        ex.save_outcomes({"dr_x": {"at": time.time(), "outcome": DEPLOYED}})
        os.chmod(ex.OUTCOMES, 0o666)
        self.assertEqual(ex.load_outcomes(), {})

    def test_a_link_at_the_temporary_name_is_replaced_not_written_through(self):
        target = os.path.join(self.dir, "target")
        with open(target, "w") as f:
            f.write("untouched")
        os.symlink(target, f"{ex.OUTCOMES}.tmp")
        self.assertTrue(ex.save_outcomes({}))
        with open(target) as f:
            self.assertEqual(f.read(), "untouched")


if __name__ == "__main__":
    unittest.main()


CONTAINER_REQ = {
    "id": "dr_Ctest1234abcd", "status": "approved", "decided_by": "platform@agentmesh.ai",
    "args": {"name": "crewai-demo", "harness": "container", "handle": "crewai.demo@agentmesh.ai", "placement": "service"},
    "boot_token": "am_the_single_use_value", "boot_token_name": "dr-ctest1234abc",
    "container": {"kind": "third-party-framework", "handle": "crewai.demo@agentmesh.ai",
                  "source": {"repository": "https://github.com/AgentMesh-Community/reference-agents", "path": "frameworks/crewai",
                             "commit": "48a431e0c1b2d3e4f5a6b7c8d9e0f1a2b3c4d5e6", "dockerfile": "Dockerfile"},
                  "settings": {"RING_HANDLE": "crewai.demo@agentmesh.ai"}, "secrets": {}, "claims": ["ring-member"],
                  "cpu": "1", "memory": "1Gi", "replaces": "UDSMFIHUD4MZPNYKJ5AEYNQ4WKZ3WCFDPDKIGBNFEGFXC7BVA7QEZVTN",
                  "placement": "service", "holds_own_key": True},
}


class AContainerRequestGoesToTheServicePath(unittest.TestCase):
    """A container agent (docs/container-agents-plan.md): the executor asks the
    queue for them, writes an argfile naming the agent key by NAME, places the
    key for the one run and removes it after, and runs the deployment manager's
    container path rather than the package install."""

    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix="dm-executor-ctr-")
        self.addCleanup(shutil.rmtree, self.dir, True)
        for p in (mock.patch.object(ex, "DM_HOME", self.dir),
                  mock.patch.object(ex, "DM_TOKENS", os.path.join(self.dir, "secrets", "boot-tokens")),
                  mock.patch.object(ex, "placement_settings", return_value={"project": "langbench-1528148150979", "region": "us-east1", "registry": "gcr.io/langbench-1528148150979/deploymgr", "bucket": "b"})):
            p.start()
            self.addCleanup(p.stop)
        self.seen = {}

    def fake_run(self, argv, **kw):
        self.seen["argv"] = argv
        self.seen["args"] = json.load(open(argv[-1]))
        tok = os.path.join(self.dir, "secrets", "boot-tokens", "dr-ctest1234abc.token")
        self.seen["token_there"] = os.path.exists(tok) and open(tok).read()
        out = {"ok": True, "act": "deploy", "handle": "crewai.demo@agentmesh.ai", "agent_key": "UNEW", "record": {"act": "deploy", "signatures": []}}
        return mock.Mock(stdout=json.dumps(out) + "\n", stderr="", returncode=0)

    def test_it_runs_the_container_path_with_the_key_by_name(self):
        with mock.patch.object(ex.subprocess, "run", side_effect=self.fake_run), mock.patch("builtins.print"):
            outcome = ex.run_one(dict(CONTAINER_REQ))
        self.assertTrue(outcome["ok"])
        self.assertEqual(self.seen["argv"][:3], ["node", ex.SERVICE, "install"])
        a = self.seen["args"]
        self.assertEqual(a["boot_token"], "dr-ctest1234abc")
        self.assertNotIn("am_the_single_use_value", json.dumps(a))
        self.assertEqual(a["source"]["commit"], "48a431e0c1b2d3e4f5a6b7c8d9e0f1a2b3c4d5e6")
        self.assertEqual(a["request_id"], "dr_Ctest1234abcd")
        self.assertEqual(a["project"], "langbench-1528148150979")
        self.assertNotIn("bucket", a)
        self.assertEqual(self.seen["token_there"], "am_the_single_use_value")
        self.assertFalse(os.path.exists(os.path.join(self.dir, "secrets", "boot-tokens", "dr-ctest1234abc.token")))
        self.assertEqual(outcome["record"]["act"], "deploy")
        self.assertNotIn("record", outcome["result"])

    def test_the_queue_is_asked_for_containers(self):
        asked = []
        def call(path, method="GET", body=None, timeout=30):
            asked.append(path)
            return {"requests": []} if path.startswith("/deploy-requests/queue") else {"ok": True}
        with mock.patch.object(ex, "call", call), mock.patch.object(ex, "host_report", return_value={"host": "t"}), \
                mock.patch.object(ex, "OUTCOMES", os.path.join(self.dir, "o.json")), mock.patch("builtins.print"):
            ex.one_round({"last_report": None, "reported_at": 0.0})
        self.assertTrue(any("accepts=container" in p for p in asked))


TRY_ANSWERS = {"over": "http", "port": 8081, "health": "/health", "start": None,
               "env": {"DESIGN_AGENT_API_PORT": "8081"}, "ask": {"method": "POST", "path": "/threads/{thread}/messages", "body": {"text": "{text}"}},
               "reply": "reply", "job_seconds": 1500}
TRY_DESCRIPTOR = {"format": "agent-descriptor-v1", "does": "Designs pages from a brief.", "offerings": [{"id": "design"}]}


class ATriedAgentCarriesItsAnswersAndIsRetiredWhole(unittest.TestCase):
    """A person's agent tried on the mesh (docs/try-mode-plan.md): the
    container block's answers and descriptor reach the deployment manager in
    the argfile as they were filed, and a container block that says retire
    runs the deployment manager's retire for that name instead of an install,
    its answer and record coming back the same way."""

    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix="dm-executor-try-")
        self.addCleanup(shutil.rmtree, self.dir, True)
        for p in (mock.patch.object(ex, "DM_HOME", self.dir),
                  mock.patch.object(ex, "DM_TOKENS", os.path.join(self.dir, "secrets", "boot-tokens")),
                  mock.patch.object(ex, "placement_settings", return_value={"project": "langbench-1528148150979", "region": "us-east1", "registry": "gcr.io/x/y"})):
            p.start()
            self.addCleanup(p.stop)
        self.seen = []

    def fake_run(self, argv, **kw):
        self.seen.append(list(argv))
        if argv[2] == "install":
            self.args = json.load(open(argv[-1]))
            out = {"ok": True, "act": "deploy", "handle": "design-agent-k3p9.someone@example.com", "record": {"act": "deploy", "signatures": []}}
        else:
            out = {"ok": True, "act": "remove", "name": argv[3], "removed": ["the Cloud Run service agent-design-agent-k3p9"], "remaining": [],
                   "record": {"act": "remove", "signatures": []}}
        return mock.Mock(stdout=json.dumps(out) + "\n", stderr="", returncode=0)

    def test_answers_and_the_descriptor_go_into_the_argfile_as_filed(self):
        req = json.loads(json.dumps(CONTAINER_REQ))
        req["container"].update({"tenant": "t-0a1b2c3d4e5f", "answers": TRY_ANSWERS, "descriptor": TRY_DESCRIPTOR, "settings": {}})
        req["container"].pop("replaces")
        with mock.patch.object(ex.subprocess, "run", side_effect=self.fake_run), mock.patch("builtins.print"):
            outcome = ex.run_one(req)
        self.assertTrue(outcome["ok"])
        self.assertEqual(self.seen[0][:3], ["node", ex.SERVICE, "install"])
        self.assertEqual(self.args["answers"], TRY_ANSWERS)
        self.assertEqual(self.args["descriptor"], TRY_DESCRIPTOR)
        self.assertEqual(self.args["tenant"], "t-0a1b2c3d4e5f")
        self.assertNotIn("admit", self.args, "nothing is added that the request did not carry")

    def test_a_container_retire_runs_retire_for_the_name_with_the_reason(self):
        req = {"id": "dr_Rtry1234abcdef", "args": {"name": "design-agent-k3p9"},
               "container": {"retire": True, "retire_reason": "Removed after a try\nby its person " + "x" * 300}}
        with mock.patch.object(ex.subprocess, "run", side_effect=self.fake_run), mock.patch("builtins.print"):
            outcome = ex.run_one(req)
        self.assertEqual(len(self.seen), 1)
        argv = self.seen[0]
        self.assertEqual(argv[:4], ["node", ex.SERVICE, "retire", "design-agent-k3p9"])
        self.assertEqual(len(argv), 5)
        self.assertTrue(argv[4].startswith("Removed after a try by its person x"), "one line")
        self.assertEqual(len(argv[4]), 200)
        self.assertTrue(outcome["ok"])
        self.assertEqual(outcome["result"]["act"], "remove")
        self.assertEqual(outcome["record"]["act"], "remove")
        self.assertNotIn("record", outcome["result"])
        self.assertFalse(os.path.exists(os.path.join(self.dir, "secrets", "boot-tokens")), "a retire places no key")

    def test_a_retire_with_no_reason_or_no_good_name(self):
        with mock.patch.object(ex.subprocess, "run", side_effect=self.fake_run), mock.patch("builtins.print"):
            ex.run_one({"id": "dr_Rtry1234abcdef", "args": {"name": "design-agent-k3p9"}, "container": {"retire": True}})
            self.assertEqual(self.seen[-1], ["node", ex.SERVICE, "retire", "design-agent-k3p9"])
            refused = ex.run_one({"id": "dr_Rtry1234abcdef", "args": {"name": "../etc"}, "container": {"retire": True}})
        self.assertFalse(refused["ok"])
        self.assertIn("args.name", refused["error"])
        self.assertEqual(len(self.seen), 1, "nothing ran for a name that is not one")

    def test_a_failed_retire_says_what_remains(self):
        def failing(argv, **kw):
            out = {"ok": False, "act": "remove", "remaining": ["the secret mesh-agent-x not removed: denied"], "record": {"act": "remove"}}
            return mock.Mock(stdout=json.dumps(out) + "\n", stderr="", returncode=1)
        with mock.patch.object(ex.subprocess, "run", side_effect=failing), mock.patch("builtins.print"):
            outcome = ex.run_one({"id": "dr_Rtry1234abcdef", "args": {"name": "design-agent-k3p9"}, "container": {"retire": True}})
        self.assertFalse(outcome["ok"])
        self.assertEqual(outcome["result"]["remaining"], ["the secret mesh-agent-x not removed: denied"])


TENANT_PKG_REQ = {"id": "dr_Ttest1234abcd", "args": {"name": "helper", "harness": "opencode", "interaction": "service", "admit": []},
                  "boot_token": "am_the_single_use_value", "boot_token_name": "dr-ttest1234abc",
                  "package_url": "https://api.agentmesh.ai/v1/deploy-requests/dr_Ttest1234abcd/package.tar.gz",
                  "package": {"name": "helper", "version": "0.1.0", "sha256": "e" * 64},
                  "owner": {"kind": "account", "id": "acc_1", "name": "Person@Example.com"},
                  "requested_by": "person@example.com", "tenant": "t-0a1b2c3d4e5f", "decided_by": "person@example.com"}


class APersonsPackageGoesToTheTenantProject(AContainerRequestGoesToTheServicePath):
    """A person's own package (technical debt 95): the executor asks the queue
    for tenant packages, and sends one only to install-package, never to the
    host procedure, with the tenant the platform set and the handle under the
    account it is installed for."""

    def fake_run(self, argv, **kw):
        self.seen["argv"] = argv
        self.seen["args"] = json.load(open(argv[-1]))
        tok = os.path.join(self.dir, "secrets", "boot-tokens", "dr-ttest1234abc.token")
        self.seen["token_there"] = os.path.exists(tok) and open(tok).read()
        out = {"ok": True, "act": "deploy", "handle": "helper.person@example.com", "agent_key": "UNEW", "record": {"act": "deploy", "signatures": []}}
        return mock.Mock(stdout=json.dumps(out) + "\n", stderr="", returncode=0)

    def test_it_runs_the_container_path_with_the_key_by_name(self):
        with mock.patch.object(ex.subprocess, "run", side_effect=self.fake_run), mock.patch("builtins.print"):
            outcome = ex.run_one(dict(TENANT_PKG_REQ))
        self.assertTrue(outcome["ok"])
        self.assertEqual(self.seen["argv"][:3], ["node", ex.SERVICE, "install-package"])
        a = self.seen["args"]
        self.assertEqual(a["tenant"], "t-0a1b2c3d4e5f")
        self.assertEqual(a["handle"], "helper.person@example.com")
        self.assertEqual(a["sha256"], "e" * 64)
        self.assertEqual(a["boot_token"], "dr-ttest1234abc")
        self.assertNotIn("am_the_single_use_value", json.dumps(a))
        self.assertNotIn("project", a)
        self.assertEqual(self.seen["token_there"], "am_the_single_use_value")
        self.assertFalse(os.path.exists(os.path.join(self.dir, "secrets", "boot-tokens", "dr-ttest1234abc.token")))

    def test_the_queue_is_asked_for_containers(self):
        asked = []
        def call(path, method="GET", body=None, timeout=30):
            asked.append(path)
            return {"requests": []} if path.startswith("/deploy-requests/queue") else {"ok": True}
        with mock.patch.object(ex, "call", call), mock.patch.object(ex, "host_report", return_value={"host": "t"}), \
                mock.patch.object(ex, "OUTCOMES", os.path.join(self.dir, "o.json")), mock.patch("builtins.print"):
            ex.one_round({"last_report": None, "reported_at": 0.0})
        self.assertTrue(any("accepts=container,tenant-package" in p for p in asked))

    def test_it_never_reaches_the_host_procedure(self):
        with mock.patch.object(ex.subprocess, "run", side_effect=self.fake_run), mock.patch("builtins.print"):
            ex.run_one(dict(TENANT_PKG_REQ))
        self.assertNotIn(ex.STEPS, self.seen["argv"])


ALONGSIDE_REQ = {"id": "dr_Atest1234abcd", "alongside": {"current": "0.4.0"},
                 "args": {"name": "presentation-reader", "harness": "opencode", "interaction": "service", "admit": [],
                          "credentials": {"image-reading": "vertex-location"},
                          "settings": {"image-reading": {"DECK_MODEL": "gemini-3.8-flash"}}},
                 "package_url": "https://api.dev.agentmesh.ai/v1/deploy-requests/dr_Atest1234abcd/package.tar.gz",
                 "package": {"name": "presentation-reader", "version": "0.3.2", "sha256": "f" * 64}}
RETIRE_REQ = {"id": "dr_Rtest1234abcd", "retire": {"version": "0.3.2"},
              "args": {"name": "presentation-reader"},
              "package": {"name": "presentation-reader", "version": "0.3.2", "sha256": "f" * 64}}


class AVersionActNeedsNoKey(unittest.TestCase):
    """A version kept alongside, or one retired (run configs phase 3): the
    executor runs the procedure of that name with the instruction approved for
    that version, places no boot token because nothing is minted, records the
    act, and asks the queue for such requests by saying it accepts versions."""

    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix="dm-executor-ver-")
        self.addCleanup(shutil.rmtree, self.dir, True)
        for p in (mock.patch.object(ex, "DM_HOME", self.dir), mock.patch.object(ex, "DM_RECORDS", os.path.join(self.dir, "records")),
                  mock.patch.object(ex, "placement_settings", return_value={"project": "agentmesh-dev", "region": "us-south1", "registry": "gcr.io/agentmesh-dev/deploymgr", "bucket": "b"}),
                  mock.patch.object(ex.time, "sleep", lambda s: None)):
            p.start()
            self.addCleanup(p.stop)
        self.calls = []

    def fake_run(self, argv, **kw):
        if argv[1] == ex.RECORD:
            res = json.loads(kw["input"])
            return mock.Mock(stdout=json.dumps({"act": res["act"], "signatures": [{"sig": "x"}]}), stderr="", returncode=0)
        self.calls.append((list(argv), json.load(open(argv[-1]))))
        act = argv[2]
        return mock.Mock(stdout=json.dumps({"ok": True, "act": act, "version": "0.3.2"}) + "\n", stderr="", returncode=0)

    def test_alongside_runs_its_own_procedure_with_the_versions_instruction(self):
        with mock.patch.object(ex.subprocess, "run", side_effect=self.fake_run), mock.patch("builtins.print"):
            outcome = ex.run_one(dict(ALONGSIDE_REQ))
        self.assertTrue(outcome["ok"])
        argv, args = self.calls[0]
        self.assertEqual(argv[1:3], [ex.STEPS, "alongside"])
        self.assertEqual(args["sha256"], "f" * 64)
        self.assertEqual(args["settings"], {"image-reading": {"DECK_MODEL": "gemini-3.8-flash"}})
        self.assertEqual(args["region"], "us-south1")
        self.assertNotIn("boot_token", args)
        self.assertEqual(outcome["record"]["act"], "alongside")
        self.assertFalse(os.path.exists(argv[-1]), "the argfile goes when the act is done")

    def test_retire_runs_retire_version_with_the_name_and_the_version(self):
        with mock.patch.object(ex.subprocess, "run", side_effect=self.fake_run), mock.patch("builtins.print"):
            outcome = ex.run_one(dict(RETIRE_REQ))
        argv, args = self.calls[0]
        self.assertEqual(argv[1:3], [ex.STEPS, "retire-version"])
        self.assertEqual(args, {"name": "presentation-reader", "version": "0.3.2"})
        self.assertEqual(outcome["record"]["act"], "retire-version")

    def test_the_queue_is_asked_for_version_acts(self):
        asked = []
        def call(path, method="GET", body=None, timeout=30):
            asked.append(path)
            return {"requests": []} if path.startswith("/deploy-requests/queue") else {"ok": True}
        with mock.patch.object(ex, "call", call), mock.patch.object(ex, "host_report", return_value={"host": "t"}), \
                mock.patch.object(ex, "OUTCOMES", os.path.join(self.dir, "o.json")), mock.patch("builtins.print"):
            ex.one_round({"last_report": None, "reported_at": 0.0})
        self.assertTrue(any("versions" in p.split("accepts=")[-1].split(",") for p in asked if "accepts=" in p))


class HarnessActs(unittest.TestCase):
    """A ticket into a harness the organization runs, and a remote agent's A2A
    registration (harness-install.mjs): each goes to its own procedure with
    the admission the control plane gave, before the audit gate and the host
    procedure, and the procedure's signed record comes back beside the
    result. The argfile is removed whatever happens."""

    def setUp(self):
        self.dir = tempfile.mkdtemp()
        self.calls = []

    def tearDown(self):
        shutil.rmtree(self.dir, ignore_errors=True)

    def fake_run(self, argv, **_kw):
        with open(argv[-1]) as f:
            self.calls.append((argv, json.load(f)))
        out = {"ok": True, "act": argv[2], "record": {"act": argv[2], "signatures": [{"by": "U"}]}}
        return mock.Mock(stdout=json.dumps(out) + "\n", stderr="", returncode=0)

    def run_req(self, req):
        with mock.patch.object(ex, "DM_HOME", self.dir), mock.patch.object(ex.subprocess, "run", side_effect=self.fake_run), \
                mock.patch.object(ex, "audit_refusal", side_effect=AssertionError("no audit gate for a ticket")), mock.patch("builtins.print"):
            return ex.run_one(req)

    def test_a_ticket_runs_the_harness_procedure_with_the_admission(self):
        adm = {"request": "REQ-1", "way_in": "adapter"}
        req = {"id": "dr_TICKET0001", "decided_by": "a@example.com", "harness_install": {
            "harness": "claude-code", "admission": adm, "admission_keys": ["U" + "A" * 55],
            "agent": {"repository": "github.com/vercel/vercel-plugin"}, "reading": {"harness": "claude-code"}, "handle": "h"}}
        outcome = self.run_req(req)
        argv, arg = self.calls[0]
        self.assertEqual(argv[:3], ["node", ex.HARNESS, "ticket"])
        self.assertEqual(arg["admission"], adm)
        self.assertEqual(arg["harness"], "claude-code")
        self.assertEqual(arg["instructed_by"], "a@example.com")
        self.assertEqual(outcome["record"]["act"], "ticket")
        self.assertNotIn("record", outcome["result"])
        self.assertFalse(os.path.exists(argv[-1]))

    def test_a_registration_runs_register_with_the_card_address(self):
        req = {"id": "dr_REGISTER01", "register_remote": {"card_url": "https://x.example/card.json", "admission": {"request": "REQ-2"}}}
        self.run_req(req)
        argv, arg = self.calls[0]
        self.assertEqual(argv[2], "register")
        self.assertEqual(arg["card_url"], "https://x.example/card.json")

    def test_neither_is_a_host_package(self):
        self.assertFalse(ex.is_host_package({"harness_install": {}}))
        self.assertFalse(ex.is_host_package({"register_remote": {}}))

    def test_the_queue_is_asked_for_harness_acts(self):
        asked = []
        def call(path, method="GET", body=None, timeout=30):
            asked.append(path)
            return {"requests": []} if path.startswith("/deploy-requests/queue") else {"ok": True}
        with mock.patch.object(ex, "call", call), mock.patch.object(ex, "host_report", return_value={"host": "t"}), \
                mock.patch.object(ex, "OUTCOMES", os.path.join(self.dir, "o.json")), mock.patch("builtins.print"):
            ex.one_round({"last_report": None, "reported_at": 0.0})
        self.assertTrue(any("harness" in p.split("accepts=")[-1].split(",") for p in asked if "accepts=" in p))


class HostReportLayers(unittest.TestCase):
    """The host report carries the adapter layer each harness's tries are
    built on (deploymgr layers), so the platform can stamp a person's agent
    with it and roll an adapter change once without a new harness tag."""

    def _run(self, layers_out):
        def run(argv, **_kw):
            out = ""
            if argv[-1] == "layers":
                out = layers_out
            elif argv[-1] == "survey":
                out = json.dumps({"nodes": []})
            elif argv[-1] == "--version":
                out = "v22.0.0"
            return mock.Mock(stdout=out, returncode=0)
        with mock.patch.object(ex.subprocess, "run", run), mock.patch.object(ex.os, "listdir", return_value=[]):
            return ex.host_report()

    def test_the_layers_go_in_the_report(self):
        r = self._run(json.dumps({"ok": True, "act": "layers", "layers": {"opencode": "a" * 64, "claude-agent-sdk": "b" * 64}}))
        self.assertEqual(r["tenant_layers"], {"opencode": "a" * 64, "claude-agent-sdk": "b" * 64})

    def test_no_layers_or_words_leave_it_out_and_the_report_goes_on(self):
        for said in ("", "not json", json.dumps({"ok": True, "act": "layers", "layers": {}}), json.dumps({"ok": False, "error": "x"})):
            r = self._run(said)
            self.assertNotIn("tenant_layers", r)
            self.assertIn("host", r)
