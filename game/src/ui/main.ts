/**
 * SpaceOps v0.2 interface: the map, a docked side bar (Ship, Plan, Fleet, Contacts, Salvo,
 * Design, Objectives) with the log underneath, pop-up windows for the database and the game
 * menu, briefing and after-action review. The simulation runs in a worker (see host.ts).
 */
import { startHost, Host } from './host';
import type { OutMsg, Snapshot } from './engine';
import { moonAngle, moonPos, lpoint, LPoint, gravity, SUN_DIR } from '../core/bodies';
import { R_EARTH, R_MOON, R_GEO, G0 } from '../core/constants';
import { DESIGNS, Design, derive, NAVIES, MISSILES, ZONES, ARMOUR, HULLS, KICK, Zone, ArmourKind, laserIntensity, ABLATION_THRESHOLD } from '../core/components';
import { COAS, CoaId } from '../core/scenario';
import { identLabel } from '../core/sensors';
import { closestApproach } from '../core/physics';
import { strikeEstimate } from '../core/sim';
import type { Ship, Track, RefPoint, Command, Order, DriveSel } from '../core/world';
import { V3 } from '../core/vec';

// ------------------------------------------------------------ helpers
const $ = <T extends HTMLElement = HTMLElement>(s: string) => document.querySelector(s) as T;
const esc = (s: unknown) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!));
const fT = (t: number) => { t = Math.max(0, Math.floor(t)); const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = t % 60; return `H+${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`; };
const fD = (m: number) => m >= 1e9 ? (m / 1e9).toFixed(2) + ' Gm' : m >= 1e7 ? (m / 1e6).toFixed(0) + ',000 km' : m >= 1e6 ? (m / 1e3).toFixed(0) + ' km' : m >= 1e4 ? (m / 1e3).toFixed(1) + ' km' : m.toFixed(0) + ' m';
const fV = (v: number) => v >= 1000 ? (v / 1000).toFixed(2) + ' km/s' : v.toFixed(1) + ' m/s';
const fW = (w: number) => w >= 1e9 ? (w / 1e9).toFixed(1) + ' GW' : w >= 1e6 ? (w / 1e6).toFixed(0) + ' MW' : (w / 1e3).toFixed(0) + ' kW';
const fG = (a: number) => a >= 0.1 * G0 ? (a / G0).toFixed(2) + ' g' : (a / G0 * 1000).toFixed(1) + ' mg';
const hyp = (x: number, y: number) => Math.sqrt(x * x + y * y);
const dist = (a: V3, b: V3) => hyp(a[0] - b[0], a[1] - b[1]);
const pct = (x: number) => Math.round(Math.max(0, Math.min(1, x)) * 100);
const bar = (x: number, cls = '') => `<div class="bar ${cls}"><i style="width:${pct(x)}%"></i></div>`;
const IDC: Record<string, string> = { H: '#ff6a5a', S: '#f4cf4a', U: '#c9d6dc', N: '#8be38f', D: '#6b7d86', F: '#7fe3ff' };

// ------------------------------------------------------------ state
let S: Snapshot | null = null;
let host: Host;
let sel: { kind: 'ship' | 'track' | 'struct'; id: number } | null = null;
let tab = 'ship';
const view = { cx: 2.1e8, cy: 0, scale: 1, rot: true, traj: true, err: true, zones: true, labels: true, follow: false };
const trails = new Map<number, { t: number; p: V3 }[]>();
let planPath: V3[] = [];
let planResult: { dv: number; ok: boolean; minHours: number; order: Order; miss: number; avail: number } | null = null;
let planReq = 0;
let engReq = 0;
let engReport: import('../core/engage').EngageReport | null = null;
let ruler: { a: V3; b: V3 } | null = null;
/** Maneuver node being edited: time ahead, prograde and normal delta-v (m/s), drive. */
let node: { ship: number; dtH: number; pro: number; nor: number; drive: DriveSel } | null = null;
let nodeDrag: 'pro' | 'nor' | null = null;
const HANDLE_PX = 46, MPS_PER_PX = 4;
let leakForecast: { key: string; pAny: number; mean: number } | null = null;
let customDesigns: Record<string, Design> = {};
let designCls = 'Constellation';
let lastPaneRender = 0;
let toastT = 0;
let downloads: { save: (f: { filename: string; data: string }) => Promise<unknown> } | null = null;

// ------------------------------------------------------------ messages
function onMsg(m: OutMsg): void {
  switch (m.type) {
    case 'snap': {
      const first = !S;
      S = m.snap;
      sampleTrails();
      if (first) fitView();
      if (S.over && !$('#ov').classList.contains('show') && !debriefShown) showDebrief();
      break;
    }
    case 'saved': saveFile(m.name, m.json); break;
    case 'planned': if (m.id === planReq) { planPath = m.path; planResult = { dv: m.dv, ok: m.ok, minHours: m.minHours, order: m.order as Order, miss: m.miss, avail: m.avail }; renderPane(true); } break;
    case 'engaged': if (m.id === engReq) { engReport = m.report; renderPane(true); } break;
    case 'leak': leakForecast = { key: String(m.id), pAny: m.pAny, mean: m.mean }; renderPane(true); break;
    case 'error': toast(m.msg, true); break;
    case 'slow': toast(`Slowed to 30×: ${m.why}`); break;
    case 'stopped': if (m.why !== 'Turn complete') toast(`Stopped at ${fT(m.t)}: ${m.why}`); interrupts.unshift({ t: m.t, why: m.why }); interrupts.length = Math.min(interrupts.length, 30); break;
  }
}
let debriefShown = false;
const interrupts: { t: number; why: string }[] = [];
let lastAdvance = 300;

function send(cmd: Command): void { host.send({ type: 'cmd', cmd }); }

// ------------------------------------------------------------ frame transforms
/** World (inertial, Earth-centred) to view frame: optionally co-rotating with the Moon. */
function toView(p: V3, t = S?.t ?? 0): [number, number] {
  if (!view.rot) return [p[0], p[1]];
  const a = -moonAngle(t), c = Math.cos(a), s = Math.sin(a);
  return [c * p[0] - s * p[1], s * p[0] + c * p[1]];
}
function fromView(x: number, y: number, t = S?.t ?? 0): V3 {
  if (!view.rot) return [x, y, 0];
  const a = moonAngle(t), c = Math.cos(a), s = Math.sin(a);
  return [c * x - s * y, s * x + c * y, 0];
}
const cv = () => $<HTMLCanvasElement>('#cv');
function scr(p: V3, t?: number): [number, number] {
  const [x, y] = toView(p, t);
  const c = cv();
  return [c.width / 2 / devicePixelRatio + (x - view.cx) * view.scale, c.height / 2 / devicePixelRatio - (y - view.cy) * view.scale];
}
function unscr(px: number, py: number): V3 {
  const c = cv();
  const x = view.cx + (px - c.width / 2 / devicePixelRatio) / view.scale;
  const y = view.cy - (py - c.height / 2 / devicePixelRatio) / view.scale;
  return fromView(x, y);
}
function fitView(): void {
  const c = cv();
  if (S?.scenario === 'escort') {
    const h = S.ships.find((x) => x.id === S!.flags.escortShip);
    if (h) { const [x, y] = toView(h.p); view.cx = x + 1.2e7; view.cy = y; view.scale = c.width / devicePixelRatio / 6e7; return; }
  }
  view.cx = 2.0e8; view.cy = 0;
  view.scale = Math.min(c.width / devicePixelRatio / 5.4e8, c.height / devicePixelRatio / 2.4e8);
}

function sampleTrails(): void {
  if (!S) return;
  const add = (id: number, p: V3) => {
    let tr = trails.get(id);
    if (!tr) { tr = []; trails.set(id, tr); }
    const last = tr[tr.length - 1];
    if (!last || S!.t - last.t >= 300 || S!.t < last.t) { if (last && S!.t < last.t) tr.length = 0; tr.push({ t: S!.t, p: [...p] as V3 }); if (tr.length > 400) tr.shift(); }
  };
  for (const s of S.ships) if (s.alive) add(s.id, s.p);
  for (const k in S.tracks) add(S.tracks[k].id, S.tracks[k].p);
}

