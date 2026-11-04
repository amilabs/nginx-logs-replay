/**
 * Walks the `debug` block of a JSON response into metric samples and
 * discovers the metric schema. Rules are inherited from v1:
 *  - object with time/num/queries -> time, num, and time per queries.<name>;
 *    `totalQueries` (raw Ethplorer profile) or the length of a `queries`
 *    array stand in for `num` when it is absent
 *  - object with usage            -> usage, peak
 *  - other object                 -> recurse with dotted prefix
 *  - number                       -> time
 * Cache profiles (the Ethplorer dragonfly block) add:
 *  - `hits` / `misses` next to time/num -> hits, misses (per-request totals)
 *  - array of entries (`local`, `mongoFallback`) -> count = its length, plus
 *    count of the array fields inside its entries (`mongoFallback.requested`)
 *  - boolean (`configured`, `down`)      -> count 1/0
 *  - state string in STATE_FIELDS (`readFrom: "master"`) -> count 1 on
 *    `<path>.<value>`, so the summary shows how many requests hit each state
 * Pure: no k6 imports.
 */

export type Kind = 'time' | 'num' | 'usage' | 'peak' | 'hits' | 'misses' | 'count';

export const KINDS: readonly Kind[] = ['time', 'num', 'usage', 'peak', 'hits', 'misses', 'count'];

/** Kinds recorded as k6 Counters (summed over the run); the rest are Trends. */
export const COUNTER_KINDS: readonly Kind[] = ['num', 'hits', 'misses', 'count'];

/** String fields whose value is a state worth counting (`readFrom: master|slave|none|down`). */
const STATE_FIELDS: readonly string[] = ['readFrom', 'status', 'state', 'source'];

/** Arrays listing commands or queries: covered by `num`, never counted on their own. */
const LIST_FIELDS: readonly string[] = ['keys', 'queries'];

/** Metadata, not measurements: the build stamp (`build.timestamp`) would otherwise become a "time". */
const IGNORED_FIELDS: readonly string[] = ['build', 'timestamp', 'version', 'requestID', 'requestId'];

const MAX_STATE_VALUE = 32;

export interface Sample {
  readonly path: string;
  readonly kind: Kind;
  readonly value: number;
}

export interface SchemaEntry {
  readonly path: string;
  readonly kind: Kind;
  /** k6 metric name, e.g. `dbg_clickhouse_time`. */
  readonly metric: string;
}

export interface DebugSchema {
  readonly field: string;
  readonly entries: readonly SchemaEntry[];
  /** Average request duration (ms) measured by discover probes; used to size VUs. */
  readonly probeAvgMs?: number;
}

const MAX_METRIC_NAME = 128;
const MAX_DEPTH = 8;

type Dict = Record<string, unknown>;

