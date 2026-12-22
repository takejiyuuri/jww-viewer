// 計測の吸着と値を、別に計算した正解と比べる（年末開発強化 作業2）。
// 場所の分かっている図形（線の交わり・円・円弧・楕円・点）を、縮尺の違うレイヤグループと、部品（回転・裏返し・縦横別の倍率・2 段の入れ子）の中に置く。
// 正解の場所は、図面に書いた倍精度の値から、この検査の中の式だけで出す（src/measure は、確かめる相手としてだけ呼ぶ）。
//   ①端点・交点・中点・中心・円周点に吸着した場所と種類と縮尺 ②直交（水平・垂直）で吸着した場所
//   ③距離・合計・面積・外周・角度の値と、画面に出す文字 ④「属性」に出る長さ・半径
// 合格の決まり：用紙の原点から 1m 以内で、実寸の差が 0.05mm 以内。
//   node tools/verify-truth-measure.ts [図面の枚数 40] [種 1]
import { loadDrawing } from '../src/formats/load.ts';
import { SnapIndex, snapTable } from '../src/measure/snap.ts';
import { formatAngle, formatArea, formatLength, measureAngles, measureArea, measureLengths, type MeasurePoint } from '../src/measure/measure.ts';
import { lineTable } from '../src/render/builder.ts';
import { entSize2 } from '../src/render/entities.ts';
import { KIND } from '../src/render/geometry.ts';
import { makeJww } from './jww-synth.mjs';
import { rng } from './check-samples.mjs';

type Pt = [number, number];
type Move = (p: Pt) => Pt;
const [N = 40, SEED = 1] = process.argv.slice(2).map(Number);
const TOL = 0.05;
const TAU = Math.PI * 2;
/** 吸着の半径（用紙 mm）。指 1 本分（約 22px）を、図形が画面いっぱいになるくらいに拡大したときの長さ */
const RADIUS = 1;
/** 吸着の優先順位（docs と画面の動きの決まり）：距離 × 重み が小さいものを選ぶ。線の上は 2.2 */
const WEIGHT: Record<string, number> = { endpoint: 0.4, center: 0.45, intersection: 0.55, midpoint: 0.95, quadrant: 0.95 };

// ---------- 図形（1 組は用紙で約 20mm 四方） ----------
type Shape =
  | { line: [number, number, number, number] }
  | { arc: [cx: number, cy: number, r: number, start: number, sweep: number, circle: boolean, tilt: number, flat: number] }
  | { point: Pt };
interface Spot { kind: string; p: Pt; angle?: number; mixed?: boolean; half?: boolean; of?: number /** 何番目の図形の点か */ }
interface Kit { shapes: Shape[]; spots: Spot[]; other?: number /** ほかのグループに置く図形の番号 */ }

const arcAt = (a: readonly [number, number, number, number, number, boolean, number, number], th: number): Pt => {
  const x = a[2] * Math.cos(th), y = a[2] * a[7] * Math.sin(th);
  return [a[0] + x * Math.cos(a[6]) - y * Math.sin(a[6]), a[1] + x * Math.sin(a[6]) + y * Math.cos(a[6])];
};
const cross2 = (a: number[], b: number[]): Pt => {
  const d = (a[2] - a[0]) * (b[3] - b[1]) - (a[3] - a[1]) * (b[2] - b[0]);
  const t = ((b[0] - a[0]) * (b[3] - b[1]) - (b[1] - a[1]) * (b[2] - b[0])) / d;
  return [a[0] + t * (a[2] - a[0]), a[1] + t * (a[3] - a[1])];
};
const ends = (l: number[]): Spot[] => [
  { kind: 'endpoint', p: [l[0], l[1]] }, { kind: 'endpoint', p: [l[2], l[3]] }, { kind: 'midpoint', p: [(l[0] + l[2]) / 2, (l[1] + l[3]) / 2] },
];

