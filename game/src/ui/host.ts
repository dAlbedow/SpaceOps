/** Starts the simulation in a Web Worker; falls back to the main thread if workers are blocked. */
import { Engine, InMsg, OutMsg } from './engine';
declare const __WORKER_SRC__: string;

export interface Host { send(m: InMsg): void; mode: 'worker' | 'inline' }

export function startHost(onMsg: (m: OutMsg) => void): Host {
  try {
    const url = URL.createObjectURL(new Blob([__WORKER_SRC__], { type: 'text/javascript' }));
    const wk = new Worker(url);
    let alive = false;
    wk.onmessage = (e) => { alive = true; onMsg(e.data as OutMsg); };
    wk.onerror = () => { if (!alive) fallback(); };
    let fb: Host | null = null;
    const queue: InMsg[] = [];
    const fallback = () => { if (!fb) { fb = inline(onMsg); for (const m of queue) fb.send(m); } };
    return {
      get mode() { return fb ? 'inline' : 'worker'; },
      send(m: InMsg) { if (fb) fb.send(m); else { queue.push(m); if (queue.length > 50) queue.shift(); wk.postMessage(m); } },
    } as Host;
  } catch {
    return inline(onMsg);
  }
}

function inline(onMsg: (m: OutMsg) => void): Host {
  const eng = new Engine((m) => setTimeout(() => onMsg(m), 0));
  let last = performance.now(), lastSnap = 0;
  setInterval(() => {
    const now = performance.now();
    eng.tick(now - last); last = now;
    if (now - lastSnap > 60) { lastSnap = now; if (eng.speed > 0 || eng.advanceTo != null || eng.w?.over) eng.snap(); }
  }, 30);
  return { mode: 'inline', send: (m) => eng.handle(m) };
}
