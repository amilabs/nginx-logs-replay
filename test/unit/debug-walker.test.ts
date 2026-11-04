import { describe, expect, it } from 'vitest';
import {
  discoverSchema,
  getByPath,
  metricCollisions,
  metricName,
  parseSchema,
  queryShape,
  scaleTimeSamples,
  walkDebug,
} from '../../src/lib/debug-walker.ts';

const DEBUG = {
  totalTime: 123.4,
  requestID: 'abc',
  mongo: {
    read: { time: 10, num: 3 },
    write: { time: 0, num: 0 },
  },
  clickhouse: { time: 80, num: 2, queries: { getTxs: 50, getOps: 30 } },
  redis: { read: { time: 1.5, num: 7 } },
  memory: { usage: 1024, peak: 2048 },
  search: { search: 'foo', nested: { deep: { time: 4 } } },
  list: [1, 2, 3],
  nothing: null,
};

describe('walkDebug', () => {
  it('applies the v1 rules', () => {
    const samples = walkDebug(DEBUG);
    expect(samples).toEqual([
      { path: 'totalTime', kind: 'time', value: 123.4 },
      { path: 'mongo.read', kind: 'time', value: 10 },
      { path: 'mongo.read', kind: 'num', value: 3 },
      { path: 'mongo.write', kind: 'time', value: 0 },
      { path: 'mongo.write', kind: 'num', value: 0 },
      { path: 'clickhouse', kind: 'time', value: 80 },
      { path: 'clickhouse', kind: 'num', value: 2 },
      { path: 'clickhouse.getTxs', kind: 'time', value: 50 },
      { path: 'clickhouse.getOps', kind: 'time', value: 30 },
      { path: 'redis.read', kind: 'time', value: 1.5 },
      { path: 'redis.read', kind: 'num', value: 7 },
      { path: 'memory', kind: 'usage', value: 1024 },
      { path: 'memory', kind: 'peak', value: 2048 },
      { path: 'search.nested.deep', kind: 'time', value: 4 },
    ]);
  });

  it('accepts the raw Ethplorer profile (totalQueries + queries array) and the flat service.php form', () => {
    const raw = walkDebug({
      totalTime: 0.2,
      memUsage: { usage: 12.5, 'usage real': 14, peak: 20, 'peak real': 22 },
      clickhouse: {
        dbConnected: true,
        totalQueries: 3,
        time: 0.1,
        queries: [
          { query: 'connect', time: 0 },
          { query: 'SELECT count() FROM bsc.addressOperations WHERE address = 1', time: 0.05 },
          { query: 'SELECT * FROM bsc.addressOperations WHERE address = 1 ORDER BY ts LIMIT 10', time: 0.03 },
          { query: 'SELECT uniqExact(address) FROM bsc.blockTxs', time: 0.02 },
        ],
      },
      mongo: { dbConnected: true, time: 0.01, queries: [{ time: 0.01 }] },
      redis: { read: { num: 2, time: 0.001, keys: ['a', 'b'] } },
    });
    expect(raw).toEqual([
      { path: 'totalTime', kind: 'time', value: 0.2 },
      { path: 'memUsage', kind: 'usage', value: 12.5 },
      { path: 'memUsage', kind: 'peak', value: 20 },
      { path: 'clickhouse', kind: 'time', value: 0.1 },
      { path: 'clickhouse', kind: 'num', value: 3 },
      { path: 'clickhouse.connect', kind: 'time', value: 0 },
      { path: 'clickhouse.count:addressOperations', kind: 'time', value: 0.05 },
      { path: 'clickhouse.first', kind: 'time', value: 0.05 },
      { path: 'clickhouse.from:addressOperations', kind: 'time', value: 0.03 },
      { path: 'clickhouse.count:blockTxs', kind: 'time', value: 0.02 },
      { path: 'mongo', kind: 'time', value: 0.01 },
      { path: 'mongo', kind: 'num', value: 1 },
      { path: 'mongo.other', kind: 'time', value: 0.01 },
      { path: 'mongo.first', kind: 'time', value: 0.01 },
      { path: 'redis.read', kind: 'time', value: 0.001 },
      { path: 'redis.read', kind: 'num', value: 2 },
    ]);
    expect(queryShape('  select COUNT(*) from ops')).toBe('count:ops');
    expect(queryShape('SELECT 1')).toBe('other');
    expect(metricName('clickhouse.count:addressOperations', 'time')).toBe('dbg_clickhouse_count_addressOperations_time');
    expect(walkDebug({ php: 0.2, clickhouse: 0.1 })).toEqual([
      { path: 'php', kind: 'time', value: 0.2 },
      { path: 'clickhouse', kind: 'time', value: 0.1 },
    ]);
  });

  it('ignores non-objects', () => {
    expect(walkDebug(null)).toEqual([]);
    expect(walkDebug('x')).toEqual([]);
    expect(walkDebug([1])).toEqual([]);
  });

  it('understands the dragonfly cache profile: hits/misses, states, entry lists', () => {
    const samples = walkDebug({
      redis: { read: { num: 7, time: 0.001, keys: ['get a => hit'] }, write: { num: 1, time: 0.0004, keys: ['set b'] } },
      dragonflyTokeni: {
        configured: true,
        down: false,
        readFrom: 'master',
        read: { num: 2, time: 0.003, hits: 3, misses: 1, keys: ['mget 4 keys => 3 hits, 1 miss'] },
        local: ['tokeni-0xa', 'tokeni-0xb'],
        mongoFallback: [{ requested: ['0xc', '0xd'], foundInMongo: ['0xc'], missingInMongo: ['0xd'] }],
      },
    });
    expect(samples).toEqual([
      { path: 'redis.read', kind: 'time', value: 0.001 },
      { path: 'redis.read', kind: 'num', value: 7 },
      { path: 'redis.write', kind: 'time', value: 0.0004 },
      { path: 'redis.write', kind: 'num', value: 1 },
      { path: 'dragonflyTokeni.configured', kind: 'count', value: 1 },
      { path: 'dragonflyTokeni.down', kind: 'count', value: 0 },
      { path: 'dragonflyTokeni.readFrom.master', kind: 'count', value: 1 },
      { path: 'dragonflyTokeni.read', kind: 'time', value: 0.003 },
      { path: 'dragonflyTokeni.read', kind: 'num', value: 2 },
      { path: 'dragonflyTokeni.read', kind: 'hits', value: 3 },
      { path: 'dragonflyTokeni.read', kind: 'misses', value: 1 },
      { path: 'dragonflyTokeni.local', kind: 'count', value: 2 },
      { path: 'dragonflyTokeni.mongoFallback', kind: 'count', value: 1 },
      { path: 'dragonflyTokeni.mongoFallback.requested', kind: 'count', value: 2 },
      { path: 'dragonflyTokeni.mongoFallback.foundInMongo', kind: 'count', value: 1 },
      { path: 'dragonflyTokeni.mongoFallback.missingInMongo', kind: 'count', value: 1 },
    ]);
    // Empty lists still count (0), a dragonfly that is not configured reports its state as `none`.
    expect(walkDebug({ dragonflyTokeni: { configured: false, down: false, readFrom: 'none', read: { num: 0, time: 0, hits: 0, misses: 0, keys: [] }, local: [], mongoFallback: [] } })).toEqual([
      { path: 'dragonflyTokeni.configured', kind: 'count', value: 0 },
      { path: 'dragonflyTokeni.down', kind: 'count', value: 0 },
      { path: 'dragonflyTokeni.readFrom.none', kind: 'count', value: 1 },
      { path: 'dragonflyTokeni.read', kind: 'time', value: 0 },
      { path: 'dragonflyTokeni.read', kind: 'num', value: 0 },
      { path: 'dragonflyTokeni.read', kind: 'hits', value: 0 },
      { path: 'dragonflyTokeni.read', kind: 'misses', value: 0 },
      { path: 'dragonflyTokeni.local', kind: 'count', value: 0 },
      { path: 'dragonflyTokeni.mongoFallback', kind: 'count', value: 0 },
    ]);
    // Only the known state fields become counters: ids and free text never do.
    expect(walkDebug({ requestID: 'abc', status: 'ok', readFrom: 'a value with spaces', keys: ['x'] })).toEqual([{ path: 'status.ok', kind: 'count', value: 1 }]);
    // Build metadata is not a measurement.
    expect(walkDebug({ build: { timestamp: 1793713551360, version: '11837' }, php: 0.2 })).toEqual([{ path: 'php', kind: 'time', value: 0.2 }]);
  });

  it('names and declares the new kinds', () => {
    expect(metricName('dragonflyTokeni.read', 'hits')).toBe('dbg_dragonflyTokeni_read_hits');
    expect(metricName('dragonflyTokeni.readFrom.master', 'count')).toBe('dbg_dragonflyTokeni_readFrom_master_count');
    const schema = discoverSchema('debug', [walkDebug({ dragonflyTokeni: { read: { num: 1, time: 0, hits: 1, misses: 0 }, local: [] } })]);
    expect(schema.entries.map((e) => `${e.path}#${e.kind}`)).toEqual([
      'dragonflyTokeni.local#count',
      'dragonflyTokeni.read#hits',
      'dragonflyTokeni.read#misses',
      'dragonflyTokeni.read#num',
      'dragonflyTokeni.read#time',
    ]);
    expect(parseSchema(JSON.parse(JSON.stringify(schema)))).toEqual(schema);
  });
});

