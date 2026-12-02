import { describe, expect, it } from 'vitest';
import { heat, renderHtml } from '../../src/lib/bench/html.ts';
import { renderMarkdown } from '../../src/lib/bench/markdown.ts';
import { buildResult, type RequestRecord } from '../../src/lib/bench/report.ts';
import type { CaseDef, Plan } from '../../src/lib/bench/types.ts';

const cases: CaseDef[] = [{ id: 'api.info', service: 'api', path: '/getAddressInfo/{k}', pool: 'address', cached: true }];

const plan: Plan = {
  runId: 'run-1',
  stand: 'te<st',
  chain: 'bsc',
  pool: { hash: 'abcd1234', builtAt: '2026-12-02T00:00:00Z', slice: 0 },
  keysPerStratum: 1,
  timeoutMs: 60000,
  calibration: [{ service: 'api', url: 'http://api/getLastBlock', requests: 1 }],
  items: [{ i: 0, case: 'api.info', service: 'api', stratum: '1e1', key: '0xa1', n: 20, url: 'u0', expect: {} }],
  skipped: [],
};

const records: RequestRecord[] = [
  { case: 'calibration.api', stratum: '-', pass: 'calibration', ms: 5, status: 200, ok: true },
  { case: 'api.info', stratum: '1e1', pass: 'cold', i: 0, ms: 100, status: 200, ok: true },
  { case: 'api.info', stratum: '1e1', pass: 'repeat', i: 0, ms: 5, status: 200, ok: true },
];

const meta = { startedAt: '2026-12-02T10:00:00Z', durationS: 3, tool: { k6: 'k6 v2.2.0', commit: 'abc1234' } };

describe('heat', () => {
  it('is 0 up to 10 ms, 1 from 10 s, logarithmic between', () => {
    expect(heat(1)).toBe(0);
    expect(heat(10)).toBe(0);
    expect(heat(100)).toBeCloseTo(1 / 3);
    expect(heat(10000)).toBe(1);
    expect(heat(60000)).toBe(1);
  });
});

describe('renderHtml', () => {
  const debug = [{ i: 0, pass: 'cold' as const, path: 'clickhouse', kind: 'num', value: 2 }];
  const html = renderHtml(buildResult(plan, cases, records, debug, meta));

  it('is a self-contained page without scripts or external resources', () => {
    expect(html.startsWith('<!DOCTYPE html>')).toBe(true);
    expect(html).not.toMatch(/<script|<link|src=|url\(/);
  });

  it('escapes values coming from the stand file', () => {
    expect(html).toContain('stand-bench te&lt;st');
    expect(html).not.toContain('te<st');
  });

  it('shows the verdict, the latency cell and the backend calls', () => {
    expect(html).toContain('class="verdict v-ok">OK<');
    expect(html).toContain('<b>100</b><span class="p90">/100</span><span class="rep">→ 5</span>');
    expect(html).toContain('<td class="num">2 → 0</td>');
  });

  it('marks failed cells and lists the anomaly', () => {
    const failed: RequestRecord[] = [records[0] as RequestRecord, { case: 'api.info', stratum: '1e1', pass: 'cold', i: 0, ms: 30, status: 503, ok: false, why: 'status 503, expected 200' }];
    const out = renderHtml(buildResult(plan, cases, failed, [], meta));
    expect(out).toContain('v-failed');
    expect(out).toContain('<td class="bad"><span class="fail">✗1</span></td>');
    expect(out).toContain('status 503, expected 200');
  });
});

describe('generator state', () => {
  const generator = { host: 'jen01', cpus: 4, load_per_cpu_start: 0.1, load_per_cpu_end: 0.2, mem_free_mb: 900 };

  it('is carried into the result and both reports', () => {
    const result = buildResult(plan, cases, records, [{ i: 0, pass: 'cold', path: 'clickhouse', kind: 'num', value: 1 }], { ...meta, generator });
    expect(result.run.generator).toEqual(generator);
    expect(result.verdict).toBe('ok');
    expect(renderMarkdown(result)).toContain('generator jen01: 4 CPUs, load per CPU 0.1 → 0.2, 900 MB free');
    expect(renderHtml(result)).toContain('generator jen01');
  });

  it('warns when the generator was busy during the run', () => {
    const result = buildResult(plan, cases, records, [{ i: 0, pass: 'cold', path: 'clickhouse', kind: 'num', value: 1 }], {
      ...meta,
      generator: { ...generator, load_per_cpu_end: 1.4 },
    });
    expect(result.anomalies).toEqual([expect.objectContaining({ kind: 'generator_busy', severity: 'warning', case: 'jen01' })]);
  });
});
