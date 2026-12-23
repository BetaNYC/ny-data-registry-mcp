// Bench loop 1 (2026-12-23): an unknown or unindexed portal never reads as "no datasets",
// impossible dates are refused, about_data's portal catalogs are in its output schema, and the
// export's JSON carries no file address that cannot be opened.
import { test } from "node:test";
import assert from "node:assert/strict";
import { tempIndexPath, buildFixtureIndex } from "./helpers.mjs";

const path = tempIndexPath();
process.env.NY_DATA_INDEX = path;
await buildFixtureIndex(path);

const { callTool, TOOLS } = await import("../dist/tools.js");
const body = (r) => JSON.parse(r.content[0].text);
const errText = (r) => {
  assert.equal(r.isError, true, `expected an error, got ${r.content[0].text.slice(0, 300)}`);
  return r.content[0].text;
};

const UNKNOWN = "new-york-citty";
const UNINDEXED = "board-of-elections-in-the-city-of-new-york"; // in the registry, not in the fixture index

for (const [tool, args] of [
  ["search_datasets", { topic: "health", export: "never" }],
  ["search_datasets", { query: "zoning", export: "never" }],
  ["list_topics", {}],
  ["whats_new", { since: "2026-01-01" }],
]) {
  test(`${tool}: an unknown portal says it is not known, not zero`, async () => {
    if (tool === "search_datasets" && args.topic) {
      // topics may be absent from the fixture index; the query variant covers search then
      const r = await callTool(tool, { ...args, portal: UNKNOWN });
      if (r.isError && /topic/i.test(r.content[0].text) && !/portal/i.test(r.content[0].text)) return;
    }
    const t = errText(await callTool(tool, { ...args, portal: UNKNOWN }));
    assert.match(t, /new-york-citty/);
    assert.match(t, /not a portal this server knows/);
  });

  test(`${tool}: a registry source with no indexed datasets says so plainly`, async () => {
    if (tool === "search_datasets" && args.topic) return;
    const t = errText(await callTool(tool, { ...args, portal: UNINDEXED }));
    assert.match(t, /is in the registry/);
    assert.match(t, /Board of Elections in the City of New York/);
    assert.match(t, /index holds no datasets/);
  });
}

test("a known, indexed portal still answers as before", async () => {
  const s = await callTool("search_datasets", { query: "zoning", portal: "cortland-county", export: "never" });
  assert.notEqual(s.isError, true, s.content[0].text);
  assert.ok(body(s).total_matches >= 1);
  const w = await callTool("whats_new", { since: "2020-01-01", portal: "cortland-county" });
  assert.notEqual(w.isError, true, w.content[0].text);
  const l = await callTool("list_topics", { portal: "cortland-county" });
  assert.notEqual(l.isError, true, l.content[0].text);
  // part of a portal name still works
  const n = await callTool("search_datasets", { query: "zoning", portal: "Cortland", export: "never" });
  assert.notEqual(n.isError, true, n.content[0].text);
  assert.ok(body(n).total_matches >= 1);
});

for (const bad of ["2026-02-30", "2026-13-45"]) {
  test(`whats_new refuses the impossible date ${bad}`, async () => {
    const t = errText(await callTool("whats_new", { since: bad }));
    assert.match(t, /since must be a real date written YYYY-MM-DD/);
  });
  test(`search_datasets refuses the impossible updated_since ${bad}`, async () => {
    const t = errText(await callTool("search_datasets", { query: "zoning", updated_since: bad, export: "never" }));
    assert.match(t, /updated_since must be a real date written YYYY-MM-DD/);
  });
}

test("real dates, with or without a time, still work", async () => {
  for (const since of ["2026-02-28", "2024-02-29", "2026-11-01T00:00:00Z"]) {
    const w = await callTool("whats_new", { since });
    assert.notEqual(w.isError, true, `${since}: ${w.content[0].text}`);
    const s = await callTool("search_datasets", { query: "zoning", updated_since: since, export: "never" });
    assert.notEqual(s.isError, true, `${since}: ${s.content[0].text}`);
  }
});

test("about_data for an index tool: the portal catalogs are in the output schema and the note", async () => {
  const r = await callTool("about_data", { topic: "search_datasets" });
  const sc = r.structuredContent;
  assert.ok(sc.portal_catalogs.length >= 2);
  const schema = TOOLS.find((t) => t.name === "about_data").outputSchema;
  assert.ok(schema.properties.portal_catalogs, "portal_catalogs is declared, so a client reading the schema sees it");
  assert.match(sc.note, /portal_catalogs/);
});

test("search_datasets export: the JSON names the hidden path but no file:// address", async () => {
  const r = await callTool("search_datasets", { query: "zoning", export: "always" });
  const b = body(r);
  assert.ok(b.export.path);
  assert.equal(b.export.uri, undefined);
  assert.doesNotMatch(r.content[0].text, /file:\/\/(~|<temp>)/);
  const link = r.content.find((c) => c.type === "resource_link");
  assert.match(link.uri, /^file:\/\/\//, "the client's link keeps the real absolute address");
});
