/**
 * Turns catalog + pool + stand into the run plan: a flat, fully resolved
 * list of request pairs. Deterministic for a given (pool, slice, runId), so
 * k6 only executes it. Pure: runs in Node and in k6.
 */

import type { CaseDef, Expect, Plan, PlanCalibration, PlanItem, PoolEntry, PoolFile, ServiceName, Stand, StandService } from './types.ts';

export interface PlanOptions {
  readonly runId: string;
  /** Which slice of every stratum to use; a new slice means never-requested keys. */
  readonly slice: number;
  readonly keysPerStratum: number;
  /** Regular expression source; only matching case ids are planned. */
  readonly only?: string;
  readonly timeoutMs?: number;
  readonly calibrationRequests?: number;
}

const SERVICES: readonly ServiceName[] = ['api', 'api2', 'front'];

/**
 * `count` entries starting at window number `slice`, wrapping around; the whole
 * stratum when it is smaller. Windows do not overlap until the stratum is used up.
 */
export function sliceEntries(entries: readonly PoolEntry[], slice: number, count: number): PoolEntry[] {
  if (entries.length <= count) return [...entries];
  const start = (slice * count) % entries.length;
  const out: PoolEntry[] = [];
  for (let offset = 0; offset < count; offset += 1) {
    const entry = entries[(start + offset) % entries.length];
    if (entry) out.push(entry);
  }
  return out;
}

/** Deterministic 64-hex string that never exists on chain (xorshift over a string seed). */
export function fakeHash(seed: string): string {
  let state = 2166136261;
  for (let i = 0; i < seed.length; i += 1) {
    state ^= seed.charCodeAt(i);
    state = Math.imul(state, 16777619) >>> 0;
  }
  let out = '';
  while (out.length < 64) {
    state ^= state << 13;
    state >>>= 0;
    state ^= state >>> 17;
    state ^= state << 5;
    state >>>= 0;
    out += `00000000${state.toString(16)}`.slice(-8);
  }
  return `0x${out.slice(0, 64)}`;
}

/** Middle page for pageSize 100; page 1 when the size is unknown. */
export function middlePage(n: number | undefined): number {
  if (!n || n < 200) return 1;
  return Math.max(1, Math.floor(n / 200));
}

function appendQuery(path: string, query: string | undefined): string {
  if (!query) return path;
  return `${path}${path.indexOf('?') === -1 ? '?' : '&'}${query}`;
}

function resolveUrl(def: CaseDef, service: StandService, key: string, n: number | undefined, nonce: string): string {
  const path = def.path
    .replace(/\{k\}/g, key)
    .replace(/\{nonce\}/g, nonce)
    .replace(/\{mid100\}/g, String(middlePage(n)));
  const withKey = def.noKey || !service.apiKey ? path : appendQuery(path, `apiKey=${service.apiKey}`);
  return `${service.url}${appendQuery(withKey, service.query)}`;
}

function expectFor(def: CaseDef): Expect {
  const base: Expect = def.expect ?? {};
  const json = base.json ?? ((base.status ?? 200) === 200);
  return { ...base, json };
}

/** Numeric nonce unique per run and item; `ts` must look like an integer for the API. */
function nonceFor(runSeed: number, index: number): string {
  return String(runSeed * 100000 + index);
}

function runSeedOf(runId: string): number {
  let state = 7;
  for (let i = 0; i < runId.length; i += 1) state = (Math.imul(state, 31) + runId.charCodeAt(i)) >>> 0;
  return 1000 + (state % 9000);
}