describe('scaleTimeSamples', () => {
  it('scales only time samples', () => {
    const samples = walkDebug({ clickhouse: { time: 0.05, num: 2 }, memory: { usage: 10, peak: 20 } });
    expect(scaleTimeSamples(samples, 1000)).toEqual([
      { path: 'clickhouse', kind: 'time', value: 50 },
      { path: 'clickhouse', kind: 'num', value: 2 },
      { path: 'memory', kind: 'usage', value: 10 },
      { path: 'memory', kind: 'peak', value: 20 },
    ]);
    expect(scaleTimeSamples(samples, 1)).toEqual(samples);
  });
});

describe('metricName', () => {
  it('sanitizes to a valid k6 metric name', () => {
    expect(metricName('mongo.read', 'time')).toBe('dbg_mongo_read_time');
    expect(metricName('clickhouse.get-txs v2', 'num')).toBe('dbg_clickhouse_get_txs_v2_num');
    expect(metricName('x'.repeat(200), 'time')).toHaveLength(128);
  });
});

describe('getByPath', () => {
  it('reads dotted paths', () => {
    expect(getByPath({ data: { debug: { a: 1 } } }, 'data.debug')).toEqual({ a: 1 });
    expect(getByPath({ debug: 1 }, 'debug')).toBe(1);
    expect(getByPath({ debug: 1 }, 'debug.a')).toBeUndefined();
    expect(getByPath(null, 'debug')).toBeUndefined();
  });
});

