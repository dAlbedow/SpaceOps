/**
 * SpaceOps v0.2 interface: the map, a docked side bar (Ship, Plan, Fleet, Contacts, Salvo,
 * Design, Objectives) with the log underneath, pop-up windows for the database and the game
 * menu, briefing and after-action review. The simulation runs in a worker (see host.ts).
 */
import { startHost, Host } from './host';
import type { OutMsg, Snapshot } from './engine';
import { moonAngle, moonPos, lpoint, LPoint, gravity, SUN_DIR } from '../core/bodies';
import { R_EARTH, R_MOON, R_GEO, G0 } from '../core/constants';
import { DESIGNS, Design, derive, NAVIES, MISSILES, MissileType, ZONES, ARMOUR, HULLS, KICK, Zone, ArmourKind, laserIntensity, ABLATION_THRESHOLD, IMAGING_RANGE } from '../core/components';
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

function send(cmd: Command): void {
  // DARK warns (does not forbid) before anything that lights the kick stage
  if (cmd.c === 'order' && S) {
    const sh = S.ships.find((x) => x.id === cmd.ship);
    const o = cmd.order as { type: string; drive?: string };
    if (sh && sh.posture === 'dark' && (o.drive === 'kick' || o.type === 'evade')) toast(`${sh.name} is DARK: a kick burn is a bright plume, seen far across cislunar space`);
  }
  host.send({ type: 'cmd', cmd });
}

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
  if (S?.scenario === 'taskforce') {
    // Trojan Gate: centre on the relay at L4, about 90,000 km across
    const relay = S.structs.find((x) => x.kind === 'depot');
    if (relay) { const [x, y] = toView(relay.p); view.cx = x; view.cy = y; view.scale = Math.min(c.width / devicePixelRatio, c.height / devicePixelRatio) / 9e7; return; }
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

// ------------------------------------------------------------ map drawing (CIC plot)
const C = {
  bg: '#010805', grid: 'rgba(70,255,170,0.055)', grid5: 'rgba(70,255,170,0.11)', phos: '#5dffa8', dim: 'rgba(93,255,168,0.45)',
  amber: '#ffb547', text: 'rgba(190,255,215,0.88)', F: '#5cc8ff', H: '#ff5b4d', S: '#ffd84a', U: '#e9f2c8', N: '#7dff9a', D: '#5b6f68',
};
const MONO = '"Share Tech Mono", "IBM Plex Mono", ui-monospace, Menlo, Consolas, monospace';
let mouse: { x: number; y: number } | null = null;
const idCol = (i: string) => (C as Record<string, string>)[i] ?? C.U;

/** Threat condition for the HUD: RED with missiles inbound, YELLOW with hostiles or suspects tracked. */
function condition(): ['GREEN' | 'YELLOW' | 'RED', string] {
  if (!S) return ['GREEN', C.phos];
  const tr = Object.values(S.tracks);
  if (tr.some((t) => t.kind === 'missile')) return ['RED', C.H];
  if (tr.some((t) => t.kind === 'ship' && (t.ident === 'H' || t.ident === 'S'))) return ['YELLOW', C.S];
  return ['GREEN', C.phos];
}
/** Bearing (deg, 000 = toward the Moon in the rotating frame) and range from a to b. */
function brgRng(a: V3, b: V3): [number, number] {
  const [ax, ay] = toView(a), [bx, by] = toView(b);
  let brg = (Math.atan2(by - ay, bx - ax) * 180) / Math.PI;
  brg = (90 - brg + 360) % 360; // compass-style: 000 up the screen... measured clockwise from up
  return [brg, hyp(bx - ax, by - ay)];
}

function draw(): void {
  const c = cv(), g = c.getContext('2d')!;
  const W = c.width / devicePixelRatio, H = c.height / devicePixelRatio;
  g.setTransform(devicePixelRatio, 0, 0, devicePixelRatio, 0, 0);
  const bgG = g.createRadialGradient(W / 2, H / 2, 0, W / 2, H / 2, Math.max(W, H) * 0.7);
  bgG.addColorStop(0, '#03130c'); bgG.addColorStop(1, C.bg);
  g.fillStyle = bgG; g.fillRect(0, 0, W, H);
  if (!S) return;
  placed = [];
  if (view.follow && sel) { const p = selPos(); if (p) { const [x, y] = toView(p); view.cx = x; view.cy = y; } }
  const t = S.t;
  // plotting grid
  const step = niceScale(90 / view.scale);
  const x0 = view.cx - W / 2 / view.scale, y0 = view.cy - H / 2 / view.scale;
  g.lineWidth = 1;
  for (let k = Math.floor(x0 / step); k * step < x0 + W / view.scale; k++) {
    const x = W / 2 + (k * step - view.cx) * view.scale;
    g.strokeStyle = k % 5 === 0 ? C.grid5 : C.grid; g.beginPath(); g.moveTo(x, 0); g.lineTo(x, H); g.stroke();
  }
  for (let k = Math.floor(y0 / step); k * step < y0 + H / view.scale; k++) {
    const y = H / 2 - (k * step - view.cy) * view.scale;
    g.strokeStyle = k % 5 === 0 ? C.grid5 : C.grid; g.beginPath(); g.moveTo(0, y); g.lineTo(W, y); g.stroke();
  }
  g.font = `11px ${MONO}`;
  const [ex, ey] = scr([0, 0, 0]);
  // GEO ring and the Moon's orbit
  g.strokeStyle = 'rgba(93,255,168,0.16)'; g.setLineDash([2, 6]);
  g.beginPath(); g.arc(ex, ey, R_GEO * view.scale, 0, Math.PI * 2); g.stroke();
  g.beginPath(); g.arc(ex, ey, 3.844e8 * view.scale, 0, Math.PI * 2); g.stroke(); g.setLineDash([]);
  // Sun bearing
  const sd = toView([SUN_DIR[0], SUN_DIR[1], 0]);
  g.strokeStyle = 'rgba(255,200,90,.22)'; g.setLineDash([8, 8]); g.beginPath(); g.moveTo(ex, ey); g.lineTo(ex + sd[0] * 3000, ey - sd[1] * 3000); g.stroke(); g.setLineDash([]);
  // bodies, drawn as plotted outlines
  body(g, [0, 0, 0], R_EARTH, 'rgba(92,200,255,', 'EARTH');
  body(g, moonPos(t), R_MOON, 'rgba(200,220,210,', 'MOON');
  // occultation shadow of the Moon from the selected own ship
  const ss = selShip();
  if (ss) shadowCone(g, ss.p, moonPos(t), R_MOON);
  // Lagrange points
  for (const k of ['L1', 'L2', 'L3', 'L4', 'L5'] as LPoint[]) {
    const [x, y] = scr(lpoint(k, t)[0]);
    g.strokeStyle = 'rgba(255,181,71,.65)'; g.beginPath(); g.moveTo(x - 5, y); g.lineTo(x + 5, y); g.moveTo(x, y - 5); g.lineTo(x, y + 5); g.stroke();
    g.fillStyle = 'rgba(255,181,71,.8)'; g.fillText(k, x + 6, y - 6);
  }
  // structures
  for (const st of S.structs) {
    const [x, y] = scr(st.p);
    const col = st.noStrike ? C.N : st.side === 'B' ? C.F : st.side === 'R' ? C.H : C.U;
    g.strokeStyle = col; g.strokeRect(x - 5, y - 5, 10, 10); g.fillStyle = col; g.fillRect(x - 1.5, y - 1.5, 3, 3);
    if (sel?.kind === 'struct' && sel.id === st.id) brackets(g, x, y, 11, '#fff');
    if (view.labels) { g.fillStyle = col; g.fillText(st.name.toUpperCase() + (st.noStrike ? '  [NO-STRIKE]' : ''), x + 9, y + 13); }
    if (st.kind === 'depot') { g.strokeStyle = 'rgba(92,200,255,.22)'; g.setLineDash([2, 5]); g.beginPath(); g.arc(x, y, 5e6 * view.scale, 0, Math.PI * 2); g.stroke(); g.setLineDash([]); }
  }
  // range rings, bearing scale and sweep around the selected own ship
  if (ss) rangeRings(g, ss, W, H);
  // trails
  if (view.traj) {
    for (const [id, tr] of trails) {
      const own = S.ships.find((s) => s.id === id);
      const trk = S.tracks[String(id)];
      if (!own && !trk) continue;
      g.strokeStyle = own ? 'rgba(92,200,255,.28)' : trk && trk.ident === 'H' ? 'rgba(255,91,77,.25)' : 'rgba(233,242,200,.14)';
      g.setLineDash([1, 3]); g.beginPath();
      tr.forEach((q, i) => { const [x, y] = scr(q.p, view.rot ? q.t : t); i ? g.lineTo(x, y) : g.moveTo(x, y); });
      g.stroke(); g.setLineDash([]);
    }
  }
  // selected ship: predicted coast, weapon envelopes, plan preview
  if (ss) {
    if (view.traj) predicted(g, ss);
    if (view.zones) {
      const [x, y] = scr(ss.p);
      if (ss.der.laserKillZone > 0) { g.strokeStyle = 'rgba(92,200,255,.35)'; g.setLineDash([6, 3]); g.beginPath(); g.arc(x, y, ss.der.laserKillZone * view.scale, 0, Math.PI * 2); g.stroke(); g.setLineDash([]); label(g, x + ss.der.laserKillZone * view.scale * 0.71 + 4, y - ss.der.laserKillZone * view.scale * 0.71, 'LASER KILL ZONE'); }
      if (ss.weapons.some((w) => w.def.kind === 'coilgun')) { g.strokeStyle = 'rgba(255,181,71,.3)'; g.setLineDash([3, 5]); g.beginPath(); g.arc(x, y, 2.5e6 * view.scale, 0, Math.PI * 2); g.stroke(); g.setLineDash([]); }
    }
    if (planPath.length) {
      g.strokeStyle = 'rgba(125,255,154,.85)'; g.setLineDash([6, 4]); g.beginPath();
      planPath.forEach((p, i) => { const tt = t + (i / (planPath.length - 1)) * (planHours() * 3600); const [x, y] = scr(p, view.rot ? tt : t); i ? g.lineTo(x, y) : g.moveTo(x, y); });
      g.stroke(); g.setLineDash([]);
    }
  }
  drawNode(g);
  // tracks
  const ref = ss?.p;
  for (const k in S.tracks) {
    const tr = S.tracks[k];
    const [x, y] = scr(tr.p);
    const col = idCol(tr.ident);
    g.strokeStyle = col; g.fillStyle = col; g.lineWidth = 1.2;
    if (view.err && tr.err * view.scale > 3) {
      const [ea, eb, th] = tr.ell ?? [tr.err, tr.err, 0];
      const rotA = th + (view.rot ? -moonAngle(t) : 0);
      g.globalAlpha = 0.35; g.setLineDash([2, 3]); g.beginPath(); g.ellipse(x, y, Math.max(1, ea * view.scale), Math.max(1, eb * view.scale), -rotA, 0, Math.PI * 2); g.stroke(); g.setLineDash([]); g.globalAlpha = 1;
    }
    // velocity leader: ten minutes of relative motion, at least 12 px
    const [vx, vy] = scr([tr.p[0] + tr.v[0] * 600, tr.p[1] + tr.v[1] * 600, 0], t + 600);
    let lx = vx - x, ly = vy - y; const ll = hyp(lx, ly) || 1; if (ll < 12) { lx *= 12 / ll; ly *= 12 / ll; }
    g.beginPath(); g.moveTo(x, y); g.lineTo(x + lx, y + ly); g.stroke();
    symbol(g, x, y, tr.kind === 'missile' ? 'missile' : tr.kind === 'decoy' && tr.ident === 'D' ? 'decoy' : tr.ident, tr.q === 3);
    if (sel?.kind === 'track' && sel.id === tr.id || lastTrackSel === tr.id) brackets(g, x, y, 11, '#fff');
    if (view.labels && tr.kind !== 'missile') {
      const [, rng] = ref ? brgRng(ref, tr.p) : [0, 0];
      const cl = ref && ss ? -(((tr.v[0] - ss.v[0]) * (tr.p[0] - ss.p[0]) + (tr.v[1] - ss.v[1]) * (tr.p[1] - ss.p[1])) / (dist(tr.p, ss.p) || 1)) : 0;
      dataBlock(g, x, y, col, [`T${String(tr.id).padStart(2, '0')} ${tr.cls.toUpperCase()}`, ref ? `R${fDs(rng)} V${cl >= 0 ? '+' : ''}${(cl / 1000).toFixed(1)} ${solTag(tr)}` : solTag(tr)]);
    }
  }
  // own missiles and decoys
  for (const m of S.missiles) { const [x, y] = scr(m.p); g.fillStyle = m.dummy ? 'rgba(92,200,255,.35)' : C.F; g.fillRect(x - 1.5, y - 1.5, 3, 3); }
  for (const d of S.decoys) { const [x, y] = scr(d.p); g.strokeStyle = 'rgba(92,200,255,.4)'; g.beginPath(); g.moveTo(x - 3, y - 3); g.lineTo(x + 3, y + 3); g.moveTo(x + 3, y - 3); g.lineTo(x - 3, y + 3); g.stroke(); }
  // own ships: friendly symbol, heading tick, plume
  for (const s of S.ships) {
    if (!s.alive) continue;
    const [x, y] = scr(s.p);
    const h = s.heading - (view.rot ? moonAngle(t) : 0);
    g.save(); g.translate(x, y); g.rotate(-h);
    if (s.thrusting) { const f = 0.7 + 0.3 * Math.sin(performance.now() / 60); g.strokeStyle = s.thrusting === 'kick' ? `rgba(255,181,71,${f})` : `rgba(160,220,255,${f})`; g.lineWidth = 2; g.beginPath(); g.moveTo(-8, 0); g.lineTo(s.thrusting === 'kick' ? -22 : -16, 0); g.stroke(); g.lineWidth = 1; }
    g.strokeStyle = C.F; g.beginPath(); g.moveTo(7, 0); g.lineTo(16, 0); g.stroke(); // bow
    g.restore();
    symbol(g, x, y, 'F', true);
    if (s.radiators) { g.strokeStyle = 'rgba(255,140,90,.55)'; g.beginPath(); g.arc(x, y, 10, -0.5, 0.5); g.stroke(); g.beginPath(); g.arc(x, y, 10, Math.PI - 0.5, Math.PI + 0.5); g.stroke(); }
    if (sel?.kind === 'ship' && sel.id === s.id || lastShipSel === s.id) brackets(g, x, y, 13, '#fff');
    if (view.labels) dataBlock(g, x, y, C.F, [s.name.toUpperCase(), `${(s.posture === 'custom' ? 'C' : s.posture === 'battle' ? 'G' : s.posture[0].toUpperCase())}${Object.keys(s.broken ?? {}).length ? '!' : ''} ${s.order.type === 'doctrine' ? (s.phase || s.role).toUpperCase() : s.order.type.toUpperCase()}`]);
  }
  // ruler
  if (ruler) {
    const [ax, ay] = scr(ruler.a), [bx, by] = scr(ruler.b);
    g.strokeStyle = C.amber; g.setLineDash([4, 3]); g.beginPath(); g.moveTo(ax, ay); g.lineTo(bx, by); g.stroke(); g.setLineDash([]);
    const d = dist(ruler.a, ruler.b);
    label(g, (ax + bx) / 2 + 6, (ay + by) / 2 - 6, `${fD(d)} · LIGHT ${(d / 299792458).toFixed(2)} s`, C.amber);
  }
  hud(g, W, H, ss);
}

function fDs(m: number): string { return m >= 1e9 ? (m / 1e9).toFixed(1) + 'G' : m >= 1e6 ? Math.round(m / 1e3).toLocaleString('en-US') : (m / 1e3).toFixed(1); }

/** Plot symbols (NTDS-like): friendly circle, hostile diamond, unknown and suspect squares, neutral square. */
function symbol(g: CanvasRenderingContext2D, x: number, y: number, kind: string, solidDot: boolean): void {
  const col = kind === 'missile' ? C.H : kind === 'decoy' ? C.D : idCol(kind);
  g.strokeStyle = col; g.fillStyle = col; g.lineWidth = 1.4;
  g.beginPath();
  if (kind === 'F') g.arc(x, y, 6, 0, Math.PI * 2);
  else if (kind === 'H') { g.moveTo(x, y - 7); g.lineTo(x + 7, y); g.lineTo(x, y + 7); g.lineTo(x - 7, y); g.closePath(); }
  else if (kind === 'missile') { g.moveTo(x - 4, y - 4); g.lineTo(x, y + 3); g.lineTo(x + 4, y - 4); }
  else if (kind === 'decoy') { g.moveTo(x - 3, y - 3); g.lineTo(x + 3, y + 3); g.moveTo(x + 3, y - 3); g.lineTo(x - 3, y + 3); }
  else if (kind === 'U') { g.setLineDash([2, 2]); g.rect(x - 6, y - 6, 12, 12); }
  else g.rect(x - 6, y - 6, 12, 12);
  g.stroke(); g.setLineDash([]);
  if (solidDot && kind !== 'missile' && kind !== 'decoy') { g.beginPath(); g.arc(x, y, 1.6, 0, Math.PI * 2); g.fill(); }
  g.lineWidth = 1;
}
function brackets(g: CanvasRenderingContext2D, x: number, y: number, r: number, col: string): void {
  g.strokeStyle = col; g.lineWidth = 1.2;
  for (const [sx, sy] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) { g.beginPath(); g.moveTo(x + sx * r, y + sy * (r - 4)); g.lineTo(x + sx * r, y + sy * r); g.lineTo(x + sx * (r - 4), y + sy * r); g.stroke(); }
  g.lineWidth = 1;
}
/** Data blocks are placed in the first free quadrant around the symbol (simple declutter). */
let placed: [number, number, number, number][] = [];
/** v0.5: Q-grade, or solution grade with coasting age when angles-only tracking is on. */
function solTag(tr: Track): string {
  const q = S?.sol?.[tr.id];
  if (!q) return `Q${tr.q}`;
  return `S:${q.grade[0].toUpperCase()}${q.rel > 0.02 ? '±' + Math.round(q.rel * 100) + '%' : ''}${q.coast > 30 ? ' CST' + Math.round(q.coast / 60) + 'M' : ''}`;
}
function dataBlock(g: CanvasRenderingContext2D, x: number, y: number, col: string, lines: string[]): void {
  g.font = `11px ${MONO}`;
  const w = Math.max(...lines.map((l) => g.measureText(l).width)), h = lines.length * 12;
  const spots: [number, number, number, number][] = [[15, -14 - 9, 1, -1], [15, 14, 1, 1], [-15 - w, -14 - 9, -1, -1], [-15 - w, 14, -1, 1], [15, -14 - 9 - h - 4, 1, -1], [15, 14 + h + 4, 1, 1]];
  const hit = (r: [number, number, number, number]) => placed.reduce((a, q) => a + Math.max(0, Math.min(r[0] + r[2], q[0] + q[2]) - Math.max(r[0], q[0])) * Math.max(0, Math.min(r[1] + r[3], q[1] + q[3]) - Math.max(r[1], q[1])), 0);
  let best = spots[0], bestHit = Infinity;
  for (const sp of spots) { const r: [number, number, number, number] = [x + sp[0], y + sp[1], w, h]; const hh = hit(r); if (hh < bestHit) { bestHit = hh; best = sp; } if (hh === 0) break; }
  const bx = x + best[0], by = y + best[1];
  placed.push([bx, by, w, h]);
  g.strokeStyle = col; g.globalAlpha = 0.6; g.beginPath(); g.moveTo(x + best[2] * 7, y + best[3] * 7); g.lineTo(best[2] > 0 ? bx - 2 : bx + w + 2, best[3] < 0 ? by + h - 2 : by + 2); g.stroke(); g.globalAlpha = 1;
  g.fillStyle = col;
  lines.forEach((l, i) => g.fillText(l, bx, by + 9 + i * 12));
}
function label(g: CanvasRenderingContext2D, x: number, y: number, s: string, col = C.text) { g.fillStyle = col; g.font = `11px ${MONO}`; g.fillText(s, x, y); }
function niceScale(m: number): number { const p = Math.pow(10, Math.floor(Math.log10(m))); const r = m / p; return (r < 2 ? 1 : r < 5 ? 2 : 5) * p; }
function body(g: CanvasRenderingContext2D, p: V3, r: number, rgba: string, name: string): void {
  const [x, y] = scr(p);
  const R = Math.max(3, r * view.scale);
  g.fillStyle = rgba + '0.08)'; g.beginPath(); g.arc(x, y, R, 0, Math.PI * 2); g.fill();
  g.strokeStyle = rgba + '0.75)'; g.lineWidth = 1.4; g.stroke(); g.lineWidth = 1;
  if (R > 14) { g.save(); g.beginPath(); g.arc(x, y, R, 0, Math.PI * 2); g.clip(); g.strokeStyle = rgba + '0.12)'; for (let k = -R; k < R; k += 6) { g.beginPath(); g.moveTo(x - R, y + k); g.lineTo(x + R, y + k + R * 0.6); g.stroke(); } g.restore(); }
  if (view.labels) label(g, x + R + 5, y + 4, name, rgba + '0.9)');
}
/** The Moon hides everything inside this cone as seen from the ship. */
function shadowCone(g: CanvasRenderingContext2D, from: V3, c: V3, r: number): void {
  const [fx, fy] = scr(from), [cx, cy] = scr(c);
  const d = hyp(cx - fx, cy - fy), R = r * view.scale;
  if (d <= R + 2) return;
  const base = Math.atan2(cy - fy, cx - fx), half = Math.asin(R / d), L = 4000;
  g.fillStyle = 'rgba(0,0,0,.35)'; g.strokeStyle = 'rgba(200,220,210,.18)';
  g.beginPath();
  const tl = (a: number) => [fx + Math.cos(a) * d * Math.cos(half), fy + Math.sin(a) * d * Math.cos(half)];
  const [ax, ay] = tl(base - half), [bx, by] = tl(base + half);
  g.moveTo(ax, ay); g.lineTo(fx + Math.cos(base - half) * L, fy + Math.sin(base - half) * L); g.lineTo(fx + Math.cos(base + half) * L, fy + Math.sin(base + half) * L); g.lineTo(bx, by); g.closePath();
  g.fill(); g.stroke();
}
function rangeRings(g: CanvasRenderingContext2D, s: Ship, W: number, H: number): void {
  const [x, y] = scr(s.p);
  const maxPx = Math.min(W, H) * 0.42;
  const unit = niceScale(maxPx / 4 / view.scale);
  g.strokeStyle = 'rgba(93,255,168,.22)'; g.fillStyle = 'rgba(93,255,168,.55)'; g.font = `10px ${MONO}`;
  for (let k = 1; k <= 4; k++) { const r = k * unit * view.scale; g.beginPath(); g.arc(x, y, r, 0, Math.PI * 2); g.stroke(); g.fillText(fDs(k * unit) + ' km', x + 3, y - r - 3); }
  const R = 4 * unit * view.scale;
  for (let d = 0; d < 360; d += 10) {
    const a = ((90 - d) * Math.PI) / 180, l = d % 30 === 0 ? 9 : 4;
    g.beginPath(); g.moveTo(x + Math.cos(a) * R, y - Math.sin(a) * R); g.lineTo(x + Math.cos(a) * (R + l), y - Math.sin(a) * (R + l)); g.stroke();
    if (d % 30 === 0) g.fillText(String(d).padStart(3, '0'), x + Math.cos(a) * (R + 13) - 9, y - Math.sin(a) * (R + 13) + 4);
  }
  // where hostile tracks probably see us: an arc toward each, at the estimated detection range
  const E = S!.emcon[s.id];
  if (E) {
    g.save(); g.setLineDash([5, 4]); g.font = `10px ${MONO}`;
    for (const q of E.seen) {
      const tr = S!.tracks[String(q.track)];
      if (!tr) continue;
      const [tx, ty] = scr(tr.p), a = Math.atan2(ty - y, tx - x), rp = q.r * view.scale;
      if (rp < 6 || rp > 4 * Math.max(W, H)) continue;
      const seen = q.at < q.r;
      g.strokeStyle = seen ? 'rgba(255,107,94,.7)' : 'rgba(255,181,71,.55)';
      g.beginPath(); g.arc(x, y, rp, a - 0.25, a + 0.25); g.stroke();
      g.fillStyle = g.strokeStyle; g.fillText(`SEEN ${fDs(q.r)}`, x + Math.cos(a) * rp + 4, y + Math.sin(a) * rp - 4);
    }
    if (E.heard) { g.setLineDash([2, 6]); g.strokeStyle = 'rgba(255,181,71,.35)'; g.beginPath(); g.arc(x, y, E.heard * view.scale, 0, Math.PI * 2); g.stroke(); }
    g.restore();
  }
  // emission state: only an active lidar sweeps; passive sensors emit nothing
  const em: string[] = [];
  if (s.lidar) {
    em.push('LIDAR ACTIVE · HEARD BY ESM');
    if (!matchMedia('(prefers-reduced-motion: reduce)').matches) {
      const a = ((performance.now() / 2500) % 1) * Math.PI * 2;
      g.fillStyle = 'rgba(255,181,71,.07)';
      g.beginPath(); g.moveTo(x, y); g.arc(x, y, R, a - 0.3, a); g.closePath(); g.fill();
      g.strokeStyle = 'rgba(255,181,71,.35)'; g.beginPath(); g.moveTo(x, y); g.lineTo(x + Math.cos(a) * R, y + Math.sin(a) * R); g.stroke();
    }
  } else em.push('PASSIVE · NO EMISSIONS');
  if (!s.radiators) em.push('RADIATORS IN · RUNNING COLD');
  if (s.thrusting) em.push(s.thrusting === 'kick' ? 'KICK BURN · BRIGHT PLUME' : 'FUSION BURN · PLUME VISIBLE');
  if (s.transponder) em.push('TRANSPONDER ON');
  em.unshift(`EMCON ${E?.label ?? s.posture.toUpperCase()}`);
  g.font = `10px ${MONO}`;
  em.forEach((t, i) => { g.fillStyle = /ACTIVE|PLUME|TRANSPONDER|BROKEN|BATTLE/.test(t) ? C.amber : C.phos; g.fillText(t, x - R, y + R + 22 + i * 12); });
}
function hud(g: CanvasRenderingContext2D, W: number, H: number, ss: Ship | undefined): void {
  const [cond, col] = condition();
  g.font = `12px ${MONO}`;
  const line1 = `CIC // ${NAVIES[S!.player].short.toUpperCase()} // ${fT(S!.t)} // ${S!.advanceTo != null ? 'TURN' : S!.speed > 0 ? S!.speed + 'X' : 'HOLD'}`;
  const tw = g.measureText(line1).width;
  g.fillStyle = 'rgba(1,10,6,.75)'; g.fillRect(W - tw - 150, 8, tw + 140, 22);
  g.strokeStyle = 'rgba(93,255,168,.35)'; g.strokeRect(W - tw - 150, 8, tw + 140, 22);
  g.fillStyle = C.phos; g.fillText(line1, W - tw - 142, 24);
  g.fillStyle = col; g.fillRect(W - 112, 12, 100, 14); g.fillStyle = '#010805'; g.fillText(`COND ${cond}`, W - 104, 24);
  // cursor readout relative to the selected ship
  if (mouse && ss) {
    const p = unscr(mouse.x, mouse.y);
    const [b, r] = brgRng(ss.p, p);
    g.textAlign = 'right'; label(g, W - 16, H - 12, `CURSOR  BRG ${String(Math.round(b)).padStart(3, '0')}  RNG ${fDs(r)} km`, C.amber); g.textAlign = 'left';
  }
  const km = niceScale(120 / view.scale), L = km * view.scale, X = W - 16 - L, Y = H - 36;
  g.strokeStyle = C.dim; g.beginPath(); g.moveTo(X, Y); g.lineTo(X + L, Y); g.moveTo(X, Y - 4); g.lineTo(X, Y + 4); g.moveTo(X + L, Y - 4); g.lineTo(X + L, Y + 4); g.stroke();
  g.textAlign = 'right'; label(g, W - 16, Y - 8, `${fD(km).toUpperCase()}  ·  ${view.rot ? 'ROTATING FRAME · BRG 000 = UP' : 'INERTIAL FRAME'}`, C.dim); g.textAlign = 'left';
}

/** Coast prediction for the selected ship (display only). */
function predicted(g: CanvasRenderingContext2D, s: Ship) {
  let p: V3 = [...s.p] as V3, v: V3 = [...s.v] as V3, t = S!.t;
  g.strokeStyle = 'rgba(92,200,255,.55)'; g.setLineDash([2, 3]); g.beginPath();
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
const TABS: [string, string, string][] = [['ship', 'Ship', 'U'], ['plan', 'Plan', 'P'], ['fleet', 'Fleet', 'F'], ['cont', 'Threats', 'K'], ['wpn', 'Engage', 'E'], ['design', 'Design', 'X'], ['obj', 'Objectives', 'O']];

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
  const hk = $('#hook'); const hh = hookHTML(); hk.innerHTML = hh; hk.style.display = hh ? 'block' : 'none';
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
  <dt>Structure</dt><dd>${bar(s.structure / s.structureMax)}</dd></dl>
  <h3>Orders</h3>
  <div class="row"><button data-act="doctrine" class="${s.order.type === 'doctrine' ? 'on' : ''}" title="Let the doctrine autopilot fly this ship">Doctrine</button><button data-act="coast">Coast</button><button data-act="evade" title="Random kick-stage jinks: widens every dodge cone, burns kick Δv">Evade</button><button data-act="decoy" ${s.decoys ? '' : 'disabled'}>Decoy (${s.decoys})</button><button data-act="tab" data-arg="plan">Plan a move…</button></div>
  <div class="row">ROE <span class="seg">${(['hold', 'tight', 'free'] as const).map((r) => `<button data-act="roe" data-arg="${r}" class="${s.roe === r ? 'on' : ''}" title="${r === 'hold' ? 'No offensive fire' : r === 'tight' ? 'Fire only on contacts identified Hostile' : 'Also fire on Suspect contacts (ROE risk)'}">${r}</button>`).join('')}</span></div>
  ${emconHTML(s)}
  <h3>Weapons</h3><table>${wpn}</table>
  <h3>Subsystems</h3><dl class="kv">${subs}</dl>
  <h3>Armour (laser resistance left)</h3><dl class="kv">${arm}</dl>`;
}

const POST = [['dark', 'DARK', 'D', 'Radiators in, lidar off, transponder silenced. Faintest; the heat sink fills.'], ['quiet', 'QUIET', 'Q', 'Radiators out (dimmest seen edge-on), lidar off.'], ['active', 'ACTIVE', 'A', 'Radiators out, lidar on: ranges contacts but is heard by ESM far away.'], ['battle', 'BATTLE', 'G', 'Radiators in to protect them, lidar on for point defence. The sink fills.']] as const;
const fDur = (x: number) => !isFinite(x) ? 'never' : x < 90 ? `${x.toFixed(0)} s` : x < 5400 ? `${(x / 60).toFixed(0)} min` : `${(x / 3600).toFixed(1)} h`;
function emconHTML(s: Ship): string {
  const E = S!.emcon[s.id];
  const b = E?.budget;
  const segs = POST.map(([k, lab, key, tip]) => `<button data-act="posture" data-arg="${k}" class="${s.posture === k ? 'on' : ''}" title="${tip} (key ${key})">${lab}</button>`).join('');
  const rules = ([['missile', 'Missile under 2 min: lidar on'], ['sink', 'Sink at 90%: radiators out'], ['hit', 'Hit: lidar on']] as const).map(([k, t]) => `<label class="sub" style="margin-right:8px"><input type="checkbox" data-act="rule" data-arg="${k}" ${s.rules[k] ? 'checked' : ''}> ${t}</label>`).join('');
  const heat = b ? `<dt>Heat sink</dt><dd>${bar(b.frac, b.frac > 0.8 ? 'r' : b.frac > 0.6 ? 'y' : '')} ${(b.frac * 100).toFixed(0)}% · ${s.radiators ? `empties in ${fDur(b.toEmptyS)}` : `<span class="warn">full in ${fDur(b.toFullS)}</span>`} <span class="sub">(${fW(b.inW)} in, radiators reject ${fW(b.outW)})</span></dd>` : '';
  const seen = E && E.seen.length ? E.seen.map((x) => { const tr = S!.tracks[String(x.track)]; const safe = x.at > x.r * 1.5, close = x.at > x.r; return `<tr><td>T${String(x.track).padStart(2, '0')} ${tr ? esc(tr.cls) : ''}</td><td>${fD(x.at)}</td><td class="${safe ? 'good' : close ? 'warn' : 'bad'}">${fD(x.r)}</td><td class="sub">${safe ? 'probably unseen' : close ? 'near the edge' : 'probably seen'}</td></tr>`; }).join('') : '';
  const edge = s.edgeOn != null ? `<button data-act="edgeOff" class="on">Edge-on to T${String(s.edgeOn).padStart(2, '0')} · release</button>` : `<button data-act="edgeOn" ${lastTrackSel != null ? '' : 'disabled'} title="While coasting, keep the bow (and the radiator edges) toward the selected contact">Hold edge-on to selected contact</button>`;
  return `<h3>EMCON <span class="sub">${esc(E?.label ?? s.posture.toUpperCase())}${s.postureBy === 'auto' ? ' · set by doctrine' : ''}</span></h3>
  <div class="row"><span class="seg">${segs}</span><button data-act="postureAuto" class="${s.postureBy === 'auto' ? 'on' : ''}" title="Let doctrine choose the posture">Auto</button></div>
  <div class="row">${rules}</div>
  <dl class="kv">${heat}${E && E.heard ? `<dt>Lidar heard</dt><dd class="warn">out to ${fD(E.heard)} by enemy ESM</dd>` : ''}</dl>
  ${seen ? `<table><tr><th>Contact</th><th>Range</th><th>Sees you at</th><th></th></tr>${seen}</table><p class="sub">"Sees you at": where a wide-field search at that contact's estimated position would probably first detect you, from your own signature toward it. It uses only your tracks, so a bad track gives a bad estimate.</p>` : ''}
  <div class="row">${edge}</div>
  <div class="row sub">Manual: <button data-act="rad" class="${s.radiators ? 'on' : ''}" title="Deployed radiators dump heat but glow in the infrared and are fragile">Radiators</button><button data-act="lidar" class="${s.lidar ? 'on' : ''}" title="Lidar ranging gives fire-control tracks but is heard far away by ESM">Lidar</button><button data-act="xpdr" class="${s.transponder ? 'on' : ''}" title="Broadcast your identity">Transponder</button></div>`;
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
  const rows = r.options.map((o, i) => `<tr class="${o.ok ? 'click' : ''}" ${o.ok ? `data-act="engCommit" data-arg="${i}"` : ''}><td>${o.hours} h</td><td class="${o.ok ? '' : 'bad'}">${fV(o.dv)}</td><td>${o.closing ? fV(o.closing) : '—'}</td><td>${fs(o.tInOwnLaser)}</td><td>${fs(o.tInTheirLaser)}</td><td>${o.coilHit}</td><td class="${o.sinkShare > 1 ? 'bad' : o.sinkShare > 0.5 ? 'warn' : ''}" title="${(o.heatJ / 1e9).toFixed(1)} GJ of laser waste heat">${o.heatJ ? (o.sinkShare * 100).toFixed(0) + '%' : '—'}</td><td>${o.ok ? '<button>Commit</button>' : '<span class="sub">no</span>'}</td></tr>`).join('');
  return `${chart}<p class="sub">Useful laser range: ours ${r.ownReach ? fD(r.ownReach) : 'none (no main laser)'}, theirs ${r.theirReach ? fD(r.theirReach) : 'none'}${r.theirAssumed ? ' (assumed: class unknown)' : ''}. Coilgun column: hit chance at 1,000 km against a target dodging on its kick stage (dodge cone ½·a·t²). Heat: main-laser waste heat for the pass (standoff: 10 min of fire) as a share of the heat sink's free room; over 100% means the radiators must come out to keep firing.</p>
  <table><tr><th>Meet in</th><th>Δv</th><th>Passing</th><th>Them in our laser</th><th>Us in theirs</th><th>Coilgun</th><th>Heat</th><th></th></tr>${rows}</table>`;
}

function fleetHTML(): string {
  if (!S) return '';
  const rows = S.ships.map((s) => `<tr class="click ${sel?.kind === 'ship' && sel.id === s.id ? 'sel' : ''}" data-act="selShip" data-arg="${s.id}"><td>${esc(s.name)}</td><td class="sub">${esc(s.cls)}</td><td>${s.alive ? (s.order.type === 'doctrine' ? esc(s.phase || s.role) : esc(s.order.type)) : '<span class="bad">lost</span>'}</td><td>${s.alive ? bar(s.structure / s.structureMax) : ''}</td><td>${s.thrusting ? '🔥' : ''}${s.radiators ? '' : '❄'}${s.lidar ? '◉' : ''}</td></tr>`).join('');
  return `<h3>Fleet — ${esc(NAVIES[S.player].short)} (${esc(NAVIES[S.player].doctrine)})</h3><table><tr><th>Ship</th><th>Class</th><th>Doing</th><th>Hull</th><th></th></tr>${rows}</table><div class="row">All ships: ${POST.map(([k, lab]) => `<button data-act="postureAll" data-arg="${k}">${lab}</button>`).join('')}<button data-act="postureAll" data-arg="auto">Auto</button></div><p class="sub">🔥 burning (bright) · ❄ radiators retracted (running cold) · ◉ lidar on (heard by ESM). On the plot, the letter before a ship's task is its posture: D dark, Q quiet, A active, G battle, C custom; ! means a rule broke silence.</p>`;
}

interface Threat { tr: Track; grp: number; r: number; closing: number; tca: number; dca: number; who: string }
/** Every contact with its relation to the nearest ship we care about (own ships, and the tutorial's tanker). */
function threats(): Threat[] {
  if (!S) return [];
  const own = S.ships.filter((s) => s.alive);
  const prot = S.scenario === 'escort' && S.flags.marigold ? S.tracks[String(S.flags.marigold)] : undefined;
  const refs: { name: string; p: V3; v: V3 }[] = own.map((s) => ({ name: s.name, p: s.p, v: s.v }));
  if (prot) refs.push({ name: 'Marigold', p: prot.p, v: prot.v });
  const out: Threat[] = [];
  for (const tr of Object.values(S.tracks)) {
    if (S.scenario === 'escort' && tr.id === S.flags.marigold) continue;
    let best: Threat | null = null;
    for (const o of refs) {
      const rp: V3 = [tr.p[0] - o.p[0], tr.p[1] - o.p[1], 0], rv: V3 = [tr.v[0] - o.v[0], tr.v[1] - o.v[1], 0];
      const r = hyp(rp[0], rp[1]);
      const [tca, dca] = closestApproach(rp, rv);
      const closing = -(rp[0] * rv[0] + rp[1] * rv[1]) / (r || 1);
      const score = tca > 0 ? dca : r;
      if (!best || score < (best.tca > 0 ? best.dca : best.r)) best = { tr, grp: 0, r, closing, tca, dca, who: o.name };
    }
    if (!best) continue;
    best.grp = tr.kind === 'missile' ? 0 : tr.ident === 'H' ? 1 : tr.ident === 'S' || tr.ident === 'U' ? 2 : tr.ident === 'N' ? 3 : 4;
    out.push(best);
  }
  out.sort((a, b) => a.grp - b.grp || (a.grp === 0 ? a.tca - b.tca : a.r - b.r));
  return out;
}
const SYM: Record<string, string> = { H: '◆', S: '■', U: '□', N: '■', D: '✕', F: '●' };
const fHM = (s: number) => { s = Math.max(0, s); const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60); return h ? `${h}h${String(m).padStart(2, '0')}` : `${m}m${String(Math.floor(s % 60)).padStart(2, '0')}s`; };
function trackActions(tr: Track): string {
  const canFire = tr.kind === 'ship' && tr.ident !== 'N';
  return `<div class="acts">${tr.kind === 'ship' && tr.teleDwell < 120 && tr.ident !== 'N' ? `<button data-act="teleOn" data-arg="${tr.id}" title="T: point the telescope of your ship at it">Telescope</button>` : ''}
    ${canFire ? `<button data-act="engageOn" data-arg="${tr.id}" title="E: plan fire on it">Engage</button><button data-act="interceptOn" data-arg="${tr.id}" title="I: intercept options">Intercept</button>` : ''}
    <button data-act="centerOn" data-arg="${tr.id}">Center</button></div>`;
}
const GRADE_COL: Record<string, string> = { good: 'good', fair: 'warn', poor: 'bad' };
/** v0.5: the range solution of a ship track, as a card line. */
function solLine(tr: Track): string {
  const q = S?.sol?.[tr.id];
  if (!q || tr.kind === 'missile') return '';
  return `<div class="t2"><span class="${GRADE_COL[q.grade]}">SOLUTION ${q.grade.toUpperCase()}</span> · RANGE ±${q.rel < 0.01 ? (q.rel * 100).toFixed(1) : (q.rel * 100).toFixed(0)}%${q.coast > 30 ? ` · <span class="warn">COASTING ${fHM(q.coast)}</span>` : ''}</div>`;
}
/** v0.5: what the player can do about a poor range (shown when the card is open). */
function solActions(tr: Track): string {
  const q = S?.sol?.[tr.id];
  if (!q || tr.kind !== 'ship' || q.grade === 'good') return '';
  const own = selShip() ?? (lastShipSel != null ? S!.ships.find((x) => x.id === lastShipSel && x.alive) : undefined);
  const enemy = S!.player === 'B' ? 'R' : 'B';
  const classes = Object.keys(DESIGNS).filter((c) => !['Tanker', 'Freighter'].includes(c) && Object.values(DESIGNS).length && (enemy === 'R' ? ['Ridgeback', 'Kestrel', 'Mote', 'Cutter'] : ['Constellation', 'Halyard', 'Watchman']).includes(c));
  return `<div class="t2 sub" style="white-space:normal">${esc(q.hint)}</div><div class="acts">${own && own.design.lidarW > 0 ? `<button data-act="ping" title="L: one lidar look from ${esc(own.name)}: ranges it, but every ESM in range hears you">Ping (${esc(own.name)})</button>` : ''}
    <select data-assume="${tr.id}" title="${tr.teleDwell >= 120 ? 'Inspected: the imaged aspect is used (±25%)' : 'Not inspected: aspect unknown (±60%). Point the telescope first for a better guess'}"><option value="">Assume class…</option>${classes.map((c) => `<option value="${c}">${esc(c)}</option><option value="${c}|dark">${esc(c)} (dark)</option>`).join('')}</select></div>`;
}
function threatCard(x: Threat, open: boolean): string {
  const tr = x.tr, col = idCol(tr.ident);
  const cpa = x.tca > 0 && x.tca < 48 * 3600 ? `CPA ${fD(x.dca)} to ${esc(x.who)} in ${fHM(x.tca)}` : `opening from ${esc(x.who)}`;
  return `<div class="tc ${lastTrackSel === tr.id ? 'sel' : ''}" style="--c:${col}" data-act="selTrack" data-arg="${tr.id}">
    <div class="t1"><b>${SYM[tr.ident] ?? '□'} T${String(tr.id).padStart(2, '0')} ${esc(tr.cls.toUpperCase())}</b><span class="chip" style="color:${col}">${identLabel(tr.ident).toUpperCase()}</span><span class="rng">${fD(x.r)}</span></div>
    <div class="t2">${x.closing >= 0 ? 'CLOSING' : 'OPENING'} ${fV(Math.abs(x.closing))} · ${cpa}</div>
    ${solLine(tr)}<div class="t2">Q${tr.q} ±${fD(tr.err)} · ${tr.seenBy} SENSOR${tr.seenBy === 1 ? '' : 'S'} · LAG ${tr.lag.toFixed(2)} s${tr.teleDwell >= 120 ? ' · INSPECTED' : tr.teleDwell > 0 ? ` · TELESCOPE ${Math.round(tr.teleDwell)}/120 s` : ''}</div>
    ${open ? trackActions(tr) + solActions(tr) : ''}</div>`;
}
function contHTML(): string {
  if (!S) return '';
  const list = threats();
  if (!list.length) return '<p class="sub">No contacts. Space is big: advance time or move pickets out for a wider baseline.</p>';
  const names = ['INBOUND MISSILES', 'HOSTILE', 'SUSPECT / UNKNOWN', 'NEUTRAL', 'DECOYS'];
  let html = '<div class="tb">';
  for (let gI = 0; gI < 5; gI++) {
    const g = list.filter((x) => x.grp === gI);
    if (!g.length) continue;
    html += `<div class="grp">${names[gI]} · ${g.length}</div>`;
    if (gI === 0) {
      // missiles grouped by the ship they are heading for
      const by = new Map<string, Threat[]>();
      for (const x of g) by.set(x.who, [...(by.get(x.who) ?? []), x]);
      for (const [who, ms] of by) html += `<div class="tc" style="--c:${C.H}"><div class="t1"><b>▼ ${ms.length} MISSILE${ms.length > 1 ? 'S' : ''} → ${esc(who.toUpperCase())}</b><span class="rng">${fD(Math.min(...ms.map((m) => m.r)))}</span></div><div class="t2">FIRST IMPACT IN ${fHM(Math.min(...ms.map((m) => m.tca > 0 ? m.tca : Infinity)))} · ${fV(Math.max(...ms.map((m) => m.closing)))} CLOSING</div></div>`;
      continue;
    }
    for (const x of g.slice(0, gI >= 3 ? 6 : 30)) html += threatCard(x, lastTrackSel === x.tr.id);
    if (gI >= 3 && g.length > 6) html += `<div class="sub">… and ${g.length - 6} more</div>`;
  }
  return html + '</div><p class="sub">Click a contact for actions. Right-click contacts, ships or empty space on the plot for more.</p>';
}

