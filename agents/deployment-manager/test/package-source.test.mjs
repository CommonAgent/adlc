// A catalog agent comes as a package at an address (harness.source), not from
// a repository: the build fetches it, refuses it unless its sha256 is the one
// the request named, and puts all of it under the plugin root.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { HARNESS_DOCKERFILE, fetchPackageFolder, harnessDockerfile, readHarness } from "../service.mjs";

function tarGz(files) {
  const blocks = [];
  for (const [path, text] of Object.entries(files)) {
    const body = Buffer.from(text);
    const h = Buffer.alloc(512);
    h.write(path, 0, 100);
    h.write("0000644", 100); h.write("0000000", 108); h.write("0000000", 116);
    h.write(body.length.toString(8).padStart(11, "0"), 124); h.write("00000000000", 136);
    h.write("        ", 148); h.write("0", 156); h.write("ustar", 257); h.write("00", 263);
    let sum = 0;
    for (const b of h) sum += b;
    h.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
    blocks.push(h, body, Buffer.alloc((512 - (body.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(blocks));
}

const PKG = tarGz({ "agent/plugin.json": '{"name":"copywriter"}', "agent/skills/write/SKILL.md": "---\ndescription: write\n---\nWrite." });
const SHA = createHash("sha256").update(PKG).digest("hex");
const PACKAGED = {
  name: "opencode", label: "Copywriter",
  source: { package_url: "https://catalog.example/abstract-agents/copywriter/package.tar.gz", sha256: SHA },
  files: { "mcp.json": "{}", "skills/agent-setup/SKILL.md": "Read this first." },
};

test("a packaged harness is read: no repository, its Dockerfile copies the package first and the platform's files over it", () => {
  const h = readHarness(PACKAGED);
  assert.equal(h.source.sha256, SHA);
  assert.deepEqual(h.copy, []);
  const d = harnessDockerfile("img", h);
  assert.ok(d.indexOf('COPY ["package/", "/opt/agent/plugin/"]') > 0);
  assert.ok(d.indexOf('COPY ["package/"') < d.indexOf("mcp.json"));
  assert.match(d, /COPY \[".agentmesh-harness\/skills\/agent-setup\/SKILL\.md"/);
  assert.match(d, /^RUN chmod -R a\+rX \/opt\/agent\/plugin$/m);
  assert.equal(HARNESS_DOCKERFILE, ".agentmesh-harness/Dockerfile");
});

test("a packaged harness is refused in words", () => {
  const bad = (h, re) => assert.throws(() => readHarness({ ...PACKAGED, ...h }), re);
  bad({ source: { package_url: "http://catalog.example/p.tar.gz", sha256: SHA } }, /https address/);
  bad({ source: { package_url: "https://127.0.0.1/p.tar.gz", sha256: SHA } }, /https address/);
  bad({ source: { package_url: "https://catalog.example/p.tar.gz", sha256: "abc" } }, /sha256/);
  bad({ copy: [{ from: "a", to: "b" }] }, /copies nothing/);
  bad({ files: { "hooks.json": "{}" } }, /holds only/);
  const five = Object.fromEntries([1, 2, 3, 4, 5].map((n) => [`skills/s${n}/SKILL.md`, "x"]));
  bad({ files: five }, /at most four/);
});

test("the build refuses a package whose hash is not the one named, and unpacks one that is into package/", async () => {
  const written = {};
  const deps = (bytes) => ({
    fetch: async () => ({ ok: true, status: 200, arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length) }),
    writeFile: (p, b) => { written[p.replace(/\\/g, "/").split("/src/")[1]] = Buffer.from(b).toString(); },
  });
  const ins = { harness: readHarness(PACKAGED) };
  const root = await fetchPackageFolder(ins, mkdtempSync(join(tmpdir(), "pkg-")), deps(PKG));
  assert.ok(root.endsWith("src"));
  assert.deepEqual(Object.keys(written).sort(), ["package/plugin.json", "package/skills/write/SKILL.md"]);
  await assert.rejects(() => fetchPackageFolder(ins, mkdtempSync(join(tmpdir(), "pkg-")), deps(tarGz({ "agent/plugin.json": "{}" }))), /refused, nothing was built from it/);
});
