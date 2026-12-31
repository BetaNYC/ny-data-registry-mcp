// #56: links BetaNYC added by hand (data/hand-kept.json) are never credited to a government portal. Every index
// answer that shows or counts one names the hand-kept list, in about_data's words. No network: a fixture index.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { tempIndexPath, buildFixtureIndex } from "./helpers.mjs";

const PORTAL = "rensselaer-county";
const index = await buildFixtureIndex(tempIndexPath());
{
  const { openDb, upsertPortal, writePortalDatasets, setPortalHarvest } = await import("../dist/db.js");
  const { handKeptEntry, mapHandKept } = await import("../dist/harvest/hand-kept.js");
  const { portalRecord } = await import("../dist/harvest/run.js");
  const { buildTopics } = await import("../dist/topics.js");
  const { registry } = await import("../dist/registry.js");
  const src = registry().sources.find((s) => s.source_id === PORTAL);
  const db = openDb(index);
  const run = Number(db.prepare("INSERT INTO harvest_runs(started_at) VALUES ('2026-11-05T00:00:00Z')").run().lastInsertRowid);
  upsertPortal(db, portalRecord(src));
  writePortalDatasets(db, portalRecord(src), handKeptEntry(src).resources.map(mapHandKept), run, true);
  setPortalHarvest(db, PORTAL, { adapter: "hand-kept", status: "ok", note: null });
  buildTopics(db);
  db.close();
}
process.env.NY_DATA_INDEX = index;
const { callTool } = await import("../dist/tools.js");
const ids = new DatabaseSync(index, { readOnly: true }).prepare("SELECT id FROM datasets WHERE portal_id = ?").all(PORTAL).map((r) => r.id);

const call = async (name, args) => {
  const r = await callTool(name, args);
  assert.notEqual(r.isError, true, r.content[0].text);
  return JSON.parse(r.content[0].text);
};
/** What each source of an answer says about being official, by its about_data topic. */
const says = (b) => new Map([[b.data_source.about_data_topic, b.data_source.cite], ...(b.data_sources ?? []).flatMap((g) => g.sources.map((l) => [l.slice(0, l.indexOf(": ")), g.says]))]);

test("every answer with hand-kept rows, shown or only counted, names the hand-kept list and no portal", async () => {
  assert.ok(ids.length > 0 && ids.every((id) => id.startsWith(`${PORTAL}:hand-kept:`)));
  const about = (await callTool("about_data", { topic: "hand-kept" })).content[0].text;
  const words = "BetaNYC produced this. It is not an official record.";
  assert.ok(about.includes(words), about);
  for (const [name, args] of [
    ["search_datasets", { query: "Rensselaer County parcel data", portal: PORTAL }],
    ["search_datasets", { query: "Rensselaer County parcel data", portal: PORTAL, group_by: "portal" }],
    ["search_datasets", { query: "Rensselaer County parcel data", portal: PORTAL, limit: 1, detail: "full" }],
    ["whats_new", { since: "2000-01-01", portal: PORTAL }],
    ["whats_new", { since: "2000-01-01", portal: PORTAL, limit: 1 }],
    // Nothing changed since then, and the answer warns about this place: still not its "portal".
    ["whats_new", { since: "2099-01-01", portal: PORTAL }],
    ["find_joinable", { dataset: ids[0] }],
    ["get_dataset_columns", { dataset: ids[0] }],
    ["list_topics", { portal: PORTAL }],
  ]) {
    const where = `${name} ${JSON.stringify(args)}`;
    const s = says(await call(name, args));
    assert.ok(s.get("hand-kept")?.startsWith(words), `${where}: ${[...s.keys()]}`);
    assert.deepEqual([...s.keys()].filter((t) => /catalog/.test(t)), [], where);
  }
});

test("an answer with both kinds of row names both, each in its own words", async () => {
  for (const [name, args] of [["whats_new", { since: "2000-01-01", limit: 1 }], ["registry_info", {}], ["list_topics", {}]]) {
    const s = says(await call(name, args));
    assert.match(s.get("hand-kept") ?? "", /^BetaNYC produced this\./, name);
    assert.ok([...s].some(([t, w]) => t.startsWith("catalog-") && /^BetaNYC modified this data: /.test(w)), name);
  }
});