/** The selected contact or ship, as a "hook" card on the plot. */
function hookHTML(): string {
  if (!S) return '';
  const t = sel?.kind === 'track' ? S.tracks[String(sel.id)] : undefined;
  if (t) { const x = threats().find((q) => q.tr.id === t.id); return x ? threatCard(x, true).replace('class="tc', 'class="tc hk') : ''; }
  const s = sel?.kind === 'ship' ? S.ships.find((q) => q.id === sel!.id && q.alive) : undefined;
  if (!s) return '';
  const kDv = KICK[s.design.kick.type].ve * Math.log((s.mass - s.fusionProp) / Math.max(1, s.mass - s.fusionProp - s.kickProp));
  const missiles = s.weapons.filter((w) => w.def.kind === 'missiles').reduce((a, w) => a + w.ammo, 0);
  return `<div class="h1" style="--c:${C.F}"><b>● ${esc(s.name.toUpperCase())}</b><span class="sub">${esc(s.cls)}</span><span style="margin-left:auto">${s.order.type === 'doctrine' ? esc((s.phase || s.role).toUpperCase()) : esc(s.order.type.toUpperCase())}</span></div>
  <div class="t2">KICK ${fV(kDv)} · ${missiles} MSL · HULL ${pct(s.structure / s.structureMax)}% · HEAT ${pct(s.heat / s.design.sinkJ)}%${s.thrusting ? ' · BURNING' : ''}</div>
  <div class="acts"><button data-act="tab" data-arg="plan">Plan move</button><button data-act="tab" data-arg="wpn">Weapons</button><button data-act="doctrine">Doctrine</button><button data-act="evade">Evade</button><button data-act="decoy" ${s.decoys ? '' : 'disabled'}>Decoy</button></div>`;
}