// ------------------------------------------------------------ map drawing
function draw(): void {
  const c = cv(), g = c.getContext('2d')!;
  const W = c.width / devicePixelRatio, H = c.height / devicePixelRatio;
  g.setTransform(devicePixelRatio, 0, 0, devicePixelRatio, 0, 0);
  g.fillStyle = '#04080c'; g.fillRect(0, 0, W, H);
  if (!S) return;
  if (view.follow && sel) { const p = selPos(); if (p) { const [x, y] = toView(p); view.cx = x; view.cy = y; } }
  const t = S.t;
  // sun direction marker
  g.strokeStyle = 'rgba(255,220,120,.25)'; g.setLineDash([4, 6]);
  const [ex, ey] = scr([0, 0, 0]);
  const sd = toView([SUN_DIR[0] * 1e9, SUN_DIR[1] * 1e9, 0]);
  g.beginPath(); g.moveTo(ex, ey); g.lineTo(ex + sd[0] * view.scale, ey - sd[1] * view.scale); g.stroke(); g.setLineDash([]);
  // GEO ring
  g.strokeStyle = 'rgba(127,227,255,.18)'; g.setLineDash([3, 5]);
  g.beginPath(); g.arc(ex, ey, R_GEO * view.scale, 0, Math.PI * 2); g.stroke(); g.setLineDash([]);
  // Moon orbit
  g.strokeStyle = 'rgba(200,200,210,.10)';
  g.beginPath(); g.arc(ex, ey, 3.844e8 * view.scale, 0, Math.PI * 2); g.stroke();
  // bodies
  disk(g, [0, 0, 0], R_EARTH, '#2d6fb0', 'Earth');
  disk(g, moonPos(t), R_MOON, '#8d8f95', 'Moon');
  // Lagrange points
  for (const k of ['L1', 'L2', 'L3', 'L4', 'L5'] as LPoint[]) {
    const [x, y] = scr(lpoint(k, t)[0]);
    g.strokeStyle = 'rgba(244,207,74,.6)'; g.beginPath(); g.moveTo(x, y - 5); g.lineTo(x + 5, y); g.lineTo(x, y + 5); g.lineTo(x - 5, y); g.closePath(); g.stroke();
    g.fillStyle = 'rgba(244,207,74,.8)'; g.font = '11px system-ui'; g.fillText(k, x + 7, y - 6);
  }
  // structures
  for (const st of S.structs) {
    const [x, y] = scr(st.p);
    g.fillStyle = st.noStrike ? '#8be38f' : st.side === 'B' ? NAVIES.B.color : st.side === 'R' ? NAVIES.R.color : '#ccc';
    g.fillRect(x - 4, y - 4, 8, 8);
    if (sel?.kind === 'struct' && sel.id === st.id) { g.strokeStyle = '#fff'; g.strokeRect(x - 7, y - 7, 14, 14); }
    if (view.labels) { g.fillStyle = 'rgba(216,230,236,.8)'; g.font = '11px system-ui'; g.fillText(st.name + (st.noStrike ? ' · no-strike' : ''), x + 8, y + 12); }
    if (st.kind === 'depot') { g.strokeStyle = 'rgba(127,227,255,.25)'; g.setLineDash([2, 4]); g.beginPath(); g.arc(x, y, 5e6 * view.scale, 0, Math.PI * 2); g.stroke(); g.setLineDash([]); }
  }
  // trails
  if (view.traj) {
    for (const [id, tr] of trails) {
      const own = S.ships.find((s) => s.id === id);
      const trk = S.tracks[String(id)];
      if (!own && !trk) continue;
      g.strokeStyle = own ? 'rgba(90,169,255,.35)' : 'rgba(255,140,120,.28)';
      g.beginPath();
      tr.forEach((q, i) => { const [x, y] = scr(q.p, view.rot ? q.t : t); i ? g.lineTo(x, y) : g.moveTo(x, y); });
      g.stroke();
    }
  }
  // selected ship: predicted coast path, laser kill zone, plan preview
  const ss = selShip();
  if (ss) {
    if (view.traj) predicted(g, ss);
    if (view.zones) {
      const [x, y] = scr(ss.p);
      if (ss.der.laserKillZone > 0) { g.strokeStyle = 'rgba(127,227,255,.35)'; g.beginPath(); g.arc(x, y, ss.der.laserKillZone * view.scale, 0, Math.PI * 2); g.stroke(); label(g, x + ss.der.laserKillZone * view.scale * 0.71, y - ss.der.laserKillZone * view.scale * 0.71, 'laser kill zone (Lance)'); }
      const cg = ss.weapons.find((w) => w.def.kind === 'coilgun');
      if (cg) { g.strokeStyle = 'rgba(244,207,74,.3)'; g.beginPath(); g.arc(x, y, 2.5e6 * view.scale, 0, Math.PI * 2); g.stroke(); }
    }
    if (planPath.length) {
      g.strokeStyle = 'rgba(126,224,138,.8)'; g.setLineDash([6, 4]); g.beginPath();
      planPath.forEach((p, i) => { const tt = t + (i / (planPath.length - 1)) * (planHours() * 3600); const [x, y] = scr(p, view.rot ? tt : t); i ? g.lineTo(x, y) : g.moveTo(x, y); });
      g.stroke(); g.setLineDash([]);
    }
  }
  drawNode(g);
  // tracks
  for (const k in S.tracks) {
    const tr = S.tracks[k];
    const [x, y] = scr(tr.p);
    const col = IDC[tr.ident] ?? '#ccc';
    g.strokeStyle = col; g.fillStyle = col;
    if (view.err && tr.err * view.scale > 3) {
      // 1-sigma Kalman error ellipse: long along the line of sight for passive-only tracks
      const [ea, eb, th] = tr.ell ?? [tr.err, tr.err, 0];
      const rotA = th + (view.rot ? -moonAngle(t) : 0);
      g.globalAlpha = 0.3; g.beginPath(); g.ellipse(x, y, Math.max(1, ea * view.scale), Math.max(1, eb * view.scale), -rotA, 0, Math.PI * 2); g.stroke(); g.globalAlpha = 1;
    }
    if (tr.kind === 'missile') { g.beginPath(); g.moveTo(x, y - 3); g.lineTo(x + 3, y + 3); g.lineTo(x - 3, y + 3); g.closePath(); g.fill(); continue; }
    g.beginPath(); g.moveTo(x, y - 6); g.lineTo(x + 6, y); g.lineTo(x, y + 6); g.lineTo(x - 6, y); g.closePath(); tr.bearingOnly ? g.stroke() : g.fill();
    // velocity leader: one hour of motion (relative to the view frame)
    const [x2, y2] = scr([tr.p[0] + tr.v[0] * 3600, tr.p[1] + tr.v[1] * 3600, 0], t + 3600);
    g.globalAlpha = 0.5; g.beginPath(); g.moveTo(x, y); g.lineTo(x2, y2); g.stroke(); g.globalAlpha = 1;
    if (sel?.kind === 'track' && sel.id === tr.id) { g.strokeStyle = '#fff'; g.beginPath(); g.arc(x, y, 10, 0, Math.PI * 2); g.stroke(); }
    if (view.labels) { g.fillStyle = col; g.font = '11px system-ui'; g.fillText(`T${tr.id} ${tr.cls}`, x + 8, y + 4); }
  }
  // own missiles and decoys
  for (const m of S.missiles) { const [x, y] = scr(m.p); g.fillStyle = m.dummy ? '#557' : '#7fe3ff'; g.fillRect(x - 1.5, y - 1.5, 3, 3); }
  for (const d of S.decoys) { const [x, y] = scr(d.p); g.strokeStyle = '#557'; g.strokeRect(x - 2, y - 2, 4, 4); }
  // own ships
  for (const s of S.ships) {
    if (!s.alive) continue;
    const [x, y] = scr(s.p);
    const h = s.heading - (view.rot ? moonAngle(t) : 0);
    const col = NAVIES[S.player].color;
    g.save(); g.translate(x, y); g.rotate(-h);
    if (s.thrusting) { g.fillStyle = s.thrusting === 'kick' ? '#ffb347' : 'rgba(180,210,255,.8)'; g.beginPath(); g.moveTo(-6, -2); g.lineTo(s.thrusting === 'kick' ? -18 : -13, 0); g.lineTo(-6, 2); g.fill(); }
    g.fillStyle = col; g.strokeStyle = '#04080c';
    g.beginPath(); g.moveTo(8, 0); g.lineTo(-6, -5); g.lineTo(-3, 0); g.lineTo(-6, 5); g.closePath(); g.fill(); g.stroke();
    if (s.radiators) { g.strokeStyle = 'rgba(255,140,90,.7)'; g.beginPath(); g.moveTo(-2, -7); g.lineTo(-2, -12); g.moveTo(-2, 7); g.lineTo(-2, 12); g.stroke(); }
    g.restore();
    if (sel?.kind === 'ship' && sel.id === s.id) { g.strokeStyle = '#fff'; g.beginPath(); g.arc(x, y, 12, 0, Math.PI * 2); g.stroke(); }
    if (view.labels) { g.fillStyle = 'rgba(216,230,236,.9)'; g.font = '11px system-ui'; g.fillText(s.name, x + 10, y - 8); }
  }
  // ruler
  if (ruler) {
    const [ax, ay] = scr(ruler.a), [bx, by] = scr(ruler.b);
    g.strokeStyle = '#f4cf4a'; g.beginPath(); g.moveTo(ax, ay); g.lineTo(bx, by); g.stroke();
    const d = dist(ruler.a, ruler.b);
    label(g, (ax + bx) / 2 + 6, (ay + by) / 2 - 6, `${fD(d)} · light ${(d / 299792458).toFixed(2)} s`);
  }
  // scale bar
  const km = niceScale(120 / view.scale);
  g.strokeStyle = '#8aa3ae'; g.beginPath(); g.moveTo(16, H - 18); g.lineTo(16 + km * view.scale, H - 18); g.stroke();
  g.fillStyle = '#8aa3ae'; g.font = '11px system-ui'; g.fillText(fD(km) + (view.rot ? ' · rotating frame (Earth–Moon line fixed)' : ' · inertial frame'), 16, H - 24);
}
function niceScale(m: number): number { const p = Math.pow(10, Math.floor(Math.log10(m))); const r = m / p; return (r < 2 ? 1 : r < 5 ? 2 : 5) * p; }
function disk(g: CanvasRenderingContext2D, p: V3, r: number, col: string, name: string) {
  const [x, y] = scr(p);
  g.fillStyle = col; g.beginPath(); g.arc(x, y, Math.max(3, r * view.scale), 0, Math.PI * 2); g.fill();
  if (view.labels) { g.fillStyle = '#d8e6ec'; g.font = '12px system-ui'; g.fillText(name, x + Math.max(5, r * view.scale) + 4, y + 4); }
}
function label(g: CanvasRenderingContext2D, x: number, y: number, s: string) { g.fillStyle = 'rgba(216,230,236,.85)'; g.font = '11px system-ui'; g.fillText(s, x, y); }

/** Coast prediction for the selected ship (display only). */
function predicted(g: CanvasRenderingContext2D, s: Ship) {
  let p: V3 = [...s.p] as V3, v: V3 = [...s.v] as V3, t = S!.t;
  g.strokeStyle = 'rgba(127,227,255,.55)'; g.setLineDash([2, 3]); g.beginPath();
  let [x0, y0] = scr(p, t); g.moveTo(x0, y0);
  for (let i = 0; i < 120; i++) {
    const h = 180;
    const a = gravity(p, t);
    v = [v[0] + a[0] * h, v[1] + a[1] * h, 0]; p = [p[0] + v[0] * h, p[1] + v[1] * h, 0]; t += h;
    [x0, y0] = scr(p, view.rot ? t : S!.t); g.lineTo(x0, y0);
  }
  g.stroke(); g.setLineDash([]);
}

interface NodeGeom { pN: V3; vN: V3; tN: number; u: V3; n: V3; dv: V3; mag: number; post: { t: number; p: V3 }[]; pre: { t: number; p: V3 }[] }
function coast(p: V3, v: V3, t: number, T: number, h = 60, sample = 600): { p: V3; v: V3; path: { t: number; p: V3 }[] } {
  const path = [{ t, p }];
  const n = Math.max(1, Math.ceil(T / h)), dt = T / n;
  let next = t + sample;
  for (let i = 0; i < n; i++) {
    const a = gravity(p, t);
    v = [v[0] + a[0] * dt, v[1] + a[1] * dt, 0]; p = [p[0] + v[0] * dt, p[1] + v[1] * dt, 0]; t += dt;
    if (t >= next || i === n - 1) { path.push({ t, p }); next += sample; }
  }
  return { p, v, path };
}
function nodeGeom(): NodeGeom | null {
  if (!node || !S) return null;
  const s = S.ships.find((x) => x.id === node!.ship && x.alive);
  if (!s) return null;
  const pre = coast(s.p, s.v, S.t, Math.max(1, node.dtH * 3600));
  const vv = hyp(pre.v[0], pre.v[1]) || 1;
  const u: V3 = [pre.v[0] / vv, pre.v[1] / vv, 0];
  const n: V3 = [-u[1], u[0], 0];
  const dv: V3 = [u[0] * node.pro + n[0] * node.nor, u[1] * node.pro + n[1] * node.nor, 0];
  const tN = S.t + node.dtH * 3600;
  const post = coast(pre.p, [pre.v[0] + dv[0], pre.v[1] + dv[1], 0], tN, 12 * 3600, 60, 900);
  return { pN: pre.p, vN: pre.v, tN, u, n, dv, mag: hyp(dv[0], dv[1]), post: post.path, pre: pre.path };
}
/** Screen direction of an inertial unit vector at time t (the rotating view turns it). */
function scrDir(d: V3, t: number): [number, number] {
  const a = view.rot ? -moonAngle(t) : 0, c = Math.cos(a), sn = Math.sin(a);
  return [c * d[0] - sn * d[1], -(sn * d[0] + c * d[1])];
}
function handlePos(g: NodeGeom, which: 'pro' | 'nor'): [number, number] {
  const [x, y] = scr(g.pN, g.tN);
  const ax = which === 'pro' ? g.u : g.n;
  const comp = which === 'pro' ? node!.pro : node!.nor;
  const [dx, dy] = scrDir(ax, g.tN);
  const L = HANDLE_PX + comp / MPS_PER_PX;
  return [x + dx * L, y + dy * L];
}
function drawNode(g2: CanvasRenderingContext2D): void {
  const g = nodeGeom();
  if (!g) return;
  const t = S!.t;
  const line = (pts: { t: number; p: V3 }[], col: string, dash: number[]) => {
    g2.strokeStyle = col; g2.setLineDash(dash); g2.beginPath();
    pts.forEach((q, i) => { const [x, y] = scr(q.p, view.rot ? q.t : t); i ? g2.lineTo(x, y) : g2.moveTo(x, y); });
    g2.stroke(); g2.setLineDash([]);
  };
  line(g.post, 'rgba(255,179,71,.9)', [6, 4]);
  const [x, y] = scr(g.pN, g.tN);
  g2.strokeStyle = '#ffb347'; g2.lineWidth = 2; g2.beginPath(); g2.arc(x, y, 6, 0, Math.PI * 2); g2.stroke(); g2.lineWidth = 1;
  for (const w of ['pro', 'nor'] as const) {
    const [hx, hy] = handlePos(g, w);
    const [bx, by] = (() => { const [dx, dy] = scrDir(w === 'pro' ? g.u : g.n, g.tN); return [x + dx * 8, y + dy * 8]; })();
    g2.strokeStyle = w === 'pro' ? '#7ee08a' : '#c08bff'; g2.beginPath(); g2.moveTo(bx, by); g2.lineTo(hx, hy); g2.stroke();
    g2.fillStyle = g2.strokeStyle; g2.beginPath(); g2.arc(hx, hy, 6, 0, Math.PI * 2); g2.fill();
    label(g2, hx + 8, hy - 6, `${w === 'pro' ? 'prograde' : 'normal'} ${(w === 'pro' ? node!.pro : node!.nor).toFixed(0)} m/s`);
  }
  label(g2, x + 10, y + 16, `node ${fT(g.tN)} · Δv ${fV(g.mag)}`);
  // closest approach of the new path to the selected contact (straight-line track prediction)
  const tr = lastTrackSel != null ? S!.tracks[String(lastTrackSel)] : undefined;
  if (tr) {
    let best = Infinity, bt = 0, bp: V3 = g.pN;
    for (const q of g.post) { const tp: V3 = [tr.p[0] + tr.v[0] * (q.t - S!.t), tr.p[1] + tr.v[1] * (q.t - S!.t), 0]; const d = dist(q.p, tp); if (d < best) { best = d; bt = q.t; bp = q.p; } }
    const [cx, cy] = scr(bp, view.rot ? bt : t);
    g2.strokeStyle = '#ff6a5a'; g2.beginPath(); g2.arc(cx, cy, 5, 0, Math.PI * 2); g2.stroke();
    label(g2, cx + 8, cy + 4, `CPA T${tr.id}: ${fD(best)} at ${fT(bt)}`);
  }
}
function nodeReadout(): string {
  const g = nodeGeom();
  const s = node ? S?.ships.find((x) => x.id === node!.ship) : undefined;
  if (!g || !s || !node) return '';
  const am = node.drive === 'kick' ? s.der.kickAccel : s.der.transitAccel;
  const burnS = am > 0 ? g.mag / am : Infinity;
  const kDv = KICK[s.design.kick.type].ve * Math.log((s.mass - s.fusionProp) / Math.max(1, s.mass - s.fusionProp - s.kickProp));
  const tDv = s.design.fusion ? s.design.fusion.ve * Math.log(s.mass / Math.max(1, s.mass - s.fusionProp)) : 0;
  const avail = node.drive === 'kick' ? kDv : tDv;
  return `<p>Node at ${fT(g.tN)}: Δv ${fV(g.mag)} of ${fV(avail)} available; burn ${burnS < 120 ? burnS.toFixed(0) + ' s' : (burnS / 3600).toFixed(1) + ' h'}${burnS > 600 ? ' <span class="warn">(long burn: the orange path is the impulsive approximation)</span>' : ''}${g.mag > avail ? ' <span class="bad">exceeds the budget</span>' : ''}.</p>`;
}