function isDict(value: unknown): value is Dict {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function join(prefix: string, field: string): string {
  return prefix === '' ? field : `${prefix}.${field}`;
}

/** k6 metric name for a path/kind: `dbg_` + sanitized path + `_` + kind. */
export function metricName(path: string, kind: Kind): string {
  const sanitized = path.replace(/[^a-zA-Z0-9_]/g, '_').replace(/_+/g, '_').replace(/^_|_$/g, '');
  const name = `dbg_${sanitized}_${kind}`;
  return name.length > MAX_METRIC_NAME ? name.slice(0, MAX_METRIC_NAME) : name;
}

export function schemaKey(path: string, kind: Kind): string {
  return `${path}#${kind}`;
}

const MAX_SHAPE = 48;

/**
 * Short label for a profiled SQL query so that queries of the same shape share
 * a metric: `connect`, `count:<table>`, `from:<table>` or `other`.
 */
export function queryShape(query: string): string {
  const q = query.trim();
  if (q === 'connect') return 'connect';
  const from = /\bFROM\s+([A-Za-z0-9_.]+)/i.exec(q);
  const table = from?.[1]?.split('.').pop() ?? '';
  const count = /^\s*SELECT\s+count\s*\(/i.test(q) || /^\s*SELECT\s+uniq/i.test(q);
  const shape = table ? `${count ? 'count' : 'from'}:${table}` : 'other';
  return shape.length > MAX_SHAPE ? shape.slice(0, MAX_SHAPE) : shape;
}

/**
 * `queries` as a map (`{getTxs: 50}`) gives one time per name. The raw
 * Ethplorer profile is a list (`[{query: 'SELECT …', time: 0.05}]`): its
 * entries are grouped by shape, and the first real query of the request is
 * also reported as `<path>.first` (it carries the connection setup).
 */
function walkQueries(queries: unknown, prefix: string, out: Sample[]): void {
  if (isDict(queries)) {
    for (const [name, value] of Object.entries(queries)) {
      if (isNumber(value)) out.push({ path: join(prefix, name), kind: 'time', value });
    }
    return;
  }
  if (!Array.isArray(queries)) return;
  let first = true;
  for (const entry of queries) {
    if (!isDict(entry) || !isNumber(entry.time)) continue;
    const shape = typeof entry.query === 'string' ? queryShape(entry.query) : 'other';
    out.push({ path: join(prefix, shape), kind: 'time', value: entry.time });
    if (first && shape !== 'connect') {
      out.push({ path: join(prefix, 'first'), kind: 'time', value: entry.time });
      first = false;
    }
  }
}

/** `num`, or the raw-profile equivalents: `totalQueries` or a `queries` array. */
function queryCount(value: Dict): number | undefined {
  if (isNumber(value.num)) return value.num;
  if (isNumber(value.totalQueries)) return value.totalQueries;
  if (Array.isArray(value.queries)) return value.queries.length;
  return undefined;
}

function isStateValue(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_STATE_VALUE && /^[a-zA-Z0-9_.:-]+$/.test(value);
}

/** Arrays of entries (strings or objects) are counted; numeric arrays are data, not a profile. */
function isEntryList(value: unknown): value is readonly unknown[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string' || isDict(item));
}

/** `local: [...]` -> count of entries; `mongoFallback: [{requested: [...]}]` -> also count per inner array field. */
function walkEntryList(list: readonly unknown[], path: string, out: Sample[]): void {
  out.push({ path, kind: 'count', value: list.length });
  const inner = new Map<string, number>();
  for (const item of list) {
    if (!isDict(item)) continue;
    for (const [field, value] of Object.entries(item)) {
      if (Array.isArray(value)) inner.set(field, (inner.get(field) ?? 0) + value.length);
    }
  }
  for (const [field, total] of inner) out.push({ path: join(path, field), kind: 'count', value: total });
}

function walkInto(obj: Dict, prefix: string, out: Sample[], depth: number): void {
  if (depth > MAX_DEPTH) return;
  for (const [field, value] of Object.entries(obj)) {
    if (IGNORED_FIELDS.includes(field)) continue;
    const path = join(prefix, field);
    if (isNumber(value)) {
      out.push({ path, kind: 'time', value });
      continue;
    }
    if (typeof value === 'boolean') {
      out.push({ path, kind: 'count', value: value ? 1 : 0 });
      continue;
    }
    if (STATE_FIELDS.includes(field) && isStateValue(value)) {
      out.push({ path: join(path, value), kind: 'count', value: 1 });
      continue;
    }
    if (isEntryList(value) && !LIST_FIELDS.includes(field)) {
      walkEntryList(value, path, out);
      continue;
    }
    if (!isDict(value)) continue;
    const hasTiming = 'time' in value || 'num' in value || 'totalQueries' in value || 'queries' in value;
    if (hasTiming) {
      if (isNumber(value.time)) out.push({ path, kind: 'time', value: value.time });
      const num = queryCount(value);
      if (num !== undefined) out.push({ path, kind: 'num', value: num });
      if (isNumber(value.hits)) out.push({ path, kind: 'hits', value: value.hits });
      if (isNumber(value.misses)) out.push({ path, kind: 'misses', value: value.misses });
      walkQueries(value.queries, path, out);
      continue;
    }
    if ('usage' in value) {
      if (isNumber(value.usage)) out.push({ path, kind: 'usage', value: value.usage });
      if (isNumber(value.peak)) out.push({ path, kind: 'peak', value: value.peak });
      continue;
    }
    walkInto(value, path, out, depth + 1);
  }
}

/** Flattens a debug object into samples. Non-objects yield nothing. */
export function walkDebug(debug: unknown): Sample[] {
  const out: Sample[] = [];
  if (isDict(debug)) walkInto(debug, '', out, 0);
  return out;
}

/** Converts `time` samples to milliseconds; other kinds pass through. */
export function scaleTimeSamples(samples: readonly Sample[], factor: number): Sample[] {
  if (factor === 1) return [...samples];
  return samples.map((sample) => (sample.kind === 'time' ? { ...sample, value: sample.value * factor } : sample));
}

/** Reads a dotted path (`data.debug`) from a parsed JSON value. */
export function getByPath(value: unknown, dotted: string): unknown {
  return dotted.split('.').reduce<unknown>((acc, key) => (isDict(acc) ? acc[key] : undefined), value);
}

/** Union of sample paths across probes, as a sorted schema. */
export function discoverSchema(field: string, probes: readonly (readonly Sample[])[]): DebugSchema {
  const seen = new Map<string, SchemaEntry>();
  for (const samples of probes) {
    for (const sample of samples) {
      const key = schemaKey(sample.path, sample.kind);
      if (!seen.has(key)) {
        seen.set(key, { path: sample.path, kind: sample.kind, metric: metricName(sample.path, sample.kind) });
      }
    }
  }
  const entries = [...seen.values()].sort((a, b) => a.path.localeCompare(b.path) || a.kind.localeCompare(b.kind));
  return { field, entries };
}

/** Validates a parsed schema file; returns null when the shape is wrong. */
export function parseSchema(value: unknown): DebugSchema | null {
  if (!isDict(value) || typeof value.field !== 'string' || !Array.isArray(value.entries)) return null;
  const entries: SchemaEntry[] = [];
  for (const raw of value.entries) {
    if (!isDict(raw) || typeof raw.path !== 'string' || typeof raw.kind !== 'string') return null;
    if (!(KINDS as readonly string[]).includes(raw.kind)) return null;
    const kind = raw.kind as Kind;
    entries.push({ path: raw.path, kind, metric: metricName(raw.path, kind) });
  }
  const probe = isDict(value.probe) && isNumber(value.probe.avgDurationMs) ? value.probe.avgDurationMs : undefined;
  return probe === undefined ? { field: value.field, entries } : { field: value.field, entries, probeAvgMs: probe };
}

/** Metric names that collide after sanitizing (e.g. `a.b` vs `a_b`). */
export function metricCollisions(schema: DebugSchema): string[] {
  const byMetric = new Map<string, string[]>();
  for (const entry of schema.entries) {
    byMetric.set(entry.metric, [...(byMetric.get(entry.metric) ?? []), `${entry.path}#${entry.kind}`]);
  }
  return [...byMetric.entries()]
    .filter(([, paths]) => paths.length > 1)
    .map(([metric, paths]) => `${metric} <- ${paths.join(', ')}`);
}