function weaponRows(s: Ship): string {
  const T = S!.tracks;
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
  return `<table><tr><th>Weapon</th><th>Mode / target</th><th>Now</th></tr>${rows}</table>`;
}

const engSel = new Set<number>();
const engCount = new Map<number, number>();
let engArm = false;           // second click needed to fire against the ROE
let engArmSol = false;        // v0.5: second click needed to fire on a poor solution
let engAt: number | null = null;
let leakKey = '';

/** One-step engagement: who shoots, how many, when it lands, what the defence will do. */
function fireHTML(): string {
  const s = selShip();
  if (!S) return '';
  const t = selTrack();
  const hostile = Object.values(S.tracks).filter((x) => x.kind === 'ship' && (x.ident === 'H' || x.ident === 'S'));
  const pick = !t ? `<div class="grp">PICK A TARGET</div>${hostile.length ? hostile.map((x) => `<button data-act="engageOn" data-arg="${x.id}" style="margin:2px">${SYM[x.ident]} T${x.id} ${esc(x.cls)}</button>`).join('') : '<p class="sub">No hostile or suspect contacts.</p>'}` : '';
  let strike = '';
  if (t) {
    const col = idCol(t.ident);
    const roeOk = t.ident === 'H';
    const shooters = S.ships.filter((x) => x.alive && x.weapons.some((w) => w.def.kind === 'missiles' && w.ammo > 0));
    if (!engSel.size && s && shooters.includes(s)) engSel.add(s.id);
    const rowsS = shooters.map((x) => {
      const ammo = x.weapons.filter((w) => w.def.kind === 'missiles').reduce((a, w) => a + w.ammo, 0);
      const n = Math.min(ammo, engCount.get(x.id) ?? Math.min(4, ammo));
      const e = strikeEstimate(null as never, x, t);
      return `<div class="shooter"><input type="checkbox" data-sk="${x.id}" ${engSel.has(x.id) ? 'checked' : ''}><span class="nm">${esc(x.name)} <span class="sub">${fD(dist(x.p, t.p))} · ${Math.round(e.tof / 60)} min</span></span>
        <span class="step"><button data-act="engN" data-arg="${x.id}:-1">−</button><b style="min-width:22px;text-align:center">${n}</b><button data-act="engN" data-arg="${x.id}:1">+</button></span><span class="sub">/${ammo}</span></div>`;
    }).join('');
    const chosen = shooters.filter((x) => engSel.has(x.id));
    const total = chosen.reduce((a, x) => a + Math.min(x.weapons.filter((w) => w.def.kind === 'missiles').reduce((q, w) => q + w.ammo, 0), engCount.get(x.id) ?? 4), 0);
    const asap = S.t + Math.max(0, ...chosen.map((x) => strikeEstimate(null as never, x, t).tof));
    const tot = Math.max(asap, engAt ?? 0);
    const key = `${total}`;
    if (total > 0 && key !== leakKey) { leakKey = key; leakForecast = null; host.send({ type: 'leak', n: total, ph: 0.34, volleys: 3, id: total }); }
    const fc = leakForecast && leakForecast.key === key ? `<div class="kv" style="margin-top:6px"><dt>Leak forecast</dt><dd>P(≥1 hit) <b>${pct(leakForecast.pAny)}%</b> · expected ${leakForecast.mean.toFixed(1)} of ${total}</dd></div>` : '';
    const sol = S.sol?.[t.id];
    const poor = sol ? sol.grade === 'poor' : t.err > 2e4;
    const qWarn = sol ? (sol.grade !== 'good' ? `<p class="${sol.grade === 'poor' ? 'bad' : 'warn'}">SOLUTION ${sol.grade.toUpperCase()}: range ±${(sol.rel * 100).toFixed(0)}%. Missiles fly to where the track says it is; their seekers search about 2,500 km around that point. ${esc(sol.hint)}</p>` : '')
      : t.err > 2e4 ? `<p class="warn">TRACK ±${fD(t.err)}: too coarse for the missiles' divert. Get a second sensor on it, or lidar.</p>` : '';
    strike = `<div class="tc sel" style="--c:${col};cursor:default"><div class="t1"><b>${SYM[t.ident]} T${String(t.id).padStart(2, '0')} ${esc(t.cls.toUpperCase())}</b><span class="chip" style="color:${col}">${identLabel(t.ident).toUpperCase()}</span><span class="rng">${s ? fD(dist(s.p, t.p)) : ''}</span></div>
      <div class="t2">${roeOk ? '<span class="good">ROE: CLEARED TO ENGAGE</span>' : `<span class="bad">ROE: NOT IDENTIFIED HOSTILE — FIRING IS A VIOLATION${t.ident === 'N' ? ' (NEUTRAL)' : ''}</span>`}</div></div>
      <div class="grp">MISSILES · TIME ON TARGET</div>${rowsS || '<p class="sub">No ship has missiles left.</p>'}
      <div class="row"><span class="lbl">Arrive</span><button data-act="engAsap" class="${engAt == null ? 'on' : ''}">ASAP ${fT(asap)}</button><button data-act="engLater" class="${engAt != null ? 'on' : ''}">+30 min</button></div>
      ${qWarn}${fc}
      <button class="fire ${roeOk && !poor ? 'ok' : ''}" data-act="engFire" ${total ? '' : 'disabled'}>${!roeOk && !engArm ? 'ROE VIOLATION — CLICK AGAIN TO FIRE' : poor && !engArmSol ? 'POOR SOLUTION — CLICK AGAIN TO FIRE ANYWAY' : `FIRE ${total} MISSILE${total === 1 ? '' : 'S'} · ON TARGET ${fT(tot)}`}</button>
      ${s && s.weapons.some((w) => w.def.kind === 'coilgun' || (w.def.kind === 'laser' && w.def.role === 'main')) ? `<div class="grp">GUNS AND BEAMS · ${esc(s.name.toUpperCase())}</div><div class="row"><button data-act="engGuns">Assign to T${t.id}</button><button data-act="engGunsAuto">Release to auto</button></div>` : ''}`;
  }
  const posture = s ? (() => {
    const pdMode = s.weapons.find((w) => w.def.kind === 'flak' || (w.def.kind === 'laser' && w.def.role === 'pd'))?.mode ?? 'pd-self';
    const mainMode = s.weapons.find((w) => w.def.kind === 'coilgun' || (w.def.kind === 'laser' && w.def.role === 'main'))?.mode ?? 'auto';
    const b = (act: string, arg: string, on: boolean, txt: string) => `<button data-act="${act}" data-arg="${arg}" class="${on ? 'on' : ''}">${txt}</button>`;
    return `<div class="grp">POSTURE · ${esc(s.name.toUpperCase())}</div>
    <div class="row"><span class="lbl" style="width:84px">Point def.</span><span class="seg">${b('pdSet', 'pd-self', pdMode === 'pd-self', 'Self')}${b('pdSet', 'pd-area', pdMode === 'pd-area', 'Area 300 km')}${b('pdSet', 'hold', pdMode === 'hold', 'Off')}</span></div>
    <div class="row"><span class="lbl" style="width:84px">Main guns</span><span class="seg">${b('mainSet', 'auto', mainMode === 'auto', 'Auto')}${b('mainSet', 'hold', mainMode === 'hold', 'Hold')}</span>${mainMode === 'manual' ? '<span class="chip" style="color:var(--warn)">MANUAL</span>' : ''}</div>
    <div class="row"><span class="lbl" style="width:84px">ROE</span><span class="seg">${(['hold', 'tight', 'free'] as const).map((r) => b('roe', r, s.roe === r, r)).join('')}</span></div>
    <div class="row"><span class="lbl" style="width:84px">Decoys</span><span class="seg">${b('decoyAuto', '', s.autoDecoy, 'Auto')}</span><button data-act="decoy" ${s.decoys ? '' : 'disabled'}>Drop now (${s.decoys})</button></div>
    <details><summary class="sub">Per-weapon detail</summary>${weaponRows(s)}</details>`;
  })() : '<p class="sub">Select one of your ships for its weapon posture.</p>';
  return `<h3>Engage</h3>${pick}${strike}${posture}${s ? weaponDataHTML(s, t) : ''}`;
}