describe('discoverSchema / parseSchema', () => {
  it('unions probes into a sorted schema', () => {
    const schema = discoverSchema('debug', [walkDebug({ b: { time: 1 } }), walkDebug({ a: 2, b: { time: 3, num: 1 } })]);
    expect(schema).toEqual({
      field: 'debug',
      entries: [
        { path: 'a', kind: 'time', metric: 'dbg_a_time' },
        { path: 'b', kind: 'num', metric: 'dbg_b_num' },
        { path: 'b', kind: 'time', metric: 'dbg_b_time' },
      ],
    });
  });

  it('round-trips through JSON and rejects bad shapes', () => {
    const schema = discoverSchema('debug', [walkDebug(DEBUG)]);
    expect(parseSchema(JSON.parse(JSON.stringify(schema)))).toEqual(schema);
    expect(parseSchema({ ...JSON.parse(JSON.stringify(schema)), probe: { avgDurationMs: 65.5 } })).toEqual({ ...schema, probeAvgMs: 65.5 });
    expect(parseSchema({ field: 'debug' })).toBeNull();
    expect(parseSchema({ field: 'debug', entries: [{ path: 'a', kind: 'weird' }] })).toBeNull();
    expect(parseSchema('nope')).toBeNull();
  });

  it('reports metric name collisions', () => {
    const schema = discoverSchema('debug', [walkDebug({ 'a-b': 1, a_b: 2 })]);
    const collisions = metricCollisions(schema);
    expect(collisions).toHaveLength(1);
    expect(collisions[0]).toMatch(/^dbg_a_b_time <- a[-_]b#time, a[-_]b#time$/);
    expect(metricCollisions(discoverSchema('debug', [walkDebug({ a: 1 })]))).toEqual([]);
  });
});