/** The working ship and contact: the latest of each that was selected (a contact selection keeps the ship). */
const selShip = (): Ship | undefined => (S ? S.ships.find((s) => s.id === (sel?.kind === 'ship' ? sel.id : lastShipSel) && s.alive) : undefined);
const selTrack = (): Track | undefined => (S ? S.tracks[String(sel?.kind === 'track' ? sel.id : lastTrackSel)] : undefined);
function selPos(): V3 | undefined {
  if (!S || !sel) return;
  if (sel.kind === 'ship') return selShip()?.p;
  if (sel.kind === 'track') return selTrack()?.p;
  return S.structs.find((x) => x.id === sel!.id)?.p;
}

// ------------------------------------------------------------ side bar panes
const TABS: [string, string, string][] = [['ship', 'Ship', 'U'], ['plan', 'Plan', 'P'], ['fleet', 'Fleet', 'F'], ['cont', 'Contacts', 'N'], ['wpn', 'Fire', 'M'], ['design', 'Design', 'D'], ['obj', 'Objectives', 'O']];

function renderPane(force = false): void {
  if (!S) return;
  const now = performance.now();
  const pane = $('#spane');
  const typing = pane.contains(document.activeElement) && /INPUT|SELECT|TEXTAREA/.test(document.activeElement!.tagName);
  if (!force && (now - lastPaneRender < 250 || typing)) return;
  if (!force && (tab === 'design' || tab === 'plan') && typing) return;
  lastPaneRender = now;
  const el = $('#b-' + tab);
  const html = tab === 'ship' ? shipHTML() : tab === 'plan' ? planHTML() : tab === 'fleet' ? fleetHTML() : tab === 'cont' ? contHTML() : tab === 'wpn' ? fireHTML() : tab === 'design' ? designHTML() : objHTML();
  if (tab === 'design' && !force && el.dataset.cls === designCls && el.innerHTML) { updateDesignStats(); }
  else if (tab === 'plan' && !force && el.innerHTML && el.dataset.ship === `${lastShipSel}/${lastTrackSel}`) { /* keep the form; result area is refreshed on demand */ }
  else { el.innerHTML = html; el.dataset.cls = designCls; el.dataset.ship = `${lastShipSel}/${lastTrackSel}`; }
  $('#b-log').innerHTML = logHTML();
  const tut = $('#tut'); const th = tutHTML(); tut.innerHTML = th; tut.style.display = th ? 'block' : 'none';
  $('#clock').textContent = fT(S.t);
  $('#phase').textContent = S.over ? 'ENDED' : S.advanceTo != null ? 'TURN → ' + fT(S.advanceTo).slice(2) : S.speed > 0 ? 'RUNNING' : 'PAUSED';
  document.querySelectorAll<HTMLButtonElement>('#spd button').forEach((b) => b.classList.toggle('on', Number(b.dataset.s) === S!.speed));
  $('#score').innerHTML = `<span style="color:${NAVIES.B.color}">${S.score.B}</span> : <span style="color:${NAVIES.R.color}">${S.score.R}</span>`;
}

function shipHTML(): string {
  const s = selShip();
  if (!s) return `<p class="sub">Select one of your ships on the map or in the Fleet tab.</p>${fleetHTML()}`;
  const D = s.der;
  const fusionMax = s.design.fusion ? s.design.fusion.propKg : 1;
  const tDv = s.design.fusion ? s.design.fusion.ve * Math.log(s.mass / Math.max(1, s.mass - s.fusionProp)) : 0;
  const kDv = KICK[s.design.kick.type].ve * Math.log((s.mass - s.fusionProp) / Math.max(1, s.mass - s.fusionProp - s.kickProp));
  const order = s.order.type === 'doctrine' ? `Doctrine (${esc(s.role)}${s.phase ? ': ' + esc(s.phase) : ''}) → ${esc(s.auto.type)}` : esc(describeOrder(s.order));
  const subs = (['drive', 'kick', 'reactor', 'radiators', 'sensors', 'tanks', 'crew'] as const).map((k) => `<dt>${k}</dt><dd>${bar(s.sub[k], s.sub[k] < 0.4 ? 'r' : s.sub[k] < 0.75 ? 'y' : '')}</dd>`).join('');
  const arm = ZONES.map((z) => {
    const tot = s.design.armour[z].reduce((a, L) => a + L.t * ARMOUR[L.kind].rho * ARMOUR[L.kind].laser, 0);
    const left = s.armour[z].reduce((a, b) => a + b, 0);
    return `<dt>${z}</dt><dd>${tot > 0 ? bar(left / tot) : '<span class="sub">none</span>'}</dd>`;
  }).join('');
  const wpn = s.weapons.map((w, i) => {
    const d = w.def;
    const what = d.kind === 'laser' ? `${fW(d.beamW)} · ${(d.lambda * 1e9).toFixed(0)} nm · ${d.aperture} m mirror` : d.kind === 'coilgun' ? `${d.slugKg} kg at ${fV(d.muzzle)} · ${w.ammo} slugs` : d.kind === 'flak' ? `${w.ammo} rounds` : `${w.ammo}/${d.cells} ${MISSILES[d.missile].name}`;
    return `<tr><td>${esc(d.name)}</td><td class="sub">${what}</td><td>${w.hp < 0.4 ? '<span class="bad">disabled</span>' : w.target != null ? `T${w.target}` : ''}</td><td>${d.kind !== 'missiles' && d.kind !== 'flak' ? `<button data-act="fireAt" data-arg="${i}" title="Engage the selected contact with this weapon (or clear)">⊕</button>` : ''}</td></tr>`;
  }).join('');
  return `<h3>${esc(s.name)} <span class="sub">${esc(s.cls)} · ${esc(s.design.role)}</span></h3>
  <dl class="kv"><dt>Order</dt><dd>${order}</dd><dt>Speed</dt><dd>${fV(hyp(s.v[0], s.v[1]))} (Earth frame)</dd>
  <dt>Thrust</dt><dd>${s.thrusting ? `<span class="warn">${s.thrusting === 'kick' ? 'KICK STAGE' : 'fusion drive'}</span> ${fG(hyp(s.accel[0], s.accel[1]))}` : 'coasting'}</dd>
  <dt>Transit Δv</dt><dd>${fV(tDv)} at ${fG(D.transitAccel)} ${bar(s.fusionProp / fusionMax)}</dd>
  <dt>Kick Δv</dt><dd>${fV(kDv)} at ${fG(D.kickAccel)} ${bar(s.kickProp / s.design.kick.propKg)}</dd>
  <dt>Heat sink</dt><dd>${bar(s.heat / s.design.sinkJ, s.heat > 0.8 * s.design.sinkJ ? 'r' : '')}</dd>
  <dt>Structure</dt><dd>${bar(s.structure / s.structureMax)}</dd></dl>
  <h3>Orders</h3>
  <div class="row"><button data-act="doctrine" class="${s.order.type === 'doctrine' ? 'on' : ''}" title="Let the doctrine autopilot fly this ship">Doctrine</button><button data-act="coast">Coast</button><button data-act="evade" title="Random kick-stage jinks: widens every dodge cone, burns kick Δv">Evade</button><button data-act="decoy" ${s.decoys ? '' : 'disabled'}>Decoy (${s.decoys})</button><button data-act="tab" data-arg="plan">Plan a move…</button></div>
  <div class="row">ROE <span class="seg">${(['hold', 'tight', 'free'] as const).map((r) => `<button data-act="roe" data-arg="${r}" class="${s.roe === r ? 'on' : ''}" title="${r === 'hold' ? 'No offensive fire' : r === 'tight' ? 'Fire only on contacts identified Hostile' : 'Also fire on Suspect contacts (ROE risk)'}">${r}</button>`).join('')}</span></div>
  <h3>EMCON</h3>
  <div class="row"><button data-act="rad" class="${s.radiators ? 'on' : ''}" title="Deployed radiators dump heat but glow in the infrared and are fragile">Radiators</button><button data-act="lidar" class="${s.lidar ? 'on' : ''}" title="Lidar ranging gives fire-control tracks but is heard far away by ESM">Lidar</button><button data-act="xpdr" class="${s.transponder ? 'on' : ''}" title="Broadcast your identity">Transponder</button></div>
  <h3>Weapons</h3><table>${wpn}</table>
  <h3>Subsystems</h3><dl class="kv">${subs}</dl>
  <h3>Armour (laser resistance left)</h3><dl class="kv">${arm}</dl>`;
}

function describeOrder(o: Order): string {
  switch (o.type) {
    case 'hold': return `Hold station on ${refName(o.ref)} (${o.drive})`;
    case 'transfer': return `Transfer to ${refName(o.ref)}, arrive ${fT(o.arrive)} (${o.drive}${o.pass ? ', fast pass' : ''})`;
    case 'burn': return `Burn ${fV(o.dv)} remaining (${o.drive})`;
    case 'node': return `Node at ${fT(o.t)}: ${fV(o.dv)} (${o.drive})`;
    default: return o.type;
  }
}
function refName(r: RefPoint): string {
  if (r.kind === 'lpoint') return r.point + (r.offset ? ' (offset)' : '');
  if (r.kind === 'track') return `track ${r.id}`;
  const st = S?.structs.find((x) => x.id === r.id);
  if (st) return st.name;
  return S?.ships.find((x) => x.id === r.id)?.name ?? `#${r.id}`;
}

function planHours(): number { const el = document.getElementById('pl-h') as HTMLInputElement | null; return el ? Number(el.value) : 12; }

function planHTML(): string {
  const s = selShip();
  if (!s) return '<p class="sub">Select one of your ships to plan a move.</p>';
  const dests: [string, string][] = [['lp:L1', 'L1 (depot)'], ['lp:L2', 'L2'], ['lp:L4', 'L4'], ['lp:L5', 'L5']];
  for (const st of S!.structs) dests.push([`st:${st.id}`, st.name]);
  for (const o of S!.ships) if (o.id !== s.id && o.alive) dests.push([`sh:${o.id}`, o.name + ' (own)']);
  for (const k in S!.tracks) { const tr = S!.tracks[k]; if (tr.kind === 'ship') dests.push([`tr:${tr.id}`, `Track ${tr.id} ${tr.cls} (${identLabel(tr.ident)})`]); }
  const r = planResult;
  const res = r ? `<p>${r.ok ? '<span class="good">Feasible</span>' : '<span class="bad">Not feasible</span>'}: Δv ≈ ${fV(r.dv)} (available ${fV(r.avail)})${r.minHours ? `, minimum time with this drive ≈ ${r.minHours.toFixed(1)} h` : ''}${isFinite(r.miss) && r.miss > 0 ? `, Lambert miss ${fD(r.miss)}` : ''}</p>
    <div class="row"><button data-act="planExec" ${r.ok ? '' : 'class="bad"'} title="Give the order">Execute</button><button data-act="planClear">Clear</button></div>` : '';
  const t = lastTrackSel != null ? S!.tracks[String(lastTrackSel)] : undefined;
  const eng = `<h3>Engagement planner${t ? ` — T${t.id} ${esc(t.cls)}` : ''}</h3>
  ${t ? `<p class="sub">Intercept options against the selected contact over the next day: Δv, passing speed, and time spent inside each side's useful laser range. Fast passes trade exposure for speed; a standoff holds a distance.</p>
  <div class="row"><select id="en-mode"><option value="pass">Fast pass</option><option value="standoff">Standoff</option></select><input id="en-so" type="number" value="3000" step="500" style="width:80px"> km
  <select id="en-drive"><option value="kick">kick</option><option value="transit">fusion</option></select><button data-act="engage">Compute options</button></div>${engHTML()}` : '<p class="sub">Select a contact (map or Contacts) to plan an engagement.</p>'}`;
  return `${eng}<h3>Transfer — ${esc(s.name)}</h3>
  <p class="sub">Milli-g fusion transfers are flown as accelerate–cruise–brake, timed to arrive on schedule. Kick-stage transfers are Lambert arcs through the Earth–Moon field (shooting solver), previewed in green.</p>
  <div class="lbl">Destination</div><select id="pl-dest">${dests.map(([v, n]) => `<option value="${v}">${esc(n)}</option>`).join('')}</select>
  <div class="row"><span class="lbl">Arrive in</span><input id="pl-h" type="number" min="0.5" max="48" step="0.5" value="12" style="width:70px"> h
   <select id="pl-drive"><option value="transit">Fusion drive (${fG(s.der.transitAccel)})</option><option value="kick">Kick stage (${fG(s.der.kickAccel)})</option></select></div>
  <div class="row"><button data-act="plan">Compute</button><label class="sub"><input id="pl-hold" type="checkbox" checked> hold station on arrival</label></div>
  <div id="pl-res">${res}</div>
  <h3>Maneuver node on the map</h3>
  <p class="sub">Place a node on the coast path, then drag the green (prograde) and violet (normal) handles on the map, or type the values. The orange line is the new path; the red ring is the closest approach to the selected contact.</p>
  <div class="row"><span class="lbl">In</span><input id="nd-h" type="number" min="0" max="24" step="0.25" value="${node?.dtH ?? 1}" style="width:64px"> h
  <span class="lbl">pro</span><input id="nd-p" type="number" step="10" value="${node?.pro ?? 0}" style="width:70px"><span class="lbl">nor</span><input id="nd-n" type="number" step="10" value="${node?.nor ?? 0}" style="width:70px"> m/s
  <select id="nd-d"><option value="kick" ${node?.drive !== 'transit' ? 'selected' : ''}>kick</option><option value="transit" ${node?.drive === 'transit' ? 'selected' : ''}>fusion</option></select></div>
  <div class="row"><button data-act="nodeAdd" class="${node ? 'on' : ''}">${node ? 'Node placed' : 'Add node'}</button><button data-act="nodeExec" ${node ? '' : 'disabled'}>Execute node</button><button data-act="nodeClear" ${node ? '' : 'disabled'}>Clear</button></div>
  <div id="nd-res">${nodeReadout()}</div>
  <h3>Burn now</h3>
  <div class="row"><select id="bn-dir"><option value="pro">Prograde</option><option value="retro">Retrograde</option><option value="out">Radial out (from Earth)</option><option value="in">Radial in</option><option value="moon">Toward the Moon</option><option value="sel">Toward selected contact</option><option value="away">Away from selected contact</option></select>
  <input id="bn-dv" type="number" value="100" min="1" step="10" style="width:70px"> m/s
  <select id="bn-drive"><option value="kick">kick</option><option value="transit">fusion</option></select><button data-act="burn">Burn</button></div>
  <h3>Station keeping</h3>
  <div class="row"><button data-act="holdDepot">Hold at the depot</button><button data-act="holdHere">Hold here (co-rotating)</button></div>`;
}

