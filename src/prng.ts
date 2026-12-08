import crypto from 'node:crypto';

export interface Prng {
  readonly seed: number;
  /** Returns deterministic float in [0, 1). */
  next(): number;
  /** Returns deterministic integer in [min, max] inclusive. */
  int(min: number, max: number): number;
  /** Picks one deterministic element from a non-empty array. */
  pick<T>(items: readonly T[]): T;
  /** Returns a deterministically shuffled shallow copy of the array. */
  shuffle<T>(items: readonly T[]): T[];
}

/**
 * Deterministic mulberry32 PRNG for reproducible chaos sequences.
 */
export function createPrng(seed: number): Prng {
  const normalizedSeed = (seed >>> 0) || 1;
  let state = normalizedSeed;

  const next = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };

  const int = (min: number, max: number): number => {
    const lo = Math.ceil(Math.min(min, max));
    const hi = Math.floor(Math.max(min, max));
    return lo + Math.floor(next() * (hi - lo + 1));
  };

  const pick = <T>(items: readonly T[]): T => {
    if (items.length === 0) {
      throw new Error('Cannot pick from an empty array');
    }
    return items[Math.floor(next() * items.length)] as T;
  };

  const shuffle = <T>(items: readonly T[]): T[] => {
    const copy = [...items];
    for (let i = copy.length - 1; i > 0; i -= 1) {
      const j = Math.floor(next() * (i + 1));
      const tmp = copy[i]!;
      copy[i] = copy[j]!;
      copy[j] = tmp;
    }
    return copy;
  };

  return {
    seed: normalizedSeed,
    next,
    int,
    pick,
    shuffle,
  };
}

/** Generates a compact human-friendly positive 32-bit integer seed. */
export function generateSeed(): number {
  return crypto.randomInt(100000, 999999999);
}
