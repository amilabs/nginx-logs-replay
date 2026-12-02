/**
 * Aggregates the raw per-request records of one run into the result model
 * (`result.json`). One run, one stand: nothing here compares runs. Anomalies
 * come only from invariants that must hold inside a single run.
 * Pure: no k6 or Node imports.
 */

import type { CaseDef, Plan, ServiceName } from './types.ts';

export const RESULT_SCHEMA = 'stand-bench/1';

/** One `bench_ms` point. */
export interface RequestRecord {
  readonly case: string;
  readonly stratum: string;
  readonly pass: 'cold' | 'repeat' | 'calibration';
  readonly i?: number;
  readonly ms: number;
  readonly status: number;
  readonly ok: boolean;
  readonly why?: string;
  readonly bytes?: number;
}

/** One `bench_dbg` point: a value from the response's debug block. */
export interface DebugRecord {
  readonly i: number;
  readonly pass: 'cold' | 'repeat';
  readonly path: string;
  readonly kind: string;
  readonly value: number;
}

export interface Latency {
  readonly p50_ms: number;
  readonly p90_ms: number;
  readonly max_ms: number;
}

export interface ComponentStats {
  /** Median time spent in the component per request, milliseconds. */
  readonly time_p50_ms: number | null;
  /** Average number of calls per request. */
  readonly calls_per_req: number | null;
}

export interface Failure {
  readonly key: string;
  readonly pass: string;
  readonly status: number;
  readonly why: string;
}

export interface StratumResult {
  readonly stratum: string;
  readonly keys: number;
  readonly cold: Latency | null;
  readonly repeat: Latency | null;
  readonly failed: number;
  readonly statuses: Readonly<Record<string, number>>;
  readonly bytes_p50: number | null;
  /** `components[path].cold|repeat`; present only when the stand returns a debug block. */
  readonly components: Readonly<Record<string, { readonly cold: ComponentStats; readonly repeat: ComponentStats }>>;
  readonly slowest: { readonly key: string; readonly ms: number } | null;
  readonly failures: readonly Failure[];
}

export interface CaseResult {
  readonly id: string;
  readonly service: ServiceName;
  readonly pool: string | null;
  readonly cached: boolean;
  readonly strata: readonly StratumResult[];
}

export interface Anomaly {
  readonly severity: 'error' | 'warning';
  readonly kind: 'failed' | 'cache_not_working' | 'outlier_key' | 'no_debug' | 'calibration' | 'skipped' | 'generator_busy';
  readonly case: string;
  readonly stratum: string;
  readonly text: string;
}

export interface CalibrationResult {
  readonly service: ServiceName;
  readonly url: string;
  readonly requests: number;
  readonly failed: number;
  readonly latency: Latency | null;
}

export interface Result {
  readonly schema: typeof RESULT_SCHEMA;
  readonly verdict: 'ok' | 'anomalies' | 'failed';
  readonly run: {
    readonly id: string;
    readonly stand: string;
    readonly chain: string;
    readonly started_at: string;
    readonly duration_s: number;
    readonly pool_hash: string;
    readonly pool_built_at: string;
    readonly pool_slice: number;
    readonly keys_per_stratum: number;
    readonly request_pairs: number;
    readonly requests_failed: number;
    readonly tool: Readonly<Record<string, string>>;
    readonly generator: GeneratorInfo | null;
  };
  readonly services: Readonly<Record<string, { readonly debug_block: boolean; readonly requests: number; readonly failed: number }>>;
  readonly calibration: readonly CalibrationResult[];
  readonly anomalies: readonly Anomaly[];
  readonly cases: readonly CaseResult[];
  readonly skipped: readonly { readonly case: string; readonly reason: string }[];
}

/** State of the machine the load came from; a busy generator makes the latencies its own. */
export interface GeneratorInfo {
  readonly host: string;
  readonly cpus: number;
  /** 1-minute load average divided by the number of CPUs, before and after the run. */
  readonly load_per_cpu_start: number;
  readonly load_per_cpu_end: number;
  readonly mem_free_mb: number;
}

export interface RunMeta {
  readonly startedAt: string;
  readonly durationS: number;
  readonly tool: Readonly<Record<string, string>>;
  readonly generator?: GeneratorInfo;
}

/** Load per CPU above which the generator is called busy. */
export const GENERATOR_BUSY_LOAD = 0.7;

/** Nearest-rank quantile of an unsorted list; null when it is empty. */
export function quantile(values: readonly number[], q: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1));
  return sorted[rank] ?? null;
}

function round(value: number, digits = 1): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function latency(values: readonly number[]): Latency | null {
  const p50 = quantile(values, 0.5);
  const p90 = quantile(values, 0.9);
  if (p50 === null || p90 === null) return null;
  return { p50_ms: round(p50), p90_ms: round(p90), max_ms: round(Math.max(...values)) };
}

