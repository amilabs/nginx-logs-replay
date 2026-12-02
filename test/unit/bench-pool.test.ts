import { describe, expect, it } from 'vitest';
import {
  addressCandidatesSql,
  censusSql,
  chunk,
  exactCountSql,
  seededOrder,
  stratify,
  stratumOf,
  txClassesSql,
} from '../../src/lib/bench/pool.ts';

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);

describe('stratumOf', () => {
  it('maps a count to its decade', () => {
    expect(stratumOf(1)).toBe('1e0');
    expect(stratumOf(9)).toBe('1e0');
    expect(stratumOf(10)).toBe('1e1');
    expect(stratumOf(4321)).toBe('1e3');
    expect(stratumOf(3_110_000_000)).toBe('1e9');
  });
});

describe('stratify', () => {
  it('groups by decade, caps each stratum and sorts strata by size', () => {
    const out = stratify(
      [
        { k: 'big', n: 2_000_000, est: true },
        { k: 's1', n: 5 },
        { k: 's2', n: 7 },
        { k: 's3', n: 9 },
        { k: 'none', n: 0 },
        { k: 'unknown' },
      ],
      2,
    );
    expect(Object.keys(out)).toEqual(['1e0', '1e6']);
    expect(out['1e0']?.map((e) => e.k)).toEqual(['s1', 's2']);
    expect(out['1e6']).toEqual([{ k: 'big', n: 2_000_000, est: true }]);
  });
});

describe('seededOrder', () => {
  const keys = ['k1', 'k2', 'k3', 'k4', 'k5', 'k6'];
  it('is deterministic and independent of the input order', () => {
    expect(seededOrder(keys, 's1')).toEqual(seededOrder([...keys].reverse(), 's1'));
  });
  it('changes with the seed', () => {
    expect(seededOrder(keys, 's1')).not.toEqual(seededOrder(keys, 's2'));
  });
});

describe('chunk', () => {
  it('splits into batches', () => {
    expect(chunk([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
  });
});

describe('SQL builders', () => {
  it('reads the census from the primary index only', () => {
    expect(censusSql('bsc', 'addressOperationsERC20', 'address')).toBe(
      "SELECT lower(hex(address)) AS k, count() * 8192 AS est FROM mergeTreeIndex('bsc', 'addressOperationsERC20') GROUP BY address HAVING count() >= 64 FORMAT JSONEachRow",
    );
  });

  it('counts exactly by primary key with unhex literals', () => {
    expect(exactCountSql('bsc', 'addressOperationsERC20', 'address', [A, B])).toContain(`WHERE address IN (unhex('${A}'),unhex('${B}')) GROUP BY address`);
  });

  it('bounds every sampling query by time or block range', () => {
    expect(addressCandidatesSql('bsc', 's1', 100)).toContain('timestamp >= now() - INTERVAL 1 HOUR');
    const tx = txClassesSql('bsc', 100, 300, 50);
    expect(tx).toContain('blockNumber BETWEEN 100 AND 300');
    expect(tx).toContain('timestamp >= now() - INTERVAL 3 HOUR');
  });

  it('rejects anything that is not a plain identifier or a 40-hex key', () => {
    expect(() => censusSql('bsc; DROP', 't', 'c')).toThrow('unsafe identifier');
    expect(() => exactCountSql('bsc', 't', 'c', ["') OR 1=1 --"])).toThrow('unsafe key');
    expect(() => addressCandidatesSql('bsc', "s'1", 10)).toThrow('unsafe seed');
  });
});
