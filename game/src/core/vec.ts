/** 3-D vectors as plain tuples. The v0.x game keeps z = 0 but every formula is 3-D (D2). */
import { sqrt, hypot } from './dmath';

export type V3 = [number, number, number];

export const v3 = (x = 0, y = 0, z = 0): V3 => [x, y, z];
export const add = (a: V3, b: V3): V3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
export const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
export const scale = (a: V3, k: number): V3 => [a[0] * k, a[1] * k, a[2] * k];
export const addScaled = (a: V3, b: V3, k: number): V3 => [a[0] + b[0] * k, a[1] + b[1] * k, a[2] + b[2] * k];
export const dot = (a: V3, b: V3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
export const norm2 = (a: V3): number => a[0] * a[0] + a[1] * a[1] + a[2] * a[2];
export const norm = (a: V3): number => hypot(a[0], a[1], a[2]);
export const dist = (a: V3, b: V3): number => hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
export const copy = (a: V3): V3 => [a[0], a[1], a[2]];
export function unit(a: V3): V3 {
  const n = norm(a);
  return n === 0 ? [0, 0, 0] : [a[0] / n, a[1] / n, a[2] / n];
}
/** Clamp vector length to at most m. */
export function clampLen(a: V3, m: number): V3 {
  const n = norm(a);
  return n > m && n > 0 ? scale(a, m / n) : a;
}
export const fastLen = (a: V3): number => sqrt(norm2(a));