/** Debug paths kept as components: top-level blocks and their read/write halves, not per-query shapes. */
function isComponentPath(path: string): boolean {
  const parts = path.split('.');
  // `memory` is the per-request in-process map of the Node API, not a backend.
  if (parts[0] === 'memory' || parts[0] === 'totalTime') return false;
  if (parts.length === 1) return true;
  return parts.length === 2 && (parts[1] === 'read' || parts[1] === 'write');
}

const DEBUG_TIME_FACTOR = 1000; // the Ethplorer debug block reports seconds

function componentStats(records: readonly DebugRecord[], requests: number): ComponentStats {
  const times = records.filter((r) => r.kind === 'time').map((r) => r.value * DEBUG_TIME_FACTOR);
  const calls = records.filter((r) => r.kind === 'num').reduce((sum, r) => sum + r.value, 0);
  const hasCalls = records.some((r) => r.kind === 'num');
  const p50 = quantile(times, 0.5);
  return {
    time_p50_ms: p50 === null ? null : round(p50, 2),
    calls_per_req: hasCalls && requests > 0 ? round(calls / requests, 2) : null,
  };
}

/** A cached case is "not working" when the repeat is not clearly faster than the cold request. */
const CACHE_MIN_COLD_MS = 30;
const CACHE_MAX_RATIO = 0.8;
const OUTLIER_FACTOR = 10;
const OUTLIER_MIN_MS = 2000;
const MAX_FAILURES_LISTED = 3;

