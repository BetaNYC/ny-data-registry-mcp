// #55: whats_new, find_joinable and registry_info keep to the size budget search_datasets has, say what
// they left out, and offset reaches every row. No network: a fixture index with many portals and join keys.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { tempIndexPath, buildFixtureIndex } from "./helpers.mjs";

const index = await buildFixtureIndex(tempIndexPath());
const SINCE = "2000-01-01";
{
  const { openDb, upsertPortal, writePortalDatasets, setPortalHarvest } = await import("../dist/db.js");
  const { mapSocrataAsset } = await import("../dist/harvest/socrata.js");
  const { portalRecord } = await import("../dist/harvest/run.js");
  const { registry } = await import("../dist/registry.js");
  const nyc = registry().sources.find((s) => s.source_id === "new-york-city");
  const db = openDb(index);
  const run = Number(db.prepare("INSERT INTO harvest_runs(started_at) VALUES ('2026-11-05T00:00:00Z')").run().lastInsertRowid);
  const cols = ["bbl", "bin", "borough", "zipcode", "council_district", "community_district", "census_tract"];
  for (let i = 0; i < 100; i++) {
    const host = `data.size-${i}.ny.gov`;
    const p = portalRecord({ ...nyc, source_id: `size-portal-${i}`, portal_name: `Size test portal ${i}`, entity: `Size test agency ${i}`, url: `https://${host}/` });
    upsertPortal(db, p);
    writePortalDatasets(db, p, [0, 1, 2].map((k) => mapSocrataAsset({ resource: { id: `size-${i}-${k}`, name: `Dataset ${k} of portal ${i}, with a long title for size`, type: "dataset", data_updated_at: "2026-11-01T00:00:00Z", columns_field_name: cols, columns_name: cols, columns_datatype: cols.map(() => "Text") }, classification: {} }, host)), run, true);
    setPortalHarvest(db, p.id, { adapter: "socrata", status: i === 99 ? "failed" : "ok", note: null, socrata_domain: host });
  }
  // A portal whose reads always failed: nothing from it is in the index.
  const empty = portalRecord({ ...nyc, source_id: "size-empty", portal_name: "Empty test portal", entity: "Empty agency", url: "https://data.size-empty.ny.gov/" });
  upsertPortal(db, empty);
  setPortalHarvest(db, "size-empty", { adapter: "socrata", status: "failed", note: null });
  db.close();
}
process.env.NY_DATA_INDEX = index;
const { callTool } = await import("../dist/tools.js");
const { fitRows, RESPONSE_BUDGET_BYTES } = await import("../dist/datasets.js");
const sql = new DatabaseSync(index, { readOnly: true });

const call = async (name, args) => {
  const r = await callTool(name, args);
  assert.notEqual(r.isError, true, r.content[0].text);
  const bytes = Buffer.byteLength(r.content[0].text, "utf8");
  assert.ok(bytes <= RESPONSE_BUDGET_BYTES, `${name} ${JSON.stringify(args)}: ${bytes} bytes`);
  return JSON.parse(r.content[0].text);
};

test("whats_new at its largest limit fits, keeps its totals, and offset reaches every row once", async () => {
  const changes = sql.prepare("SELECT COUNT(*) AS n FROM changes").get().n;
  const updated = sql.prepare("SELECT COUNT(*) AS n FROM datasets WHERE updated_at >= ?").get(SINCE).n;
  const seen = [[], []];
  let pages = 0;
  for (let offset = 0; offset !== null; pages++) {
    const b = await call("whats_new", { since: SINCE, limit: 200, ...(offset ? { offset } : {}) });
    assert.equal(b.data_updated_total, updated);
    assert.equal(b.index_changes.reduce((a, c) => a + c.n, 0), changes);
    if (!offset) assert.match(b.showing, new RegExp(`index_change_detail \\d+ of ${changes}.* offset: ${b.next_offset} gets the next rows`));
    seen[0].push(...b.index_change_detail.map((r) => r.dataset_id));
    seen[1].push(...b.data_updated_per_portal.map((r) => r.dataset_id));
    offset = b.next_offset;
  }
  assert.ok(pages > 2);
  assert.equal(seen[0].length, changes);
  assert.equal(seen[1].length, updated);
  for (const s of seen) assert.equal(new Set(s).size, s.length, "no row twice");
  assert.match((await call("whats_new", { since: SINCE, offset: 5000 })).showing, /offset 5000 is past the end of both lists/);
});

