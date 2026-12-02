import { describe, expect, it } from 'vitest';
import { renderMarkdown } from '../../src/lib/bench/markdown.ts';
import { buildResult, quantile, type DebugRecord, type RequestRecord } from '../../src/lib/bench/report.ts';
import type { CaseDef, Plan } from '../../src/lib/bench/types.ts';

const cases: CaseDef[] = [
  { id: 'api.info', service: 'api', path: '/getAddressInfo/{k}', pool: 'address', cached: true },
  { id: 'svc.notes', service: 'front', path: '/service/service.php?notes=1' },
];

function plan(overrides: Partial<Plan> = {}): Plan {
  return {
    runId: 'run-1',
    stand: 'test',
    chain: 'bsc',
    pool: { hash: 'abcd1234', builtAt: '2026-12-02T00:00:00Z', slice: 3 },
    keysPerStratum: 2,
    timeoutMs: 60000,
    calibration: [{ service: 'api', url: 'http://api/getLastBlock', requests: 2 }],
    items: [
      { i: 0, case: 'api.info', service: 'api', stratum: '1e1', key: '0xa1', n: 20, url: 'u0', expect: {} },
      { i: 1, case: 'api.info', service: 'api', stratum: '1e1', key: '0xa2', n: 30, url: 'u1', expect: {} },
      { i: 2, case: 'svc.notes', service: 'front', stratum: '-', key: '', url: 'u2', expect: {} },
    ],
    skipped: [],
    ...overrides,
  };
}

const meta = { startedAt: '2026-12-02T10:00:00Z', durationS: 12.4, tool: { k6: 'k6 v2.2.0' } };

function req(caseId: string, stratum: string, pass: RequestRecord['pass'], i: number | undefined, ms: number, ok = true, status = 200): RequestRecord {
  return { case: caseId, stratum, pass, ms, status, ok, ...(i === undefined ? {} : { i }), ...(ok ? {} : { why: `status ${status}, expected 200` }) };
}

const calibration = [req('calibration.api', '-', 'calibration', undefined, 5), req('calibration.api', '-', 'calibration', undefined, 7)];

const healthy: RequestRecord[] = [
  ...calibration,
  req('api.info', '1e1', 'cold', 0, 100),
  req('api.info', '1e1', 'repeat', 0, 5),
  req('api.info', '1e1', 'cold', 1, 200),
  req('api.info', '1e1', 'repeat', 1, 7),
  req('svc.notes', '-', 'cold', 2, 10),
  req('svc.notes', '-', 'repeat', 2, 9),
];

const debug: DebugRecord[] = [
  { i: 0, pass: 'cold', path: 'clickhouse', kind: 'num', value: 3 },
  { i: 0, pass: 'cold', path: 'clickhouse', kind: 'time', value: 0.04 },
  { i: 1, pass: 'cold', path: 'clickhouse', kind: 'num', value: 1 },
  { i: 1, pass: 'cold', path: 'clickhouse', kind: 'time', value: 0.02 },
  { i: 0, pass: 'cold', path: 'clickhouse.count:addressOperationsERC20', kind: 'time', value: 0.01 },
  { i: 2, pass: 'cold', path: 'redis.read', kind: 'num', value: 1 },
];

describe('quantile', () => {
  it('uses the nearest rank', () => {
    expect(quantile([5, 1, 3], 0.5)).toBe(3);
    expect(quantile([1, 2, 3, 4], 0.9)).toBe(4);
    expect(quantile([], 0.5)).toBeNull();
  });
});