export function buildResult(
  plan: Plan,
  cases: readonly CaseDef[],
  requests: readonly RequestRecord[],
  debug: readonly DebugRecord[],
  meta: RunMeta,
): Result {
  const defs = new Map(cases.map((def) => [def.id, def]));
  const itemByIndex = new Map(plan.items.map((item) => [item.i, item]));
  const debugByItem = new Map<number, DebugRecord[]>();
  for (const record of debug) {
    const list = debugByItem.get(record.i);
    if (list) list.push(record);
    else debugByItem.set(record.i, [record]);
  }

  const anomalies: Anomaly[] = [];
  const services: Record<string, { debug_block: boolean; requests: number; failed: number }> = {};
  const serviceOf = (name: string): { debug_block: boolean; requests: number; failed: number } => {
    services[name] ??= { debug_block: false, requests: 0, failed: 0 };
    return services[name];
  };

  // Group measured records: case -> stratum -> records.
  const grouped = new Map<string, Map<string, RequestRecord[]>>();
  for (const record of requests) {
    if (record.pass === 'calibration') continue;
    const strata = grouped.get(record.case) ?? new Map<string, RequestRecord[]>();
    grouped.set(record.case, strata);
    const list = strata.get(record.stratum) ?? [];
    strata.set(record.stratum, list);
    list.push(record);
  }

  const caseResults: CaseResult[] = [];
  let requestsFailed = 0;
  // What the path from the generator to a service costs with no work behind it.
  const floorOf = (service: string): number =>
    quantile(requests.filter((r) => r.pass === 'calibration' && r.ok && r.case === `calibration.${service}`).map((r) => r.ms), 0.5) ?? 0;

  for (const [caseId, strata] of grouped) {
    const def = defs.get(caseId);
    const service = def?.service ?? plan.items.find((item) => item.case === caseId)?.service ?? 'api';
    const stratumResults: StratumResult[] = [];
    for (const [stratum, records] of strata) {
      const cold = records.filter((r) => r.pass === 'cold');
      const repeat = records.filter((r) => r.pass === 'repeat');
      const okCold = cold.filter((r) => r.ok).map((r) => r.ms);
      const okRepeat = repeat.filter((r) => r.ok).map((r) => r.ms);
      const failedRecords = records.filter((r) => !r.ok);
      const statuses: Record<string, number> = {};
      for (const record of records) statuses[String(record.status)] = (statuses[String(record.status)] ?? 0) + 1;

      const indexes = [...new Set(records.map((r) => r.i).filter((i): i is number => i !== undefined))];
      const dbg = indexes.flatMap((i) => debugByItem.get(i) ?? []).filter((r) => isComponentPath(r.path));
      const components: Record<string, { cold: ComponentStats; repeat: ComponentStats }> = {};
      for (const path of [...new Set(dbg.map((r) => r.path))].sort()) {
        const ofPath = dbg.filter((r) => r.path === path);
        components[path] = {
          cold: componentStats(ofPath.filter((r) => r.pass === 'cold'), cold.length),
          repeat: componentStats(ofPath.filter((r) => r.pass === 'repeat'), repeat.length),
        };
      }

      const svc = serviceOf(service);
      svc.requests += records.length;
      svc.failed += failedRecords.length;
      if (dbg.length > 0) svc.debug_block = true;
      requestsFailed += failedRecords.length;

      const slowestRecord = cold.filter((r) => r.ok).sort((a, b) => b.ms - a.ms)[0];
      const keyOf = (record: RequestRecord): string => (record.i === undefined ? '' : (itemByIndex.get(record.i)?.key ?? ''));
      const coldLatency = latency(okCold);
      const repeatLatency = latency(okRepeat);
      const result: StratumResult = {
        stratum,
        keys: cold.length,
        cold: coldLatency,
        repeat: repeatLatency,
        failed: failedRecords.length,
        statuses,
        bytes_p50: quantile(records.map((r) => r.bytes ?? 0), 0.5),
        components,
        slowest: slowestRecord ? { key: keyOf(slowestRecord), ms: round(slowestRecord.ms) } : null,
        failures: failedRecords.slice(0, MAX_FAILURES_LISTED).map((r) => ({ key: keyOf(r), pass: r.pass, status: r.status, why: r.why ?? '' })),
      };
      stratumResults.push(result);

      if (failedRecords.length > 0) {
        const first = failedRecords[0];
        anomalies.push({
          severity: 'error',
          kind: 'failed',
          case: caseId,
          stratum,
          text: `${failedRecords.length} of ${records.length} requests failed: ${first?.why ?? ''}`,
        });
      }
      // Judged on the time above the network floor: a repeat can never be faster than the path itself.
      const floor = floorOf(service);
      const coldWork = coldLatency ? coldLatency.p50_ms - floor : 0;
      const repeatWork = repeatLatency ? repeatLatency.p50_ms - floor : 0;
      if (def?.cached && coldLatency && repeatLatency && coldWork >= CACHE_MIN_COLD_MS && repeatWork > coldWork * CACHE_MAX_RATIO) {
        anomalies.push({
          severity: 'warning',
          kind: 'cache_not_working',
          case: caseId,
          stratum,
          text: `repeat p50 ${repeatLatency.p50_ms} ms is not faster than cold p50 ${coldLatency.p50_ms} ms: the cache does not serve the repeat`,
        });
      }
      if (coldLatency && result.slowest && result.slowest.ms >= OUTLIER_MIN_MS && result.slowest.ms > coldLatency.p50_ms * OUTLIER_FACTOR) {
        anomalies.push({
          severity: 'warning',
          kind: 'outlier_key',
          case: caseId,
          stratum,
          text: `key ${result.slowest.key} took ${result.slowest.ms} ms against p50 ${coldLatency.p50_ms} ms`,
        });
      }
    }
    caseResults.push({ id: caseId, service, pool: def?.pool ?? null, cached: def?.cached === true, strata: stratumResults });
  }

  const calibration: CalibrationResult[] = plan.calibration.map((probe) => {
    const records = requests.filter((r) => r.pass === 'calibration' && r.case === `calibration.${probe.service}`);
    const failed = records.filter((r) => !r.ok).length;
    if (failed > 0 || records.length === 0) {
      anomalies.push({
        severity: 'error',
        kind: 'calibration',
        case: `calibration.${probe.service}`,
        stratum: '-',
        text: records.length === 0 ? 'no calibration requests were made' : `${failed} of ${records.length} calibration requests failed`,
      });
    }
    return { service: probe.service, url: probe.url, requests: records.length, failed, latency: latency(records.filter((r) => r.ok).map((r) => r.ms)) };
  });

  for (const [name, svc] of Object.entries(services)) {
    if (!svc.debug_block) {
      anomalies.push({
        severity: 'warning',
        kind: 'no_debug',
        case: name,
        stratum: '-',
        text: `${name} returns no debug block: no per-component breakdown (needs debugEnabled, and testIPs for the PHP front)`,
      });
    }
  }
  if (meta.generator && Math.max(meta.generator.load_per_cpu_start, meta.generator.load_per_cpu_end) > GENERATOR_BUSY_LOAD) {
    anomalies.push({
      severity: 'warning',
      kind: 'generator_busy',
      case: meta.generator.host,
      stratum: '-',
      text: `load per CPU ${meta.generator.load_per_cpu_start} at start, ${meta.generator.load_per_cpu_end} at end (limit ${GENERATOR_BUSY_LOAD}): latencies include generator noise`,
    });
  }
  for (const skip of plan.skipped) anomalies.push({ severity: 'warning', kind: 'skipped', case: skip.case, stratum: '-', text: skip.reason });

  const hasErrors = anomalies.some((a) => a.severity === 'error');
  return {
    schema: RESULT_SCHEMA,
    verdict: hasErrors ? 'failed' : anomalies.length > 0 ? 'anomalies' : 'ok',
    run: {
      id: plan.runId,
      stand: plan.stand,
      chain: plan.chain,
      started_at: meta.startedAt,
      duration_s: Math.round(meta.durationS),
      pool_hash: plan.pool.hash,
      pool_built_at: plan.pool.builtAt,
      pool_slice: plan.pool.slice,
      keys_per_stratum: plan.keysPerStratum,
      request_pairs: plan.items.length,
      requests_failed: requestsFailed,
      tool: meta.tool,
      generator: meta.generator ?? null,
    },
    services,
    calibration,
    anomalies,
    cases: caseResults,
    skipped: plan.skipped,
  };
}
