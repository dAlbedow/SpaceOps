/**
 * Deterministic maths.
 *
 * JavaScript engines may implement Math.sin, Math.exp, Math.log, Math.atan2, Math.pow and
 * Math.hypot differently, so the same seed could give different battles in different
 * browsers. Everything here uses only +, -, *, / and Math.sqrt (which IEEE 754 requires to be
 * correctly rounded), so results are bit-identical on every engine.
 *
 * Accuracy is close to 1 ulp over the ranges the game uses; tests compare against Math.*.
 */

export const PI = 3.141592653589793;
export const TWO_PI = 6.283185307179586;
export const HALF_PI = 1.5707963267948966;
const PIO2_HI = 1.5707963267341256; // first 33 bits of pi/2
const PIO2_LO = 6.077100506506192e-11; // pi/2 - PIO2_HI
const PIO2_LO2 = 2.0222662487959506e-21;
const LN2_HI = 0.6931471803691238;
const LN2_LO = 1.9082149292705877e-10;
const INV_LN2 = 1.4426950408889634;
const SQRT3 = 1.7320508075688772;

export const sqrt = Math.sqrt; // IEEE-exact
export const abs = Math.abs;
export const floor = Math.floor;
export const min = Math.min;
export const max = Math.max;

export function clamp(x: number, lo: number, hi: number): number {
  return x < lo ? lo : x > hi ? hi : x;
}

/** sin on [-pi/4, pi/4] (Taylor to x^17). */
function sinK(x: number): number {
  const z = x * x;
  return x * (1 + z * (-1 / 6 + z * (1 / 120 + z * (-1 / 5040 + z * (1 / 362880 + z * (-1 / 39916800 +
    z * (1 / 6227020800 + z * (-1 / 1307674368000 + z * (1 / 355687428096000)))))))));
}

/** cos on [-pi/4, pi/4] (Taylor to x^18). */
function cosK(x: number): number {
  const z = x * x;
  return 1 + z * (-0.5 + z * (1 / 24 + z * (-1 / 720 + z * (1 / 40320 + z * (-1 / 3628800 +
    z * (1 / 479001600 + z * (-1 / 87178291200 + z * (1 / 20922789888000 + z * (-1 / 6402373705728000)))))))));
}

/** Reduce x to r in [-pi/4, pi/4] with x = r + q*pi/2. Returns [r, q mod 4]. */
function reduce(x: number): [number, number] {
  const q = floor(x / HALF_PI + 0.5);
  const r = ((x - q * PIO2_HI) - q * PIO2_LO) - q * PIO2_LO2;
  return [r, ((q % 4) + 4) % 4];
}

export function sin(x: number): number {
  if (!isFinite(x)) return NaN;
  const [r, q] = reduce(x);
  switch (q) {
    case 0: return sinK(r);
    case 1: return cosK(r);
    case 2: return -sinK(r);
    default: return -cosK(r);
  }
}

export function cos(x: number): number {
  if (!isFinite(x)) return NaN;
  const [r, q] = reduce(x);
  switch (q) {
    case 0: return cosK(r);
    case 1: return -sinK(r);
    case 2: return -cosK(r);
    default: return sinK(r);
  }
}

export function tan(x: number): number {
  return sin(x) / cos(x);
}

/** atan for |x| <= 2 - sqrt(3) (Taylor to x^27). */
function atanK(x: number): number {
  const z = x * x;
  let s = 0;
  for (let k = 13; k >= 1; k--) s = z * (((k & 1) ? -1 : 1) / (2 * k + 1) + s);
  return x * (1 + s);
}

export function atan(x: number): number {
  if (x !== x) return NaN;
  let sign = 1;
  if (x < 0) { sign = -1; x = -x; }
  let r: number;
  if (x > 1) {
    r = HALF_PI - atanR(1 / x);
  } else {
    r = atanR(x);
  }
  return sign * r;
}

/** atan on [0, 1] using atan(x) = pi/6 + atan((x*sqrt3 - 1)/(x + sqrt3)) for x > 2 - sqrt3. */
function atanR(x: number): number {
  if (x <= 0.2679491924311228) return atanK(x);
  return PI / 6 + atanK((x * SQRT3 - 1) / (x + SQRT3));
}

export function atan2(y: number, x: number): number {
  if (x === 0 && y === 0) return 0;
  if (abs(x) >= abs(y)) {
    const a = atan(y / x);
    if (x > 0) return a;
    return y >= 0 ? a + PI : a - PI;
  }
  const a = HALF_PI - atan(x / y);
  return y > 0 ? a : a - PI;
}

export function asin(x: number): number {
  return atan2(x, sqrt(max(0, 1 - x * x)));
}

export function acos(x: number): number {
  return atan2(sqrt(max(0, 1 - x * x)), x);
}

/** Exact 2^k for integer k in the normal range. */
function pow2i(k: number): number {
  let r = 1;
  let b = k >= 0 ? 2 : 0.5;
  let n = k >= 0 ? k : -k;
  while (n > 0) {
    if (n & 1) r *= b;
    b *= b;
    n >>= 1;
  }
  return r;
}

