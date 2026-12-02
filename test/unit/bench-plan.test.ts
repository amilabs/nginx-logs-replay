import { describe, expect, it } from 'vitest';
import { CASES } from '../../src/lib/bench/cases.ts';
import { buildPlan, evaluate, fakeHash, middlePage, sliceEntries } from '../../src/lib/bench/plan.ts';
import type { CaseDef, PoolFile, Stand } from '../../src/lib/bench/types.ts';

const pool: PoolFile = {
  version: 1,
  chain: 'bsc',
  source: 'test',
  builtAt: '2026-12-02T00:00:00Z',
  seed: 's1',
  hash: 'abcd1234',
  pools: {
    address: {
      '1e1': [{ k: '0xa1', n: 20 }, { k: '0xa2', n: 30 }, { k: '0xa3', n: 40 }],
      '1e5': [{ k: '0xb1', n: 400000 }],
    },
    tx: { native: [{ k: '0xt1' }] },
  },
};

const stand: Stand = {
  name: 'test',
  chain: 'bsc',
  services: {
    api: { url: 'http://api', apiKey: 'freekey', query: 'debugId=bench', calibration: '/getLastBlock' },
    front: { url: 'http://front', query: 'debugId=bench&noJokes=please', calibration: '/service/service.php?notes=1' },
  },
};

const options = { runId: 'run-1', slice: 0, keysPerStratum: 2 };

describe('sliceEntries', () => {
  const entries = [{ k: 'a' }, { k: 'b' }, { k: 'c' }, { k: 'd' }, { k: 'e' }];
  it('takes consecutive slices so a new slice means new keys', () => {
    expect(sliceEntries(entries, 0, 2).map((e) => e.k)).toEqual(['a', 'b']);
    expect(sliceEntries(entries, 1, 2).map((e) => e.k)).toEqual(['c', 'd']);
  });
  it('wraps around the end of the stratum', () => {
    expect(sliceEntries(entries, 2, 2).map((e) => e.k)).toEqual(['e', 'a']);
  });
  it('returns the whole stratum when it is smaller than the slice', () => {
    expect(sliceEntries(entries, 7, 9).map((e) => e.k)).toEqual(['a', 'b', 'c', 'd', 'e']);
  });
});

describe('fakeHash', () => {
  it('is a deterministic 64-hex hash', () => {
    expect(fakeHash('x')).toMatch(/^0x[0-9a-f]{64}$/);
    expect(fakeHash('x')).toBe(fakeHash('x'));
    expect(fakeHash('x')).not.toBe(fakeHash('y'));
  });
});

describe('middlePage', () => {
  it('points at the middle of the listing for pageSize 100', () => {
    expect(middlePage(100000)).toBe(500);
    expect(middlePage(150)).toBe(1);
    expect(middlePage(undefined)).toBe(1);
  });
});

describe('buildPlan', () => {
  const cases: CaseDef[] = [
    { id: 'api.info', service: 'api', path: '/getAddressInfo/{k}?ts={nonce}', pool: 'address', cached: true },
    { id: 'svc.mid', service: 'front', path: '/service/service.php?data={k}&p={mid100}', pool: 'address', strata: ['1e5'] },
    { id: 'api2.stats', service: 'api2', path: '/getStatsData' },
    { id: 'api.neg', service: 'api', path: '/getLastBlock', noKey: true, expect: { status: 401 } },
    { id: 'svc.unknown', service: 'front', path: '/service/service.php?data={k}', gen: 'hash' },
    { id: 'api.nft', service: 'api', path: '/x/{k}', pool: 'nft' },
  ];
  const plan = buildPlan(cases, pool, stand, options);

  it('resolves key, nonce, apiKey and the stand query into the URL', () => {
    const first = plan.items[0];
    expect(first?.url).toMatch(/^http:\/\/api\/getAddressInfo\/0xa1\?ts=\d+&apiKey=freekey&debugId=bench$/);
    expect(first?.stratum).toBe('1e1');
    expect(first?.n).toBe(20);
  });

  it('gives cases of the same pool different keys, because they share backend caches', () => {
    const shared: CaseDef[] = [
      { id: 'a', service: 'api', path: '/a/{k}', pool: 'address', strata: ['1e1'] },
      { id: 'b', service: 'api', path: '/b/{k}', pool: 'address', strata: ['1e1'] },
    ];
    const one = buildPlan(shared, pool, stand, { ...options, keysPerStratum: 1 });
    expect(one.items.map((item) => item.key)).toEqual(['0xa1', '0xa2']);
    const next = buildPlan(shared, pool, stand, { ...options, keysPerStratum: 1, slice: 1 });
    expect(next.items.map((item) => item.key)).toEqual(['0xa3', '0xa1']);
  });

  it('keeps the keys of a case when other cases are filtered out', () => {
    const shared: CaseDef[] = [
      { id: 'a', service: 'api', path: '/a/{k}', pool: 'address', strata: ['1e1'] },
      { id: 'b', service: 'api', path: '/b/{k}', pool: 'address', strata: ['1e1'] },
    ];
    const onlyB = buildPlan(shared, pool, stand, { ...options, keysPerStratum: 1, only: '^b$' });
    expect(onlyB.items.map((item) => item.key)).toEqual(['0xa2']);
  });

  it('gives every item its own nonce', () => {
    const nonces = plan.items.filter((item) => item.case === 'api.info').map((item) => /ts=(\d+)/.exec(item.url)?.[1]);
    expect(new Set(nonces).size).toBe(nonces.length);
  });

  it('takes keysPerStratum keys from every stratum of the pool', () => {
    expect(plan.items.filter((item) => item.case === 'api.info').map((item) => item.key)).toEqual(['0xa1', '0xa2', '0xb1']);
  });

  it('computes the middle page from the key size', () => {
    expect(plan.items.find((item) => item.case === 'svc.mid')?.url).toContain('&p=2000&');
  });

  it('skips cases whose service or pool is missing and says why', () => {
    expect(plan.skipped).toEqual([
      { case: 'api2.stats', reason: 'stand has no "api2" service' },
      { case: 'api.nft', reason: 'pool has no "nft" keys' },
    ]);
  });

  it('omits the apiKey for noKey cases and does not expect JSON for non-200 answers', () => {
    const neg = plan.items.find((item) => item.case === 'api.neg');
    expect(neg?.url).toBe('http://api/getLastBlock?debugId=bench');
    expect(neg?.expect).toEqual({ status: 401, json: false });
  });

  it('generates never-seen hashes for gen cases', () => {
    const unknown = plan.items.filter((item) => item.case === 'svc.unknown');
    expect(unknown).toHaveLength(2);
    expect(unknown[0]?.key).toMatch(/^0x[0-9a-f]{64}$/);
    expect(unknown[0]?.key).not.toBe(unknown[1]?.key);
  });

  it('uses different keys for a different slice', () => {
    const next = buildPlan(cases, pool, stand, { ...options, slice: 1, keysPerStratum: 1 });
    const zero = buildPlan(cases, pool, stand, { ...options, slice: 0, keysPerStratum: 1 });
    expect(zero.items[0]?.key).toBe('0xa1');
    expect(next.items[0]?.key).not.toBe('0xa1');
  });

  it('filters cases by the only expression', () => {
    const filtered = buildPlan(cases, pool, stand, { ...options, only: '^svc\\.' });
    expect(new Set(filtered.items.map((item) => item.case))).toEqual(new Set(['svc.mid', 'svc.unknown']));
  });

  it('plans one calibration probe per service of the stand', () => {
    expect(plan.calibration.map((c) => c.url)).toEqual(['http://api/getLastBlock?apiKey=freekey', 'http://front/service/service.php?notes=1']);
  });
});