/** 図形の組を 1 つ作る（中心のまわりの座標） */
function makeKit(r: () => number): Kit {
  const j = (v: number, w = 1): number => v + (r() - 0.5) * w; // 少しずつ形を変える
  const q = r();
  if (q < 0.35) { // 線どうしの交わり。2 割は、縮尺の違うグループの線との交わり
    const a: [number, number, number, number] = [j(-9), j(0), j(9), j(3)], b: [number, number, number, number] = [j(-6), j(-3), j(-3), j(9)];
    const mixed = r() < 0.2;
    return { shapes: [{ line: a }, { line: b }], spots: [...ends(a), ...ends(b).map((x) => ({ ...x, of: 1 })), { kind: 'intersection', p: cross2(a, b), mixed }], other: mixed ? 1 : undefined };
  }
  if (q < 0.6) { // 円と、円をつらぬく線
    const c: [number, number, number, number, number, boolean, number, number] = [j(0), j(0), j(7, 2), 0, TAU, true, 0, 1];
    const h = j(3.2, 0.6), slope = j(0, 0.2), l: [number, number, number, number] = [c[0] - 10, c[1] + h - 10 * slope, c[0] + 10, c[1] + h + 10 * slope];
    // 線 y = h + slope·x と円の交わり（中心を原点にして 2 次方程式）
    const A = 1 + slope * slope, B = h * slope, D = Math.sqrt(B * B - A * (h * h - c[2] * c[2]));
    const hits = [(-B - D) / A, (-B + D) / A].map((x): Spot => ({ kind: 'intersection', p: [c[0] + x, c[1] + h + slope * x] }));
    return { shapes: [{ arc: c }, { line: l }], spots: [{ kind: 'center', p: [c[0], c[1]] }, ...hits, ...ends(l)] };
  }
  if (q < 0.7) { // 円が 2 つ
    const R = j(6, 1), s = j(5, 1), d = j(7, 1);
    const x = (d * d + R * R - s * s) / (2 * d), y = Math.sqrt(R * R - x * x);
    return {
      shapes: [{ arc: [-4, 0, R, 0, TAU, true, 0, 1] }, { arc: [-4 + d, 0, s, 0, TAU, true, 0, 1] }],
      spots: [{ kind: 'center', p: [-4, 0] }, { kind: 'center', p: [-4 + d, 0] }, { kind: 'intersection', p: [-4 + x, y] }, { kind: 'intersection', p: [-4 + x, -y] }],
    };
  }
  if (q < 0.9) { // 円弧（半分は楕円の弧）
    const flat = r() < 0.5 ? 1 : 0.3 + r() * 0.5;
    const a: [number, number, number, number, number, boolean, number, number] = [j(0), j(0), j(8, 1), r() * TAU, (0.3 + r() * 1.3) * Math.PI, false, r() * TAU, flat];
    const spots: Spot[] = [{ kind: 'center', p: [a[0], a[1]] }, { kind: 'endpoint', p: arcAt(a, a[3]) }, { kind: 'endpoint', p: arcAt(a, a[3] + a[4]) }];
    spots.push({ kind: 'midpoint', p: [NaN, NaN], half: true }); // 置いたあとの形で、長さの真ん中を求める
    return { shapes: [{ arc: a }], spots };
  }
  const p: Pt = [j(0, 6), j(0, 6)];
  return { shapes: [{ point: p }], spots: [{ kind: 'center', p }] };
}

