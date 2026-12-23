// Bench loop 2 (2026-12-23): list_topics resolves a registry_id as search_datasets and whats_new
// do; whats_new says when a portal's last harvest failed; find_sources with a place still needs
// the query to match; a portal name written without its space ("OpenData Buffalo") is accepted.
import { test } from "node:test";
import assert from "node:assert/strict";
import { tempIndexPath, buildFixtureIndex } from "./helpers.mjs";

const path = tempIndexPath();
process.env.NY_DATA_INDEX = path;
await buildFixtureIndex(path);
// Putnam's last harvest failed; its datasets are from the run before.
{
  const { openDb } = await import("../dist/db.js");
  const db = openDb(path);
  db.prepare("UPDATE portals SET harvest_status = 'failed', harvest_note = 'HTTP 503', last_harvested = '2026-12-22T03:00:00Z' WHERE id = 'putnam-county'").run();
  db.prepare("UPDATE datasets SET last_seen = '2026-11-05T00:00:00Z' WHERE portal_id = 'putnam-county'").run();
  db.close();
}

const { callTool } = await import("../dist/tools.js");
const { findSources } = await import("../dist/sources.js");
const body = (r) => {
  assert.notEqual(r.isError, true, r.content[0].text.slice(0, 400));
  return JSON.parse(r.content[0].text);
};

test("list_topics with a registry_id counts every portal search_datasets counts", async () => {
  // new-york-city's registry_id is 'oti'; 'oti' is not part of its name or entity.
  const s = body(await callTool("search_datasets", { query: "SYNTHETIC", portal: "oti", export: "never" }));
  assert.ok(s.total_matches >= 2);
  const l = body(await callTool("list_topics", { portal: "oti" }));
  assert.equal(l.datasets, 2);
  const byId = body(await callTool("list_topics", { portal: "new-york-city" }));
  assert.equal(byId.datasets, 2);
});

test("whats_new for a portal whose last harvest failed says so, with how old its catalog is", async () => {
  const w = body(await callTool("whats_new", { since: "2026-12-21", portal: "putnam-county" }));
  const text = JSON.stringify(w);
  assert.match(text, /last harvest .*failed/i);
  assert.match(text, /2026-11-05/); // the catalog's last good read
  assert.doesNotMatch(w.showing, /^Both lists are complete\.$/);
});

test("whats_new for a healthy portal reads as before", async () => {
  const w = body(await callTool("whats_new", { since: "2026-12-21", portal: "cortland-county" }));
  assert.equal(w.showing, "Both lists are complete.");
  assert.equal(w.harvest_failed, undefined);
});

test("find_sources with a place and a nonsense query matches nothing", () => {
  const r = findSources({ query: "zzznonsenseword", place: "Albany" });
  assert.equal(r.total_matches, 0);
});

test("find_sources with a place still finds what the query names", () => {
  const r = findSources({ query: "transit", place: "Albany" });
  assert.ok(r.total_matches >= 1);
  for (const x of r.results) assert.notEqual(x.source_id, "albany-county", "Albany County does not match 'transit'");
  const nyc = findSources({ query: "open data", place: "NYC" });
  assert.ok(nyc.results.slice(0, 3).some((x) => x.source_id === "new-york-city"));
  const monroe = findSources({ query: "data", place: "Monroe County" });
  assert.ok(monroe.total_matches >= 1);
  // a place alone still lists every source there
  assert.ok(findSources({ query: "", place: "Albany" }).total_matches > 5);
});

test("a portal name written without its space is accepted", async () => {
  // "Health Data NY" written as "HealthData NY", as "Open Data Buffalo" is printed "OpenData Buffalo"
  for (const tool of ["list_topics", "search_datasets", "whats_new"]) {
    const args = tool === "search_datasets" ? { query: "health", export: "never" } : tool === "whats_new" ? { since: "2020-01-01" } : {};
    const r = await callTool(tool, { ...args, portal: "HealthData NY" });
    assert.notEqual(r.isError, true, `${tool}: ${r.content[0].text.slice(0, 300)}`);
  }
  const l = body(await callTool("list_topics", { portal: "HealthData NY" }));
  assert.ok(l.datasets >= 1);
});

test("the place fix does not drop a weak match without a place", () => {
  // The registry's evidence line alone names it: a small score, but a real match, kept as before.
  const ids = findSources({ query: "crime", limit: 50 }).results.map((r) => r.source_id);
  assert.ok(ids.includes("city-of-buffalo"), ids.join(","));
  assert.ok(ids.includes("suffolk-county"), ids.join(","));
});