export function buildPlan(cases: readonly CaseDef[], pool: PoolFile, stand: Stand, options: PlanOptions): Plan {
  const only = options.only ? new RegExp(options.only) : null;
  const runSeed = runSeedOf(options.runId);
  const items: PlanItem[] = [];
  const skipped: { case: string; reason: string }[] = [];

  const push = (def: CaseDef, service: StandService, stratum: string, key: string, n: number | undefined): void => {
    const i = items.length;
    const item: PlanItem = {
      i,
      case: def.id,
      service: def.service,
      stratum,
      key,
      url: resolveUrl(def, service, key, n, nonceFor(runSeed, i)),
      expect: expectFor(def),
      ...(n === undefined ? {} : { n }),
    };
    items.push(item);
  };

  // Cases share backend caches (the API and the PHP front both use `gztx-<hash>`,
  // balances and counters are keyed by address), so every case gets its own
  // window of keys: case number `ordinal` of a pool, in run slice `slice`.
  const ordinals = new Map<string, number>();
  const casesPerPool = new Map<string, number>();
  for (const def of cases) {
    if (def.pool) casesPerPool.set(def.pool, (casesPerPool.get(def.pool) ?? 0) + 1);
  }

  for (const def of cases) {
    const ordinal = def.pool ? (ordinals.get(def.pool) ?? 0) : 0;
    if (def.pool) ordinals.set(def.pool, ordinal + 1);
    if (only && !only.test(def.id)) continue;
    const service = stand.services[def.service];
    if (!service) {
      skipped.push({ case: def.id, reason: `stand has no "${def.service}" service` });
      continue;
    }
    if (def.gen === 'hash') {
      for (let j = 0; j < options.keysPerStratum; j += 1) push(def, service, '-', fakeHash(`${options.runId}:${def.id}:${j}`), undefined);
      continue;
    }
    if (!def.pool) {
      push(def, service, '-', '', undefined);
      continue;
    }
    const strata = pool.pools[def.pool];
    if (!strata) {
      skipped.push({ case: def.id, reason: `pool has no "${def.pool}" keys` });
      continue;
    }
    const wanted = def.strata ?? Object.keys(strata);
    let planned = 0;
    for (const stratum of wanted) {
      const entries = strata[stratum];
      if (!entries || entries.length === 0) continue;
      const window = options.slice * (casesPerPool.get(def.pool) ?? 1) + ordinal;
      for (const entry of sliceEntries(entries, window, options.keysPerStratum)) {
        push(def, service, stratum, entry.k, entry.n);
        planned += 1;
      }
    }
    if (planned === 0) skipped.push({ case: def.id, reason: `no keys in strata ${wanted.join(',')} of pool "${def.pool}"` });
  }

  const calibration: PlanCalibration[] = [];
  for (const name of SERVICES) {
    const service = stand.services[name];
    if (!service) continue;
    const path = service.apiKey ? appendQuery(service.calibration, `apiKey=${service.apiKey}`) : service.calibration;
    calibration.push({ service: name, url: `${service.url}${path}`, requests: options.calibrationRequests ?? 40 });
  }

  return {
    runId: options.runId,
    stand: stand.name,
    chain: stand.chain,
    pool: { hash: pool.hash, builtAt: pool.builtAt, slice: options.slice },
    keysPerStratum: options.keysPerStratum,
    timeoutMs: options.timeoutMs ?? 60000,
    ...(stand.hosts ? { hosts: stand.hosts } : {}),
    ...(stand.insecureSkipTLSVerify ? { insecureSkipTLSVerify: true } : {}),
    calibration,
    items,
    skipped,
  };
}

type Dict = Record<string, unknown>;

function byPath(value: unknown, dotted: string): unknown {
  if (dotted === '') return value;
  let current: unknown = value;
  for (const part of dotted.split('.')) {
    if (typeof current !== 'object' || current === null) return undefined;
    current = (current as Dict)[part];
  }
  return current;
}

function isEmpty(value: unknown): boolean {
  if (value === undefined || value === null || value === false || value === '') return true;
  if (Array.isArray(value)) return value.length === 0;
  if (typeof value === 'object') return Object.keys(value as Dict).length === 0;
  return false;
}

/**
 * Checks one response against the expectation. Returns '' when it is correct,
 * otherwise a short reason. `json` is the parsed body (undefined when it did not parse).
 */
export function evaluate(expect: Expect, status: number, json: unknown, n: number | undefined): string {
  const wanted = expect.status ?? 200;
  if (status === 0) return 'timeout or connection error';
  if (status !== wanted) return `status ${status}, expected ${wanted}`;
  if (!expect.json) return '';
  if (json === undefined) return 'body is not JSON';
  if (wanted === 200 && typeof json === 'object' && json !== null && 'error' in (json as Dict)) return 'error field in a 200 answer';
  if (expect.nonEmpty !== undefined && isEmpty(byPath(json, expect.nonEmpty))) return `empty "${expect.nonEmpty || 'body'}"`;
  if (expect.present !== undefined && byPath(json, expect.present) === undefined) return `no "${expect.present}" in the answer`;
  const exempt = expect.unlessPresent !== undefined && !isEmpty(byPath(json, expect.unlessPresent));
  if (expect.nonEmptyIfData !== undefined && !exempt && (n ?? 0) > 0 && isEmpty(byPath(json, expect.nonEmptyIfData))) {
    return `empty "${expect.nonEmptyIfData}" for a key with ${n} records`;
  }
  return '';
}
