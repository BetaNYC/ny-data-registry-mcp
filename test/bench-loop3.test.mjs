// Bench loop 3 (2026-12-23): whats_new says what it cannot see on a portal whose last harvest
// was partial or older than `since`; search_datasets refuses a format the index does not know.
import { test } from "node:test";
import assert from "node:assert/strict";
import { tempIndexPath, buildFixtureIndex } from "./helpers.mjs";

const path = tempIndexPath();
process.env.NY_DATA_INDEX = path;
await buildFixtureIndex(path);
{
  const { openDb } = await import("../dist/db.js");
  const db = openDb(path);
  // Putnam was read fine, but on 2026-12-20; Health's last harvest was partial (read today).
  db.prepare("UPDATE portals SET last_harvested = '2026-12-20T07:34:03.156Z' WHERE id = 'putnam-county'").run();
  db.prepare("UPDATE portals SET harvest_status = 'partial' WHERE id = 'nys-department-of-health'").run();
  db.close();
}

const { callTool } = await import("../dist/tools.js");
const body = (r) => {
  assert.notEqual(r.isError, true, r.content[0].text.slice(0, 400));
  return JSON.parse(r.content[0].text);
};

test("whats_new for a portal last read before `since` says changes after that cannot be seen", async () => {
  const w = body(await callTool("whats_new", { since: "2026-12-21", portal: "putnam-county" }));
  assert.doesNotMatch(w.showing, /^Both lists are complete\.$/);
  assert.match(w.showing, /2026-12-20/);
  assert.match(w.showing, /cannot be seen/);
  assert.equal(w.catalog_not_current?.[0]?.portal_id, "putnam-county");
});

test("whats_new for a portal read after `since` answers as before", async () => {
  const w = body(await callTool("whats_new", { since: "2026-12-19", portal: "putnam-county" }));
  assert.equal(w.showing, "Both lists are complete.");
  assert.equal(w.catalog_not_current, undefined);
  assert.equal(w.harvest_failed, undefined);
});

test("whats_new for a portal whose last harvest was partial says part of it cannot be seen", async () => {
  const w = body(await callTool("whats_new", { since: "2026-12-21", portal: "nys-department-of-health" }));
  assert.match(w.showing, /partial/i);
  assert.match(w.showing, /cannot be seen/);
  assert.doesNotMatch(w.showing, /^Both lists are complete\.$/);
});

test("whats_new without a portal counts the portals last read before `since`", async () => {
  const w = body(await callTool("whats_new", { since: "2026-12-21" }));
  assert.match(w.showing, /1 of 4 harvested portals was last read before 2026-12-21/);
  const old = body(await callTool("whats_new", { since: "2026-12-01" }));
  assert.equal(old.showing, "Both lists are complete.");
});

test("search_datasets refuses a format the index does not know, listing the valid ones", async () => {
  for (const format of ["not-a-format", "geojosn"]) {
    const r = await callTool("search_datasets", { query: "health", format, export: "never" });
    assert.equal(r.isError, true, `${format}: ${r.content[0].text.slice(0, 200)}`);
    assert.match(r.content[0].text, /not a format/);
    assert.match(r.content[0].text, /csv.*geojson.*shapefile/);
  }
});

test("search_datasets keeps known formats and reads excel and shp as aliases", async () => {
  for (const format of ["csv", "excel", "shp", "XLSX", "api (soda)"]) {
    const r = await callTool("search_datasets", { query: "health", format, export: "never" });
    assert.notEqual(r.isError, true, `${format}: ${r.content[0].text.slice(0, 200)}`);
  }
  const shp = body(await callTool("search_datasets", { query: "health", format: "shp", export: "never" }));
  const shapefile = body(await callTool("search_datasets", { query: "health", format: "shapefile", export: "never" }));
  assert.equal(shp.total_matches, shapefile.total_matches);
});