/** Laser resistance (J/m^2) of a class's armour on one zone, for the burn-through estimate. */
function zoneResist(cls: string, z: Zone): number {
  const d = DESIGNS[cls];
  return d ? d.armour[z].reduce((a, L) => a + L.t * ARMOUR[L.kind].rho * ARMOUR[L.kind].laser, 0) : 0;
}
const fSpot = (m: number) => m < 1 ? `${(m * 100).toFixed(m < 0.1 ? 1 : 0)} cm` : fD(m);
const fSec = (x: number) => !isFinite(x) || x > 86400 ? 'never' : x < 1 ? '<1 s' : x < 120 ? `${x.toFixed(0)} s` : x < 7200 ? `${(x / 60).toFixed(0)} min` : `${(x / 3600).toFixed(1)} h`;
let wdOpen: boolean | null = null; // the player's choice for the Weapons data panel (null: open when a contact is selected)
const SEEKER_TXT: Record<string, string> = { ir: 'passive IR (decoys work)', imaging: 'imaging IR (sees through decoys inside 500 km)', sal: 'semi-active lidar (needs your lidar on the target)' };

/**
 * What every weapon of the selected ship can do, from the same physics the simulation uses:
 * lasers by diffraction and the ablation threshold, coilguns by flight time and the dodge cone,
 * flak by rounds in the window, missiles by their stages, seekers and decoys. With a contact
 * selected, the numbers are worked out against it at its current range.
 */