describe('buildResult', () => {
  const result = buildResult(plan(), cases, healthy, debug, meta);
  const info = result.cases.find((c) => c.id === 'api.info')?.strata[0];

  it('is ok when every invariant holds', () => {
    expect(result.verdict).toBe('ok');
    expect(result.anomalies).toEqual([]);
  });

  it('reports cold and repeat latency separately', () => {
    expect(info?.cold).toEqual({ p50_ms: 100, p90_ms: 200, max_ms: 200 });
    expect(info?.repeat).toEqual({ p50_ms: 5, p90_ms: 7, max_ms: 7 });
    expect(info?.keys).toBe(2);
  });

  it('turns the debug block into calls per request and milliseconds, without per-query shapes', () => {
    expect(info?.components).toEqual({
      clickhouse: { cold: { time_p50_ms: 20, calls_per_req: 2 }, repeat: { time_p50_ms: null, calls_per_req: null } },
    });
  });

  it('names the slowest key', () => {
    expect(info?.slowest).toEqual({ key: '0xa2', ms: 200 });
  });

  it('carries what is needed to place two reports side by side', () => {
    expect(result.schema).toBe('stand-bench/1');
    expect(result.run).toMatchObject({ id: 'run-1', stand: 'test', pool_hash: 'abcd1234', pool_slice: 3, keys_per_stratum: 2, request_pairs: 3 });
  });

  it('summarises calibration per service', () => {
    expect(result.calibration[0]).toMatchObject({ service: 'api', requests: 2, failed: 0, latency: { p50_ms: 5, p90_ms: 7, max_ms: 7 } });
  });

  it('fails the run on a failed request and keeps the example', () => {
    const records = [...healthy.slice(0, 2), req('api.info', '1e1', 'cold', 0, 30, false, 503), ...healthy.slice(3)];
    const failed = buildResult(plan(), cases, records, debug, meta);
    expect(failed.verdict).toBe('failed');
    expect(failed.run.requests_failed).toBe(1);
    expect(failed.anomalies[0]).toMatchObject({ severity: 'error', kind: 'failed', case: 'api.info', stratum: '1e1' });
    expect(failed.cases[0]?.strata[0]?.failures[0]).toEqual({ key: '0xa1', pass: 'cold', status: 503, why: 'status 503, expected 200' });
  });

  it('flags a cached case whose repeat is not faster than the cold request', () => {
    const records = [...calibration, req('api.info', '1e1', 'cold', 0, 100), req('api.info', '1e1', 'repeat', 0, 95)];
    const out = buildResult(plan(), cases, records, debug, meta);
    expect(out.anomalies.map((a) => a.kind)).toContain('cache_not_working');
    expect(out.verdict).toBe('anomalies');
  });

  it('does not flag an uncached case or a fast cold request', () => {
    const records = [...calibration, req('svc.notes', '-', 'cold', 2, 100), req('svc.notes', '-', 'repeat', 2, 100), req('api.info', '1e1', 'cold', 0, 10), req('api.info', '1e1', 'repeat', 0, 10)];
    expect(buildResult(plan(), cases, records, debug, meta).anomalies.map((a) => a.kind)).not.toContain('cache_not_working');
  });

  it('judges the cache on the time above the calibration floor', () => {
    const far = [req('calibration.api', '-', 'calibration', undefined, 36), req('calibration.api', '-', 'calibration', undefined, 36)];
    const nearFloor = [...far, req('api.info', '1e1', 'cold', 0, 40), req('api.info', '1e1', 'repeat', 0, 37)];
    expect(buildResult(plan(), cases, nearFloor, debug, meta).anomalies.map((a) => a.kind)).not.toContain('cache_not_working');
    const served = [...far, req('api.info', '1e1', 'cold', 0, 90), req('api.info', '1e1', 'repeat', 0, 46)];
    expect(buildResult(plan(), cases, served, debug, meta).anomalies.map((a) => a.kind)).not.toContain('cache_not_working');
    const notServed = [...far, req('api.info', '1e1', 'cold', 0, 90), req('api.info', '1e1', 'repeat', 0, 85)];
    expect(buildResult(plan(), cases, notServed, debug, meta).anomalies.map((a) => a.kind)).toContain('cache_not_working');
  });

  it('flags a key that is far slower than its stratum', () => {
    const records = [...calibration, req('api.info', '1e1', 'cold', 0, 100), req('api.info', '1e1', 'cold', 1, 100), req('api.info', '1e1', 'cold', 1, 5000)];
    const out = buildResult(plan(), cases, records, [], meta);
    expect(out.anomalies.find((a) => a.kind === 'outlier_key')?.text).toContain('0xa2');
  });

  it('warns when a service returns no debug block', () => {
    const out = buildResult(plan(), cases, healthy, debug.filter((d) => d.i !== 2), meta);
    expect(out.anomalies).toEqual([expect.objectContaining({ kind: 'no_debug', case: 'front', severity: 'warning' })]);
  });

  it('fails when calibration requests failed or are missing', () => {
    const out = buildResult(plan(), cases, healthy.slice(2), debug, meta);
    expect(out.anomalies[0]).toMatchObject({ kind: 'calibration', severity: 'error' });
  });

  it('reports skipped cases', () => {
    const out = buildResult(plan({ skipped: [{ case: 'api2.x', reason: 'stand has no "api2" service' }] }), cases, healthy, debug, meta);
    expect(out.anomalies).toEqual([expect.objectContaining({ kind: 'skipped', case: 'api2.x' })]);
  });
});

describe('renderMarkdown', () => {
  it('leads with the verdict and prints cold/repeat cells and backend calls', () => {
    const text = renderMarkdown(buildResult(plan(), cases, healthy, debug, meta));
    expect(text.split('\n')[0]).toBe('# stand-bench test @ 2026-12-02T10:00:00Z — OK');
    expect(text).toContain('pool abcd1234 (built 2026-12-02T00:00:00Z), slice 3, 2 keys per stratum');
    expect(text).toContain('| api.info | 100/200→5 |');
    expect(text).toContain('### api, backend calls per request (cold→repeat)');
    expect(text).toContain('| api.info | 2→0 |');
    expect(text).toContain('| svc.notes | 10 | 10 | 10 | 9 | 1 | 0 |');
    expect(text).toContain('## Anomalies\n\nnone');
  });

  it('collapses failures of one case into one line', () => {
    const records = [
      ...calibration,
      req('api.info', '1e1', 'cold', 0, 30, false, 503),
      req('api.info', '1e5', 'cold', 1, 30, false, 503),
    ];
    const text = renderMarkdown(buildResult(plan(), cases, records, [], meta));
    expect(text.split('\n')[0]).toContain('FAILED');
    expect(text).toContain('- ERROR failed api.info [1e1, 1e5]: 1 of 1 requests failed: status 503, expected 200 (first stratum shown)');
    expect(text).toContain('- api.info: 2 failed in 2 of 2 strata; e.g. [1e1] cold key=0xa1 status=503: status 503, expected 200');
    expect(text).toContain('| api.info | - ✗1 | - ✗1 |');
  });
});
