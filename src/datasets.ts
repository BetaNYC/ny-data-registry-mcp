/**
 * Phase 2: answers from the harvested index.
 */
import { echo } from "./echo.js";
import { isRealDate } from "./betanyc-tools.js";
import type { DatabaseSync } from "node:sqlite";
import { statSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { slugFor, writeExport } from "./exportcsv.js";
import { openDb, indexExists, stripHtml } from "./db.js";
import { indexPath, hideLocalPaths } from "./paths.js";
import { installPendingIndex } from "./fetchindex.js";
import { staleNote } from "./indexage.js";
import { expandConcepts, expandTerms, placeMatches, tokenize } from "./sources.js";
import { FAMILIES } from "./families.js";
import { resolvePlace, places, type ResolvedPlace } from "./places.js";
import { registry, registryIdFor, sourceIdsForRegistryId, type Source } from "./registry.js";
import { hasTopics, resolveTopic, topicRules, coveragePercent, CROSSWALK_NAME, type TopicDef } from "./topics.js";
import { CROISSANT_CONFORMS_TO, DCAT_US_TITLE, indexHarvestTime, loadRecords, toCroissant, toDcatUs, type Standard } from "./standards/build.js";
import { CROISSANT_FILE, DCAT_FILE, RELEASE_BASE } from "./standards/statewide.js";

export class NoIndexError extends Error {
  constructor(detail?: string) {
    super(
      `The dataset index is not installed yet (looked for ${indexPath()}). ` +
        (detail ? `${detail} ` : "") +
        "The server downloads it by itself on first run (about 19 MB, from " +
        "https://github.com/BetaNYC/ny-data-registry-mcp/releases/download/index-latest/ny-data-index.sqlite.gz). " +
        "To get it by hand, run `npx -y -p @betanyc/ny-data-registry-mcp ny-data-registry download`, or see the README section 'Get the index'. " +
        "Or build it yourself with `ny-data-registry harvest` (15-60 minutes, read-only and throttled), or set NY_DATA_INDEX to an existing ny-data-index.sqlite. " +
        "The registry tools (find_sources, list_sources_for_place, how_to_query, check_source, registry_info) work without it."
    );
  }
}

let cached: DatabaseSync | null = null;
let cachedPath: string | null = null;
let cachedId: string | null = null;
let checkedAt = 0;
/**
 * How often an open handle checks that the file at its path is still the one it opened. An
 * update renames a new file over the index; on macOS and Linux a handle keeps reading the old
 * file until it reopens. Calls run one at a time and prepare their statements per call, so no
 * query is mid-flight when the handle is swapped.
 */
let identityCheckMs = 60_000;
/** For tests. */
export function setIdentityCheckMs(ms: number): void {
  identityCheckMs = ms;
}

function fileId(p: string): string | null {
  try {
    const st = statSync(p);
    return `${st.ino}:${st.size}:${st.mtimeMs}`;
  } catch {
    return null;
  }
}

export function db(): DatabaseSync {
  const p = indexPath();
  if (cached && cachedPath === p) {
    if (Date.now() - checkedAt < identityCheckMs) return cached;
    checkedAt = Date.now();
    if (fileId(p) === cachedId) return cached;
    closeDb(); // replaced (or removed): open the file that is there now
  } else if (cached) closeDb();
  // A verified update that could not be swapped in while the file was open (Windows).
  try {
    installPendingIndex(p);
  } catch {
    /* keep the current index; the next update check reports the problem */
  }
  if (!indexExists(p)) throw new NoIndexError();
  cached = openDb(p, { readOnly: true });
  cachedPath = p;
  cachedId = fileId(p);
  checkedAt = Date.now();
  return cached;
}
export function closeDb(): void {
  cached?.close();
  cached = null;
  cachedPath = null;
  cachedId = null;
}

/**
 * Which portals' records an answer counts or shows, by portal id, with hand-kept rows apart. It
 * rides on the answer under a symbol, so it is never printed: src/tools.ts (answerSources) names
 * each of these portals' catalogs as a source. Every count, group, total or export an index
 * answer gives is covered, not only the rows it lists.
 */
export const COUNTED = Symbol("nydr.counted");
export type Counted = { portals: Map<string, number>; handKept: Map<string, number> };
type CountRow = { portal_id: string; hk: number; n: number };
export function countedOf(v: unknown): Counted | undefined {
  return v && typeof v === "object" ? ((v as Record<symbol, unknown>)[COUNTED] as Counted | undefined) : undefined;
}
export function countedFrom(...lists: CountRow[][]): Counted {
  const c: Counted = { portals: new Map(), handKept: new Map() };
  for (const r of lists.flat()) {
    const m = Number(r.hk) ? c.handKept : c.portals;
    m.set(r.portal_id, (m.get(r.portal_id) ?? 0) + Number(r.n));
  }
  return c;
}
export function markCounted<T extends object>(v: T, ...lists: CountRow[][]): T {
  Object.defineProperty(v, COUNTED, { value: countedFrom(...lists), enumerable: false });
  return v;
}
/**
 * A search answer's size budget covers its sources too. src/tools.ts adds the sources after the
 * search (one per portal with a match), so it registers how many bytes they take
 * (setSourcesBytes), and a search fits its rows and groups into what is left: at least
 * MIN_FIT_BYTES, so a search that counts very many portals still shows some rows, and then says
 * the larger limit it kept to.
 */
let sourcesBytes: (c: Counted) => number = () => 0;
export function setSourcesBytes(fn: (c: Counted) => number): void {
  sourcesBytes = fn;
}
const MIN_FIT_BYTES = 8_000;

/**
 * For the answers that are lists (whats_new, find_joinable, registry_info; #55): the answer with the
 * most rows, `most` or fewer, that fits the same budget as a search, its sources included. `build(n)`
 * makes the answer with n rows in each list and says what it left out. The smallest answer is one row, and
 * every source stays named, so with far more portals than today the sources alone can take an answer past
 * the budget. A search goes past it then too (MIN_FIT_BYTES).
 */
export function fitRows<T>(counted: Counted, most: number, build: (n: number) => T): T {
  // 700: these answers lead with a source of their own (a dataset, the registry), which can be longer than the
  // one measured: a longer name and link, and a note when its portal is not in the published list.
  const room = RESPONSE_BUDGET_BYTES - sourcesBytes(counted) - 700;
  const all = build(most);
  if (most <= 1 || byteSize(all) <= room) return all;
  let best = 1;
  for (let lo = 2, hi = most - 1; lo <= hi; ) {
    const mid = (lo + hi) >> 1;
    if (byteSize(build(mid)) <= room) lo = (best = mid) + 1;
    else hi = mid - 1;
  }
  return build(best);
}
/** SQL: 1 when a native id (or the part of a dataset id after the portal) is a hand-kept entry. */
const HAND_KEPT_SQL = (col: string) => `(${col} LIKE 'hand-kept:%')`;

export function indexInfo(): Record<string, unknown> | null {
  try {
    const d = db();
    const meta = Object.fromEntries((d.prepare("SELECT key, value FROM meta").all() as { key: string; value: string }[]).map((r) => [r.key, r.value]));
    const n = d.prepare("SELECT (SELECT COUNT(*) FROM datasets WHERE removed_at IS NULL) AS datasets, (SELECT COUNT(*) FROM dataset_columns) AS columns, (SELECT COUNT(*) FROM portals WHERE harvest_status IN ('ok','partial')) AS portals").get() as Record<string, number>;
    const byPortal = d.prepare("SELECT id, harvest_status, dataset_count, last_harvested FROM portals WHERE harvest_status IS NOT NULL ORDER BY harvest_status = 'ok', id").all() as { id: string; harvest_status: string; dataset_count: number | null; last_harvested: string | null }[];
    // One line per portal, any that did not read well first (#55).
    const line = (p: (typeof byPortal)[number]) => `${p.id}: ${p.harvest_status}, ${p.dataset_count ?? 0} datasets, last tried ${p.last_harvested ? `${p.last_harvested.slice(0, 16)}Z` : "never"}`;
    const counted = d.prepare(`SELECT portal_id, ${HAND_KEPT_SQL("native_id")} AS hk, COUNT(*) AS n FROM datasets WHERE removed_at IS NULL GROUP BY 1, 2`).all() as CountRow[];
    return markCounted(
      { path: indexPath(), bytes: statSync(indexPath()).size, last_harvest: meta.last_harvest ?? null, registry_generated_at_harvest: meta.registry_generated ?? null, ...n, portals_detail: byPortal.map(line) },
      counted,
    );
  } catch (e) {
    return { path: indexPath(), built: false, note: hideLocalPaths(e instanceof Error ? e.message : String(e)) };
  }
}

interface DatasetRow {
  id: string;
  portal_id: string;
  native_id: string;
  name: string | null;
  description: string | null;
  type: string | null;
  permalink: string | null;
  updated_at: string | null;
  views: number | null;
  formats: string;
  api_endpoint: string | null;
  platform_family: string | null;
  column_count: number | null;
  columns_status: string | null;
  place_counties: string;
  place_city: string | null;
  geometry_type: string | null;
  portal_name: string;
  portal_entity: string;
  portal_place_scope: string;
  socrata_domain: string | null;
}

const SELECT_DS = `SELECT d.id, d.portal_id, d.native_id, d.name, d.description, d.type, d.permalink, d.updated_at, d.views,
  d.formats, d.api_endpoint, d.platform_family, d.column_count, d.columns_status, d.place_counties, d.place_city, d.geometry_type,
  p.name AS portal_name, p.entity AS portal_entity, p.place_scope AS portal_place_scope, p.socrata_domain
  FROM datasets d JOIN portals p ON p.id = d.portal_id`;

function summary(r: DatasetRow) {
  const formats = JSON.parse(r.formats || "[]") as { format: string; url: string | null; provenance: string }[];
  return {
    dataset_id: r.id,
    native_id: r.native_id,
    name: r.name,
    portal: r.portal_name,
    portal_id: r.portal_id,
    registry_id: registryIdFor(r.portal_id),
    entity: r.portal_entity,
    platform_family: r.platform_family,
    type: r.type,
    url: r.permalink,
    api_endpoint: r.api_endpoint,
    formats: [...new Set(formats.map((f) => f.format))],
    updated_at: r.updated_at,
    views: r.views,
    column_count: r.column_count,
    columns_status: r.columns_status,
    geometry_type: r.geometry_type,
    description: r.description ? stripHtml(r.description).slice(0, 240) : null,
    query_with: r.platform_family === "socrata" && r.socrata_domain ? { mcp: "socrata", domain: r.socrata_domain, dataset_id: r.native_id } : null,
  };
}

/** Re-rank bonus when a title holds the query's words together, in order. */
export const PHRASE_BONUS = 6;

function ftsQuery(q: string): string | null {
  return ftsQueries(q)?.all ?? null;
}

/**
 * `all`: every concept must match; inside a concept, the typed word, its stem or a synonym will do
 * (used for counts, groups and the CSV). `typed`: the same, with only typed words and stems
 * (weight >= 0.9). Ranking uses `typed` first, so a dataset full of synonym words never outranks
 * one that has the words actually asked for. `anyAll` / `anyTyped` are the looser OR forms, used
 * only when no dataset matches every concept.
 */
function ftsQueries(q: string): { all: string; typed: string; hasSynonyms: boolean; anyAll: string; anyTyped: string; concepts: number } | null {
  const concepts = expandConcepts(tokenize(q));
  if (!concepts.length) return null;
  const quote = (t: string) => `"${t.replace(/"/g, "")}"`;
  const or = (ts: string[]) => (ts.length > 1 ? `(${ts.join(" OR ")})` : ts[0]);
  const typedOf = (c: { term: string; weight: number }[]) => c.filter((t) => t.weight >= 0.9).map((t) => quote(t.term));
  const allOf = (c: { term: string; weight: number }[]) => c.map((t) => quote(t.term));
  const all = concepts.map((c) => or(allOf(c))).join(" AND ");
  const typed = concepts.map((c) => or(typedOf(c))).join(" AND ");
  const anyAll = concepts.flatMap(allOf).join(" OR ");
  const anyTyped = concepts.flatMap(typedOf).join(" OR ");
  return { all, typed, hasSynonyms: all !== typed, anyAll, anyTyped, concepts: concepts.length };
}

/** Synonym-only matches count this much of their text score when ranked. */
export const SYNONYM_WEIGHT = 0.5;

const FORMAT_ALIASES: Record<string, string[]> = {
  csv: ["csv"],
  json: ["api (soda)", "json", "geojson"],
  geojson: ["geojson"],
  shapefile: ["zip", "shapefile"],
  shp: ["zip", "shapefile"],
  kml: ["kml"],
  api: ["api (soda)", "arcgis geoservices rest api"],
  arcgis: ["arcgis geoservices rest api"],
  xlsx: ["xlsx", "excel", "microsoft excel"],
  excel: ["xlsx", "excel", "microsoft excel"],
  geopackage: ["gpkg", "geopackage"],
  pdf: ["application/pdf", "pdf"],
};

export const GROUP_BY = ["portal", "entity", "county", "platform_family"] as const;
export type GroupBy = (typeof GROUP_BY)[number];
export const DETAIL = ["compact", "full"] as const;
export type Detail = (typeof DETAIL)[number];

/** How many matches (best text relevance first) are re-ranked. Paging past this is not possible; total_matches is never capped. */
export const RANK_POOL_MAX = 5000;
/** Target ceiling for one search_datasets answer, in bytes of the JSON text the tool returns. */
export const RESPONSE_BUDGET_BYTES = 20_000;
/** Said by an answer fitRows cut. */
export const FOR_SIZE = `to keep the answer to about ${RESPONSE_BUDGET_BYTES} bytes`;
/** This search's room for everything but its sources, and the whole answer's limit as its notes
 * say it (both set at the start of each search; see setSourcesBytes). */
let fitBudget = RESPONSE_BUDGET_BYTES;
let answerLimit = RESPONSE_BUDGET_BYTES;
export const MAX_LIMIT = 50;
export const MAX_TOP_PER_GROUP = 10;

export interface SearchArgs {
  /** Optional when a topic is given. */
  query?: string;
  /** A topic id or name (list_topics). */
  topic?: string;
  place?: string;
  portal?: string;
  platform_family?: string;
  format?: string;
  updated_since?: string;
  limit?: number;
  offset?: number;
  detail?: Detail;
  group_by?: GroupBy;
  top_per_group?: number;
  export?: ExportMode;
}

export const EXPORT_MODE = ["auto", "always", "never"] as const;
export type ExportMode = (typeof EXPORT_MODE)[number];

/** The exact text the MCP tools return (tools.ts uses this too), so the size budget measures what the client receives. */
export function toolJson(v: unknown): string {
  return JSON.stringify(v, null, 2);
}
const byteSize = (v: unknown) => Buffer.byteLength(toolJson(v), "utf8");

/** `{ registry_id }` when the portal's registry row has one, else nothing (compact rows leave it out rather than repeat a null). */
function ridField(portalId: string): { registry_id?: string } {
  const rid = registryIdFor(portalId);
  return rid ? { registry_id: rid } : {};
}

function compact(r: DatasetRow) {
  const formats = JSON.parse(r.formats || "[]") as { format: string }[];
  return {
    dataset_id: r.id,
    name: r.name,
    portal: r.portal_name,
    portal_id: r.portal_id,
    ...ridField(r.portal_id),
    type: r.type,
    updated_at: r.updated_at ? r.updated_at.slice(0, 10) : null,
    url: r.permalink,
    formats: [...new Set(formats.map((f) => f.format))].slice(0, 6),
  };
}

/** Topic ids for these datasets, in the shared list's order. Empty when the index has no topics. */
function topicsFor(d: DatabaseSync, ids: string[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  if (!ids.length || !hasTopics(d)) return out;
  const rows = d
    .prepare(`SELECT dt.dataset_id AS id, dt.topic_id AS t FROM dataset_topics dt JOIN topics tp ON tp.id = dt.topic_id WHERE dt.dataset_id IN (${ids.map(() => "?").join(",")}) ORDER BY tp.position`)
    .all(...ids) as { id: string; t: string }[];
  for (const r of rows) out.set(r.id, [...(out.get(r.id) ?? []), r.t]);
  return out;
}

/** An index built before 0.4.0 has no topics. */
export const NO_TOPICS_NOTE =
  "This index was built before topics were added (0.4.0), so it has no topics yet. Run `ny-data-registry update` (or wait for the automatic update) to get a newer index, or `ny-data-registry topics` to add them to this one.";

function topicArg(v: string): TopicDef {
  const t = resolveTopic(v);
  if (!t) throw new Error(`'${echo(v)}' is not one of the 24 topics. Use a topic id or name from list_topics: ${topicRules().topics.map((x) => x.id).join(", ")}.`);
  return t;
}

interface PoolRow {
  id: string;
  name: string | null;
  type: string | null;
  views: number | null;
  portal_id: string;
  portal_name: string;
  portal_entity: string;
  platform_family: string | null;
  place_counties: string | null;
  rank: number;
}

const NO_COUNTY = "(no county: statewide or regional)";

function groupKeys(r: PoolRow, by: GroupBy): string[] {
  if (by === "portal") return [r.portal_id];
  if (by === "entity") return [r.portal_entity];
  if (by === "platform_family") return [r.platform_family ?? "unknown"];
  const c = JSON.parse(r.place_counties || "[]") as string[];
  return c.length ? c : [NO_COUNTY];
}

/**
 * Which registry portals are absent from the index, so an empty or short answer is not
 * read as "no such data exists". With a place, lists the ones that cover it (statewide
 * ones are only counted); without one, counts by reason.
 */
export function coverageNote(place: ResolvedPlace | null) {
  const d = db();
  const status = new Map(
    (d.prepare("SELECT id, harvest_status FROM portals").all() as { id: string; harvest_status: string | null }[]).map((r) => [r.id, r.harvest_status])
  );
  const reason = (s: Source): string | null => {
    const h = status.get(s.source_id);
    if (h === "ok") return null;
    if (h === "partial") return "partially harvested (some datasets may be missing)";
    if (s.status === "no-portal") return "checked: no portal exists";
    if (s.status === "dead") return "portal is dead";
    if (h === "failed" || h === "blocked" || h === "refused") return `harvest ${h}`;
    if (!status.has(s.source_id)) return "not in this index (added to the registry after the last harvest)";
    return "not harvested (platform not covered by the harvester)";
  };
  const gaps = registry()
    .sources.map((s) => ({ s, why: reason(s) }))
    .filter((x) => x.why !== null);
  const countBy = (xs: typeof gaps) => {
    const out: Record<string, number> = {};
    for (const x of xs) out[x.why!] = (out[x.why!] ?? 0) + 1;
    return out;
  };
  const indexed = status.size ? [...status.values()].filter((h) => h === "ok" || h === "partial").length : 0;
  if (!place) {
    return {
      portals_indexed: indexed,
      registry_portals_not_fully_indexed: gaps.length,
      by_reason: countBy(gaps),
      note: "These registry portals are not (fully) searched here, so a missing result is not proof the data does not exist. Give a place to list the ones that cover it, or use list_sources_for_place / how_to_query to reach them directly.",
    };
  }
  const local = gaps.filter((x) => {
    const m = placeMatches(x.s, place);
    return m !== null && x.s.place.scope !== "statewide";
  });
  const statewide = gaps.filter((x) => x.s.place.scope === "statewide" && placeMatches(x.s, place) !== null);
  return {
    place: place.name,
    portals_for_this_place_not_fully_indexed: local.map((x) => ({ portal_id: x.s.source_id, ...(x.s.registry_id ? { registry_id: x.s.registry_id } : {}), entity: x.s.entity, reason: x.why })),
    statewide_portals_not_fully_indexed: statewide.length,
    note: "Portals listed here are not (fully) searched, so a missing result is not proof the data does not exist. Use how_to_query on a portal_id to reach it directly.",
  };
}

export function searchDatasets(a: SearchArgs) {
  const d = db();
  const limit = Math.min(a.limit ?? 10, MAX_LIMIT);
  const offset = Math.max(a.offset ?? 0, 0);
  const detail: Detail = a.detail ?? "compact";
  if (a.group_by && (a.offset !== undefined || a.limit !== undefined || a.detail !== undefined)) {
    throw new Error("group_by returns every group with counts and top titles; offset, limit and detail apply only without group_by. Use top_per_group to change how many titles each group shows.");
  }
  if (!a.group_by && a.top_per_group !== undefined) throw new Error("top_per_group applies only with group_by");
  const query = a.query?.trim() ? a.query : undefined;
  if (!query && !a.topic) throw new Error("give a query, a topic, or both");
  if (a.updated_since !== undefined && !realDatePrefix(a.updated_since)) throw new Error(dateError("updated_since"));
  const topic = a.topic ? topicArg(a.topic) : null;
  if (topic && !hasTopics(d)) throw new Error(NO_TOPICS_NOTE);
  const qx = query ? ftsQueries(query) : null;
  let fq = qx?.all ?? null;
  if (query && !fq) return { query, total_matches: 0, results: [], note: "the query has no searchable words" };
  const where: string[] = ["d.removed_at IS NULL"];
  const params: (string | number)[] = [];
  if (topic) {
    where.push("EXISTS (SELECT 1 FROM dataset_topics dt WHERE dt.dataset_id = d.id AND dt.topic_id = ?)");
    params.push(topic.id);
  }
  let resolved: ResolvedPlace | null = null;
  if (a.place) {
    const p = resolvePlace(a.place);
    resolved = p;
    if (!p) return { place_error: `'${echo(a.place)}' is not a New York place this server knows. Give a county, city, NYC borough or region, such as 'Erie County' or 'Brooklyn', or leave place out` };
    if (p.kind === "state") where.push("p.place_scope = 'statewide'");
    else if (p.kind === "region") {
      where.push("(p.region = ? OR p.place_scope = 'statewide')");
      params.push(p.region!);
    } else {
      // portals for this place, plus statewide portals (which cover everywhere)
      where.push(`(p.place_scope = 'statewide' OR EXISTS (SELECT 1 FROM json_each(d.place_counties) j WHERE j.value IN (${p.counties.map(() => "?").join(",")})))`);
      params.push(...p.counties);
    }
  }
  if (a.portal) {
    const f = portalFilter(a.portal, "d.portal_id", ["p.name", "p.entity"]);
    const why = portalNotIndexed(d, a.portal, f, "search its datasets");
    if (why) return { error: why };
    where.push(f.sql);
    params.push(...f.params);
  }
  if (a.platform_family) {
    where.push("d.platform_family = ?");
    params.push(a.platform_family);
  }
  if (a.updated_since) {
    where.push("d.updated_at >= ?");
    params.push(a.updated_since);
  }
  if (a.format) {
    const al = FORMAT_ALIASES[a.format.toLowerCase()] ?? [a.format.toLowerCase()];
    // A format no alias names and no dataset carries is refused, so a typo never reads as
    // "no datasets in that format" (bench loop 3).
    if (!FORMAT_ALIASES[a.format.toLowerCase()] && !d.prepare("SELECT 1 FROM datasets d, json_each(d.formats) f WHERE lower(json_extract(f.value, '$.format')) = ? LIMIT 1").get(al[0]))
      return { error: `'${echo(a.format)}' is not a format in the index. Use one of: ${Object.keys(FORMAT_ALIASES).join(", ")}` };
    where.push(`EXISTS (SELECT 1 FROM json_each(d.formats) f WHERE lower(json_extract(f.value, '$.format')) IN (${al.map(() => "?").join(",")}))`);
    params.push(...al);
  }
  // With a query, text search drives the match; a topic alone lists the topic, most-viewed first.
  const joins = fq
    ? "datasets_fts JOIN datasets d ON d.id = datasets_fts.dataset_id JOIN portals p ON p.id = d.portal_id"
    : "datasets d JOIN portals p ON p.id = d.portal_id";
  const whereSql = `${fq ? "datasets_fts MATCH ? AND " : ""}${where.join(" AND ")}`;
  const from = `FROM ${joins} WHERE ${whereSql}`;
  const bind = (match: string | null) => (fq ? [match ?? fq, ...params] : [...params]);
  // bm25 column weights: dataset_id, name, description, tags, columns, portal, place.
  const rankExpr = fq ? "bm25(datasets_fts, 0, 10.0, 1.5, 3.0, 1.0, 0.5, 0.5)" : "0";
  const order = fq ? "rank, d.id" : "COALESCE(d.views, 0) DESC, d.id";
  let total = (d.prepare(`SELECT COUNT(*) AS n ${from}`).get(...bind(null)) as { n: number }).n;
  // Every word must match. Only when nothing has every word does any one word do (match: "any").
  let qs = qx ? { all: qx.all, typed: qx.typed, hasSynonyms: qx.hasSynonyms } : null;
  let matchMode: "all" | "any" = "all";
  if (qx && total === 0 && qx.concepts > 1) {
    fq = qx.anyAll;
    qs = { all: qx.anyAll, typed: qx.anyTyped, hasSynonyms: qx.anyAll !== qx.anyTyped };
    matchMode = "any";
    total = (d.prepare(`SELECT COUNT(*) AS n ${from}`).get(...bind(null)) as { n: number }).n;
  }

  // The pool is the best RANK_POOL_MAX by text relevance; d.id breaks ties so pages are stable.
  const poolSql = `SELECT d.id, d.name, d.type, d.views, d.portal_id, p.name AS portal_name, p.entity AS portal_entity, d.platform_family, d.place_counties,
        ${rankExpr} AS rank ${from} ORDER BY ${order} LIMIT ?`;
  let pool: PoolRow[];
  if (!qs || !qs.hasSynonyms) {
    pool = d.prepare(poolSql).all(...bind(null), RANK_POOL_MAX) as unknown as PoolRow[];
  } else {
    // Typed words first, scored on their own; then synonym-only matches at SYNONYM_WEIGHT.
    const typed = d.prepare(poolSql).all(...bind(qs.typed), RANK_POOL_MAX) as unknown as PoolRow[];
    const room = RANK_POOL_MAX - typed.length;
    const syn = room > 0 ? (d.prepare(poolSql).all(...bind(`(${qs.all}) NOT (${qs.typed})`), room) as unknown as PoolRow[]) : [];
    pool = [...typed, ...syn.map((r) => ({ ...r, rank: r.rank * SYNONYM_WEIGHT }))];
  }
  const qTokens = query ? tokenize(query) : [];
  // The exact words typed, in order, beat a synonym: "tax lot" ranks "Tax Lot" titles above
  // "Tax Parcel" ones, even though both match.
  const phrase = qTokens.length > 1 ? qTokens.join(" ") : null;
  const scored = pool.map((r) => {
    const title = (r.name ?? "").toLowerCase();
    let s = -r.rank;
    const hits = qTokens.filter((t) => title.includes(t.length > 4 ? t.replace(/s$/, "") : t)).length;
    s += hits * 4;
    if (qTokens.length && hits === qTokens.length) s += 4;
    if (phrase && ` ${title.replace(/[^a-z0-9]+/g, " ")} `.includes(` ${phrase}`)) s += PHRASE_BONUS;
    if (r.type === "dataset" || r.type === "Feature Service") s += 1;
    if (r.views) s += Math.min(Math.log10(r.views + 1), 6) * 0.6;
    if (resolved) s += placePenalty(r.name ?? "", resolved);
    return { r, s };
  });
  scored.sort((x, y) => y.s - x.s || (x.r.id < y.r.id ? -1 : x.r.id > y.r.id ? 1 : 0));
  const capped = total > pool.length;
  const head = {
    query: query ?? null,
    ...(topic ? { topic: { id: topic.id, name: topic.name } } : {}),
    place: resolved?.name ?? null,
    total_matches: total,
    ...(matchMode === "any" ? { match: "any", match_note: "No dataset has every word of the query, so these match any one of them." } : {}),
    ranked_pool: capped
      ? { size: pool.length, capped: true, note: `Only the ${pool.length} best text matches of ${total} were re-ranked and can be paged; narrow the query or add filters to reach the rest.` }
      : { size: pool.length, capped: false },
  };
  const lastHarvest = (d.prepare("SELECT value FROM meta WHERE key = 'last_harvest'").get() as { value: string } | undefined)?.value ?? null;
  // Only dataset searches carry the age warning (issue #15), and only when the index is old.
  const note = staleNote(lastHarvest);
  const staleField = note ? { index_note: note } : {};
  const coverage = coverageNote(resolved);

  const exportMode: ExportMode = a.export ?? "auto";
  const pagingByHand = a.offset !== undefined;
  // A bare 0 in ORDER BY would name a column, so a topic-only export orders by views.
  const orderExpr = fq ? rankExpr : "-COALESCE(d.views, 0)";
  const ctx: SearchCtx = { d, joins, whereSql, from, bindAll: bind(null), orderExpr, scored, a, total };
  // Every match, by portal: total_matches, the groups and the export count them all.
  const counted = d.prepare(`SELECT d.portal_id AS portal_id, ${HAND_KEPT_SQL("d.native_id")} AS hk, COUNT(*) AS n ${from} GROUP BY 1, 2`).all(...bind(null)) as CountRow[];
  const reserve = sourcesBytes(countedFrom(counted));
  fitBudget = Math.max(RESPONSE_BUDGET_BYTES - reserve, MIN_FIT_BYTES);
  answerLimit = fitBudget + reserve;

  if (a.group_by) {
    const topN = a.top_per_group ?? 3;
    const groups = computeGroups(ctx, a.group_by, topN);
    const resp: Record<string, unknown> = {
      ...head,
      group_by: a.group_by,
      group_key: a.group_by === "portal" ? "portal_id" : a.group_by,
      group_count: groups.length,
      top_per_group: topN,
      groups,
      note: groupNote(a.group_by),
      coverage,
      index_last_harvest: lastHarvest,
      ...staleField,
    };
    // No rows are listed in group mode, so the CSV is the full list.
    if (exportMode === "always" || (exportMode === "auto" && total > 0)) attachExport(ctx, resp);
    fitGroups(resp, groups, null);
    return markCounted(resp, counted);
  }

  const pageIds = scored.slice(offset, offset + limit);
  const full = new Map<string, DatasetRow>();
  if (pageIds.length) {
    const rows = d.prepare(`${SELECT_DS} WHERE d.id IN (${pageIds.map(() => "?").join(",")})`).all(...pageIds.map((x) => x.r.id)) as unknown as DatasetRow[];
    for (const r of rows) full.set(r.id, r);
  }
  const topicMap = topicsFor(d, pageIds.map((x) => x.r.id));
  const withTopics = <T extends object>(id: string, row: T) => (topicMap.size ? { ...row, topics: topicMap.get(id) ?? [] } : row);
  const results: Record<string, unknown>[] = pageIds.map((x) => {
    const r = full.get(x.r.id)!;
    return detail === "full" ? { ...withTopics(r.id, summary(r)), score: Math.round(x.s * 10) / 10 } : withTopics(r.id, compact(r));
  });
  const resp: Record<string, unknown> = { ...head };
  Object.assign(resp, {
    detail,
    offset,
    returned: results.length,
    next_offset: offset + results.length < scored.length ? offset + results.length : null,
    results,
    coverage,
    index_last_harvest: lastHarvest,
    ...staleField,
  });
  if (offset >= scored.length && scored.length > 0) resp.note = `offset ${offset} is past the last ranked match (${scored.length}).`;
  // One call should carry the whole answer. When the matches do not all fit in the reply
  // (more than limit, or over the size budget), summarize every match by portal and put the
  // full list in a CSV, unless the caller is paging by hand with offset.
  const overLimit = total > results.length;
  const overBudget = byteSize(resp) > fitBudget;
  let groups: GroupRow[] | null = null;
  if (!pagingByHand && (overLimit || overBudget)) {
    groups = computeGroups(ctx, "portal", 3);
    const rest = exportMode === "never" ? "and offset pages through the rest (export is off)." : "and export has the full list.";
    const summary = {
      auto_grouped: true,
      auto_grouped_reason: overLimit
        ? `${total} datasets match, more than the reply's row limit (${limit}). Every match is counted by portal in groups; the best-ranked rows follow in results, ${rest}`
        : `${total} datasets match, more than fit in this reply's ${answerLimit}-byte budget. Every match is counted by portal in groups; the best-ranked rows follow in results, ${rest}`,
      group_by: "portal",
      group_key: "portal_id",
      group_count: groups.length,
      top_per_group: 3,
      groups,
    };
    // put the summary ahead of the rows, so a reader meets it first
    const rows = { ...resp };
    for (const k of Object.keys(resp)) delete resp[k];
    Object.assign(resp, head, summary, rows);
  }
  if (exportMode === "always" || (exportMode === "auto" && groups !== null)) attachExport(ctx, resp);
  if (groups) fitSummary(resp, results, groups);
  else while (results.length > 1 && byteSize(resp) > fitBudget) results.pop();
  const noteOmitted = () => {
    const omitted = pageIds.length - results.length;
    resp.returned = results.length;
    if (omitted > 0) {
      resp.next_offset = offset + results.length;
      resp.omitted_for_size = omitted;
      resp.size_note = `${omitted} more row(s) were left out to keep the answer under ${answerLimit} bytes.${resp.export ? " The export CSV has every match." : ` offset=${offset + results.length} gets them${detail === "full" ? ', or use detail: "compact"' : ""}.`}`;
    }
  };
  noteOmitted();
  // The notes just added take room too; trim again until the whole reply fits.
  while (results.length > 1 && byteSize(resp) > fitBudget) {
    results.pop();
    noteOmitted();
  }
  if (groups && byteSize(resp) > fitBudget) fitGroups(resp, groups, null);
  return markCounted(resp, counted);
}

interface SearchCtx {
  d: DatabaseSync;
  joins: string;
  whereSql: string;
  from: string;
  bindAll: (string | number)[];
  orderExpr: string;
  scored: { r: PoolRow; s: number }[];
  a: SearchArgs;
  total: number;
}

interface GroupRow {
  key: string;
  matches: number;
  top: { dataset_id: string; name: string | null }[];
  [label: string]: unknown;
}

function computeGroups(ctx: SearchCtx, by: GroupBy, topN: number): GroupRow[] {
  const { d, from, joins, whereSql, bindAll, scored } = ctx;
  // Exact counts over every match, not just the ranked pool.
  const sql =
    by === "portal"
      ? `SELECT d.portal_id AS k, COUNT(*) AS n ${from} GROUP BY d.portal_id`
      : by === "entity"
      ? `SELECT p.entity AS k, COUNT(*) AS n ${from} GROUP BY p.entity`
      : by === "platform_family"
      ? `SELECT COALESCE(d.platform_family, 'unknown') AS k, COUNT(*) AS n ${from} GROUP BY 1`
      : `SELECT COALESCE(j.value, '${NO_COUNTY}') AS k, COUNT(*) AS n
         FROM ${joins}
         LEFT JOIN json_each(COALESCE(d.place_counties, '[]')) j
         WHERE ${whereSql} GROUP BY 1`;
  const counts = d.prepare(sql).all(...bindAll) as { k: string; n: number }[];
  const top = new Map<string, { dataset_id: string; name: string | null }[]>();
  const label = new Map<string, Record<string, string>>();
  for (const { r } of scored) {
    for (const k of groupKeys(r, by)) {
      if (by === "portal" && !label.has(k)) label.set(k, { portal: r.portal_name, ...ridField(k), entity: r.portal_entity });
      const t = top.get(k) ?? [];
      if (t.length < topN) t.push({ dataset_id: r.id, name: r.name });
      top.set(k, t);
    }
  }
  return counts
    .map((c) => ({ key: c.k, ...(label.get(c.k) ?? {}), matches: c.n, top: top.get(c.k) ?? [] }))
    .sort((x, y) => y.matches - x.matches || x.key.localeCompare(y.key));
}

function groupNote(by: GroupBy): string {
  return (
    (by === "county"
      ? "A dataset tagged with several counties (NYC portals carry all five) is counted in each, so the group counts can add up to more than total_matches. "
      : "") +
    `Counts cover every match. Each group's titles are its best-ranked matches (top_per_group of them). The export CSV lists every match; or search again with ${by === "portal" ? "portal=<portal_id>" : by === "platform_family" ? "platform_family=<value>" : by === "county" ? "place=<county> County" : "portal=<entity>"} to narrow to one group.`
  );
}

/** Group mode: shorten the title lists first, then drop the smallest groups (counted, never silently). */
/** Groups left out so far (never printed), so a second fitting pass counts them all. */
const LEFT_OUT = Symbol("groups left out");
/** The filter that lists exactly one left-out group, where one exists: a portal id, or a platform
 * family. No filter selects exactly one entity or county (portal also matches part of a name;
 * place adds statewide portals), so for those the note points to the export. */
export function groupCall(by: string, key: string): [string, string] | null {
  if (by === "portal") return ["portal", key];
  return by === "platform_family" && (FAMILIES as readonly string[]).includes(key) ? ["platform_family", key] : null;
}
/**
 * Fits groups into the budget. Every group's count is the answer, so it goes last: first the
 * titles, then each group's entity, registry_id and empty title list, then rows (to one), and only
 * then the smallest groups, with a note saying how many, which, and the call that lists one.
 */
function fitGroups(resp: Record<string, unknown>, groups: GroupRow[], results: unknown[] | null): void {
  let n = Number(resp.top_per_group);
  while (n > 0 && byteSize(resp) > fitBudget) {
    n--;
    for (const g of groups) g.top = g.top.slice(0, n);
    resp.top_per_group = n;
    resp.groups_size_note = `Titles per group cut to ${n} to keep the answer under ${answerLimit} bytes.`;
  }
  if (byteSize(resp) > fitBudget) {
    for (const g of groups) for (const k of Object.keys(g)) if (!["key", "portal", "matches"].includes(k)) delete g[k];
    resp.groups_size_note = `Titles, entity and registry_id per group left out to keep the answer under ${answerLimit} bytes; every group's count is here.`;
  }
  while (results && results.length > 1 && byteSize(resp) > fitBudget) results.pop();
  const out: GroupRow[] = ((resp as Record<symbol, GroupRow[]>)[LEFT_OUT] ??= []);
  while (groups.length > 1 && byteSize(resp) > fitBudget) out.push(groups.pop()!);
  if (out.length) {
    const call = groupCall(String(resp.group_by), out[0].key);
    resp.groups_omitted_for_size = out.length;
    resp.groups_size_note =
      `${out.length} smallest group(s), ${out.reduce((a, g) => a + g.matches, 0)} matches (${out.slice(0, 3).map((g) => g.key).join(", ")}${out.length > 3 ? ", …" : ""}), were left out to keep the answer under ${answerLimit} bytes. ` +
      (call ? `search_datasets with the same arguments and ${call[0]}: ${JSON.stringify(call[1])} lists one${resp.export ? "; " : "."}` : `No single filter lists one ${resp.group_by} group${resp.export ? "; " : "; narrow the query to see them."}`) +
      (resp.export ? "export.path has every match." : "");
  }
}

/**
 * Auto-summary: choose the most group titles (3, 2, 1, 0) that still leave room for at
 * least MIN_ROWS rows, then as many rows as fit. Below that, fewer rows, then fewer groups.
 */
const MIN_ROWS = 5;
function fitSummary(resp: Record<string, unknown>, results: unknown[], groups: GroupRow[]): void {
  const allRows = [...results];
  const allTops = groups.map((g) => g.top);
  const set = (t: number, n: number) => {
    groups.forEach((g, i) => (g.top = allTops[i].slice(0, t)));
    resp.top_per_group = t;
    results.length = 0;
    results.push(...allRows.slice(0, n));
    resp.returned = n;
    return byteSize(resp) <= fitBudget;
  };
  const floor = Math.min(MIN_ROWS, allRows.length);
  for (let t = Number(resp.top_per_group); t >= 0; t--) {
    if (!set(t, floor)) continue;
    let n = floor;
    while (n < allRows.length && set(t, n + 1)) n++;
    set(t, n);
    if (t < 3) resp.groups_size_note = `Titles per group cut to ${t} to keep the answer under ${answerLimit} bytes.`;
    return;
  }
  // Even with no titles the groups do not fit (a search's sources take room too: one per portal
  // with a match). The best-ranked rows are the answer, so keep them and leave out the smallest
  // groups instead; the export CSV and data_sources still cover every match.
  set(0, floor);
  fitGroups(resp, groups, results);
}

const CSV_HEADER = [
  "rank", "dataset_id", "name", "portal", "portal_id", "registry_id", "type", "updated_at", "url", "formats",
  "api_endpoint", "socrata_domain", "socrata_dataset_id", "platform_family", "place_counties", "geometry_type", "column_count",
];

/** Write every match (not just the pool) to a CSV, best-ranked first, and describe it in resp.export. */
function attachExport(ctx: SearchCtx, resp: Record<string, unknown>): void {
  const { d, from, bindAll, orderExpr, scored, a } = ctx;
  const rows = d
    .prepare(
      `SELECT d.id, d.native_id, d.name, p.name AS portal_name, d.portal_id, d.type, d.updated_at, d.permalink, d.formats, d.api_endpoint,
        p.socrata_domain, d.platform_family, d.place_counties, d.geometry_type, d.column_count ${from}
        ORDER BY ${orderExpr}, d.id`
    )
    .all(...bindAll) as unknown as (DatasetRow & { native_id: string })[];
  const order = new Map(scored.map((x, i) => [x.r.id, i]));
  const ranked = rows
    .map((r, i) => ({ r, o: order.get(r.id) ?? scored.length + i }))
    .sort((x, y) => x.o - y.o)
    .map((x) => x.r);
  const list = (json: string | null, f: (v: any) => string) => [...new Set((JSON.parse(json || "[]") as any[]).map(f))].join("; ");
  const out = ranked.map((r, i) => [
    i + 1,
    r.id,
    r.name,
    r.portal_name,
    r.portal_id,
    registryIdFor(r.portal_id),
    r.type,
    r.updated_at ? r.updated_at.slice(0, 10) : null,
    r.permalink,
    list(r.formats, (x) => x.format),
    r.api_endpoint,
    r.platform_family === "socrata" ? r.socrata_domain : null,
    r.platform_family === "socrata" && r.socrata_domain ? r.native_id : null,
    r.platform_family,
    list(r.place_counties, String),
    r.geometry_type,
    r.column_count,
  ]);
  const w = writeExport(slugFor([a.query, a.topic, a.place, a.portal, a.platform_family, a.format, a.updated_since, a.group_by]), CSV_HEADER, out);
  resp.export = {
    path: w.path,
    uri: pathToFileURL(w.path).href,
    rows: w.rows,
    bytes: w.bytes,
    format: "CSV (RFC 4180), UTF-8, one row per matching dataset, best-ranked first",
    columns: CSV_HEADER,
  };
}

function findDataset(ref: string): DatasetRow | null {
  const d = db();
  const r = d.prepare(`${SELECT_DS} WHERE d.id = ? OR d.permalink = ? OR d.api_endpoint = ?`).get(ref, ref, ref) as DatasetRow | undefined;
  if (r) return r;
  const byNative = d.prepare(`${SELECT_DS} WHERE d.native_id = ? AND d.removed_at IS NULL`).all(ref) as unknown as DatasetRow[];
  if (byNative.length >= 1) return byNative[0];
  const m = ref.match(/([a-z0-9]{4}-[a-z0-9]{4})|([0-9a-f]{32})/i);
  if (m) {
    const r2 = d.prepare(`${SELECT_DS} WHERE d.native_id = ? AND d.removed_at IS NULL`).get(m[0]) as DatasetRow | undefined;
    if (r2) return r2;
  }
  return null;
}

/** get_dataset_columns lists this many columns by default, and never more than the maximum (#38). */
export const COLUMNS_DEFAULT = 100;
export const COLUMNS_MAX = 500;

export function getDatasetColumns(ref: string, limit = COLUMNS_DEFAULT, offset = 0) {
  const r = findDataset(ref);
  if (!r) return { error: `no dataset '${echo(ref)}' in the index. Use search_datasets to find its dataset_id.` };
  const total = (db().prepare("SELECT COUNT(*) AS n FROM dataset_columns WHERE dataset_id = ?").get(r.id) as { n: number }).n;
  const cols = db().prepare("SELECT name, field, type, description, layer, key_label FROM dataset_columns WHERE dataset_id = ? ORDER BY id LIMIT ? OFFSET ?").all(r.id, limit, offset);
  const next = offset + cols.length < total ? offset + cols.length : null;
  const full = db().prepare("SELECT license, publisher, extent, row_count, update_frequency, first_seen, last_seen, provenance, formats FROM datasets WHERE id = ?").get(r.id) as Record<string, string | null>;
  return {
    ...summary(r),
    columns: cols,
    columns_shown: {
      offset,
      returned: cols.length,
      total,
      next_offset: next,
      note: next === null ? (offset ? `Columns ${offset + 1} to ${total} of ${total}.` : `All ${total} columns.`) : `Showing columns ${offset + 1} to ${offset + cols.length} of ${total}. Call again with offset ${next} for the next ones (limit up to ${COLUMNS_MAX}).`,
    },
    columns_note:
      r.columns_status === "not-fetched"
        ? "Columns not fetched yet (per-portal request cap). Read them live from the service: GET <api_endpoint>?f=json, then each layer ?f=json."
        : r.columns_status === "none"
        ? "This item type has no column schema (a file, link or map)."
        : null,
    distributions: JSON.parse(full.formats ?? "[]"),
    license: full.license,
    publisher: full.publisher,
    extent: full.extent ? JSON.parse(full.extent) : null,
    row_count: full.row_count,
    update_frequency: full.update_frequency,
    first_seen: full.first_seen,
    last_seen: full.last_seen,
    provenance: JSON.parse(full.provenance ?? "{}"),
  };
}

/**
 * One dataset's description as Croissant 1.1 or DCAT-US 3.0 (issue #17). Required fields the
 * portal does not give are left out and listed in `missing`; the license is never inferred.
 */
export function datasetStandard(ref: string, standard: Standard) {
  const r = findDataset(ref);
  if (!r) return { error: `no dataset '${echo(ref)}' in the index. Use search_datasets to find its dataset_id.` };
  const d = db();
  const rec = loadRecords(d, [r.id])[0];
  const built = standard === "croissant" ? toCroissant(rec, { harvestedAt: indexHarvestTime(d) }) : toDcatUs(rec);
  const file = standard === "croissant" ? CROISSANT_FILE : DCAT_FILE;
  return {
    dataset_id: r.id,
    standard,
    conforms_to: standard === "croissant" ? CROISSANT_CONFORMS_TO : DCAT_US_TITLE,
    document: built.document,
    license: {
      kind: built.license.kind,
      license: built.license.license,
      terms_page: built.license.terms_page,
      note:
        built.license.kind === "license"
          ? "License as the portal states it."
          : built.license.kind === "terms-page"
          ? "No license from the portal. The link is a terms page, not a license."
          : built.license.kind === "statement"
          ? "No license from the portal. Its own use terms are included word for word; they are not a license."
          : "No license from the portal and no checked terms page. None is inferred.",
    },
    missing: built.missing,
    statewide_file: { name: file, url: `${RELEASE_BASE}/${file}`, note: "Every dataset in the index, in this standard, published with each nightly index." },
    note: "Metadata only. Values come from the portal's catalog; links marked as built by BetaNYC follow the portal's documented URL pattern.",
  };
}

export function findJoinable(ref: string, column?: string, limitPerKey = 10, offset = 0) {
  const r = findDataset(ref);
  if (!r) return { error: `no dataset '${echo(ref)}' in the index. Use search_datasets to find its dataset_id.` };
  const d = db();
  let keys = d.prepare("SELECT key_label, group_concat(DISTINCT field) AS field FROM dataset_columns WHERE dataset_id = ? AND key_label IS NOT NULL GROUP BY key_label").all(r.id) as { key_label: string; field: string }[];
  if (column) {
    keys = keys.filter((k) => k.field.toLowerCase().split(",").includes(column.toLowerCase()) || k.key_label.toLowerCase() === column.toLowerCase());
    if (!keys.length) return { error: `column '${echo(column)}' is not a recognized join key (BBL, BIN, borough, community district, council district, census tract, SWIS, FIPS, ZIP)` };
  }
  // NYC-only keys (BBL, BIN, borough, community district, council district) are meaningless
  // outside the city: Buffalo's council_district is a different council. Keep NYC and
  // statewide portals only for those.
  const scopeOf = (label: string) =>
    (d.prepare("SELECT key_scope FROM dataset_columns WHERE key_label = ? AND key_scope IS NOT NULL LIMIT 1").get(label) as { key_scope: string } | undefined)?.key_scope;
  const nycOnly = "AND NOT (p.place_scope IN ('county','city','regional') AND COALESCE(p.place_city, '') != 'New York City')";
  const counted: CountRow[] = [];
  const groups = keys.map((k) => {
    const sc = scopeOf(k.key_label) === "nyc" ? nycOnly : "";
    const base = `FROM dataset_columns c JOIN datasets ds ON ds.id = c.dataset_id JOIN portals p ON p.id = ds.portal_id WHERE c.key_label = ? AND c.dataset_id != ? AND ds.removed_at IS NULL ${sc}`;
    const total = (d.prepare(`SELECT COUNT(DISTINCT c.dataset_id) AS n ${base}`).get(k.key_label, r.id) as { n: number }).n;
    const byPortal = (d.prepare(`SELECT ds.portal_id, COUNT(DISTINCT c.dataset_id) AS n ${base} GROUP BY ds.portal_id ORDER BY n DESC, ds.portal_id`).all(k.key_label, r.id) as { portal_id: string; n: number }[]).map(
      (x) => ({ portal_id: x.portal_id, ...ridField(x.portal_id), n: x.n })
    );
    counted.push(...byPortal.map((x) => ({ portal_id: x.portal_id, hk: 0, n: x.n })));
    const top = d
      .prepare(`${SELECT_DS} WHERE d.removed_at IS NULL AND d.id != ? AND d.id IN (SELECT c.dataset_id ${base.replace("c.dataset_id != ?", "1 = 1")}) ORDER BY (d.portal_id = ?) DESC, COALESCE(d.views, 0) DESC, d.id LIMIT ? OFFSET ?`)
      .all(r.id, k.key_label, r.portal_id, limitPerKey, offset) as unknown as DatasetRow[];
    const rows = top.map((t) => {
      const f = d.prepare("SELECT field FROM dataset_columns WHERE dataset_id = ? AND key_label = ? LIMIT 1").get(t.id, k.key_label) as { field: string };
      return { dataset_id: t.id, name: t.name, portal: t.portal_name, their_column: f?.field, views: t.views, url: t.permalink };
    });
    return { k, total, byPortal, rows };
  });
  const own: CountRow = { portal_id: r.portal_id, hk: r.native_id.startsWith("hand-kept:") ? 1 : 0, n: 1 };
  const all = countedFrom(counted, [own]);
  const most = Math.max(1, ...groups.map((g) => g.rows.length));
  const allPortals = Math.max(1, ...groups.map((g) => g.byPortal.length));
  const answer = ([n, portals]: [number, number]) => {
    const next = groups.some((g) => g.total > offset + n) ? offset + n : null;
    const cut = n < most || portals < allPortals;
    return {
      dataset: summary(r),
      keys: groups.map((g) => {
        const shown = g.rows.slice(0, n);
        const out = g.byPortal.slice(portals);
        const to = offset + shown.length;
        return {
          key: g.k.key_label,
          your_column: g.k.field,
          datasets_sharing_key: g.total,
          by_portal: g.byPortal.slice(0, portals),
          ...(out.length ? { by_portal_left_out: `${out.length} more portals, ${out.reduce((a, x) => a + x.n, 0)} datasets` } : {}),
          showing:
            offset && !shown.length ? `offset ${offset} is past the last of ${g.total}.`
            : !offset && to >= g.total ? `Showing all ${g.total}.`
            : `Showing ${offset ? `${offset + 1} to ${to}` : to} of ${g.total}.${to < g.total && !cut ? ` Raise limit_per_key (up to 50), or use offset: ${offset + n} for the next ones.` : ""}`,
          top: shown,
        };
      }),
      next_offset: next,
      ...(cut
        ? { size_note: `Cut to ${[n < most ? `${n} dataset(s)` : "", portals < allPortals ? `${portals} portal(s)` : ""].filter(Boolean).join(" and ")} per key ${FOR_SIZE}.${next === null ? "" : ` offset: ${next} gets the next datasets.`}${groups.length > 1 ? ` Give one key as column, such as ${JSON.stringify(groups[0].k.key_label)}, to see more of it at once.` : ""}` }
        : {}),
      method: "Curated key-column map (data/key-columns.json): a column counts only if its normalized field name is a listed variant of a key. Not raw name equality, and no value-overlap test; check values before joining. NYC-only keys are limited to NYC and statewide portals.",
    };
  };
  // What to try, smallest first: with several keys the long per-portal lists shrink to 10, then the
  // rows go, and only when one row per key is still too much, the rest of the per-portal lists.
  const some = groups.length > 1 ? Math.min(10, allPortals) : allPortals;
  const sizes: [number, number][] = [];
  for (let p = 1; p < some; p++) sizes.push([1, p]);
  for (let n = 1; n <= most; n++) sizes.push([n, some]);
  if (some < allPortals) sizes.push([most, allPortals]);
  return markCounted(fitRows(all, sizes.length, (i) => answer(sizes[i - 1])), counted, [own]);
}

/** Most portals whats_new names in each of its two "cannot be seen here" lists; the rest are counted. */
const WARNED_MAX = 5;

export function whatsNew(since: string, portal?: string, limit = 50, offset = 0) {
  const d = db();
  if (!realDatePrefix(since)) return { error: dateError("since") };
  const params: string[] = [since];
  let pw = "";
  let uw = "";
  let failed: { portal_id: string; portal: string; harvest_status: string; last_tried: string | null; catalog_as_of: string | null }[] = [];
  let stale: { portal_id: string; portal: string; harvest_status: string; catalog_as_of: string | null }[] = [];
  let readBefore: { total: number; n: number | null } = { total: 0, n: 0 };
  if (portal) {
    // The government's name counts too, as in search_datasets: a place with no portal of its own
    // ("Rensselaer County") is found only by it.
    const names = ["p.name", "p.entity"];
    const why = portalNotIndexed(d, portal, portalFilter(portal, "d.portal_id", names), "say what changed on it");
    if (why) return { error: why };
    const fc = portalFilter(portal, "c.portal_id", names);
    pw = ` AND ${fc.sql}`;
    uw = ` AND ${portalFilter(portal, "ds.portal_id", names).sql}`;
    params.push(...fc.params);
    // A portal whose last harvest failed keeps its older catalog: no changes then means "could
    // not look", not "nothing changed" (bench loop 2).
    const fp = portalFilter(portal, "p.id", names);
    failed = d
      .prepare(
        `SELECT p.id AS portal_id, p.name AS portal, p.harvest_status AS harvest_status, p.last_harvested AS last_tried, (SELECT MAX(x.last_seen) FROM datasets x WHERE x.portal_id = p.id) AS catalog_as_of FROM portals p WHERE ${fp.sql} AND p.harvest_status IS NOT NULL AND p.harvest_status NOT IN ('ok', 'partial') ORDER BY p.id`
      )
      .all(...fp.params) as typeof failed;
    // A portal read fine but before `since`, or read only in part, cannot show what changed
    // after that either (bench loop 3).
    stale = d
      .prepare(
        `SELECT p.id AS portal_id, p.name AS portal, p.harvest_status AS harvest_status, p.last_harvested AS catalog_as_of FROM portals p WHERE ${fp.sql} AND p.harvest_status IN ('ok', 'partial') AND (p.harvest_status = 'partial' OR p.last_harvested IS NULL OR p.last_harvested < ?) ORDER BY p.id`
      )
      .all(...fp.params, since) as typeof stale;
  } else {
    readBefore = d
      .prepare("SELECT COUNT(*) AS total, SUM(harvest_status NOT IN ('ok', 'partial') OR last_harvested IS NULL OR last_harvested < ?) AS n FROM portals WHERE harvest_status IS NOT NULL")
      .get(since) as typeof readBefore;
  }
  const counts = d.prepare(`SELECT c.change, COUNT(*) AS n FROM changes c JOIN portals p ON p.id = c.portal_id WHERE c.at >= ?${pw} GROUP BY c.change`).all(...params);
  const rows = d
    .prepare(`SELECT c.change, c.at, c.dataset_id, ds.name, p.name AS portal, ds.permalink, ds.updated_at FROM changes c JOIN datasets ds ON ds.id = c.dataset_id JOIN portals p ON p.id = c.portal_id WHERE c.at >= ?${pw} ORDER BY c.at DESC, c.change, c.dataset_id LIMIT ? OFFSET ?`)
    .all(...params, String(limit), String(offset));
  const firstRun = (d.prepare("SELECT MIN(started_at) AS s FROM harvest_runs").get() as { s: string | null }).s;
  const updatedFrom = `FROM datasets ds JOIN portals p ON p.id = ds.portal_id WHERE ds.removed_at IS NULL AND ds.updated_at >= ?${uw}`;
  const updated = d
    .prepare(`SELECT ds.id AS dataset_id, ds.name, p.name AS portal, ds.updated_at, ds.permalink ${updatedFrom} ORDER BY ds.updated_at DESC, ds.id LIMIT ? OFFSET ?`)
    .all(...params, String(limit), String(offset));
  const updatedTotal = (d.prepare(`SELECT COUNT(*) AS n ${updatedFrom}`).get(...params) as { n: number }).n;
  const changesTotal = (counts as { n: number }[]).reduce((a, c) => a + c.n, 0);
  const changedBy = d
    .prepare(`SELECT c.portal_id AS portal_id, ${HAND_KEPT_SQL("substr(c.dataset_id, instr(c.dataset_id, ':') + 1)")} AS hk, COUNT(*) AS n FROM changes c JOIN portals p ON p.id = c.portal_id WHERE c.at >= ?${pw} GROUP BY 1, 2`)
    .all(...params) as CountRow[];
  const updatedBy = d.prepare(`SELECT ds.portal_id AS portal_id, ${HAND_KEPT_SQL("ds.native_id")} AS hk, COUNT(*) AS n ${updatedFrom} GROUP BY 1, 2`).all(...params) as CountRow[];
  const failedNote = failed
    .slice(0, WARNED_MAX)
    .map(
      (f) =>
        `The last harvest of ${f.portal} (${f.portal_id}) ${f.harvest_status === "failed" ? "failed" : `failed (status ${f.harvest_status})`}${f.last_tried ? ` on ${f.last_tried.slice(0, 10)}` : ""}; its catalog in the index was last read ${f.catalog_as_of ? f.catalog_as_of.slice(0, 10) : "at an unknown date"}, so changes on it after that cannot be seen here. An empty list for it does not mean nothing changed.`
    )
    .join(" ");
  const staleNote = [
    ...stale.slice(0, WARNED_MAX).map((f) => {
      const day = f.catalog_as_of ? f.catalog_as_of.slice(0, 10) : "an unknown date";
      const before = !f.catalog_as_of || f.catalog_as_of < since;
      return f.harvest_status === "partial"
        ? `The last harvest of ${f.portal} (${f.portal_id}), on ${day}, was partial: part of its catalog could not be read, so changes there cannot be seen here${before ? `, nor any change after ${day}` : ""}. An empty list for it does not mean nothing changed.`
        : `The catalog of ${f.portal} (${f.portal_id}) was last read on ${day}, before ${since.slice(0, 10)}, so changes on it after that cannot be seen here. An empty list for it does not mean nothing changed.`;
    }),
    readBefore.n
      ? `${readBefore.n} of ${readBefore.total} harvested portals ${readBefore.n === 1 ? "was" : "were"} last read before ${since.slice(0, 10)}; changes on them after their last read cannot be seen here (about_data with a portal catalog's topic gives its date).`
      : "",
  ]
    .filter(Boolean)
    .join(" ");
  const unsaid = Math.max(0, failed.length - WARNED_MAX) + Math.max(0, stale.length - WARNED_MAX);
  const warn = [failedNote, staleNote, unsaid ? `The same is true of ${unsaid} more portals this filter matches, which are not listed (about_data with a portal catalog's topic gives its date).` : ""].filter(Boolean).join(" ");
  // A portal the warnings are about is a source too, by what the index holds from it: a place with only
  // hand-kept links has no catalog to call the official record (#56).
  const warned = [...failed, ...stale].map((p) => p.portal_id);
  const warnedBy = d
    .prepare(`SELECT portal_id, ${HAND_KEPT_SQL("native_id")} AS hk, 1 AS n FROM datasets WHERE portal_id IN (${warned.map(() => "?").join(",")}) GROUP BY 1, 2`)
    .all(...warned) as CountRow[];
  // One with nothing in the index (its reads always failed) is still the portal the warning names.
  for (const id of warned) if (!warnedBy.some((r) => r.portal_id === id)) warnedBy.push({ portal_id: id, hk: 0, n: 1 });
  const counted = countedFrom(changedBy, updatedBy, warnedBy);
  return markCounted(fitRows(counted, Math.max(1, rows.length, updated.length), (n) => {
    const detail = rows.slice(0, n);
    const dates = updated.slice(0, n);
    const to = (shown: unknown[]) => (offset && shown.length ? `${offset + 1} to ${offset + shown.length}` : `${shown.length}`);
    const cut = [
      changesTotal > detail.length ? `index_change_detail ${to(detail)} of ${changesTotal}` : "",
      updatedTotal > dates.length ? `data_updated_per_portal ${to(dates)} of ${updatedTotal}` : "",
    ].filter(Boolean);
    const next = changesTotal > offset + detail.length || updatedTotal > offset + dates.length ? offset + n : null;
    const small = n < Math.max(rows.length, updated.length);
    const showing =
      offset && !rows.length && !updated.length ? `offset ${offset} is past the end of both lists (${changesTotal} and ${updatedTotal} rows).`
      : !cut.length ? "Both lists are complete."
      : `Showing ${offset ? "older rows" : "the newest"}: ${cut.join(", ")}.` +
        (next === null ? " These are the last rows."
        : small ? ` Cut to ${n} rows a list ${FOR_SIZE}. offset: ${next} gets the next rows; a later since date or a portal filter gives fewer.`
        : ` Raise limit (up to 200), use offset: ${next} for the next rows, use a later since date, or filter by portal for the rest.`);
    return {
      since,
      showing: warn ? `${warn} ${showing}` : showing,
      ...(failed.length ? { harvest_failed: failed.slice(0, WARNED_MAX) } : {}),
      ...(stale.length ? { catalog_not_current: stale.slice(0, WARNED_MAX) } : {}),
      data_updated_total: updatedTotal,
      index_changes: counts,
      next_offset: next,
      index_change_detail: detail,
      data_updated_per_portal: dates,
      note:
        firstRun && since < firstRun.slice(0, 10)
          ? `The index's first harvest was ${firstRun.slice(0, 10)}. 'added' before that date means 'first indexed', not 'newly published'. data_updated_per_portal uses each portal's own updated date.`
          : "index_changes compares harvests. data_updated_per_portal uses each portal's own updated date.",
    };
  }), changedBy, updatedBy, warnedBy);
}

/**
 * SQL for a `portal` filter. A value that is exactly some row's registry_id matches that
 * government's data sites (several rows can share one) and nothing else; any other value is
 * a source_id or part of a portal name, as before.
 */
export function portalFilter(portal: string, idCol: string, likeCols: string[]): { sql: string; params: string[] } {
  const ids = sourceIdsForRegistryId(portal);
  if (ids.length) return { sql: `(${idCol} = ? OR ${idCol} IN (${ids.map(() => "?").join(",")}))`, params: [portal, ...ids] };
  // Spaces are ignored on both sides, so "OpenData Buffalo" (the name its catalog citation
  // prints) finds "Open Data Buffalo" (the registry's name) as well as the exact spelling.
  const like = `%${squeeze(portal) || portal}%`;
  return { sql: `(${idCol} = ? OR ${likeCols.map((c) => `replace(${c}, ' ', '') LIKE ?`).join(" OR ")})`, params: [portal, ...likeCols.map(() => like)] };
}

const squeeze = (v: string) => v.replace(/\s+/g, "");

/** A date argument: YYYY-MM-DD that is a real calendar day, optionally followed by a time. */
function realDatePrefix(v: string): boolean {
  return /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})?)?$/.test(v) && isRealDate(v.slice(0, 10)) && !Number.isNaN(Date.parse(v));
}
/** The same words whats_changed uses for a date that does not exist. */
const dateError = (name: string) => `${name} must be a real date written YYYY-MM-DD, for example 2026-11-01.`;