function weaponDataHTML(s: Ship, t: Track | undefined): string {
  const tech = NAVIES[S!.player].tech, enemy = S!.player === 'B' ? 'R' : 'B';
  const R = t ? dist(s.p, t.p) : 0;
  const known = t && DESIGNS[t.cls] ? t.cls : null;
  const closing = t ? -(((t.v[0] - s.v[0]) * (t.p[0] - s.p[0]) + (t.v[1] - s.v[1]) * (t.p[1] - s.p[1])) / Math.max(1, R)) : 0;
  const tKick = known ? derive(DESIGNS[known], NAVIES[enemy].tech).kickAccel : 15;
  const tRad = known ? derive(DESIGNS[known], NAVIES[enemy].tech).radius : 15;
  const enemyMissiles = [...new Set(Object.values(DESIGNS).filter((d) => (enemy === 'R') === ['Ridgeback', 'Kestrel', 'Mote', 'Cutter'].includes(d.cls)).flatMap((d) => d.weapons.filter((w) => w.kind === 'missiles').map((w) => (w as { missile: MissileType }).missile)))];
  const rows: string[] = [];
  for (const ws of s.weapons) {
    const d = ws.def;
    const hp = ws.hp < 0.4 ? ' <span class="bad">(disabled)</span>' : ws.hp < 0.75 ? ' <span class="warn">(damaged: half power)</span>' : '';
    if (d.kind === 'laser') {
      const beam = d.beamW * tech.laserBeam;
      const at = (r: number) => laserIntensity(beam, d.lambda, d.aperture, r);
      const spot = (r: number) => 1.22 * d.lambda * r / d.aperture + 40e-9 * r;
      const reach = laserReach(beam, d.lambda, d.aperture);
      const waste = beam / d.eff - beam;
      const kill = (shield: number, r: number) => { const I = at(r) - ABLATION_THRESHOLD; return I > 0 ? shield / I : Infinity; };
      const vsMsl = enemyMissiles.map((k) => { const M = MISSILES[k]; const sh = M.kv ? M.kv.shieldJm2 : M.shieldJm2; const rr = d.role === 'main' ? [1e6, 3e5] : [3e5, 1e5, 3e4]; return `${esc(M.name.split(' ')[0])}${M.kv ? ' KV' : ''}: ${rr.map((r) => `${fSec(kill(sh, r))} at ${(r / 1e3).toLocaleString("en-US")} km`).join(', ')}`; }).join('<br>');
      let vsT = '';
      if (t && t.kind === 'ship') {
        const I = at(R), bow = known ? zoneResist(known, 'bow') : 0, side = known ? zoneResist(known, 'port') : 0;
        vsT = `<dt>On T${t.id} now</dt><dd>${fW(I * 1e-6 * 1e6)}/m² at ${fD(R)} (spot ${fSpot(spot(R))})${I <= ABLATION_THRESHOLD ? ' — <span class="bad">below the ablation threshold: no effect</span>' : known ? ` · burns through its bow armour in ${fSec(bow / (I - ABLATION_THRESHOLD))}, its side in ${fSec(side / (I - ABLATION_THRESHOLD))}` : ' · class unknown: armour unknown'}</dd>`;
      }
      rows.push(`<div class="grp">${esc(d.name.toUpperCase())} · ${d.role === 'main' ? 'MAIN BEAM' : 'POINT DEFENCE'}${hp}</div><dl class="kv">
        <dt>Beam</dt><dd>${fW(beam)} at ${(d.lambda * 1e9).toFixed(0)} nm, ${d.aperture} m mirror · ${(d.eff * 100).toFixed(0)}% efficient: ${fW(waste)} of waste heat into the sink while firing</dd>
        <dt>Spot radius</dt><dd>${fSpot(spot(1e5))} at 100 km · ${fSpot(spot(1e6))} at 1,000 km · ${fSpot(spot(1e7))} at 10,000 km</dd>
        <dt>Useful to</dt><dd>${fD(reach)} (beats the ${fW(ABLATION_THRESHOLD)}/m² re-radiation threshold by a useful margin)</dd>
        <dt>Burn time per missile</dt><dd>${vsMsl || '—'}<div class="sub">Missiles close at 3–8 km/s: they cross the last 100 km in 15–30 s.</div></dd>${vsT}</dl>`);
    } else if (d.kind === 'coilgun') {
      const ke = 0.5 * d.slugKg * d.muzzle * d.muzzle;
      const tof = (r: number) => r / Math.max(1, d.muzzle + Math.max(0, closing));
      const cone = (r: number) => 0.5 * tKick * tof(r) * tof(r);
      const hit = (r: number) => { const c = cone(r); return c < tRad ? 'high' : c < 4 * tRad ? 'fair' : c < 20 * tRad ? 'low' : 'very low'; };
      rows.push(`<div class="grp">${esc(d.name.toUpperCase())} · SPINAL GUN${hp}</div><dl class="kv">
        <dt>Slug</dt><dd>${d.slugKg} kg at ${fV(d.muzzle)}: ${(ke / 1e6).toFixed(0)} MJ (more with closing speed) · one every ${(1 / d.rof).toFixed(0)} s · ${ws.ammo} left</dd>
        <dt>Aim</dt><dd>Fires only along the ship's axis: the whole ship turns to aim</dd>
        <dt>Flight / dodge</dt><dd>${[1e5, 1e6, 3e6].map((r) => `${fD(r)}: ${fSec(tof(r))}, dodge cone ${fD(cone(r))} → ${hit(r)}`).join('<br>')}<div class="sub">Against ${known ? esc(known) : 'an unknown class'} (kick ${(tKick / G0).toFixed(1)} g, ${tRad.toFixed(0)} m across)${t ? `; closing ${fV(closing)}` : ''}</div></dd>
        ${t && t.kind === 'ship' ? `<dt>On T${t.id} now</dt><dd>${fD(R)}: ${fSec(tof(R))} flight, dodge cone ${fD(cone(R))} → <b>${hit(R)}</b></dd>` : ''}</dl>`);
    } else if (d.kind === 'flak') {
      const win = (vc: number) => d.range / vc;
      const pkill = (vc: number) => 1 - Math.pow(1 - d.pk, d.rof * win(vc));
      rows.push(`<div class="grp">${esc(d.name.toUpperCase())} · CLOSE-IN FLAK${hp}</div><dl class="kv">
        <dt>Rounds</dt><dd>${d.rof}/s, ${ws.ammo} left · range ${fD(d.range)} · ${(d.pk * 100).toFixed(0)}% per round</dd>
        <dt>Per missile</dt><dd>${[3e3, 6e3, 10e3].map((vc) => `${fV(vc)} closing: ${win(vc).toFixed(0)} s in range, ${(pkill(vc) * 100).toFixed(0)}% kill`).join('<br>')}</dd></dl>`);
    } else if (d.kind === 'missiles') {
      const M = MISSILES[d.missile];
      const vc = M.dv * 0.5;
      const tofR = (r: number) => (r - Math.min(r, 2.5e6)) / vc + Math.min(r, 2.5e6) / (vc + 0.35 * M.dv) + 60;
      rows.push(`<div class="grp">${esc(d.name.toUpperCase())} · ${esc(M.name.toUpperCase())}${hp}</div><dl class="kv">
        <dt>Load</dt><dd>${ws.ammo} of ${d.cells} cells · ${M.mass} kg each · cost ${M.cost}</dd>
        <dt>Flight</dt><dd>${fV(M.dv)} at ${(M.accel / G0).toFixed(0)} g${M.kv ? `, then a ${M.kv.mass} kg kill vehicle with ${fV(M.kv.dv)} at ${(M.kv.accel / G0).toFixed(0)} g for the end game` : ''} · ${fD(1e7)} in ${fSec(tofR(1e7))}, ${fD(2e7)} in ${fSec(tofR(2e7))}${t ? ` · T${t.id} in about ${fSec(tofR(R))}` : ''}</dd>
        <dt>Warhead</dt><dd>${M.warhead === 'htk' ? 'hit-to-kill: must strike the hull' : M.warhead === 'frag' ? `${M.fragments} × ${M.fragKg * 1000} g fragments, bursts ${fD(M.fuze)} short: forgiving of aim, weak on armour` : 'none (decoy)'}</dd>
        <dt>Seeker</dt><dd>${SEEKER_TXT[M.seeker ?? 'ir']} · ${Math.round(Math.acos(M.fov ?? 0.985) * 180 / Math.PI)}° field around the aim point${M.seeker === 'imaging' ? ` (resolves at ${fD(IMAGING_RANGE)})` : ''}</dd>
        <dt>Defences</dt><dd>${(M.decoys ?? 2) ? `releases ${M.decoys ?? 2} decoys and sprints inside 2,500 km` : 'releases no decoys'} · nose shield ${((M.kv ? M.kv.shieldJm2 : M.shieldJm2) / 1e9).toFixed(1)} GJ/m²${M.kv ? ' (kill vehicle)' : ''}</dd>
        ${M.note ? `<dt>Note</dt><dd class="sub">${esc(M.note)}</dd>` : ''}</dl>`);
    }
  }
  return `<details class="wdata" ${wdOpen ?? !!t ? 'open' : ''}><summary><b>WEAPONS DATA · ${esc(s.name.toUpperCase())}</b>${t ? ` <span class="sub">vs T${t.id} at ${fD(R)}</span>` : ''}</summary>${rows.join('')}</details>`;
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
  ${d.weapons.map((w, i) => w.kind === 'missiles' ? `<div class="row"><span class="lbl" style="width:150px">${esc(w.name)}</span><select data-dz="mt${i}">${(Object.keys(MISSILES) as MissileType[]).map((k) => `<option value="${k}" ${k === w.missile ? 'selected' : ''}>${esc(MISSILES[k].name)}</option>`).join('')}</select> <input data-dz="mc${i}" type="number" step="1" min="0" value="${w.cells}" style="width:60px"> cells</div>` : '').join('')}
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
    default: {
      const m = /^m([tc])(\d+)$/.exec(field);
      const w = m ? d.weapons[Number(m[2])] : undefined;
      if (m && w && w.kind === 'missiles') { if (m[1] === 't' && val in MISSILES) w.missile = val as MissileType; else if (m[1] === 'c') w.cells = Math.max(0, Math.min(60, Math.round(v))); }
    }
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
  const tf = S.scenario === 'taskforce';
  return `<h3>${tf ? 'Trojan Gate' : 'Lagrange Watch'}</h3><p>${esc(S.brief)}</p>
  <dl class="kv"><dt>${tf ? 'Relay' : 'Depot'}</dt><dd>${tf ? '' : depot.hp.toFixed(0) + '% · '}your armed ships within 5,000 km: ${near} · hostile: ${hostNear}</dd><dt>Control</dt><dd>${NAVIES.B.short} ${S.control.B} h · ${NAVIES.R.short} ${S.control.R} h</dd>
  <dt>Time left</dt><dd>${((S.endT - S.t) / 3600).toFixed(1)} h</dd><dt>Score</dt><dd>${S.score.B} : ${S.score.R}</dd></dl>
  ${interrupts.length ? `<h3>Interrupts</h3><table>${interrupts.slice(0, 8).map((x) => `<tr><td class="sub">${fT(x.t)}</td><td>${esc(x.why)}</td></tr>`).join('')}</table>` : ''}
  <h3>Timeline (predicted)</h3><table>${tl}</table><h3>Recent scoring</h3><table>${sc}</table>`;
}