test("whats_new names at most 5 portals of each kind it could not look at, and counts the rest", async () => {
  const b = await call("whats_new", { since: "2099-01-01", portal: "Size test portal" });
  assert.equal(b.harvest_failed.length, 1);
  assert.equal(b.catalog_not_current.length, 5);
  assert.match(b.showing, /The same is true of 94 more portals/);
  const e = await call("whats_new", { since: "2099-01-01", portal: "test portal" });
  assert.ok(e.harvest_failed.some((p) => p.portal_id === "size-empty"));
  assert.ok(e.data_sources.flatMap((g) => g.sources).some((l) => l.includes("Empty test portal")), "a portal a warning names is a source");
  assert.equal((await callTool("whats_new", { since: `2099-01-01T${"0".repeat(20_000)}` })).isError, true);
});

test("find_joinable at its largest limit fits, keeps its totals, and offset reaches every dataset of a key", async () => {
  const b = await call("find_joinable", { dataset: "size-0-0", limit_per_key: 50 });
  assert.ok(b.keys.length >= 6);
  for (const k of b.keys) {
    assert.ok(k.datasets_sharing_key >= 119, k.key);
    assert.ok(k.top.length >= 1, k.key);
    assert.match(k.showing, /^Showing \d+ of \d+\.$/);
    assert.match(k.by_portal_left_out, /^\d+ more portals, \d+ datasets$/);
  }
  assert.match(b.size_note, /offset: \d+ gets the next datasets/);
  // One dataset was asked for and shown: only the portals were cut.
  assert.match((await call("find_joinable", { dataset: "size-0-0", limit_per_key: 1 })).size_note, /^Cut to \d+ portal\(s\) per key/);
  const seen = [];
  let total;
  for (let offset = 0; offset !== null; ) {
    const one = await call("find_joinable", { dataset: "size-0-0", column: "BBL", limit_per_key: 50, offset });
    total = one.keys[0].datasets_sharing_key;
    seen.push(...one.keys[0].top.map((t) => t.dataset_id));
    offset = one.next_offset;
  }
  assert.doesNotMatch((await call("find_joinable", { dataset: "size-0-0", offset: 9999 })).size_note, /gets the next/);
  assert.equal(seen.length, total);
  assert.equal(new Set(seen).size, total);
  // Every portal behind the counts is a source, listed or not.
  assert.equal(b.data_sources.flatMap((g) => g.sources).filter((l) => l.includes("Size test portal")).length, 100);
});

test("whats_new finds a portal by its government's name too", async () => {
  const b = await call("whats_new", { since: SINCE, portal: "Size test agency 7" });
  assert.ok(b.data_updated_total > 0);
  assert.ok(b.data_updated_per_portal.every((r) => r.portal.startsWith("Size test portal 7")));
});

test("fitRows gives the most rows that fit, and the smallest answer when none does", () => {
  const none = { portals: new Map(), handKept: new Map() };
  const rows = (size) => (n) => ({ n, rows: Array(n).fill("x".repeat(size)) });
  const { n } = fitRows(none, 500, rows(100));
  assert.ok(n > 100 && n < 200, `${n}`);
  assert.equal(fitRows(none, n, rows(100)).n, n, "n rows fit");
  assert.equal(fitRows(none, n + 1, rows(100)).n, n, "one more does not");
  assert.equal(fitRows(none, 5, rows(100)).n, 5);
  assert.equal(fitRows(none, 5, rows(30_000)).n, 1);
});

test("a since with text after the date that is not a time is refused", async () => {
  for (const since of ["2026-11-01T+++", "2026-11-01T", "2026-11-01T99:99:99", "2026-11-01x"]) assert.equal((await callTool("whats_new", { since })).isError, true, since);
  for (const since of ["2026-11-01T07:39", "2026-11-01T07:39:44.705Z", "2026-11-01T07:39:44-05:00"]) await call("whats_new", { since });
});

test("registry_info fits, and lists a portal that failed first", async () => {
  const b = await call("registry_info", {});
  assert.match(b.index.portals_detail[0], /^size-(portal-99: failed, 3|empty: failed, 0) datasets, last tried \d{4}-\d\d-\d\dT\d\d:\d\dZ$/);
  const portals = sql.prepare("SELECT COUNT(*) AS n FROM portals").get().n;
  const out = Number(/^(\d+) more portals/.exec(b.index.portals_detail_left_out ?? "0 more portals")[1]);
  assert.equal(b.index.portals_detail.length + out, portals);
});