function engHTML(): string {
  const r = engReport;
  if (!r) return '';
  const W = 330, H = 110, maxDv = Math.max(r.budget, ...r.options.map((o) => Math.min(o.dv, r.budget * 3))) || 1;
  const maxC = Math.max(1, ...r.options.map((o) => o.closing));
  const X = (h: number) => 28 + (Math.log(h / 0.5) / Math.log(48)) * (W - 40);
  const Y = (v: number, m: number) => H - 16 - (Math.min(v, m) / m) * (H - 26);
  const dvPath = r.options.map((o, i) => `${i ? 'L' : 'M'}${X(o.hours).toFixed(1)},${Y(o.dv, maxDv).toFixed(1)}`).join('');
  const cPath = r.options.map((o, i) => `${i ? 'L' : 'M'}${X(o.hours).toFixed(1)},${Y(o.closing, maxC).toFixed(1)}`).join('');
  const chart = `<svg width="${W}" height="${H}" style="display:block;margin:6px 0"><line x1="28" x2="${W - 8}" y1="${Y(r.budget, maxDv)}" y2="${Y(r.budget, maxDv)}" stroke="#7ee08a" stroke-dasharray="3 3"/><text x="${W - 8}" y="${Y(r.budget, maxDv) - 3}" fill="#7ee08a" font-size="10" text-anchor="end">Δv budget ${fV(r.budget)}</text>
    <path d="${dvPath}" fill="none" stroke="#7fe3ff" stroke-width="2"/><path d="${cPath}" fill="none" stroke="#ffb347" stroke-width="1.5" stroke-dasharray="4 2"/>
    ${r.options.map((o) => `<text x="${X(o.hours)}" y="${H - 3}" fill="#8aa3ae" font-size="9" text-anchor="middle">${o.hours}h</text>`).join('')}
    <text x="30" y="11" fill="#7fe3ff" font-size="10">Δv</text><text x="60" y="11" fill="#ffb347" font-size="10">passing speed (max ${fV(maxC)})</text></svg>`;
  const fs = (x: number) => !isFinite(x) ? 'stays inside' : x < 120 ? `${x.toFixed(0)} s` : `${(x / 60).toFixed(0)} min`;
  const rows = r.options.map((o, i) => `<tr class="${o.ok ? 'click' : ''}" ${o.ok ? `data-act="engCommit" data-arg="${i}"` : ''}><td>${o.hours} h</td><td class="${o.ok ? '' : 'bad'}">${fV(o.dv)}</td><td>${o.closing ? fV(o.closing) : '—'}</td><td>${fs(o.tInOwnLaser)}</td><td>${fs(o.tInTheirLaser)}</td><td>${o.coilHit}</td><td>${o.ok ? '<button>Commit</button>' : '<span class="sub">no</span>'}</td></tr>`).join('');
  return `${chart}<p class="sub">Useful laser range: ours ${r.ownReach ? fD(r.ownReach) : 'none (no main laser)'}, theirs ${r.theirReach ? fD(r.theirReach) : 'none'}${r.theirAssumed ? ' (assumed: class unknown)' : ''}. Coilgun column: hit chance at 1,000 km against a target dodging on its kick stage (dodge cone ½·a·t²).</p>
  <table><tr><th>Meet in</th><th>Δv</th><th>Passing</th><th>Them in our laser</th><th>Us in theirs</th><th>Coilgun</th><th></th></tr>${rows}</table>`;
}

function fleetHTML(): string {
  if (!S) return '';
  const rows = S.ships.map((s) => `<tr class="click ${sel?.kind === 'ship' && sel.id === s.id ? 'sel' : ''}" data-act="selShip" data-arg="${s.id}"><td>${esc(s.name)}</td><td class="sub">${esc(s.cls)}</td><td>${s.alive ? (s.order.type === 'doctrine' ? esc(s.phase || s.role) : esc(s.order.type)) : '<span class="bad">lost</span>'}</td><td>${s.alive ? bar(s.structure / s.structureMax) : ''}</td><td>${s.thrusting ? '🔥' : ''}${s.radiators ? '' : '❄'}${s.lidar ? '◉' : ''}</td></tr>`).join('');
  return `<h3>Fleet — ${esc(NAVIES[S.player].short)} (${esc(NAVIES[S.player].doctrine)})</h3><table><tr><th>Ship</th><th>Class</th><th>Doing</th><th>Hull</th><th></th></tr>${rows}</table><p class="sub">🔥 burning (bright) · ❄ radiators retracted (running cold) · ◉ lidar on (heard by ESM)</p>`;
}

function contHTML(): string {
  if (!S) return '';
  const own = selShip() ?? S.ships.find((s) => s.alive);
  const list = Object.values(S.tracks).sort((a, b) => (own ? dist(a.p, own.p) - dist(b.p, own.p) : 0));
  const rows = list.map((tr) => {
    const r = own ? dist(tr.p, own.p) : 0;
    let cpa = '';
    if (own) { const [tca, dca] = closestApproach([tr.p[0] - own.p[0], tr.p[1] - own.p[1], 0], [tr.v[0] - own.v[0], tr.v[1] - own.v[1], 0]); if (tca > 0 && tca < 48 * 3600) cpa = `${fD(dca)} in ${(tca / 3600).toFixed(1)} h`; }
    return `<tr class="click ${sel?.kind === 'track' && sel.id === tr.id ? 'sel' : ''}" data-act="selTrack" data-arg="${tr.id}"><td style="color:${IDC[tr.ident]}">T${tr.id}</td><td>${esc(tr.cls)}</td><td style="color:${IDC[tr.ident]}">${identLabel(tr.ident)}</td><td>q${tr.q}</td><td>${fD(r)}</td><td class="sub">±${fD(tr.err)}</td><td class="sub">${cpa}</td></tr>`;
  }).join('');
  const t = selTrack();
  const det = t ? `<h3>Track T${t.id}</h3><dl class="kv"><dt>Identity</dt><dd>${identLabel(t.ident)} — ${esc(t.cls)}</dd><dt>Quality</dt><dd>${['', 'detection (range unknown)', 'track', 'fire control'][t.q]} · error ellipse ${fD(t.ell?.[0] ?? t.err)} × ${fD(t.ell?.[1] ?? t.err)} · ${t.seenBy} sensor${t.seenBy === 1 ? '' : 's'} · ${t.kf?.n ?? 0} updates</dd>
    <dt>Light delay</dt><dd>${t.lag.toFixed(2)} s (you see where it was)</dd><dt>Telescope dwell</dt><dd>${t.teleDwell.toFixed(0)} s ${t.teleDwell >= 120 ? '(class inspected)' : ''}</dd><dt>Last seen</dt><dd>${((S.t - t.last)).toFixed(0)} s ago</dd></dl>
    <div class="row"><button data-act="tele" title="Point the selected ship's telescope at this contact (classification, fire control)">Cue telescope</button><button data-act="tab" data-arg="wpn">Salvo…</button><button data-act="intercept">Intercept (kick)</button></div>` : '';
  return `${det}<h3>Contacts (${list.length})</h3><p class="sub">Positions are light-delayed and noisy. Hostile needs evidence: a kick burn, weapons fire, a navy transponder or a telescope inspection.</p><table><tr><th>ID</th><th>Class</th><th>Ident</th><th>Q</th><th>Range</th><th>Error</th><th>Closest approach</th></tr>${rows}</table>`;
}

function fireHTML(): string {
  const s = selShip();
  if (!s || !S) return '<p class="sub">Select one of your ships.</p>';
  const T = S.tracks;
  const opts = (cur: number | null | undefined, missilesToo: boolean) => `<option value="">— none —</option>` + Object.values(T)
    .filter((tr) => tr.kind === 'ship' || (missilesToo && tr.kind === 'missile'))
    .sort((a, b) => dist(a.p, s.p) - dist(b.p, s.p)).slice(0, 40)
    .map((tr) => `<option value="${tr.id}" ${cur === tr.id ? 'selected' : ''}>T${tr.id} ${esc(tr.cls)} · ${identLabel(tr.ident)} · ${fD(dist(tr.p, s.p))}</option>`).join('');
  const modes: [string, string][] = [['auto', 'Auto (doctrine)'], ['manual', 'Manual target'], ['pd-self', 'Point defence: self'], ['pd-area', 'Point defence: area 300 km'], ['hold', 'Hold fire']];
  const rows = s.weapons.map((w, i) => {
    const d = w.def;
    if (d.kind === 'missiles') return `<tr><td>${esc(d.name)}</td><td colspan="2" class="sub">${w.ammo}/${d.cells} ${MISSILES[d.missile].name} — launched by salvo or strike below</td><td></td></tr>`;
    const rng = d.kind === 'laser' ? `useful to ${fD(laserReach(d.beamW * NAVIES[S!.player].tech.laserBeam, d.lambda, d.aperture))}` : d.kind === 'coilgun' ? `${fV(d.muzzle)} · ${w.ammo} slugs` : `${fD(d.range)} · ${w.ammo} rounds`;
    const allowed = modes.filter(([m]) => d.kind === 'coilgun' ? m === 'auto' || m === 'manual' || m === 'hold' : d.kind === 'flak' ? m !== 'auto' : true);
    return `<tr><td>${esc(d.name)}<div class="sub">${rng}</div></td>
      <td><select data-wm="${i}">${allowed.map(([m, n]) => `<option value="${m}" ${w.mode === m ? 'selected' : ''}>${n}</option>`).join('')}</select>
      ${w.mode === 'manual' ? `<select data-wt="${i}">${opts(w.assigned, d.kind !== 'coilgun')}</select>` : ''}</td>
      <td>${w.hp < 0.4 ? '<span class="bad">disabled</span>' : w.target != null ? `<span class="warn">T${w.target}</span>` : '<span class="sub">idle</span>'}</td></tr>`;
  }).join('');
  // strike planner (time on target across several ships)
  const t = selTrack();
  let strike = '<p class="sub">Select a target contact to plan a missile strike.</p>';
  if (t) {
    const shooters = S.ships.filter((x) => x.alive && x.weapons.some((w) => w.def.kind === 'missiles' && w.ammo > 0));
    const ests = shooters.map((x) => ({ x, e: strikeEstimate(null as never, x, t), ammo: x.weapons.filter((w) => w.def.kind === 'missiles').reduce((a, w) => a + w.ammo, 0) }));
    const earliest = S.t + Math.max(0, ...ests.filter((q) => strikeSel.has(q.x.id)).map((q) => q.e.tof));
    const warn = t.ident !== 'H' ? `<p class="bad">ROE: T${t.id} is ${identLabel(t.ident)}, not Hostile: launching is a violation.</p>` : '';
    const qwarn = t.err > 2e4 ? `<p class="warn">Track error ±${fD(t.err)} is more than the missiles can divert: get a fire-control track first.</p>` : '';
    strike = `<h3>Strike on T${t.id} ${esc(t.cls)}</h3>${warn}${qwarn}
    <table><tr><th></th><th>Ship</th><th>Missiles</th><th>Range</th><th>Flight</th></tr>${ests.map((q) => `<tr><td><input type="checkbox" data-sk="${q.x.id}" ${strikeSel.has(q.x.id) ? 'checked' : ''}></td><td>${esc(q.x.name)}</td><td>${q.ammo}</td><td>${fD(dist(q.x.p, t.p))}</td><td>${(q.e.tof / 60).toFixed(0)} min</td></tr>`).join('')}</table>
    <div class="row">Per ship <input id="sk-n" type="number" min="1" value="${strikeN}" style="width:56px"> · arrive at <input id="sk-t" type="number" step="0.05" value="${(Math.max(earliest, strikeT ?? 0) / 3600).toFixed(2)}" style="width:80px"> h (earliest ${(earliest / 3600).toFixed(2)})</div>
    <div class="row"><button data-act="strike" ${strikeSel.size ? '' : 'disabled'}>Schedule strike</button><button data-act="leak">Forecast leak</button></div>
    ${leakForecast ? `<p>Forecast for ${leakForecast.key} missiles against 3 point-defence looks at Ph 0.34: P(at least one leaker) <b>${pct(leakForecast.pAny)}%</b>, expected leakers ${leakForecast.mean.toFixed(1)}.</p>` : ''}
    <p class="sub">Missiles pace themselves to arrive together, release two decoys each inside 2,500 km and sprint. Lasers kill fast at short range: a strike that arrives in one wave saturates them.</p>`;
  }
  return `<h3>Fire control — ${esc(s.name)}</h3>
  <div class="row">ROE <span class="seg">${(['hold', 'tight', 'free'] as const).map((r) => `<button data-act="roe" data-arg="${r}" class="${s.roe === r ? 'on' : ''}">${r}</button>`).join('')}</span>
  <button data-act="decoyAuto" class="${s.autoDecoy ? 'on' : ''}" title="Drop decoys automatically when missiles are about to arrive">Auto decoys</button><button data-act="decoy" ${s.decoys ? '' : 'disabled'}>Drop decoy (${s.decoys})</button></div>
  <table><tr><th>Weapon</th><th>Mode / target</th><th>Engaging</th></tr>${rows}</table>
  ${strike}`;
}
/** Range at which a laser still beats the ablation threshold by a useful margin (2e7 W/m^2). */
function laserReach(beam: number, lambda: number, D: number): number {
  let lo = 1e3, hi = 1e8;
  for (let i = 0; i < 60; i++) { const m = Math.sqrt(lo * hi); if (laserIntensity(beam, lambda, D, m) > 2e7) lo = m; else hi = m; }
  return lo;
}
const strikeSel = new Set<number>();
let strikeN = 6;
let strikeT: number | null = null;