/**
 * Why a `portal` filter cannot be answered, or null when it matches at least one dataset in the
 * index (`f` is the filter's SQL over datasets d JOIN portals p). A value no registry row matches
 * is an unknown portal; a registry source the index holds no datasets from is said to be so. Either
 * way the answer is this sentence, never zero counts that read as "no datasets" (bench loop 1).
 */
export function portalNotIndexed(d: DatabaseSync, portal: string, f: { sql: string; params: string[] }, what: string): string | null {
  if (d.prepare(`SELECT 1 FROM datasets d JOIN portals p ON p.id = d.portal_id WHERE ${f.sql} LIMIT 1`).get(...f.params)) return null;
  const want = portal.trim();
  const low = squeeze(want).toLowerCase() || want.toLowerCase();
  const rids = new Set(sourceIdsForRegistryId(want));
  const hits = low
    ? registry().sources.filter(
        (s) => s.source_id === want || rids.has(s.source_id) || [s.portal_name, s.entity].some((x) => typeof x === "string" && squeeze(x).toLowerCase().includes(low))
      )
    : [];
  if (!hits.length) {
    return `'${echo(want)}' is not a portal this server knows: no source_id, registry_id or portal name in the registry matches it. Use find_sources to look one up, or leave portal out.`;
  }
  const named = hits.slice(0, 3).map((s) => `${oneLineName(s)} (source_id ${s.source_id}, status ${s.status})`).join("; ");
  const more = hits.length > 3 ? `; and ${hits.length - 3} more` : "";
  return `'${echo(want)}' is in the registry (${named}${more}), but the index holds no datasets from it, so this cannot ${what}. The index searches harvested portal catalogs only; a source can be left out because it has no portal, is not harvested, or failed its last harvest. how_to_query with its source_id says how to reach its data.`;
}
const oneLineName = (s: Source) => {
  const flat = (x: unknown) => (typeof x === "string" ? x.replace(/\s+/g, " ").trim() : "");
  const entity = flat(s.entity);
  const name = flat(s.portal_name);
  return entity && name && name !== entity ? `${entity}: ${name}` : entity || name || s.source_id;
};