export function exp(x: number): number {
  if (x !== x) return NaN;
  if (x > 709.7) return Infinity;
  if (x < -745) return 0;
  const k = floor(x * INV_LN2 + 0.5);
  const r = (x - k * LN2_HI) - k * LN2_LO; // |r| <= ln2/2
  let s = 1;
  let t = 1;
  for (let i = 1; i <= 16; i++) {
    t *= r / i;
    s += t;
  }
  if (k < -1020) return s * pow2i(k + 60) * pow2i(-60);
  return s * pow2i(k);
}

const F64 = new Float64Array(1);
const U32 = new Uint32Array(F64.buffer);
const HI = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1 ? 1 : 0; // little-endian -> high word at index 1

/** Split x > 0 into m in [1, 2) and exponent e with x = m * 2^e (exact). */
function frexp(x: number): [number, number] {
  let adj = 0;
  if (x < 2.2250738585072014e-308) { x *= 18014398509481984; adj = -54; } // 2^54 for subnormals
  F64[0] = x;
  const hi = U32[HI];
  const e = ((hi >>> 20) & 0x7ff) - 1023;
  U32[HI] = (hi & 0x800fffff) | 0x3ff00000;
  return [F64[0], e + adj];
}

export function log(x: number): number {
  if (x !== x || x < 0) return NaN;
  if (x === 0) return -Infinity;
  if (x === Infinity) return Infinity;
  let [m, e] = frexp(x);
  if (m > 1.4142135623730951) { m *= 0.5; e += 1; }
  const s = (m - 1) / (m + 1); // |s| <= 0.1716
  const z = s * s;
  let p = 0;
  for (let k = 12; k >= 1; k--) p = z * (1 / (2 * k + 1) + p);
  const lm = 2 * s * (1 + p);
  return e * LN2_HI + (lm + e * LN2_LO);
}

export function log10(x: number): number {
  return log(x) * 0.4342944819032518;
}

export function pow(x: number, y: number): number {
  if (y === 0) return 1;
  if (Number.isInteger(y) && abs(y) <= 64) {
    let r = 1;
    let b = y > 0 ? x : 1 / x;
    let n = abs(y);
    while (n > 0) {
      if (n & 1) r *= b;
      b *= b;
      n >>= 1;
    }
    return r;
  }
  if (y === 0.5) return sqrt(x);
  if (y === 0.25) return sqrt(sqrt(x));
  if (x < 0) return NaN;
  if (x === 0) return y > 0 ? 0 : Infinity;
  return exp(y * log(x));
}

export function hypot(x: number, y: number, z = 0): number {
  const m = max(abs(x), abs(y), abs(z));
  if (m === 0 || m === Infinity) return m;
  const a = x / m, b = y / m, c = z / m;
  return m * sqrt(a * a + b * b + c * c);
}

/** Error function (series for |x| < 2.5, continued fraction beyond); |err| < 1e-14. */
export function erf(x: number): number {
  if (x < 0) return -erf(-x);
  if (x < 2.5) {
    // erf(x) = 2/sqrt(pi) * exp(-x^2) * sum_{n>=0} 2^n x^(2n+1) / (1*3*...*(2n+1))
    let term = x;
    let sum = x;
    const x2 = x * x;
    for (let n = 1; n < 200; n++) {
      term *= (2 * x2) / (2 * n + 1);
      sum += term;
      if (term < 1e-17 * sum) break;
    }
    return 1.1283791670955126 * exp(-x2) * sum;
  }
  return 1 - erfcCF(x);
}

/** erfc for x >= 2.5 by Lentz continued fraction. */
function erfcCF(x: number): number {
  // erfc(x) = exp(-x^2)/sqrt(pi) * 1/(x + 1/2/(x + 1/(x + 3/2/(x + 2/(x + ...)))))
  let f = x;
  let C = x;
  let D = 0;
  for (let n = 1; n < 300; n++) {
    const a = n / 2;
    D = x + a * D;
    D = D === 0 ? 1e-300 : 1 / D;
    C = x + a / C;
    if (C === 0) C = 1e-300;
    const delta = C * D;
    f *= delta;
    if (abs(delta - 1) < 1e-16) break;
  }
  return exp(-x * x) / (1.7724538509055159 * f);
}

export function erfc(x: number): number {
  if (x >= 2.5) return erfcCF(x);
  return 1 - erf(x);
}

/** Standard normal CDF. */
export function ndtr(x: number): number {
  if (x < -3.5) return 0.5 * erfcCF(-x * 0.7071067811865476);
  return 0.5 * (1 + erf(x * 0.7071067811865476));
}

/** Wrap an angle to (-pi, pi]. */
export function wrapPi(a: number): number {
  a = a - TWO_PI * floor((a + PI) / TWO_PI);
  return a <= -PI ? a + TWO_PI : a;
}