function designHTML(): string {
  const d = customDesigns[designCls] ?? DESIGNS[designCls];
  const side = ['Ridgeback', 'Kestrel', 'Mote'].includes(designCls) ? 'R' : designCls === 'Freighter' ? 'N' : 'B';
  const opts = Object.keys(DESIGNS).map((k) => `<option ${k === designCls ? 'selected' : ''}>${k}</option>`).join('');
  const num = (id: string, label: string, v: number, step: number, unit: string, scale = 1) => `<div class="row"><span class="lbl" style="width:150px">${label}</span><input data-dz="${id}" type="number" step="${step}" value="${+(v / scale).toFixed(4)}" style="width:90px"> ${unit}</div>`;
  const main = d.weapons.find((w) => w.kind === 'laser' && w.role === 'main') as Extract<Design['weapons'][number], { kind: 'laser' }> | undefined;
  return `<h3>Ship designer</h3><div class="row"><select id="dz-cls">${opts}</select><span class="sub">${side === 'N' ? 'Civil' : NAVIES[side as 'B' | 'R'].short}</span></div>
  <p class="sub">Change components; performance comes from physics (rocket equation, power and heat closure, diffraction). Changes apply to the next game.</p>
  <div class="row"><span class="lbl" style="width:150px">Hull size</span><select data-dz="hull">${['S', 'M', 'L', 'XL'].map((h) => `<option ${h === d.hull ? 'selected' : ''}>${h}</option>`).join('')}</select></div>
  ${d.fusion ? num('jet', 'Fusion jet power', d.fusion.jetW, 0.1, 'GW', 1e9) + num('fprop', 'Fusion propellant', d.fusion.propKg, 1, 't', 1e3) : ''}
  ${num('kthrust', 'Kick thrust', d.kick.thrust, 0.1, 'MN', 1e6)}${num('kprop', 'Kick propellant', d.kick.propKg, 1, 't', 1e3)}
  ${num('reactor', 'Reactor', d.reactorWe, 1, 'MW(e)', 1e6)}${num('rad', 'Radiators', d.radiatorM2, 10, 'm²')}${num('sink', 'Heat sink', d.sinkJ, 1, 'GJ', 1e9)}
  ${num('abow', 'Bow bulk armour', d.armour.bow.find((l) => l.kind === 'bulk')?.t ?? 0, 0.01, 'm')}${num('aside', 'Side bulk armour', d.armour.port.find((l) => l.kind === 'bulk')?.t ?? 0, 0.01, 'm')}
  ${main ? num('lp', 'Main laser beam', main.beamW, 0.5, 'MW', 1e6) + num('la', 'Main laser mirror', main.aperture, 0.1, 'm') : ''}
  ${num('tele', 'Telescope aperture', d.telescope, 0.1, 'm')}
  <div class="row"><button data-act="dzReset">Reset class</button></div>
  <div id="dz-stats">${designStats(d, side)}</div>`;
}
function designStats(d: Design, side: string): string {
  const D = derive(d, side === 'N' ? { fusionSpecW: 40e3, sensorAperture: 1, missileCost: 1, droneCost: 1, laserBeam: 1, datalink: 'hub' } : NAVIES[side as 'B' | 'R'].tech);
  const mb = Object.entries(D.massBreakdown).filter(([, v]) => v > 0).map(([k, v]) => `${k} ${(v / 1e3).toFixed(0)} t`).join(' · ');
  return `<h3>Derived</h3><dl class="kv"><dt>Mass</dt><dd>${(D.wetKg / 1e3).toFixed(0)} t wet, ${(D.dryKg / 1e3).toFixed(0)} t dry</dd>
  <dt>Transit</dt><dd>${fV(D.transitDv)} at ${fG(D.transitAccel)}</dd><dt>Kick</dt><dd>${fV(D.kickDv)} at ${fG(D.kickAccel)}</dd>
  <dt>Power</dt><dd>${fW(D.reactorWe)} supply, ${fW(D.powerDemandW)} weapon demand</dd><dt>Heat</dt><dd>${fW(D.wasteW)} in combat, ${fW(D.rejectW)} rejected; cold run ${(D.coldRunS / 3600).toFixed(1)} h</dd>
  <dt>IR signature</dt><dd>cold ${D.sigCold.toExponential(1)}, warm ${D.sigWarm.toExponential(1)}, burning ${D.sigBurn.toExponential(1)} W/sr</dd>
  <dt>Laser kill zone</dt><dd>${D.laserKillZone ? fD(D.laserKillZone) + ' (Lance in 10 s)' : '—'}</dd><dt>Cost</dt><dd><b>${D.cost}</b> points</dd></dl>
  <p class="sub">${esc(mb)}</p>${D.notes.map((n) => `<p class="warn">${esc(n)}</p>`).join('')}`;
}
function updateDesignStats(): void {
  const el = document.getElementById('dz-stats');
  if (!el) return;
  const d = customDesigns[designCls] ?? DESIGNS[designCls];
  const side = ['Ridgeback', 'Kestrel', 'Mote'].includes(designCls) ? 'R' : designCls === 'Freighter' ? 'N' : 'B';
  el.innerHTML = designStats(d, side);
}
function editDesign(field: string, val: string): void {
  const base = customDesigns[designCls] ?? DESIGNS[designCls];
  const d: Design = JSON.parse(JSON.stringify(base));
  const v = Number(val);
  const setBulk = (zones: Zone[], t: number) => { for (const z of zones) { const L = d.armour[z].find((l) => l.kind === 'bulk'); if (L) L.t = Math.max(0, t); else if (t > 0) d.armour[z].push({ kind: 'bulk' as ArmourKind, t }); } };
  switch (field) {
    case 'hull': if (['S', 'M', 'L', 'XL'].includes(val.toUpperCase())) d.hull = val.toUpperCase() as Design['hull']; break;
    case 'jet': if (d.fusion) d.fusion.jetW = Math.max(1e7, v * 1e9); break;
    case 'fprop': if (d.fusion) d.fusion.propKg = Math.max(0, v * 1e3); break;
    case 'kthrust': d.kick.thrust = Math.max(1e4, v * 1e6); break;
    case 'kprop': d.kick.propKg = Math.max(0, v * 1e3); break;
    case 'reactor': d.reactorWe = Math.max(1e5, v * 1e6); break;
    case 'rad': d.radiatorM2 = Math.max(0, v); break;
    case 'sink': d.sinkJ = Math.max(1e8, v * 1e9); break;
    case 'abow': setBulk(['bow'], v); break;
    case 'aside': setBulk(['port', 'stbd'], v); break;
    case 'lp': for (const w of d.weapons) if (w.kind === 'laser' && w.role === 'main') w.beamW = Math.max(1e5, v * 1e6); break;
    case 'la': for (const w of d.weapons) if (w.kind === 'laser' && w.role === 'main') w.aperture = Math.max(0.2, v); break;
    case 'tele': d.telescope = Math.max(0.1, v); break;
  }
  customDesigns[designCls] = d;
  updateDesignStats();
}

function objHTML(): string {
  if (!S) return '';
  if (S.scenario === 'escort') {
    const fr = S.ships.find(() => false);
    void fr;
    const sc = S.score.detail.slice(-10).reverse().map((d) => `<tr><td class="sub">${fT(d.t)}</td><td>${d.pts > 0 ? '+' : ''}${d.pts}</td><td>${esc(d.why)}</td></tr>`).join('');
    return `<h3>First Watch (tutorial)</h3><p>${esc(S.brief)}</p><dl class="kv"><dt>Time left</dt><dd>${((S.endT - S.t) / 3600).toFixed(1)} h</dd><dt>Boarding</dt><dd>${S.flags.board ? `<span class="bad">${Math.round(S.flags.board / 60)} of 15 min</span>` : 'none'}</dd></dl>
    ${interrupts.length ? `<h3>Interrupts</h3><table>${interrupts.slice(0, 8).map((x) => `<tr><td class="sub">${fT(x.t)}</td><td>${esc(x.why)}</td></tr>`).join('')}</table>` : ''}<h3>Scoring</h3><table>${sc}</table>`;
  }
  const depot = S.structs.find((x) => x.kind === 'depot')!;
  const own = S.ships.filter((s) => s.alive);
  const near = own.filter((s) => dist(s.p, depot.p) < 5e6).length;
  const hostNear = Object.values(S.tracks).filter((t) => t.kind === 'ship' && t.ident === 'H' && dist(t.p, depot.p) < 5e6).length;
  // timeline: predicted closest approaches with hostile tracks, scheduled events
  const ev: [number, string][] = [];
  for (const s of own) for (const tr of Object.values(S.tracks)) {
    if (tr.kind !== 'ship' || (tr.ident !== 'H' && tr.ident !== 'S')) continue;
    const [tca, dca] = closestApproach([tr.p[0] - s.p[0], tr.p[1] - s.p[1], 0], [tr.v[0] - s.v[0], tr.v[1] - s.v[1], 0]);
    if (tca > 0 && tca < 24 * 3600 && dca < 2e7) ev.push([S.t + tca, `${s.name} ↔ T${tr.id} ${tr.cls}: ${fD(dca)}`]);
  }
  for (const s of own) if (s.order.type === 'transfer' || (s.order.type === 'doctrine' && s.auto.type === 'transfer')) { const o = (s.order.type === 'transfer' ? s.order : s.auto) as Extract<Order, { type: 'transfer' }>; ev.push([o.arrive, `${s.name} arrives at ${refName(o.ref)}`]); }
  ev.push([S.endT, 'Scenario ends']);
  ev.sort((a, b) => a[0] - b[0]);
  const tl = ev.slice(0, 14).map(([t, m]) => `<tr><td class="sub">${fT(t)}</td><td>${esc(m)}</td></tr>`).join('');
  const sc = S.score.detail.slice(-12).reverse().map((d) => `<tr><td class="sub">${fT(d.t)}</td><td style="color:${NAVIES[d.side].color}">${d.pts > 0 ? '+' : ''}${d.pts}</td><td>${esc(d.why)}</td></tr>`).join('');
  return `<h3>Lagrange Watch</h3><p>${esc(S.brief)}</p>
  <dl class="kv"><dt>Depot</dt><dd>${depot.hp.toFixed(0)}% · your armed ships within 5,000 km: ${near} · hostile: ${hostNear}</dd><dt>Control</dt><dd>${NAVIES.B.short} ${S.control.B} h · ${NAVIES.R.short} ${S.control.R} h</dd>
  <dt>Time left</dt><dd>${((S.endT - S.t) / 3600).toFixed(1)} h</dd><dt>Score</dt><dd>${S.score.B} : ${S.score.R}</dd></dl>
  ${interrupts.length ? `<h3>Interrupts</h3><table>${interrupts.slice(0, 8).map((x) => `<tr><td class="sub">${fT(x.t)}</td><td>${esc(x.why)}</td></tr>`).join('')}</table>` : ''}
  <h3>Timeline (predicted)</h3><table>${tl}</table><h3>Recent scoring</h3><table>${sc}</table>`;
}

function logHTML(): string {
  if (!S) return '';
  return '<div class="log">' + S.log.slice(-80).reverse().map((l) => `<p class="${l.kind === 'kill' ? 'bad' : l.kind === 'roe' ? 'warn' : l.kind === 'event' ? 'good' : ''}"><span class="t">${fT(l.t)}</span>${esc(l.msg)}</p>`).join('') + '</div>';
}