describe('catalog', () => {
  it('has unique case ids', () => {
    const ids = CASES.map((def) => def.id);
    expect(new Set(ids).size).toBe(ids.length);
  });
  it('uses a key placeholder exactly when the case draws keys', () => {
    for (const def of CASES) {
      expect(def.path.includes('{k}'), def.id).toBe(Boolean(def.pool) || def.gen === 'hash');
    }
  });
});

describe('evaluate', () => {
  it('accepts a correct answer', () => {
    expect(evaluate({ json: true, nonEmptyIfData: 'operations' }, 200, { operations: [1] }, 5)).toBe('');
  });
  it('reports a timeout', () => {
    expect(evaluate({ json: true }, 0, undefined, 5)).toBe('timeout or connection error');
  });
  it('reports a wrong status', () => {
    expect(evaluate({ json: true }, 503, { error: {} }, 5)).toBe('status 503, expected 200');
  });
  it('accepts the expected error status without looking at the body', () => {
    expect(evaluate({ status: 406, json: false }, 406, undefined, undefined)).toBe('');
  });
  it('reports a body that is not JSON', () => {
    expect(evaluate({ json: true }, 200, undefined, 5)).toBe('body is not JSON');
  });
  it('reports an error field inside a 200 answer', () => {
    expect(evaluate({ json: true }, 200, { error: { code: 999 } }, 5)).toBe('error field in a 200 answer');
  });
  it('reports an empty listing for a key that has data: a silent backend timeout', () => {
    expect(evaluate({ json: true, nonEmptyIfData: 'transfers' }, 200, { transfers: [] }, 1000)).toBe('empty "transfers" for a key with 1000 records');
  });
  it('accepts an empty listing when the key size is unknown', () => {
    expect(evaluate({ json: true, nonEmptyIfData: 'transfers' }, 200, { transfers: [] }, undefined)).toBe('');
  });
  it('requires a path to exist but lets it be empty', () => {
    expect(evaluate({ json: true, present: 'holders' }, 200, { holders: [] }, 5)).toBe('');
    expect(evaluate({ json: true, present: 'holders' }, 200, {}, 5)).toBe('no "holders" in the answer');
  });
  it('does not demand a listing when the exempting path is present', () => {
    const expectation = { json: true, nonEmptyIfData: 'transfers', unlessPresent: 'token' };
    expect(evaluate(expectation, 200, { transfers: [], token: { symbol: 'LP' } }, 1000)).toBe('');
    expect(evaluate(expectation, 200, { transfers: [] }, 1000)).toBe('empty "transfers" for a key with 1000 records');
  });
  it('reads nested paths and treats a missing one as empty', () => {
    expect(evaluate({ json: true, nonEmpty: 'pager.transfers' }, 200, { pager: { transfers: { total: 1 } } }, 1)).toBe('');
    expect(evaluate({ json: true, nonEmpty: 'pager.holders' }, 200, { pager: {} }, 1)).toBe('empty "pager.holders"');
  });
});