export function registryPortalIds(): string[] {
  return registry().sources.map((s) => s.source_id);
}

/**
 * A statewide portal also hosts layers for single counties ("Oswego County Active Tax
 * Parcels" on the State GIS Clearinghouse). When a place is asked for, a title that names
 * a different county or city is pushed down; one that names the asked-for place is lifted.
 */
export function placePenalty(title: string, p: ResolvedPlace): number {
  const t = title.toLowerCase();
  const want = new Set([...p.counties.map((c) => c.toLowerCase()), ...(p.city ? [p.city.toLowerCase()] : [])]);
  if ([...want].some((w) => new RegExp(`\\b${w.replace(/[.]/g, "\\.")}\\b`).test(t))) return 3;
  const P = places();
  const others = [
    ...P.counties.map((c) => `${c.toLowerCase()} county`),
    ...Object.keys(P.cities).map((c) => `city of ${c.toLowerCase()}`),
  ].filter((n) => ![...want].some((w) => n.startsWith(w + " ") || n.endsWith(" " + w)));
  return others.some((n) => t.includes(n)) ? -15 : 0;
}

/** The 24 shared topics with how many live datasets (and portals) each has, plus the share with any topic. */
export function listTopics(a: { portal?: string } = {}) {
  const d = db();
  const rules = topicRules();
  const base = {
    topic_count: rules.topics.length,
    crosswalk: {
      file: CROSSWALK_NAME,
      url: `https://github.com/BetaNYC/ny-data-registry-mcp/releases/download/index-latest/${CROSSWALK_NAME}`,
      note: "Each portal label (category, tag, department) and the topics it gives. Rebuilt with every published index.",
    },
    method:
      "Topics come from each dataset's own categories, tags and department, matched to the shared list by rules in data/topics.json. Broad words and words that mean different things on different portals are assigned by hand (data/topic-hand-assigned.json). A dataset can have several topics, so the counts add up to more than the number of datasets.",
  };
  if (!hasTopics(d)) {
    return { ...base, topics: rules.topics.map((t) => ({ id: t.id, name: t.name, iso_19115: t.iso_19115, datasets: null, portals: null })), note: NO_TOPICS_NOTE };
  }
  const where = ["d.removed_at IS NULL"];
  const params: string[] = [];
  if (a.portal) {
    // The same filter as search_datasets and whats_new, so a registry_id ('oti') counts every
    // site of that government, not only those whose name happens to contain it (bench loop 2).
    const f = portalFilter(a.portal, "d.portal_id", ["p.name", "p.entity"]);
    const why = portalNotIndexed(d, a.portal, f, "count its topics");
    if (why) return { error: why };
    where.push(f.sql);
    params.push(...f.params);
  }
  const w = where.join(" AND ");
  const counts = new Map(
    (
      d
        .prepare(`SELECT dt.topic_id AS id, COUNT(*) AS n, COUNT(DISTINCT d.portal_id) AS portals FROM dataset_topics dt JOIN datasets d ON d.id = dt.dataset_id JOIN portals p ON p.id = d.portal_id WHERE ${w} GROUP BY dt.topic_id`)
        .all(...params) as { id: string; n: number; portals: number }[]
    ).map((r) => [r.id, r])
  );
  const datasets = Number((d.prepare(`SELECT COUNT(*) AS n FROM datasets d JOIN portals p ON p.id = d.portal_id WHERE ${w}`).get(...params) as { n: number }).n);
  const withTopic = Number(
    (d.prepare(`SELECT COUNT(*) AS n FROM datasets d JOIN portals p ON p.id = d.portal_id WHERE ${w} AND EXISTS (SELECT 1 FROM dataset_topics dt WHERE dt.dataset_id = d.id)`).get(...params) as { n: number }).n
  );
  const meta = (k: string) => (d.prepare("SELECT value FROM meta WHERE key = ?").get(k) as { value: string } | undefined)?.value ?? null;
  const counted = d.prepare(`SELECT d.portal_id AS portal_id, ${HAND_KEPT_SQL("d.native_id")} AS hk, COUNT(*) AS n FROM datasets d JOIN portals p ON p.id = d.portal_id WHERE ${w} GROUP BY 1, 2`).all(...params) as CountRow[];
  return markCounted({
    ...base,
    portal: a.portal ?? null,
    datasets,
    datasets_with_topic: withTopic,
    coverage_percent: coveragePercent(withTopic, datasets),
    topics: rules.topics
      .map((t) => ({ id: t.id, name: t.name, iso_19115: t.iso_19115, datasets: Number(counts.get(t.id)?.n ?? 0), portals: Number(counts.get(t.id)?.portals ?? 0) }))
      .sort((x, y) => y.datasets - x.datasets || x.id.localeCompare(y.id)),
    topics_built: meta("topics_built"),
    index_last_harvest: meta("last_harvest"),
    note: "Use a topic id with search_datasets (topic), alone or with a query. Datasets with no topic carry no category, tag or department that fits the list; they are still found by text search.",
  }, counted);
}