// ------------------------------------------------------------ actions
function act(a: string, arg?: string): void {
  if (!S) return;
  const s = selShip();
  const t = selTrack();
  switch (a) {
    case 'tab': setTab(arg!); return;
    case 'selShip': sel = { kind: 'ship', id: Number(arg) }; planPath = []; planResult = null; renderPane(true); return;
    case 'selTrack': sel = { kind: 'track', id: Number(arg) }; renderPane(true); return;
    case 'speed': host.send({ type: 'speed', x: Number(arg) }); return;
  }
  if (S.over && !['startTutorial', 'startLagrange', 'tutHide', 'newGame', 'save', 'load', 'exportReplay', 'replay', 'dzReset'].includes(a)) return;
  switch (a) {
    case 'doctrine': if (s) send({ c: 'order', ship: s.id, order: { type: 'doctrine' } }); break;
    case 'coast': if (s) send({ c: 'order', ship: s.id, order: { type: 'coast' } }); break;
    case 'evade': if (s) send({ c: 'order', ship: s.id, order: { type: 'evade' } }); break;
    case 'decoy': if (s) send({ c: 'decoy', ship: s.id }); break;
    case 'roe': if (s) send({ c: 'roe', ship: s.id, roe: arg as Ship['roe'] }); break;
    case 'rad': if (s) send({ c: 'emcon', ship: s.id, radiators: !s.radiators }); break;
    case 'lidar': if (s) send({ c: 'emcon', ship: s.id, lidar: !s.lidar }); break;
    case 'xpdr': if (s) send({ c: 'emcon', ship: s.id, transponder: !s.transponder }); break;
    case 'fireAt': if (s) { const lastSel = lastTrackSel; send({ c: 'fire', ship: s.id, weapon: Number(arg), target: lastSel }); toast(lastSel != null ? `Weapon assigned to T${lastSel}` : 'Weapon back to automatic'); } break;
    case 'tele': if (lastShipSel != null && t) send({ c: 'tele', ship: lastShipSel, track: t.id }); break;
    case 'intercept': if (lastShipSel != null && t) { send({ c: 'order', ship: lastShipSel, order: { type: 'hold', ref: { kind: 'track', id: t.id }, drive: 'kick' } }); toast('Intercepting on the kick stage'); } break;
    case 'strike': {
      if (lastTrackSel == null || !strikeSel.size) break;
      strikeN = Number(($('#sk-n') as HTMLInputElement).value) || 1;
      const tot = Number(($('#sk-t') as HTMLInputElement).value) * 3600;
      strikeT = tot;
      const ships = [...strikeSel];
      send({ c: 'strike', ship: ships[0], ships, target: lastTrackSel, perShip: strikeN, tot });
      toast(`Strike scheduled: ${ships.length} ships × ${strikeN}, arriving ${fT(tot)}`); break;
    }
    case 'leak': { const n = (Number(($('#sk-n') as HTMLInputElement | null)?.value) || 6) * Math.max(1, strikeSel.size); host.send({ type: 'leak', n, ph: 0.34, volleys: 3, id: n }); break; }
    case 'decoyAuto': if (s) send({ c: 'decoyAuto', ship: s.id, on: !s.autoDecoy }); break;
    case 'plan': {
      if (!s) break;
      const v = ($('#pl-dest') as HTMLSelectElement).value;
      const [k, id] = v.split(':');
      const ref: RefPoint = k === 'lp' ? { kind: 'lpoint', point: id as LPoint } : k === 'tr' ? { kind: 'track', id: Number(id) } : { kind: 'ent', id: Number(id), offset: k === 'st' ? [0, 3e5, 0] : [2e5, 0, 0] };
      planReq++;
      host.send({ type: 'plan', ship: s.id, ref, hours: planHours(), drive: ($('#pl-drive') as HTMLSelectElement).value as DriveSel, id: planReq });
      break;
    }
    case 'planExec': if (s && planResult) { send({ c: 'order', ship: s.id, order: planResult.order }); toast('Transfer ordered'); planPath = []; planResult = null; renderPane(true); } break;
    case 'planClear': planPath = []; planResult = null; renderPane(true); break;
    case 'engage': if (s && lastTrackSel != null) { engReq++; engReport = null; host.send({ type: 'engage', ship: s.id, track: lastTrackSel, mode: ($('#en-mode') as HTMLSelectElement).value as 'pass' | 'standoff', standoff: Number(($('#en-so') as HTMLInputElement).value) * 1e3, drive: ($('#en-drive') as HTMLSelectElement).value as DriveSel, id: engReq }); toast('Computing intercept options…'); } break;
    case 'engCommit': if (s && engReport) { const o = engReport.options[Number(arg)]; send({ c: 'order', ship: s.id, order: o.order }); toast(`Intercept ordered: meet in ${o.hours} h, ${fV(o.dv)}`); engReport = null; renderPane(true); } break;
    case 'nodeAdd': if (s) { node = { ship: s.id, dtH: Number(($('#nd-h') as HTMLInputElement).value) || 1, pro: Number(($('#nd-p') as HTMLInputElement).value) || 0, nor: Number(($('#nd-n') as HTMLInputElement).value) || 0, drive: ($('#nd-d') as HTMLSelectElement).value as DriveSel }; renderPane(true); } break;
    case 'nodeClear': node = null; renderPane(true); break;
    case 'nodeExec': {
      const g = nodeGeom();
      if (!g || !node || g.mag <= 0) break;
      send({ c: 'order', ship: node.ship, order: { type: 'node', t: g.tN, dir: [g.dv[0] / g.mag, g.dv[1] / g.mag, 0], dv: g.mag, drive: node.drive } });
      toast(`Node set for ${fT(g.tN)}: ${fV(g.mag)}`); node = null; renderPane(true); break;
    }
    case 'burn': {
      if (!s) break;
      const mode = ($('#bn-dir') as HTMLSelectElement).value, dv = Number(($('#bn-dv') as HTMLInputElement).value);
      const vv = hyp(s.v[0], s.v[1]) || 1, rr = hyp(s.p[0], s.p[1]) || 1;
      let dir: V3 = [s.v[0] / vv, s.v[1] / vv, 0];
      if (mode === 'retro') dir = [-dir[0], -dir[1], 0];
      if (mode === 'out') dir = [s.p[0] / rr, s.p[1] / rr, 0];
      if (mode === 'in') dir = [-s.p[0] / rr, -s.p[1] / rr, 0];
      if (mode === 'moon') { const m = moonPos(S.t); const d = hyp(m[0] - s.p[0], m[1] - s.p[1]); dir = [(m[0] - s.p[0]) / d, (m[1] - s.p[1]) / d, 0]; }
      if ((mode === 'sel' || mode === 'away') && lastTrackSel != null) { const tr = S.tracks[String(lastTrackSel)]; if (tr) { const d = dist(tr.p, s.p); dir = [(tr.p[0] - s.p[0]) / d, (tr.p[1] - s.p[1]) / d, 0]; if (mode === 'away') dir = [-dir[0], -dir[1], 0]; } }
      send({ c: 'order', ship: s.id, order: { type: 'burn', dir, dv, drive: ($('#bn-drive') as HTMLSelectElement).value as DriveSel } });
      break;
    }
    case 'holdDepot': { const dep = S.structs.find((x) => x.kind === 'depot')!; if (s) send({ c: 'order', ship: s.id, order: { type: 'hold', ref: { kind: 'ent', id: dep.id, offset: [-2e5, 2e5, 0] }, drive: 'transit' } }); break; }
    case 'holdHere': {
      if (!s) break;
      const [l1] = lpoint('L1', S.t);
      const a = -moonAngle(S.t), c = Math.cos(a), sn = Math.sin(a);
      const d: V3 = [s.p[0] - l1[0], s.p[1] - l1[1], 0];
      send({ c: 'order', ship: s.id, order: { type: 'hold', ref: { kind: 'lpoint', point: 'L1', offset: [c * d[0] - sn * d[1], sn * d[0] + c * d[1], 0] }, drive: 'transit' } });
      break;
    }
    case 'dzReset': delete customDesigns[designCls]; renderPane(true); break;
    case 'tutHide': tutHidden = true; renderPane(true); break;
    case 'tutNext': tutStep = Math.min(STEPS.length - 1, tutStep + 1); renderPane(true); break;
    case 'tutPrev': tutStep = Math.max(0, tutStep - 1); renderPane(true); break;
    case 'startTutorial': startScenario('escort'); break;
    case 'startLagrange': startScenario('lagrange'); break;
    case 'newGame': newGame(); break;
    case 'save': host.send({ type: 'save' }); break;
    case 'exportReplay': host.send({ type: 'exportReplay' }); break;
    case 'load': pickFile((txt) => host.send({ type: 'load', json: txt })); break;
    case 'replay': pickFile((txt) => host.send({ type: 'replay', json: txt })); break;
  }
}
let lastShipSel: number | null = null, lastTrackSel: number | null = null;

function setTab(t: string): void {
  tab = t;
  document.querySelectorAll<HTMLButtonElement>('#stabs button').forEach((b) => b.classList.toggle('on', b.dataset.tab === t));
  document.querySelectorAll('#spane > .wb').forEach((el) => el.classList.toggle('act', el.id === 'b-' + t));
  renderPane(true);
}

function toast(msg: string, bad = false): void {
  const el = $('#toast');
  el.textContent = msg; el.style.display = 'block'; el.style.borderColor = bad ? 'var(--h)' : 'var(--u)';
  toastT = performance.now() + 3500;
}

// ------------------------------------------------------------ tutorial guide
interface Step { title: string; body: string; done: () => boolean }
let tutStep = 0;
let tutHidden = false;
const tutTrack = (): Track | undefined => S ? Object.values(S.tracks).find((t) => t.kind === 'ship' && t.ident !== 'N' && t.ident !== 'D') : undefined;
const escortShip = (): Ship | undefined => S?.ships.find((x) => x.id === S!.flags.escortShip);
const STEPS: Step[] = [
  { title: 'Your ship', body: 'You command the frigate <b>Halyard</b> (blue arrow). Click it on the map, or press Tab. The <b>Ship</b> tab shows its two drives: a fusion drive that pushes at a few thousandths of a g for days, and a kick stage that gives almost 2 g for under a kilometre per second of Δv.', done: () => lastShipSel === S?.flags.escortShip },
  { title: 'Turns', body: 'Time here is turn-based, as in Aurora: the <b>+30 s … +1 day</b> buttons run the clock until the time is up or something happens. Press <b>+5 min</b> (Enter repeats the last turn). The tanker <b>Marigold</b> is the green diamond near you: a neutral.', done: () => (S?.t ?? 0) >= 300 },
  { title: 'An unknown contact', body: 'Open <b>Contacts</b> (key N). Besides Marigold there is a contact with no transponder, off the lane toward the Moon. Select it. Its position is an <b>error ellipse</b>: a passive sensor measures angles, not range, so one sensor alone leaves it long along the line of sight.', done: () => { const t = tutTrack(); return !!t && lastTrackSel === t.id; } },
  { title: 'Classify it', body: 'With Halyard and the contact selected, press <b>Cue telescope</b> in Contacts. The narrow telescope is far more sensitive along a known bearing; after about two minutes of dwell it reveals the class. Advance in short turns (+30 s).', done: () => { const t = tutTrack(); return !!t && (t.teleDwell >= 120 || t.ident === 'H'); } },
  { title: 'Wait for its move', body: 'Under strict rules of engagement you may not fire on it yet: it is not identified <b>Hostile</b>. Advance <b>+1 h</b>. The clock stops by itself when something changes — watch the toast at the top. A burn on a military kick stage or a racing drive is evidence; a weapon launch certainly is.', done: () => { const t = tutTrack(); return !!t && t.ident === 'H' || (S?.t ?? 0) > 2 * 3600; } },
  { title: 'Plan the intercept', body: 'It is chasing Marigold. Open <b>Plan</b> (P): the <b>engagement planner</b> lists intercept options against the selected contact for the next day — Δv against your budget, the passing speed, and how long each side spends inside the other\'s useful laser range (the closing speed decides it). Compute options; commit one if you like, or press <b>Doctrine</b> in the Ship tab and Halyard will place itself between Marigold and the threat.', done: () => !!engReport || (escortShip()?.order.type ?? 'doctrine') !== 'doctrine' || (S?.t ?? 0) > 4.5 * 3600 },
  { title: 'Fire control', body: 'Open <b>Fire</b> (M). Set the PD laser to <b>Point defence: area 300 km</b> so it also shoots missiles aimed at Marigold. Set the coilgun to <b>Manual</b> and pick the contact: a spinal gun fires only when the ship points at the target, and at 1,000 km a target dodging on its kick stage moves farther than the ship is long during the slug\'s flight (the dodge cone).', done: () => !!escortShip()?.weapons.some((w) => w.mode === 'pd-area') },
  { title: 'Strike', body: 'In <b>Fire</b>, with the contact selected: tick Halyard under <b>Strike</b>, choose 3 missiles and press <b>Schedule strike</b>. The missiles pace themselves to arrive at the time you set; each releases two decoys and sprints when it gets close. Forecast the leak to see how saturation works against point defence.', done: () => (S?.stats['launch:B:lance'] ?? 0) > 0 || (S?.sched ?? 0) > 0 || (S?.t ?? 0) > 6 * 3600 },
  { title: 'Bring her home', body: 'Keep Halyard within <b>1,000 km</b> of Marigold: an armed escort that close makes boarding impossible. She brakes harder than your fusion drive can, so use the kick stage (Plan → Hold, or Doctrine) to stay with her. The mass driver on the Moon may send drones after her: keep point defence in area mode. Advance until Marigold docks at the depot.', done: () => !!S?.over },
];
function tutHTML(): string {
  if (!S || S.scenario !== 'escort' || tutHidden) return '';
  while (tutStep < STEPS.length - 1 && STEPS[tutStep].done()) tutStep++;
  const st = STEPS[tutStep];
  const fr = S.flags.marigold ? S.tracks[String(S.flags.marigold)] : undefined;
  const h = escortShip();
  const gap = fr && h ? dist(fr.p, h.p) : 0;
  return `<div class="th"><b>Tutorial ${tutStep + 1}/${STEPS.length}: ${st.title}</b><button data-act="tutHide" title="Hide the tutorial">✕</button></div>
  <p>${st.body}</p>
  <div class="row"><button data-act="tutPrev" ${tutStep ? '' : 'disabled'}>◀</button><button data-act="tutNext">Skip ▶</button>
  ${h && fr ? `<span class="sub">Halyard–Marigold ${fD(gap)}${gap < 1e6 ? ' <span class="good">(guarding)</span>' : ' <span class="bad">(too far to guard)</span>'}${S.flags.board ? ` · <span class="bad">boarding ${Math.round(S.flags.board / 60)} of 15 min</span>` : ''}</span>` : ''}</div>`;
}