// ---------- 図面 ----------
interface Placed { kit: Kit; move: Move; group: number; other: number; round: number | null; name: string }
interface Drawing { scales: number[]; placed: Placed[]; bytes: Uint8Array }
const place = (at: Pt, s: Pt, rot: number): Move => ([x, y]) => {
  const u = x * s[0], v = y * s[1];
  return [at[0] + u * Math.cos(rot) - v * Math.sin(rot), at[1] + u * Math.sin(rot) + v * Math.cos(rot)];
};
function makeDrawing(seed: number): Drawing {
  const r = rng(seed), pick = <T>(l: readonly T[]): T => l[Math.floor(r() * l.length)];
  const scales = Array.from({ length: 16 }, (_, g) => (g < 4 ? pick([1, 10, 20, 50, 100, 200, 300, 500]) : 1));
  const entities: object[] = [], defs: object[] = [], placed: Placed[] = [];
  const put = (s: Shape, layer: [number, number]): object => ({ ...s, layer });
  for (let gy = -7; gy <= 7; gy++) for (let gx = -9; gx <= 9; gx++) {
    const kit = makeKit(r), at: Pt = [gx * 50 + r() * 8, gy * 50 + r() * 8]; // 端の組で原点から約 580mm
    const group = Math.floor(r() * 4), layer: [number, number] = [group, 1 + Math.floor(r() * 15)];
    const other = scales.findIndex((s) => s !== scales[group]);
    const base = kit.shapes.map((s, i) => put(s, i === kit.other ? [other, 1] : layer));
    const how = kit.other !== undefined ? 0 : Math.floor(r() * 5);
    if (how <= 1) {
      // 部品にしない。位置だけずらす（書く値は、ずらしたあとの倍精度の値）
      const move = place(at, [1, 1], 0);
      const shift = (s: Shape): Shape => ('line' in s ? { line: [...move([s.line[0], s.line[1]]), ...move([s.line[2], s.line[3]])] }
        : 'arc' in s ? { arc: [...move([s.arc[0], s.arc[1]]), ...s.arc.slice(2)] as never } : { point: move(s.point) });
      entities.push(...base.map((e) => ({ ...e, ...shift(e as Shape) })));
      placed.push({ kit, move, group, other, round: 1, name: 'そのまま' });
      continue;
    }
    const rot = pick([0, Math.PI / 2, Math.PI, r() * TAU]), k = 0.6 + r() * 0.5;
    const s: Pt = how === 2 ? [k * pick([1, -1]), 0] : [k, 0];
    s[1] = how === 2 ? pick([1, -1]) * Math.abs(s[0]) : how === 3 ? pick([1, -1]) * k * (0.6 + r() * 0.5) : k;
    const no = defs.length + 1;
    defs.push({ no, entities: kit.shapes.map((x) => put(x, [0, 0])) });
    if (how < 4) {
      entities.push({ ref: no, at, scale: s, rot, layer });
      placed.push({ kit, move: place(at, s, rot), group, other, round: how === 2 ? k : null, name: how === 2 ? '部品（回転・裏返し）' : '部品（縦横別の倍率）' });
    } else {
      // 2 段の入れ子。内側も回して裏返す
      const inner: Pt = [r() * 4 - 2, r() * 4 - 2], s2: Pt = [pick([1, -1]), 1], rot2 = r() * TAU;
      defs.push({ no: no + 1, entities: [{ ref: no, at: inner, scale: s2, rot: rot2 }] });
      entities.push({ ref: no + 1, at, scale: s, rot, layer });
      const a = place(inner, s2, rot2), b = place(at, s, rot);
      placed.push({ kit, move: (p) => b(a(p)), group, other, round: k, name: '部品の中の部品' });
    }
  }
  return { scales, placed, bytes: makeJww({ entities, defs, scale: 1, groupScales: scales }) };
}

/** 組の図形を、図面の上の短い線の並びにしたもの（吸着の点と線の遠さを比べるためだけに使う） */
function outline(q: Placed): Pt[][] {
  return q.kit.shapes.map((s) => {
    if ('point' in s) return [];
    if ('line' in s) return [q.move([s.line[0], s.line[1]]), q.move([s.line[2], s.line[3]])];
    return Array.from({ length: 721 }, (_, i) => q.move(arcAt(s.arc, s.arc[3] + (s.arc[4] * i) / 720)));
  }).filter((l) => l.length);
}
/** 円弧の、長さで半分の所（部品で縦横別の倍率になった楕円の弧も、置いたあとの長さで測る）。2 万に刻んで足す */
function halfway(q: Placed): Pt {
  const a = (q.kit.shapes[0] as { arc: Parameters<typeof arcAt>[0] }).arc, n = 20000;
  const pts = Array.from({ length: n + 1 }, (_, i) => q.move(arcAt(a, a[3] + (a[4] * i) / n)));
  const step = pts.slice(1).map((p, i) => Math.hypot(p[0] - pts[i][0], p[1] - pts[i][1]));
  let left = step.reduce((x, y) => x + y, 0) / 2, i = 0;
  while (left > step[i]) left -= step[i++];
  return [pts[i][0] + ((pts[i + 1][0] - pts[i][0]) * left) / step[i], pts[i][1] + ((pts[i + 1][1] - pts[i][1]) * left) / step[i]];
}
function lineGap(lines: Pt[][], [x, y]: Pt): number {
  let best = Infinity;
  for (const l of lines) for (let i = 1; i < l.length; i++) {
    const [ax, ay] = l[i - 1], dx = l[i][0] - ax, dy = l[i][1] - ay;
    const t = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy || 1)));
    best = Math.min(best, Math.hypot(ax + dx * t - x, ay + dy * t - y));
  }
  return best;
}

