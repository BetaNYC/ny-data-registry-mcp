// First-run index download. A local HTTP server on 127.0.0.1 plays the GitHub release;
// nothing leaves the machine (NY_DATA_OFFLINE=1 stays on; loopback is the one exception).
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { readFileSync, existsSync, writeFileSync, readdirSync, mkdirSync, mkdtempSync, unlinkSync, utimesSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { hostname, tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { tempIndexPath, buildFixtureIndex } from "./helpers.mjs";

const sha = (b) => createHash("sha256").update(b).digest("hex");
const fixtureDb = readFileSync(await buildFixtureIndex(tempIndexPath()));
const fixtureGz = gzipSync(fixtureDb);

let hits = 0;
let sums = `${sha(fixtureGz)}  ny-data-index.sqlite.gz\n${sha(fixtureDb)}  ny-data-index.sqlite\n`;
let body = fixtureGz;
const server = createServer((req, res) => {
  if (req.url.endsWith("/SHA256SUMS")) return res.end(sums);
  if (req.url.endsWith("/ny-data-index.sqlite.gz")) {
    hits++;
    return res.end(body);
  }
  res.statusCode = 404;
  res.end();
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const URL_ = `http://127.0.0.1:${server.address().port}/latest/download/ny-data-index.sqlite.gz`;
after(() => server.close());

const { downloadIndex, autoDownloadAllowed, readSource } = await import("../dist/fetchindex.js");
const fresh = () => join(mkdtempSync(join(tmpdir(), "nydr-dl-")), "sub", "ny-data-index.sqlite");
const leftovers = (p) => readdirSync(dirname(p)).filter((f) => f.includes(".part") || f.includes(".lock"));

test("downloads, verifies both checksums, and installs the index", async () => {
  const p = fresh();
  const r = await downloadIndex({ path: p, url: URL_ });
  assert.equal(r.bytes, fixtureDb.length);
  assert.deepEqual(readFileSync(p), fixtureDb);
  assert.deepEqual(leftovers(p), []);
});

test("leaves an existing index alone unless forced", async () => {
  const p = fresh();
  await downloadIndex({ path: p, url: URL_ });
  writeFileSync(p, "keep me");
  const before = hits;
  const r = await downloadIndex({ path: p, url: URL_ });
  assert.equal(r.skipped, true);
  assert.equal(readFileSync(p, "utf8"), "keep me");
  assert.equal(hits, before);
  await downloadIndex({ path: p, url: URL_, force: true });
  assert.deepEqual(readFileSync(p), fixtureDb);
});

test("a checksum mismatch installs nothing", async () => {
  const p = fresh();
  sums = `${"0".repeat(64)}  ny-data-index.sqlite.gz\n${sha(fixtureDb)}  ny-data-index.sqlite\n`;
  try {
    await assert.rejects(downloadIndex({ path: p, url: URL_ }), /checksum mismatch/);
    assert.equal(existsSync(p), false);
    assert.deepEqual(leftovers(p), []);
  } finally {
    sums = `${sha(fixtureGz)}  ny-data-index.sqlite.gz\n${sha(fixtureDb)}  ny-data-index.sqlite\n`;
  }
});

test("a SHA256SUMS without the index lines is refused", async () => {
  const p = fresh();
  const saved = sums;
  sums = "nothing useful here\n";
  try {
    await assert.rejects(downloadIndex({ path: p, url: URL_ }), /refusing an unverified index/);
    assert.equal(existsSync(p), false);
  } finally {
    sums = saved;
  }
});

test("a non-index file with matching sums is refused by the schema check", async () => {
  const p = fresh();
  const junk = Buffer.from("not a sqlite file");
  const junkGz = gzipSync(junk);
  const saved = sums;
  body = junkGz;
  sums = `${sha(junkGz)}  ny-data-index.sqlite.gz\n${sha(junk)}  ny-data-index.sqlite\n`;
  try {
    await assert.rejects(downloadIndex({ path: p, url: URL_ }));
    assert.equal(existsSync(p), false);
    assert.deepEqual(leftovers(p), []);
  } finally {
    body = fixtureGz;
    sums = saved;
  }
});

test("two concurrent downloads fetch the file once", async () => {
  const p = fresh();
  const before = hits;
  const [a, b] = await Promise.all([downloadIndex({ path: p, url: URL_ }), downloadIndex({ path: p, url: URL_ })]);
  assert.equal(hits - before, 1);
  assert.ok(a.skipped || b.skipped);
  assert.deepEqual(readFileSync(p), fixtureDb);
});

// #66: a server killed mid-download left its lock, and the nightly harvest's `download --force` failed on it.
test("a lock left by a killed process is cleared; one held by a running process is kept", async () => {
  const p = fresh();
  mkdirSync(dirname(p), { recursive: true });
  // A release that never answers, so the server is certainly mid-download when it is killed.
  const hung = createServer(() => {});
  await new Promise((r) => hung.listen(0, "127.0.0.1", r));
  const child = spawn(process.execPath, [fileURLToPath(new URL("../dist/index.js", import.meta.url))], {
    env: { ...process.env, NY_DATA_OFFLINE: "1", NY_DATA_REGISTRY_REFRESH: "0", BETANYC_NOTICES: "off", NY_DATA_INDEX_AUTO_DOWNLOAD: "1", NY_DATA_INDEX: p, NY_DATA_INDEX_URL: `http://127.0.0.1:${hung.address().port}/ny-data-index.sqlite.gz` },
    stdio: ["pipe", "ignore", "ignore"],
  });
  try {
    for (let i = 0; i < 200 && !(existsSync(`${p}.lock`) && readFileSync(`${p}.lock`, "utf8")); i++) await new Promise((r) => setTimeout(r, 50));
    assert.ok(readFileSync(`${p}.lock`, "utf8").startsWith(`${child.pid} ${hostname()} `));
    // While it runs, its lock holds: with force, and when waiting.
    await assert.rejects(downloadIndex({ path: p, url: URL_, force: true }), /another process is downloading/);
    await assert.rejects(downloadIndex({ path: p, url: URL_, lockWaitMs: 0 }), /another process is downloading/);
    assert.equal((await downloadIndex({ path: p, url: URL_, force: true, busyOk: true })).busy, true);
    const gone = new Promise((r) => child.on("exit", r));
    child.kill("SIGKILL");
    await gone;
    assert.ok(existsSync(`${p}.lock`), "the killed server left its lock");
    await downloadIndex({ path: p, url: URL_, force: true });
    assert.deepEqual(readFileSync(p), fixtureDb);
    assert.deepEqual(leftovers(p), []);
  } finally {
    child.kill("SIGKILL");
    hung.closeAllConnections();
    hung.close();
  }
});

test("a lock that names no process on this machine is kept until it is too old for any download", async () => {
  for (const text of ["", `${process.pid} some-other-machine x`, "999999999 some-other-machine x"]) {
    const p = fresh();
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(`${p}.lock`, text);
    await assert.rejects(downloadIndex({ path: p, url: URL_, force: true }), /another process is downloading/, text);
    const old = new Date(Date.now() - 16 * 60_000);
    utimesSync(`${p}.lock`, old, old);
    await downloadIndex({ path: p, url: URL_, force: true });
    assert.deepEqual(leftovers(p), [], text);
  }
});

test("a lock from an earlier process with this one's pid is cleared (a restarted container)", async () => {
  const p = fresh();
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(`${p}.lock`, `${process.pid} ${hostname()} an-earlier-run`);
  await downloadIndex({ path: p, url: URL_, force: true });
  assert.deepEqual(readFileSync(p), fixtureDb);
  assert.deepEqual(leftovers(p), []);
});

test("two downloads at once, as after a lock is wrongly cleared, never mix; old partial files are removed", async () => {
  const p = fresh();
  mkdirSync(dirname(p), { recursive: true });
  const then = new Date(Date.now() - 16 * 60_000);
  const old = [`${p}.part`, `${p}.0f0e0d0c-1111-4222-8333-444455556666.part`];
  const theirs = [`${p}.backup.part`, `${p}-copy.part`]; // someone else's files are never touched
  for (const f of [...old, ...theirs]) {
    writeFileSync(f, "x");
    utimesSync(f, then, then);
  }
  // A release that sends half the file, then waits.
  let release;
  const go = new Promise((r) => (release = r));
  let half;
  const halfSent = new Promise((r) => (half = r));
  const slow = createServer((req, res) => {
    if (req.url.endsWith("/SHA256SUMS")) return res.end(sums);
    res.write(fixtureGz.subarray(0, fixtureGz.length >> 1), half);
    go.then(() => res.end(fixtureGz.subarray(fixtureGz.length >> 1)));
  });
  await new Promise((r) => slow.listen(0, "127.0.0.1", r));
  try {
    const first = downloadIndex({ path: p, url: `http://127.0.0.1:${slow.address().port}/ny-data-index.sqlite.gz`, force: true });
    await halfSent;
    assert.deepEqual([...old, ...theirs].filter((f) => existsSync(f)), theirs);
    for (const f of theirs) unlinkSync(f);
    unlinkSync(`${p}.lock`); // as when another process takes this one for gone
    await downloadIndex({ path: p, url: URL_, force: true });
    assert.deepEqual(readFileSync(p), fixtureDb);
    writeFileSync(`${p}.lock`, "1 another-machine another-run");
    release();
    await first;
    assert.deepEqual(readFileSync(p), fixtureDb);
    assert.deepEqual(leftovers(p), ["ny-data-index.sqlite.lock"], "the first download leaves the new owner's lock alone");
  } finally {
    release();
    slow.close();
  }
});

test("a file another process installs just after ours is never described by our record", async () => {
  const p = fresh();
  const { renameSync } = await import("node:fs");
  // Between our rename and our record, another process puts a different index in place.
  await downloadIndex({ path: p, url: URL_, rename: (from, to) => { renameSync(from, to); writeFileSync(`${p}.other`, "another release"); renameSync(`${p}.other`, to); } });
  assert.equal(readSource(p), null);
  await downloadIndex({ path: p, url: URL_, force: true });
  assert.equal(readSource(p).sqlite_sha256, sha(fixtureDb));
});

test("offline mode and the opt-out both stop a real-network download", () => {
  assert.equal(autoDownloadAllowed("https://github.com/x/y.gz").allowed, false);
  assert.equal(autoDownloadAllowed(URL_).allowed, true);
  process.env.NY_DATA_INDEX_AUTO_DOWNLOAD = "0";
  try {
    assert.equal(autoDownloadAllowed(URL_).allowed, false);
  } finally {
    delete process.env.NY_DATA_INDEX_AUTO_DOWNLOAD;
  }
});

test("the stdio server fetches a missing index on first run and the dataset tools answer", async () => {
  const p = fresh();
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL("../dist/index.js", import.meta.url))],
    env: { ...process.env, NY_DATA_INDEX: p, NY_DATA_INDEX_URL: URL_, NY_DATA_OFFLINE: "1", NY_DATA_REGISTRY_REFRESH: "0", BETANYC_NOTICES: "off" },
  });
  const client = new Client({ name: "dl", version: "0.0.0" });
  await client.connect(transport);
  try {
    const r = await client.callTool({ name: "search_datasets", arguments: { query: "zoning" } });
    assert.notEqual(r.isError, true, r.content?.[0]?.text);
    assert.ok(existsSync(p));
    const info = JSON.parse((await client.callTool({ name: "registry_info", arguments: {} })).content[0].text);
    assert.ok(["installed", "not-started"].includes(info.index_download.status), info.index_download.status);
  } finally {
    await client.close();
  }
});

test("with downloads off, a dataset tool explains how to get the index", async () => {
  const p = fresh();
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL("../dist/index.js", import.meta.url))],
    env: { ...process.env, NY_DATA_INDEX: p, NY_DATA_INDEX_AUTO_DOWNLOAD: "0", NY_DATA_OFFLINE: "1", NY_DATA_REGISTRY_REFRESH: "0", BETANYC_NOTICES: "off" },
  });
  const client = new Client({ name: "dl-off", version: "0.0.0" });
  await client.connect(transport);
  try {
    const r = await client.callTool({ name: "search_datasets", arguments: { query: "zoning" } });
    assert.equal(r.isError, true);
    assert.match(r.content[0].text, /automatic download is off: NY_DATA_INDEX_AUTO_DOWNLOAD=0/);
    assert.match(r.content[0].text, /ny-data-registry download/);
    assert.equal(existsSync(p), false);
  } finally {
    await client.close();
  }
});