// ------------------------------------------------------------ files
async function saveFile(name: string, data: string): Promise<void> {
  try {
    if (downloads) { await downloads.save({ filename: name, data }); toast(`Saved ${name}`); return; }
  } catch { /* fall back to a link */ }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([data], { type: 'application/json' }));
  a.download = name; a.click();
  toast(`Saved ${name}`);
}
function pickFile(cb: (txt: string) => void): void {
  const inp = document.createElement('input');
  inp.type = 'file'; inp.accept = '.json,application/json';
  inp.onchange = () => { const f = inp.files?.[0]; if (f) f.text().then(cb); };
  inp.click();
}

// ------------------------------------------------------------ windows, briefing, debrief
function winOpen(id: string): void {
  const w = document.getElementById('w-' + id)!;
  w.classList.add('open');
  const b = w.querySelector('.wb')!;
  b.innerHTML = id === 'db' ? dbHTML() : gameHTML();
}
function dbHTML(): string {
  const rows = Object.values(DESIGNS).map((d) => {
    const side = ['Ridgeback', 'Kestrel', 'Mote'].includes(d.cls) ? 'R' : d.cls === 'Freighter' ? 'N' : 'B';
    const D = derive(d, side === 'N' ? { fusionSpecW: 40e3, sensorAperture: 1, missileCost: 1, droneCost: 1, laserBeam: 1, datalink: 'hub' } : NAVIES[side as 'B' | 'R'].tech);
    return `<tr><td><b>${d.cls}</b><div class="sub">${esc(d.role)}</div></td><td>${side === 'N' ? 'Civil' : NAVIES[side as 'B' | 'R'].short}</td><td>${(D.wetKg / 1e3).toFixed(0)} t</td><td>${fV(D.transitDv)}<div class="sub">${fG(D.transitAccel)}</div></td><td>${fV(D.kickDv)}<div class="sub">${fG(D.kickAccel)}</div></td><td>${D.laserKillZone ? fD(D.laserKillZone) : '—'}</td><td>${D.sigWarm.toExponential(1)}</td><td>${D.cost}</td></tr>`;
  }).join('');
  const ms = Object.values(MISSILES).map((m) => `<tr><td>${m.name}</td><td>${m.mass} kg</td><td>${fV(m.dv)}</td><td>${(m.accel / G0).toFixed(0)} g</td><td>${m.warhead === 'htk' ? 'hit-to-kill' : `${m.fragments} × ${m.fragKg * 1000} g fragments`}</td><td>${(m.shieldJm2 / 1e9).toFixed(1)} GJ/m²</td></tr>`).join('');
  return `<h3>Classes</h3><table><tr><th>Class</th><th>Navy</th><th>Mass</th><th>Transit</th><th>Kick</th><th>Laser zone</th><th>Warm IR (W/sr)</th><th>Cost</th></tr>${rows}</table>
  <h3>Missiles (kinetic, no nuclear warheads)</h3><table><tr><th>Missile</th><th>Mass</th><th>Δv</th><th>Accel</th><th>Warhead</th><th>Nose shield</th></tr>${ms}</table>
  <h3>Navies</h3>${(['B', 'R'] as const).map((k) => `<p><b style="color:${NAVIES[k].color}">${NAVIES[k].name}</b> — ${NAVIES[k].doctrine}. ${esc(NAVIES[k].blurb)}</p>`).join('')}
  <h3>Physics notes</h3><p class="sub">Laser spot radius 1.22 λR/D plus 40 nrad jitter; surfaces re-radiate below ${fW(ABLATION_THRESHOLD)}/m² so lasers lose effect with range. Coilgun dodge cone ½·a·t². IR detection range √(I / (SNR·NEI)); planetary disks add clutter (Earth ×20, Moon ×8), the Sun's glare ×300. Every observation is light-delayed.</p>`;
}
function gameHTML(): string {
  const seed = S?.seed ?? 1;
  return `<h3>New game</h3><div class="row">Scenario <select id="g-scen"><option value="lagrange">Lagrange Watch (48 h)</option><option value="escort" ${S?.scenario === 'escort' ? 'selected' : ''}>Tutorial: First Watch (escort, 10 h)</option></select></div><div class="row">Seed <input id="g-seed" type="number" value="${seed}" style="width:90px"><button data-act="rndSeed">🎲</button></div>
  <div class="row">Play as <select id="g-side"><option value="B">${NAVIES.B.short} (defend)</option><option value="R">${NAVIES.R.short} (attack)</option></select></div>
  <div class="row">Meridian plan <select id="g-coa"><option value="">Hidden (random)</option>${Object.entries(COAS).map(([k, v]) => `<option value="${k}">${esc(v.name)}</option>`).join('')}</select></div>
  <p class="sub">Custom designs from the Design tab: ${Object.keys(customDesigns).length ? esc(Object.keys(customDesigns).join(', ')) : 'none'}.</p>
  <div class="row"><button class="big" data-act="newGame">Start</button></div>
  <h3>Interrupts (turn-based time)</h3><p class="sub">The +30 s … +1 day buttons run until the time is up or one of these happens.</p>
  <div class="row">${(['contact', 'launch', 'hit', 'arrival', 'event'] as const).map((k) => `<label><input type="checkbox" data-irq="${k}" ${S?.irq?.[k] !== false ? 'checked' : ''}> ${({ contact: 'new contact', launch: 'missile launch', hit: 'own ship hit', arrival: 'arrival or burn done', event: 'kills, ROE and events' })[k]}</label>`).join(' ')}</div>
  <h3>Save, load, replay</h3><div class="row"><button data-act="save">Save game</button><button data-act="load">Load game…</button></div>
  <div class="row"><button data-act="exportReplay" title="Seed plus your orders: replays exactly">Export replay</button><button data-act="replay">Watch replay…</button></div>
  <p class="sub">Engine: ${host.mode === 'worker' ? 'Web Worker' : 'main thread'} · deterministic maths, so a seed plus orders always replays the same battle.</p>`;
}
function startScenario(sc: 'escort' | 'lagrange'): void {
  trails.clear(); sel = null; debriefShown = false; planPath = []; planResult = null; S = null; tutStep = 0; tutHidden = false; interrupts.length = 0; lastShipSel = null; lastTrackSel = null; engReport = null; node = null;
  host.send({ type: 'new', seed: Math.floor(Math.random() * 1e6), player: 'B', scenario: sc, designs: customDesigns });
  $('#ov').classList.remove('show');
  setTimeout(showBrief, 200);
}
function newGame(): void {
  const scen = ((document.getElementById('g-scen') as HTMLSelectElement | null)?.value ?? 'lagrange') as 'escort' | 'lagrange';
  tutStep = 0; tutHidden = false; interrupts.length = 0; lastShipSel = null; lastTrackSel = null; engReport = null; node = null;
  const seed = Number((document.getElementById('g-seed') as HTMLInputElement | null)?.value ?? Math.floor(Math.random() * 1e6));
  const player = ((document.getElementById('g-side') as HTMLSelectElement | null)?.value ?? 'B') as 'B' | 'R';
  const coa = ((document.getElementById('g-coa') as HTMLSelectElement | null)?.value || undefined) as CoaId | undefined;
  trails.clear(); sel = null; debriefShown = false; planPath = []; planResult = null; S = null;
  host.send({ type: 'new', seed, player, coa, designs: customDesigns, scenario: scen });
  document.querySelectorAll('.win').forEach((w) => w.classList.remove('open'));
  setTimeout(showBrief, 200);
}
function showBrief(): void {
  if (!S) { setTimeout(showBrief, 100); return; }
  const ov = $('#ov');
  const tut = S.scenario === 'escort';
  ov.innerHTML = `<div class="card"><h1>${tut ? 'First Watch' : 'Lagrange Watch'}</h1><p class="sub">SpaceOps v0.3 · ${tut ? 'tutorial · ' : ''}cislunar space, the 2250s · seed ${S.seed}</p>
  <p>${esc(S.brief)}</p>
  <h2>How it works</h2><ul>
  <li>Time is <b>turn-based</b>: +30 s … +1 day run until the time is up or something happens (a new contact, a launch, a hit, an arrival). Continuous speeds are there too.</li>
  <li>Your ships fly their <b>doctrine</b> until you give an order. Plan intercepts in the <b>Plan</b> tab (engagement planner, maneuver nodes) and run your weapons by hand in the <b>Fire</b> tab.</li>
  <li><b>Fusion drives</b> push at milli-g: moves take many hours and their plumes are seen across cislunar space. <b>Kick stages</b> give about a g for a few hundred m/s: spend them on dodges and intercepts.</li>
  <li>The map is in the <b>rotating frame</b> (Earth–Moon line fixed), so L-points stand still. Contacts are light-delayed and uncertain; the Moon hides what is behind it.</li>
  <li>Hold the depot within 5,000 km. Strict ROE: only contacts identified Hostile may be engaged.</li></ul>
  <p class="sub">Keys: Space pause · 1–6 speed · B side bar · Tab cycle ships · wheel zoom · drag pan · Shift-drag ruler · R rotating/inertial frame.</p>
  <div class="row"><button class="big on" id="go">${tut ? 'Begin the tutorial' : 'Begin (paused)'}</button>${tut ? '<button data-act="startLagrange">Skip to Lagrange Watch</button>' : '<button data-act="startTutorial">Play the tutorial first</button>'}</div></div>`;
  ov.classList.add('show');
  $('#go').onclick = () => { ov.classList.remove('show'); setTab(tut ? 'ship' : 'obj'); };
}
function showDebrief(): void {
  if (!S || !S.truth) return;
  debriefShown = true;
  const P = S.player, E = P === 'B' ? 'R' : 'B';
  const rows = S.truth.ships.filter((s) => s.side === E).map((s) => {
    const tr = S!.truth!.tracksAtEnd[String(s.id)];
    return `<tr><td>${esc(s.name)}</td><td>${esc(s.cls)}</td><td>${s.alive ? 'survived' : '<span class="bad">destroyed</span>'}</td><td class="sub">${tr ? `${identLabel(tr.ident)} · ${esc(tr.cls)} · ±${fD(tr.err)}` : 'not tracked at the end'}</td></tr>`;
  }).join('');
  const st = S.stats;
  const k = (x: string) => Math.round(st[x] ?? 0);
  const ov = $('#ov');
  ov.innerHTML = `<div class="card"><h1>After-action review</h1><p><b>${esc(S.result)}</b></p>
  ${S.scenario === 'escort' ? '<p>First Watch: you escorted Marigold against a boarding cutter. Try Lagrange Watch next (Game → New game).</p>' : ''}<p ${S.scenario === 'escort' ? 'hidden' : ''}>The Meridian plan was: <b>${esc(COAS[S.coa as CoaId]?.name ?? S.coa)}</b>. ${P === 'B' ? `Your intelligence said: ${esc(COAS[S.intel as CoaId]?.name ?? '')}${S.intel === S.coa ? ' (correct)' : ' (wrong)'}.` : ''}</p>
  <h2>Truth vs picture</h2><table><tr><th>Enemy ship</th><th>Class</th><th>Fate</th><th>What you believed at the end</th></tr>${rows}</table>
  <h2>Exchange</h2><p>Missiles launched: ${NAVIES.B.short} ${k('launch:B:lance') + k('launch:B:sparrow')}, ${NAVIES.R.short} ${k('launch:R:lance') + k('launch:R:sparrow')}. Missiles and decoys killed by point defence: ${NAVIES.B.short} ${k('pdLaser:B') + k('flak:B')}, ${NAVIES.R.short} ${k('pdLaser:R') + k('flak:R')}. Hits: ${NAVIES.B.short} ${k('htk:B') + k('frag:B') + k('slugHit:B')}, ${NAVIES.R.short} ${k('htk:R') + k('frag:R') + k('slugHit:R')}.</p>
  <h2>Scoring</h2><table>${S.score.detail.filter((d) => Math.abs(d.pts) > 10).map((d) => `<tr><td class="sub">${fT(d.t)}</td><td style="color:${NAVIES[d.side].color}">${d.pts > 0 ? '+' : ''}${d.pts}</td><td>${esc(d.why)}</td></tr>`).join('')}</table>
  <div class="row"><button class="big" id="dbx">Close</button><button data-act="exportReplay">Export replay</button><button data-win="set">New game…</button></div></div>`;
  ov.classList.add('show');
  $('#dbx').onclick = () => ov.classList.remove('show');
}