function logHTML(): string {
  if (!S) return '';
  const all = (document.getElementById('logall') as HTMLInputElement | null)?.checked;
  return '<div class="log">' + S.log.filter((l) => all || !/burned a|flak killed|launched \d+ missile|Mass driver launched/.test(l.msg)).slice(-80).reverse().map((l) => `<p class="${l.kind === 'kill' ? 'bad' : l.kind === 'roe' ? 'warn' : l.kind === 'event' ? 'good' : ''}"><span class="t">${fT(l.t)}</span>${esc(l.msg)}</p>`).join('') + '</div>';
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
  if (S.over && !['startTutorial', 'startLagrange', 'startTaskForce', 'tutHide', 'centerOn', 'newGame', 'save', 'load', 'exportReplay', 'replay', 'dzReset'].includes(a)) return;
  switch (a) {
    case 'doctrine': if (s) send({ c: 'order', ship: s.id, order: { type: 'doctrine' } }); break;
    case 'coast': if (s) send({ c: 'order', ship: s.id, order: { type: 'coast' } }); break;
    case 'evade': if (s) send({ c: 'order', ship: s.id, order: { type: 'evade' } }); break;
    case 'decoy': if (s) send({ c: 'decoy', ship: s.id }); break;
    case 'roe': if (s) send({ c: 'roe', ship: s.id, roe: arg as Ship['roe'] }); break;
    case 'posture': if (s) send({ c: 'posture', ship: s.id, posture: arg as Ship['posture'] }); break;
    case 'ping': { const sh = s ?? (lastShipSel != null ? S.ships.find((x) => x.id === lastShipSel && x.alive) : undefined); if (sh) { send({ c: 'ping', ship: sh.id }); toast(`${sh.name}: lidar ping (heard by ESM)`); } break; }
    case 'postureAll': for (const x of S.ships) if (x.alive) send({ c: 'posture', ship: x.id, posture: arg as Ship['posture'] | 'auto' }); toast(`All ships: ${arg!.toUpperCase()}`); break;
    case 'postureAuto': if (s) send({ c: 'posture', ship: s.id, posture: 'auto' }); break;
    case 'rule': if (s && arg) send({ c: 'rules', ship: s.id, [arg]: !s.rules[arg as 'missile'] }); break;
    case 'edgeOn': if (s && lastTrackSel != null) { send({ c: 'edgeOn', ship: s.id, track: lastTrackSel }); toast(`${s.name}: bow and radiator edges toward T${lastTrackSel} while coasting`); } break;
    case 'edgeOff': if (s) send({ c: 'edgeOn', ship: s.id, track: null }); break;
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
    case 'nextEvent': host.send({ type: 'advance', seconds: 86400 }); break;
    case 'teleOn': { const id = Number(arg); lastTrackSel = id; const sh = selShip() ?? S.ships.find((x) => x.alive); if (sh) { send({ c: 'tele', ship: sh.id, track: id }); toast(`${sh.name}: telescope on T${id}`); } break; }
    case 'engageOn': lastTrackSel = Number(arg); sel = { kind: 'track', id: lastTrackSel }; engArm = false; engAt = null; setTab('wpn'); break;
    case 'interceptOn': {
      lastTrackSel = Number(arg); sel = { kind: 'track', id: lastTrackSel }; setTab('plan');
      const sh = selShip(); if (sh) { engReq++; engReport = null; host.send({ type: 'engage', ship: sh.id, track: lastTrackSel, mode: 'pass', standoff: 3e6, drive: 'kick', id: engReq }); }
      break;
    }
    case 'centerOn': { const tr = S.tracks[arg!]; if (tr) { const [x, y] = toView(tr.p); view.cx = x; view.cy = y; } break; }
    case 'engN': { const [id, d] = arg!.split(':').map(Number); const sh = S.ships.find((x) => x.id === id); if (sh) { const ammo = sh.weapons.filter((w) => w.def.kind === 'missiles').reduce((a, w) => a + w.ammo, 0); engCount.set(id, Math.max(1, Math.min(ammo, (engCount.get(id) ?? Math.min(4, ammo)) + d))); engSel.add(id); } renderPane(true); break; }
    case 'engAsap': engAt = null; renderPane(true); break;
    case 'engLater': engAt = S.t + 1800 + Math.max(0, ...[...engSel].map((id) => { const sh = S!.ships.find((x) => x.id === id); const tr = selTrack(); return sh && tr ? strikeEstimate(null as never, sh, tr).tof : 0; })); renderPane(true); break;
    case 'engFire': {
      const tr = selTrack(); if (!tr) break;
      if (tr.ident !== 'H' && !engArm) { engArm = true; renderPane(true); break; }
      if (S.sol?.[tr.id]?.grade === 'poor' && !engArmSol) { engArmSol = true; renderPane(true); break; }
      engArm = false; engArmSol = false;
      const chosen = S.ships.filter((x) => x.alive && engSel.has(x.id));
      const asap = S.t + Math.max(0, ...chosen.map((x) => strikeEstimate(null as never, x, tr).tof));
      const tot = Math.max(asap, engAt ?? 0);
      for (const x of chosen) {
        const ammo = x.weapons.filter((w) => w.def.kind === 'missiles').reduce((a, w) => a + w.ammo, 0);
        const n = Math.min(ammo, engCount.get(x.id) ?? Math.min(4, ammo));
        if (n > 0) send({ c: 'strike', ship: x.id, ships: [x.id], target: tr.id, perShip: n, tot });
      }
      toast(`Strike on T${tr.id}: on target ${fT(tot)}`); break;
    }
    case 'engGuns': if (s && lastTrackSel != null) { s.weapons.forEach((w, i) => { if (w.def.kind === 'coilgun' || (w.def.kind === 'laser' && w.def.role === 'main')) send({ c: 'fire', ship: s.id, weapon: i, target: lastTrackSel }); }); toast(`${s.name}: guns and beams on T${lastTrackSel}`); } break;
    case 'engGunsAuto': if (s) s.weapons.forEach((w, i) => { if (w.def.kind === 'coilgun' || (w.def.kind === 'laser' && w.def.role === 'main')) send({ c: 'mode', ship: s.id, weapon: i, mode: 'auto' }); }); break;
    case 'pdSet': if (s) s.weapons.forEach((w, i) => { if (w.def.kind === 'flak' || (w.def.kind === 'laser' && w.def.role === 'pd')) send({ c: 'mode', ship: s.id, weapon: i, mode: arg as Ship['weapons'][number]['mode'] }); }); setTimeout(() => renderPane(true), 100); break;
    case 'mainSet': if (s) s.weapons.forEach((w, i) => { if (w.def.kind === 'coilgun' || (w.def.kind === 'laser' && w.def.role === 'main')) send({ c: 'mode', ship: s.id, weapon: i, mode: arg as Ship['weapons'][number]['mode'] }); }); setTimeout(() => renderPane(true), 100); break;
    case 'ctxMove': case 'ctxMoveKick': {
      if (!s || !ctxPoint) break;
      // a co-rotating point, expressed as an offset from L1 (stays put on the rotating plot)
      const [l1] = lpoint('L1', S.t);
      const a = -moonAngle(S.t), c = Math.cos(a), sn = Math.sin(a);
      const d: V3 = [ctxPoint[0] - l1[0], ctxPoint[1] - l1[1], 0];
      send({ c: 'order', ship: s.id, order: { type: 'hold', ref: { kind: 'lpoint', point: 'L1', offset: [c * d[0] - sn * d[1], sn * d[0] + c * d[1], 0] }, drive: act2kick(arg) } });
      toast(`${s.name}: moving to the marked point on the ${act2kick(arg) === 'kick' ? 'kick stage' : 'fusion drive'}`); break;
    }
    case 'ctxStandoff': if (s && lastTrackSel != null) { const tr = S.tracks[String(lastTrackSel)]; if (tr) { const d = dist(s.p, tr.p) || 1; const off: V3 = [(s.p[0] - tr.p[0]) / d * 5e5, (s.p[1] - tr.p[1]) / d * 5e5, 0]; send({ c: 'order', ship: s.id, order: { type: 'hold', ref: { kind: 'track', id: tr.id, offset: off }, drive: 'kick' } }); toast(`${s.name}: closing to 500 km of T${tr.id}`); } } break;
    case 'ctxCold': if (s) send({ c: 'emcon', ship: s.id, radiators: !s.radiators }); break;
    case 'tutNext': tutStep = Math.min(STEPS.length - 1, tutStep + 1); renderPane(true); break;
    case 'tutPrev': tutStep = Math.max(0, tutStep - 1); renderPane(true); break;
    case 'startTutorial': startScenario('escort'); break;
    case 'startLagrange': startScenario('lagrange'); break;
    case 'startTaskForce': startScenario('taskforce'); break;
    case 'newGame': newGame(); break;
    case 'save': host.send({ type: 'save' }); break;
    case 'exportReplay': host.send({ type: 'exportReplay' }); break;
    case 'load': pickFile((txt) => host.send({ type: 'load', json: txt })); break;
    case 'replay': pickFile((txt) => host.send({ type: 'replay', json: txt })); break;
  }
}
let lastShipSel: number | null = null, lastTrackSel: number | null = null;
let ctxPoint: V3 | null = null;
const act2kick = (arg?: string): DriveSel => (arg === 'kick' ? 'kick' : 'transit');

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
  { title: 'Turns', body: 'Time is turn-based, as in Aurora: <b>▶▶ Next</b> (N) runs until something happens; the +30 s … +1 day buttons run a fixed turn unless interrupted. Press <b>+5m</b> now (Enter repeats the last turn). The tanker <b>Marigold</b> is the green diamond near you: a neutral.', done: () => (S?.t ?? 0) >= 300 },
  { title: 'An unknown contact', body: 'Open <b>Threats</b> (key K). Besides Marigold there is a contact with no transponder, off the lane toward the Moon. Click its card (or the square on the plot). Its position is an <b>error ellipse</b>: a passive sensor measures angles, not range. Its range is only a guess from how bright it is, so the ellipse is long along the line of sight: the card says <b>SOLUTION POOR</b>.', done: () => { const t = tutTrack(); return !!t && lastTrackSel === t.id; } },
  { title: 'Classify it', body: 'Press <b>Telescope</b> on its card (or T, or right-click it on the plot). The narrow telescope is far more sensitive along a known bearing; after about two minutes of dwell it reveals the class. Advance in short turns (+30 s).', done: () => { const t = tutTrack(); return !!t && (t.teleDwell >= 120 || t.ident === 'H'); } },
  { title: 'Solve its range', body: 'Look at the <b>SOLUTION</b> line on its card. You cannot fire on a guess: missiles fly to where the track says it is and their seekers search only about 2,500 km around that point. Range comes from geometry: <b>burning across the line of sight</b> (Halyard\'s station-keeping burns are doing that now: parallax), a second ship looking from another angle, a lidar <b>Ping</b> (L: exact, but every enemy listening hears you), or <b>assuming a class</b> once the telescope has imaged it. Far contacts in the list stay POOR for a long time: that is normal. When this one reads GOOD or FAIR, go on.', done: () => { const t = tutTrack(); const q = t ? S?.sol?.[t.id] : undefined; return !!q && q.grade !== 'poor' || (S?.t ?? 0) > 2 * 3600 || !S?.ao; } },
  { title: 'Wait for its move', body: 'Under strict rules of engagement you may not fire on it yet: it is not identified <b>Hostile</b>. Press <b>▶▶ Next</b>. The clock stops by itself when something changes — watch the toast at the top. A burn on a military kick stage or a racing drive is evidence; a weapon launch certainly is.', done: () => { const t = tutTrack(); return !!t && t.ident === 'H' || (S?.t ?? 0) > 2 * 3600; } },
  { title: 'Plan the intercept', body: 'It is chasing Marigold. Open <b>Plan</b> (P): the <b>engagement planner</b> lists intercept options against the selected contact for the next day — Δv against your budget, the passing speed, and how long each side spends inside the other\'s useful laser range (the closing speed decides it). Compute options; commit one if you like, or press <b>Doctrine</b> in the Ship tab and Halyard will place itself between Marigold and the threat.', done: () => !!engReport || (escortShip()?.order.type ?? 'doctrine') !== 'doctrine' || (S?.t ?? 0) > 4.5 * 3600 },
  { title: 'Fire control', body: 'Open <b>Engage</b> (E). Under Posture, set point defence to <b>Area 300 km</b> so it also shoots missiles aimed at Marigold. <b>Assign</b> guns and beams to the contact once it is Hostile: a spinal gun fires only when the ship points at the target, and at 1,000 km a target dodging on its kick stage moves farther than the ship is long during the slug\'s flight (the dodge cone).', done: () => !!escortShip()?.weapons.some((w) => w.mode === 'pd-area') },
  { title: 'Strike', body: 'In <b>Engage</b>, with the contact selected: Halyard is ticked; set the missile count with − and +, and press <b>FIRE</b>. The leak forecast updates as you change the count. Missiles pace themselves to arrive together; each releases two decoys and sprints when close.', done: () => (S?.stats['launch:B:lance'] ?? 0) > 0 || (S?.sched ?? 0) > 0 || (S?.t ?? 0) > 6 * 3600 },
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
  const ms = Object.values(MISSILES).map((m) => `<tr><td>${m.name}<div class="sub">${esc(m.note ?? '')}</div></td><td>${m.mass} kg${m.kv ? ` + ${m.kv.mass} kg KV` : ''}</td><td>${fV(m.dv)}${m.kv ? ` + ${fV(m.kv.dv)}` : ''}</td><td>${(m.accel / G0).toFixed(0)} g${m.kv ? ` / ${(m.kv.accel / G0).toFixed(0)} g` : ''}</td><td>${m.warhead === 'htk' ? 'hit-to-kill' : m.warhead === 'frag' ? `${m.fragments} × ${m.fragKg * 1000} g fragments` : 'none (decoy)'}</td><td>${esc(SEEKER_TXT[m.seeker ?? 'ir'].split(' (')[0])}</td><td>${(m.shieldJm2 / 1e9).toFixed(1)} GJ/m²</td></tr>`).join('');
  return `<h3>Classes</h3><table><tr><th>Class</th><th>Navy</th><th>Mass</th><th>Transit</th><th>Kick</th><th>Laser zone</th><th>Warm IR (W/sr)</th><th>Cost</th></tr>${rows}</table>
  <h3>Missiles (kinetic, no nuclear warheads)</h3><table><tr><th>Missile</th><th>Mass</th><th>Δv</th><th>Accel</th><th>Warhead</th><th>Seeker</th><th>Nose shield</th></tr>${ms}</table>
  <h3>Navies</h3>${(['B', 'R'] as const).map((k) => `<p><b style="color:${NAVIES[k].color}">${NAVIES[k].name}</b> — ${NAVIES[k].doctrine}. ${esc(NAVIES[k].blurb)}</p>`).join('')}
  <h3>Physics notes</h3><p class="sub">Laser spot radius 1.22 λR/D plus 40 nrad jitter; surfaces re-radiate below ${fW(ABLATION_THRESHOLD)}/m² so lasers lose effect with range. Coilgun dodge cone ½·a·t². IR detection range √(I / (SNR·NEI)); planetary disks add clutter (Earth ×20, Moon ×8), the Sun's glare ×300. Every observation is light-delayed.</p>`;
}
function gameHTML(): string {
  const seed = S?.seed ?? 1;
  return `<h3>New game</h3><div class="row">Scenario <select id="g-scen"><option value="lagrange">Lagrange Watch (48 h)</option><option value="taskforce" ${S?.scenario === 'taskforce' ? 'selected' : ''}>Trojan Gate: task-force battle (36 h)</option><option value="escort" ${S?.scenario === 'escort' ? 'selected' : ''}>Tutorial: First Watch (escort, 10 h)</option></select></div><div class="row">Seed <input id="g-seed" type="number" value="${seed}" style="width:90px"><button data-act="rndSeed">🎲</button></div>
  <div class="row">Play as <select id="g-side"><option value="B">${NAVIES.B.short} (defend)</option><option value="R">${NAVIES.R.short} (attack)</option></select></div>
  <div class="row">Meridian plan <select id="g-coa"><option value="">Hidden (random)</option>${Object.entries(COAS).map(([k, v]) => `<option value="${k}">${esc(v.name)}</option>`).join('')}</select></div>
  <p class="sub">Custom designs from the Design tab: ${Object.keys(customDesigns).length ? esc(Object.keys(customDesigns).join(', ')) : 'none'}.</p>
  <div class="row"><label title="v0.4 sensors: a passive track slowly finds its own range. Off (default): passive sensors measure angles only; range comes from triangulation, your own manoeuvre, lidar or a class guess."><input type="checkbox" id="g-classic"> Classic sensors (v0.4: passive tracks find range by themselves)</label></div>
  <div class="row"><button class="big" data-act="newGame">Start</button></div>
  <h3>Interrupts (turn-based time)</h3><p class="sub">The +30 s … +1 day buttons run until the time is up or one of these happens.</p>
  <div class="row">${(['contact', 'launch', 'hit', 'arrival', 'event'] as const).map((k) => `<label><input type="checkbox" data-irq="${k}" ${S?.irq?.[k] !== false ? 'checked' : ''}> ${({ contact: 'new contact', launch: 'missile launch', hit: 'own ship hit', arrival: 'arrival or burn done', event: 'kills, ROE and events' })[k]}</label>`).join(' ')}</div>
  <h3>Save, load, replay</h3><div class="row"><button data-act="save">Save game</button><button data-act="load">Load game…</button></div>
  <div class="row"><button data-act="exportReplay" title="Seed plus your orders: replays exactly">Export replay</button><button data-act="replay">Watch replay…</button></div>
  <p class="sub">Engine: ${host.mode === 'worker' ? 'Web Worker' : 'main thread'} · deterministic maths, so a seed plus orders always replays the same battle.</p>`;
}
function startScenario(sc: 'escort' | 'lagrange' | 'taskforce'): void {
  trails.clear(); sel = null; debriefShown = false; planPath = []; planResult = null; S = null; tutStep = 0; tutHidden = false; interrupts.length = 0; lastShipSel = null; lastTrackSel = null; engReport = null; node = null;
  host.send({ type: 'new', seed: Math.floor(Math.random() * 1e6), player: 'B', scenario: sc, designs: customDesigns });
  $('#ov').classList.remove('show');
  setTimeout(showBrief, 200);
}
function newGame(): void {
  const scen = ((document.getElementById('g-scen') as HTMLSelectElement | null)?.value ?? 'lagrange') as 'escort' | 'lagrange' | 'taskforce';
  tutStep = 0; tutHidden = false; interrupts.length = 0; lastShipSel = null; lastTrackSel = null; engReport = null; node = null;
  const seed = Number((document.getElementById('g-seed') as HTMLInputElement | null)?.value ?? Math.floor(Math.random() * 1e6));
  const player = ((document.getElementById('g-side') as HTMLSelectElement | null)?.value ?? 'B') as 'B' | 'R';
  const coa = ((document.getElementById('g-coa') as HTMLSelectElement | null)?.value || undefined) as CoaId | undefined;
  trails.clear(); sel = null; debriefShown = false; planPath = []; planResult = null; S = null;
  const classic = !!(document.getElementById('g-classic') as HTMLInputElement | null)?.checked;
  host.send({ type: 'new', seed, player, coa, designs: customDesigns, scenario: scen, classic });
  document.querySelectorAll('.win').forEach((w) => w.classList.remove('open'));
  setTimeout(showBrief, 200);
}
function showBrief(): void {
  if (!S) { setTimeout(showBrief, 100); return; }
  const ov = $('#ov');
  const tut = S.scenario === 'escort';
  ov.innerHTML = `<div class="card"><h1>${tut ? 'First Watch' : S.scenario === 'taskforce' ? 'Trojan Gate' : 'Lagrange Watch'}</h1><p class="sub">SpaceOps v0.6 · ${tut ? 'tutorial · ' : ''}cislunar space, the 2250s · seed ${S.seed}</p>
  <p>${esc(S.brief)}</p>
  <h2>How it works</h2><ul>
  <li>Time is <b>turn-based</b>: +30 s … +1 day run until the time is up or something happens (a new contact, a launch, a hit, an arrival). Continuous speeds are there too.</li>
  <li>Your ships fly their <b>doctrine</b> until you give an order. Plan intercepts in the <b>Plan</b> tab (engagement planner, maneuver nodes) and run your weapons by hand in the <b>Fire</b> tab.</li>
  <li><b>Fusion drives</b> push at milli-g: moves take many hours and their plumes are seen across cislunar space. <b>Kick stages</b> give about a g for a few hundred m/s: spend them on dodges and intercepts.</li>
  <li>The map is in the <b>rotating frame</b> (Earth–Moon line fixed), so L-points stand still. Contacts are light-delayed and uncertain; the Moon hides what is behind it.</li>
  <li><b>Range</b>: passive sensors measure angles, not range. A new contact's range is a guess from its brightness (a dark ship looks farther than it is). Get a real range by a second ship looking from another angle, by burning across the line of sight, by a lidar <b>ping</b> (L, heard by the enemy) or by assuming its class. Contact cards grade the <b>solution</b>: missiles fired on a poor one search in the wrong place.</li><li><b>Emissions</b>: every ship has a posture (D dark, Q quiet, A active, G battle). Deployed radiators and lidar can be seen or heard hundreds of thousands of km away; running dark fills the heat sink, which vents on its own at 90%. The Ship tab shows where each contact probably sees you.</li><li>Hold the depot within 5,000 km. Strict ROE: only contacts identified Hostile may be engaged.</li></ul>
  <p class="sub">Keys: Space pause · 1–6 speed · B side bar · Tab cycle ships · wheel zoom · drag pan · Shift-drag ruler · R rotating/inertial frame.</p>
  <div class="row"><button class="big on" id="go">${tut ? 'Begin the tutorial' : 'Begin (paused)'}</button>${tut ? '<button data-act="startLagrange">Skip to Lagrange Watch</button>' : '<button data-act="startTutorial">Play the tutorial first</button>'}${S.scenario === 'lagrange' ? '<button data-act="startTaskForce">Task-force battle: Trojan Gate</button>' : ''}</div></div>`;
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
  ${S.scenario === 'escort' ? '<p>First Watch: you escorted Marigold against a boarding cutter. Try Lagrange Watch next (Game → New game).</p>' : ''}<p ${S.scenario !== 'lagrange' ? 'hidden' : ''}>The Meridian plan was: <b>${esc(COAS[S.coa as CoaId]?.name ?? S.coa)}</b>. ${P === 'B' ? `Your intelligence said: ${esc(COAS[S.intel as CoaId]?.name ?? '')}${S.intel === S.coa ? ' (correct)' : ' (wrong)'}.` : ''}</p>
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
  c.addEventListener('mousemove', (e) => { mouse = { x: e.offsetX, y: e.offsetY }; });
  c.addEventListener('mouseleave', () => { mouse = null; });
  c.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    if (!S) return;
    const p = pick(e.offsetX, e.offsetY);
    const m = $('#ctx');
    let html = '';
    const own = selShip();
    if (p?.kind === 'track') {
      const tr = S.tracks[String(p.id)];
      lastTrackSel = p.id; sel = p;
      html = `<div class="ch">T${tr.id} ${esc(tr.cls.toUpperCase())} · ${identLabel(tr.ident).toUpperCase()}</div>
        ${tr.ident !== 'N' && tr.kind === 'ship' ? `<button data-act="engageOn" data-arg="${tr.id}">Engage…  (E)</button><button data-act="interceptOn" data-arg="${tr.id}">Intercept options…  (I)</button>${own ? `<button data-act="ctxStandoff">Close to 500 km (${esc(own.name)})</button>` : ''}` : ''}
        ${tr.kind === 'ship' ? `<button data-act="teleOn" data-arg="${tr.id}">Point telescope  (T)</button>` : ''}${tr.kind === 'ship' && own ? `<button data-act="edgeOn">Hold edge-on (${esc(own.name)})</button>` : ''}<button data-act="centerOn" data-arg="${tr.id}">Center</button>`;
    } else if (p?.kind === 'ship') {
      const sh = S.ships.find((x) => x.id === p.id)!;
      lastShipSel = p.id; sel = p;
      html = `<div class="ch">${esc(sh.name.toUpperCase())}</div><button data-act="tab" data-arg="plan">Plan move…</button><button data-act="doctrine">Doctrine</button><button data-act="coast">Coast</button><button data-act="evade">Evade (kick jinks)</button><button data-act="decoy">Drop decoy</button><button data-act="posture" data-arg="dark">Go dark  (D)</button><button data-act="posture" data-arg="quiet">Quiet  (Q)</button><button data-act="posture" data-arg="active">Active: lidar on  (A)</button><button data-act="tab" data-arg="wpn">Weapons…</button>`;
    } else {
      ctxPoint = unscr(e.offsetX, e.offsetY);
      html = own ? `<div class="ch">${esc(own.name.toUpperCase())} · MARKED POINT</div><button data-act="ctxMove" data-arg="transit">Move here (fusion)</button><button data-act="ctxMoveKick" data-arg="kick">Move here (kick stage)</button><button data-act="nextEvent">Next event</button>` : `<div class="ch">SELECT ONE OF YOUR SHIPS FIRST</div><button data-act="nextEvent">Next event</button>`;
    }
    m.innerHTML = html; m.style.display = 'block';
    m.style.left = Math.min(e.clientX, innerWidth - 220) + 'px'; m.style.top = Math.min(e.clientY, innerHeight - 260) + 'px';
    renderPane(true);
  });
  document.addEventListener('mousedown', (e) => { if (!(e.target as HTMLElement).closest('#ctx')) $('#ctx').style.display = 'none'; });
  document.addEventListener('click', (e) => { if ((e.target as HTMLElement).closest('#ctx button')) setTimeout(() => { $('#ctx').style.display = 'none'; }, 0); });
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
  document.addEventListener('toggle', (e) => { const el = e.target as HTMLDetailsElement; if (el.classList?.contains('wdata')) wdOpen = el.open; }, true);
  document.addEventListener('change', (e) => {
    const el = e.target as HTMLInputElement;
    if (el.dataset.assume && S && el.value) {
      const [cls, dk] = el.value.split('|');
      const sh = S.ships.find((x) => x.alive && (x.id === lastShipSel || lastShipSel == null));
      if (sh) { send({ c: 'assume', ship: sh.id, track: Number(el.dataset.assume), cls, dark: dk === 'dark' }); toast(`T${el.dataset.assume}: ranged from brightness as a ${dk ? 'dark ' : ''}${cls}`); }
      el.value = '';
      return;
    }
    if (el.dataset.wm && lastShipSel != null) { send({ c: 'mode', ship: lastShipSel, weapon: Number(el.dataset.wm), mode: el.value as Ship['weapons'][number]['mode'] }); setTimeout(() => renderPane(true), 120); return; }
    if (el.dataset.wt && lastShipSel != null) { send({ c: 'fire', ship: lastShipSel, weapon: Number(el.dataset.wt), target: el.value ? Number(el.value) : null }); return; }
    if (el.dataset.sk) { const id = Number(el.dataset.sk); if (el.checked) engSel.add(id); else engSel.delete(id); engArm = false; renderPane(true); return; }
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
    else if (e.key === 'n' || e.key === 'N') host.send({ type: 'advance', seconds: 86400 });
    else if ((e.key === 't' || e.key === 'T') && lastTrackSel != null) act('teleOn', String(lastTrackSel));
    else if ((e.key === 'e' || e.key === 'E') && lastTrackSel != null) act('engageOn', String(lastTrackSel));
    else if ((e.key === 'i' || e.key === 'I') && lastTrackSel != null) act('interceptOn', String(lastTrackSel));
    else if (e.key >= '1' && e.key <= '6') host.send({ type: 'speed', x: sp[Number(e.key) - 1] });
    else if (e.key === 'b' || e.key === 'B') document.body.classList.toggle('noside');
    else if (e.key === 'l' || e.key === 'L') act('ping');
    else if ('dqagDQAG'.includes(e.key) && e.key.length === 1) { const k = e.key.toLowerCase(); act('posture', k === 'd' ? 'dark' : k === 'q' ? 'quiet' : k === 'a' ? 'active' : 'battle'); }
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