// ---------- 比べる ----------
let failures = 0;
const bad = new Map<string, unknown[]>(), done = new Map<string, number>(), worst = new Map<string, number>();
const see = (name: string, ok: boolean, info: () => unknown, diff = 0): void => {
  done.set(name, (done.get(name) ?? 0) + 1);
  worst.set(name, Math.max(worst.get(name) ?? 0, diff));
  if (!ok) bad.set(name, [...(bad.get(name) ?? []), info()]);
};
const KIND_NAME: Record<string, string> = { endpoint: '端点', center: '中心・点', intersection: '交点', midpoint: '中点', quadrant: '円周点' };
/** 四捨五入の境目（2 つの値のあいだに境目がある）なら、文字の最後の桁は違ってよい */
const sameText = (a: number, b: number, got: string, write: (v: number) => string): boolean => got === write(b) || (got === write(a) && Math.abs(a - b) <= TOL * 3);
const writeLength = (mm: number): string => (Math.round(Math.abs(mm) * 10) >= 10000 ? `${(mm / 1000).toFixed(3)} m` : `${mm.toFixed(1)} mm`);

interface Found { want: Pt; got: MeasurePoint; scale: number }
async function run(seed: number, levels: boolean): Promise<void> {
  const d = makeDrawing(seed), r = rng(seed + 7);
  // 正式版の作り（円の線分を持たず、何段かの升目で探す）と、従来の作りの両方で確かめる
  lineTable.lazy = levels; snapTable.levels = levels; snapTable.curves = levels;
  const { scene } = await loadDrawing(d.bytes.slice().buffer as ArrayBuffer, 'truth.jww');
  lineTable.lazy = false;
  const index = new SnapIndex(scene);
  const found: Found[] = [];
  for (const q of d.placed) {
    const lines = outline(q);
    const spots = q.kit.spots.map((s) => ({ ...s, p: s.half ? halfway(q) : q.move(s.p) }));
    // 円周点は、図面の右を 0° とした 45° おき（部品を回しても、図面の向きで数える）
    if (q.round !== null) for (const s of q.kit.shapes) if ('arc' in s && s.arc[5]) {
      const [cx, cy] = q.move([s.arc[0], s.arc[1]]);
      for (let a = 0; a < 360; a += 45) spots.push({ kind: 'quadrant', angle: a, p: [cx + s.arc[2] * q.round * Math.cos((a * Math.PI) / 180), cy + s.arc[2] * q.round * Math.sin((a * Math.PI) / 180)] });
    }
    for (const s of spots) {
      if (spots.some((o) => o !== s && Math.hypot(o.p[0] - s.p[0], o.p[1] - s.p[1]) < RADIUS * 2.5)) continue; // 近くに別の吸着先がある
      // 指は少し外れた所。線の上より点のほうが選ばれる向きを選ぶ
      let tap: Pt | null = null;
      for (let k = 0; k < 24 && !tap; k++) {
        const th = r() * TAU, off = (0.1 + r() * 0.5) * RADIUS, p: Pt = [s.p[0] + off * Math.cos(th), s.p[1] + off * Math.sin(th)];
        if (off * WEIGHT[s.kind] < 0.85 * 2.2 * lineGap(lines, p)) tap = p;
      }
      if (!tap) continue;
      const own = s.of !== undefined && s.of === q.kit.other ? q.other : q.group, S = d.scales[own];
      const hit = index.query(tap[0], tap[1], RADIUS, { minRadius: 0.5 });
      const name = `${KIND_NAME[s.kind]}（${q.name}）`;
      const diff = Math.hypot(hit.x - s.p[0], hit.y - s.p[1]) * S;
      const group = s.mixed ? !!hit.ambiguousGroup : hit.glayer === own && !hit.ambiguousGroup;
      see(name, hit.kind === s.kind && diff <= TOL && group && (s.angle === undefined || hit.angle === s.angle),
        () => ({ 図面: seed, 縮尺: S, 正解: [s.kind, ...s.p, s.angle], アプリ: [hit.kind, hit.x, hit.y, hit.angle], グループ: [own, hit.glayer, hit.ambiguousGroup], 差mm: diff }), diff);
      if (hit.kind === s.kind) found.push({ want: s.p, got: { x: hit.x, y: hit.y, glayer: hit.glayer, kind: hit.kind, scale: hit.ambiguousGroup ? null : scene.scales[hit.glayer] }, scale: S });
    }
  }

  // 直交：置いた点から水平・垂直にのばした線が、図形の線と交わる所
  const all = d.placed.flatMap((o) => outline(o).map((l) => ({ o, l })));
  for (let n = 0; n < 60; n++) {
    const from = found[Math.floor(r() * found.length)], v = r() < 0.5 ? 1 : 0; // v=1：水平（y が同じ）
    const level = from.want[v], hits: Array<{ o: Placed; at: number }> = [];
    for (const { o, l } of all) for (let i = 1; i < l.length; i++) {
      const a = l[i - 1], b = l[i];
      if ((a[v] - level) * (b[v] - level) < 0) hits.push({ o, at: a[1 - v] + ((level - a[v]) / (b[v] - a[v])) * (b[1 - v] - a[1 - v]) });
    }
    const mine = hits.filter((h) => 'line' in h.o.kit.shapes[0] && !h.o.kit.other).sort(() => r() - 0.5);
    const h = mine.find((x) => Math.abs(x.at - from.want[1 - v]) > 3 && !hits.some((y) => y !== x && Math.abs(y.at - x.at) < 3));
    if (!h) continue;
    // 端点・交点の真横も吸着先になるので、近くにあるときは見ない
    const near = d.placed.flatMap((o) => o.kit.spots.map((s) => o.move(s.p))).some((p) => Math.abs(p[1 - v] - h.at) < 3 && Math.abs(p[v] - level) < 3);
    if (near) continue;
    const tap: Pt = [0, 0];
    tap[1 - v] = h.at + (r() - 0.5) * 0.6; tap[v] = level + (r() - 0.5) * 0.6;
    const hit = index.queryOnAxis(from.got.x, from.got.y, v ? 'horizontal' : 'vertical', tap[0], tap[1], RADIUS, { minRadius: 0.5 });
    const S = d.scales[h.o.group], want: Pt = v ? [h.at, level] : [level, h.at], diff = Math.hypot(hit.x - want[0], hit.y - want[1]) * S;
    see('直交（水平・垂直の線の上）', diff <= TOL && (v ? hit.y === from.got.y : hit.x === from.got.x), () => ({ 図面: seed, 縮尺: S, 正解: want, アプリ: [hit.kind, hit.x, hit.y], 差mm: diff }), diff);
  }

  // 値：同じ縮尺の点を 2〜8 個選んで測る
  for (let n = 0; n < 120; n++) {
    const S = found[Math.floor(r() * found.length)].scale;
    const pool = found.filter((f) => f.scale === S && f.got.scale !== null);
    const pts = Array.from({ length: 2 + Math.floor(r() * 7) }, () => pool[Math.floor(r() * pool.length)]).filter((p, i, a) => a.indexOf(p) === i);
    if (pts.length < 2) continue;
    const got = pts.map((p) => p.got), W = pts.map((p) => p.want);
    const gap = (a: Pt, b: Pt): number => Math.sqrt((a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2) * S;
    const m = measureLengths(got, 12345);
    let sum = 0;
    for (let i = 1; i < W.length; i++) {
      const want = gap(W[i - 1], W[i]), v = m.segments[i - 1], diff = Math.abs(v - want);
      sum += want;
      see('距離', diff <= TOL && m.scales[i - 1] === S && !m.mixed && sameText(v, want, formatLength(v), writeLength), () => ({ 図面: seed, 縮尺: S, 正解: want, アプリ: v, 文字: formatLength(v) }), diff);
    }
    see('距離の合計', Math.abs(m.total - sum) <= TOL * W.length, () => ({ 図面: seed, 正解: sum, アプリ: m.total }), Math.abs(m.total - sum));
    if (W.length < 3) continue;
    // 面積：辺ごとの台形の面積を足す（アプリは三角形に分けて足している）
    let twice = 0, round = 0;
    for (let i = 0; i < W.length; i++) {
      const a = W[i], b = W[(i + 1) % W.length];
      twice += (a[1] + b[1]) * (a[0] - b[0]);
      round += gap(a, b);
    }
    const area = (Math.abs(twice) / 2) * S * S, g = measureArea(got, 12345), da = Math.abs(g.area - area);
    // 点が 0.05mm ずれると、面積は（外周 × 0.05mm）まで変わりうる
    const writeArea = (v: number): string => (Math.round(v * 10) >= 1e5 ? `${(v / 1e6).toFixed(3)} m²` : `${v.toFixed(1)} mm²`);
    see('面積', da <= round * TOL && !g.mixed && formatArea(g.area) === writeArea(g.area), () => ({ 図面: seed, 縮尺: S, 正解: area, アプリ: g.area, 外周: round }), da / round);
    see('外周', Math.abs(g.perimeter - round) <= TOL * W.length, () => ({ 正解: round, アプリ: g.perimeter }), Math.abs(g.perimeter - round));
    const deg = measureAngles(got);
    for (let i = 1; i + 1 < W.length; i++) {
      const a = Math.atan2(W[i - 1][1] - W[i][1], W[i - 1][0] - W[i][0]), b = Math.atan2(W[i + 1][1] - W[i][1], W[i + 1][0] - W[i][0]);
      let want = Math.abs(a - b) * (180 / Math.PI);
      if (want > 180) want = 360 - want;
      const v = deg[i - 1], short = Math.min(gap(W[i - 1], W[i]), gap(W[i], W[i + 1]));
      const allow = Math.max(1e-4, ((TOL * 2) / short) * (180 / Math.PI)), diff = v === null ? Infinity : Math.abs(v - want);
      const near = Number(formatAngle(v ?? NaN).replace('°', ''));
      see('角度', diff <= allow && Math.abs(near - want) <= 0.005 + allow, () => ({ 図面: seed, 正解: want, アプリ: v }), diff);
    }
  }
  // 縮尺の違う点のあいだは、決めつけずに「またいでいる」と知らせる
  for (let n = 0; n < 20; n++) {
    const a = found[Math.floor(r() * found.length)], b = found.find((f) => f.scale !== a.scale && f.got.scale !== null);
    if (!b || a.got.scale === null) continue;
    const m = measureLengths([a.got, b.got], 70), want = Math.hypot(a.want[0] - b.want[0], a.want[1] - b.want[1]) * 70;
    see('縮尺の違う図をまたぐ', m.mixed && Math.abs(m.total - want) <= TOL * 5, () => ({ 図面: seed, 正解: want, アプリ: m }), Math.abs(m.total - want));
  }

  // 属性に出る長さ・半径（図形ごと）
  const e = scene.entities, lens: number[] = [], radii: number[] = [];
  for (const q of d.placed) q.kit.shapes.forEach((s, i) => {
    const S = d.scales[i === q.kit.other ? q.other : q.group];
    if ('line' in s) { const a = q.move([s.line[0], s.line[1]]), b = q.move([s.line[2], s.line[3]]); lens.push(Math.hypot(a[0] - b[0], a[1] - b[1]) * S); }
    if ('arc' in s && q.round !== null && s.arc[7] === 1) radii.push(s.arc[2] * q.round * S);
  });
  const app = (ok: (k: number) => boolean): number[] => Array.from({ length: e.count }, (_, i) => i).filter((i) => ok(i)).map((i) => e.size[i] * scene.scales[e.group[i]]);
  const round = (i: number): boolean => (e.kind[i] === KIND.arc || e.kind[i] === KIND.circle) && !(entSize2(e, i) > 0 && Math.abs(entSize2(e, i) - e.size[i]) > e.size[i] * 1e-6);
  for (const [name, want, got] of [['属性の長さ', lens, app((i) => e.kind[i] === KIND.line)], ['属性の半径', radii, app(round)]] as const) {
    const a = [...want].sort((x, y) => x - y), b = [...got].sort((x, y) => x - y);
    see(`${name}（数）`, a.length === b.length, () => ({ 正解: a.length, アプリ: b.length }));
    a.forEach((v, i) => see(name, Math.abs(v - b[i]) <= TOL, () => ({ 図面: seed, 正解: v, アプリ: b[i] }), Math.abs(v - b[i])));
  }
}
for (let k = 0; k < N; k++) await run(SEED * 1000 + k, k % 2 === 0);
for (const [name, n] of done) {
  const w = bad.get(name), unit = name === '角度' ? '°' : name === '面積' ? 'mm² ÷ 外周 mm' : 'mm';
  if (w) failures++;
  console.log(`${w ? 'NG' : 'OK'}: ${name} ${w ? JSON.stringify({ 違い: w.length, 例: w.slice(0, 3) }) : ''}`.trimEnd());
  console.log(`      調べた数 ${n}、差の最大 ${worst.get(name)!.toExponential(2)}${unit}`);
}
console.log(failures ? `\n${failures} 件 NG` : '\nすべて OK');
process.exit(failures ? 1 : 0);