// ------------------------------------------------------------ input
function pick(px: number, py: number): typeof sel {
  if (!S) return null;
  let best: typeof sel = null, bd = 14;
  const test = (p: V3, s: typeof sel) => { const [x, y] = scr(p); const d = hyp(x - px, y - py); if (d < bd) { bd = d; best = s; } };
  for (const s of S.ships) if (s.alive) test(s.p, { kind: 'ship', id: s.id });
  for (const k in S.tracks) test(S.tracks[k].p, { kind: 'track', id: S.tracks[k].id });
  for (const st of S.structs) test(st.p, { kind: 'struct', id: st.id });
  return best;
}

function setupInput(): void {
  const c = cv();
  let drag: { x: number; y: number; cx: number; cy: number; moved: boolean; ruler: boolean } | null = null;
  c.addEventListener('mousedown', (e) => {
    const g = nodeGeom();
    if (g) for (const w of ['pro', 'nor'] as const) { const [hx, hy] = handlePos(g, w); if (hyp(hx - e.offsetX, hy - e.offsetY) < 10) { nodeDrag = w; return; } }
    drag = { x: e.clientX, y: e.clientY, cx: view.cx, cy: view.cy, moved: false, ruler: e.shiftKey || rulerMode };
    if (drag.ruler) { const p = unscr(e.offsetX, e.offsetY); ruler = { a: p, b: p }; }
  });
  window.addEventListener('mousemove', (e) => {
    if (nodeDrag && node) {
      const g = nodeGeom();
      if (!g) return;
      const r = c.getBoundingClientRect();
      const [x, y] = scr(g.pN, g.tN);
      const [dx, dy] = scrDir(nodeDrag === 'pro' ? g.u : g.n, g.tN);
      const along = (e.clientX - r.left - x) * dx + (e.clientY - r.top - y) * dy;
      const v = Math.round(((along - HANDLE_PX) * MPS_PER_PX) / 5) * 5;
      if (nodeDrag === 'pro') node.pro = v; else node.nor = v;
      const inp = document.getElementById(nodeDrag === 'pro' ? 'nd-p' : 'nd-n') as HTMLInputElement | null;
      if (inp) inp.value = String(v);
      const rr = document.getElementById('nd-res'); if (rr) rr.innerHTML = nodeReadout();
      return;
    }
    if (!drag) {
      const r = c.getBoundingClientRect();
      if (e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom) hover(e.clientX - r.left, e.clientY - r.top, e.clientX, e.clientY);
      return;
    }
    const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
    if (Math.abs(dx) + Math.abs(dy) > 3) drag.moved = true;
    if (drag.ruler && ruler) { const r = c.getBoundingClientRect(); ruler.b = unscr(e.clientX - r.left, e.clientY - r.top); return; }
    view.cx = drag.cx - dx / view.scale; view.cy = drag.cy + dy / view.scale; view.follow = false;
  });
  window.addEventListener('mouseup', (e) => {
    if (nodeDrag) { nodeDrag = null; return; }
    if (drag && !drag.moved && !drag.ruler && e.target === c) {
      const p = pick(e.offsetX, e.offsetY);
      sel = p;
      if (p?.kind === 'ship') { lastShipSel = p.id; planPath = []; planResult = null; if (tab !== 'plan' && tab !== 'wpn') setTab('ship'); }
      if (p?.kind === 'track') { lastTrackSel = p.id; engReport = null; if (tab !== 'wpn' && tab !== 'plan') setTab('cont'); }
      if (!p) ruler = null;
      renderPane(true);
    }
    if (drag?.ruler) rulerMode = false;
    drag = null;
  });
  c.addEventListener('wheel', (e) => {
    e.preventDefault();
    const before = unscr(e.offsetX, e.offsetY);
    view.scale *= Math.exp(-e.deltaY * 0.0015);
    view.scale = Math.max(1e-10, Math.min(1e-2, view.scale));
    const after = unscr(e.offsetX, e.offsetY);
    const b = toView(before), a = toView(after);
    view.cx += b[0] - a[0]; view.cy += b[1] - a[1];
  }, { passive: false });
  document.addEventListener('click', (e) => {
    const el = (e.target as HTMLElement).closest<HTMLElement>('[data-act],[data-win],[data-tab],[data-s],[data-l],[data-adv]');
    if (!el) return;
    if (el.dataset.act === 'rndSeed') { (document.getElementById('g-seed') as HTMLInputElement).value = String(Math.floor(Math.random() * 1e6)); return; }
    if (el.dataset.act) { if (el.dataset.act === 'selShip') lastShipSel = Number(el.dataset.arg); if (el.dataset.act === 'selTrack') lastTrackSel = Number(el.dataset.arg); act(el.dataset.act, el.dataset.arg); }
    else if (el.dataset.win) { $('#ov').classList.remove('show'); winOpen(el.dataset.win); }
    else if (el.dataset.tab) setTab(el.dataset.tab);
    else if (el.dataset.s !== undefined) host.send({ type: 'speed', x: Number(el.dataset.s) });
    else if (el.dataset.adv) { lastAdvance = Number(el.dataset.adv); host.send({ type: 'advance', seconds: lastAdvance }); }
    else if (el.dataset.l) { const k = el.dataset.l as keyof typeof view; (view as Record<string, unknown>)[k] = !view[k]; el.classList.toggle('on', !!view[k]); }
  });
  document.addEventListener('input', (e) => {
    const el = e.target as HTMLInputElement;
    if (!node || !['nd-h', 'nd-p', 'nd-n', 'nd-d'].includes(el.id)) return;
    if (el.id === 'nd-h') node.dtH = Math.max(0, Number(el.value) || 0);
    if (el.id === 'nd-p') node.pro = Number(el.value) || 0;
    if (el.id === 'nd-n') node.nor = Number(el.value) || 0;
    if (el.id === 'nd-d') node.drive = el.value as DriveSel;
    const r = document.getElementById('nd-res'); if (r) r.innerHTML = nodeReadout();
  });
  document.addEventListener('change', (e) => {
    const el = e.target as HTMLInputElement;
    if (el.dataset.wm && lastShipSel != null) { send({ c: 'mode', ship: lastShipSel, weapon: Number(el.dataset.wm), mode: el.value as Ship['weapons'][number]['mode'] }); setTimeout(() => renderPane(true), 120); return; }
    if (el.dataset.wt && lastShipSel != null) { send({ c: 'fire', ship: lastShipSel, weapon: Number(el.dataset.wt), target: el.value ? Number(el.value) : null }); return; }
    if (el.dataset.sk) { const id = Number(el.dataset.sk); if (el.checked) strikeSel.add(id); else strikeSel.delete(id); renderPane(true); return; }
    if (el.id === 'sk-n') { strikeN = Number(el.value) || 1; return; }
    if (el.dataset.irq && S) { const irq = { ...S.irq, [el.dataset.irq]: el.checked }; host.send({ type: 'irq', settings: irq }); }
    else if (el.id === 'dz-cls') { designCls = el.value; renderPane(true); }
    else if (el.dataset.dz) editDesign(el.dataset.dz, el.value);
  });
  document.addEventListener('keydown', (e) => {
    if (/INPUT|SELECT|TEXTAREA/.test((e.target as HTMLElement).tagName)) return;
    const sp = [0, 10, 60, 300, 1000, 3000];
    if (e.key === ' ') { e.preventDefault(); host.send({ type: 'speed', x: S && (S.speed > 0 || S.advanceTo != null) ? 0 : 60 }); }
    else if (e.key === 'Enter') { e.preventDefault(); host.send({ type: 'advance', seconds: lastAdvance }); }
    else if (e.key >= '1' && e.key <= '6') host.send({ type: 'speed', x: sp[Number(e.key) - 1] });
    else if (e.key === 'b' || e.key === 'B') document.body.classList.toggle('noside');
    else if (e.key === 'r' || e.key === 'R') { view.rot = !view.rot; trails.clear(); }
    else if (e.key === 'c' || e.key === 'C') view.follow = !view.follow;
    else if (e.key === 'Escape') { document.querySelectorAll('.win.open').forEach((w) => w.classList.remove('open')); $('#ov').classList.remove('show'); }
    else if (e.key === 'Tab' && S) { e.preventDefault(); const own = S.ships.filter((s) => s.alive); if (own.length) { const i = own.findIndex((s) => s.id === sel?.id); const n = own[(i + 1) % own.length]; sel = { kind: 'ship', id: n.id }; lastShipSel = n.id; renderPane(true); } }
    else { const t = TABS.find((x) => x[2].toLowerCase() === e.key.toLowerCase()); if (t) setTab(t[0]); }
  });
  // side bar resize and log resize
  const grip = $('#sgrip');
  grip.addEventListener('mousedown', (e) => {
    e.preventDefault();
    const move = (ev: MouseEvent) => document.documentElement.style.setProperty('--sw', Math.max(280, Math.min(760, window.innerWidth - ev.clientX)) + 'px');
    const up = () => { window.removeEventListener('mousemove', move); window.removeEventListener('mouseup', up); resize(); };
    window.addEventListener('mousemove', move); window.addEventListener('mouseup', up);
  });
  $('#logmin').addEventListener('click', () => $('#slog').classList.toggle('min'));
  document.querySelectorAll<HTMLElement>('.win').forEach((w) => {
    const h = w.querySelector<HTMLElement>('.wh')!;
    h.addEventListener('mousedown', (e) => {
      if ((e.target as HTMLElement).closest('button')) return;
      const ox = e.clientX - w.offsetLeft, oy = e.clientY - w.offsetTop;
      const move = (ev: MouseEvent) => { w.style.left = ev.clientX - ox + 'px'; w.style.top = Math.max(44, ev.clientY - oy) + 'px'; };
      const up = () => { window.removeEventListener('mousemove', move); window.removeEventListener('mouseup', up); };
      window.addEventListener('mousemove', move); window.addEventListener('mouseup', up);
    });
    w.querySelector<HTMLElement>('.wx')!.addEventListener('click', () => w.classList.remove('open'));
  });
  $('#rulerb').addEventListener('click', () => { rulerMode = true; toast('Drag on the map to measure'); });
}
let rulerMode = false;

function hover(x: number, y: number, cx: number, cy: number): void {
  const tip = $('#tip');
  const p = pick(x, y);
  if (!p || !S) { tip.style.display = 'none'; return; }
  let html = '';
  if (p.kind === 'ship') { const s = S.ships.find((q) => q.id === p.id)!; html = `<b>${esc(s.name)}</b> ${esc(s.cls)}<br>${s.order.type === 'doctrine' ? esc(s.phase || s.role) : esc(describeOrder(s.order))}`; }
  else if (p.kind === 'track') { const t = S.tracks[String(p.id)]; html = `<b style="color:${IDC[t.ident]}">T${t.id} ${esc(t.cls)}</b> — ${identLabel(t.ident)}<br>q${t.q} · ±${fD(t.err)} · light delay ${t.lag.toFixed(2)} s`; }
  else { const st = S.structs.find((q) => q.id === p.id)!; html = `<b>${esc(st.name)}</b><br>${st.noStrike ? 'No-strike: hitting it costs heavily' : 'Structure ' + st.hp.toFixed(0) + '%'}`; }
  tip.innerHTML = html; tip.style.display = 'block'; tip.style.left = cx + 14 + 'px'; tip.style.top = cy + 10 + 'px';
}

function resize(): void {
  const c = cv();
  const r = c.getBoundingClientRect();
  c.width = Math.max(1, r.width * devicePixelRatio); c.height = Math.max(1, r.height * devicePixelRatio);
}

function loop(): void {
  draw();
  renderPane();
  if (toastT && performance.now() > toastT) { $('#toast').style.display = 'none'; toastT = 0; }
  requestAnimationFrame(loop);
}

// ------------------------------------------------------------ boot
export function boot(): void {
  $('#stabs').innerHTML = TABS.map(([k, n, key]) => `<button data-tab="${k}" title="${key}">${n}</button>`).join('');
  $('#spane').innerHTML = TABS.map(([k]) => `<div class="wb" id="b-${k}"></div>`).join('');
  setupInput();
  window.addEventListener('resize', resize);
  resize();
  host = startHost(onMsg);
  try {
    const cl = (window as unknown as { claude?: { use: (cap: string) => Promise<typeof downloads> } }).claude;
    if (cl?.use) cl.use('downloads').then((d) => { downloads = d; }).catch(() => {});
  } catch { /* not in an artifact */ }
  host.send({ type: 'new', seed: Math.floor(Math.random() * 1e6), player: 'B', scenario: 'escort' });
  setTab('ship');
  setTimeout(showBrief, 150);
  requestAnimationFrame(loop);
  (window as unknown as { __spaceops: unknown }).__spaceops = { get S() { return S; }, act, setTab, host: () => host, view };
}
boot();
