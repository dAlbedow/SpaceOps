/** Seeded RNG (sfc32): integer-only, so identical on every engine. State is serialisable. */
export class Rng {
  s: [number, number, number, number];
  constructor(seed: number | [number, number, number, number]) {
    if (Array.isArray(seed)) { this.s = [seed[0], seed[1], seed[2], seed[3]]; return; }
    let h = seed >>> 0;
    const sm = () => { // splitmix32
      h = (h + 0x9e3779b9) | 0;
      let z = h;
      z = Math.imul(z ^ (z >>> 16), 0x85ebca6b);
      z = Math.imul(z ^ (z >>> 13), 0xc2b2ae35);
      return (z ^ (z >>> 16)) >>> 0;
    };
    this.s = [sm(), sm(), sm(), sm()];
    for (let i = 0; i < 12; i++) this.u32();
  }
  u32(): number {
    let [a, b, c, d] = this.s;
    const t = (((a + b) | 0) + d) | 0;
    d = (d + 1) | 0;
    a = b ^ (b >>> 9);
    b = (c + (c << 3)) | 0;
    c = (c << 21) | (c >>> 11);
    c = (c + t) | 0;
    this.s = [a, b, c, d];
    return t >>> 0;
  }
  /** Uniform in [0, 1) with 53 bits. */
  next(): number {
    const hi = this.u32() >>> 5, lo = this.u32() >>> 6;
    return (hi * 67108864 + lo) / 9007199254740992;
  }
  range(a: number, b: number): number { return a + (b - a) * this.next(); }
  int(n: number): number { return Math.floor(this.next() * n); }
  chance(p: number): boolean { return this.next() < p; }
  pick<T>(xs: readonly T[]): T { return xs[this.int(xs.length)]; }
  /** Standard normal by Marsaglia polar method (only sqrt and log). */
  normal(): number {
    for (;;) {
      const u = 2 * this.next() - 1, v = 2 * this.next() - 1;
      const s = u * u + v * v;
      if (s > 0 && s < 1) return u * Math.sqrt((-2 * logD(s)) / s);
    }
  }
  state(): [number, number, number, number] { return [this.s[0], this.s[1], this.s[2], this.s[3]]; }
}
import { log as logD } from './dmath';
