/** Tiny test harness: no Node types needed in test files. */
export interface Case { name: string; fn: () => void | Promise<void> }
export const cases: Case[] = [];
export function test(name: string, fn: () => void | Promise<void>): void { cases.push({ name, fn }); }
export function ok(cond: unknown, msg = 'assertion failed'): void { if (!cond) throw new Error(msg); }
export function close(a: number, b: number, rel = 1e-12, absTol = 0, msg = ''): void {
  const tol = Math.max(absTol, rel * Math.max(Math.abs(a), Math.abs(b)));
  if (!(Math.abs(a - b) <= tol)) throw new Error(`${msg} expected ${b}, got ${a} (diff ${a - b}, tol ${tol})`);
}
export function closeArr(a: number[], b: number[], rel = 1e-12, absTol = 0, msg = ''): void {
  if (a.length !== b.length) throw new Error(`${msg} length ${a.length} != ${b.length}`);
  a.forEach((x, i) => close(x, b[i], rel, absTol, `${msg}[${i}]`));
}
