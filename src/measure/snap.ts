import { CURVE_STRIDE, KIND, SNAP_FLAG, type Scene } from '../render/geometry.ts';
import { entLines } from '../render/entities.ts';
import { segsOf, type SegReader } from '../render/segs.ts';

export type SnapKind = 'endpoint' | 'center' | 'intersection' | 'midpoint' | 'online' | 'free';

/** 水平・垂直の拘束方向 */
export type Axis = 'horizontal' | 'vertical';

export interface SnapResult {
  x: number;
  y: number;
  kind: SnapKind;
  glayer: number;
  /**
   * 交点のように、どのレイヤグループの図形なのかが一意に決まらない場合に立つ。
   * 縮尺を自動で決めてしまうと計測値が何倍もずれるため、呼び出し側で避ける。
   */
  ambiguousGroup?: boolean;
}

/** 種別ごとの優先度。距離に掛けて比較するので小さいほど優先される。 */
const WEIGHT: Record<SnapKind, number> = {
  endpoint: 0.4,
  center: 0.45,
  intersection: 0.55,
  midpoint: 0.95,
  online: 2.2,
  free: 999,
};

/** 1 セルにまたがりすぎる線分は個別に持たず全件走査に回す */
const BIG_SPAN = 24;
/** 索引を作るとき、線分をまとめて読む本数（一時の置き場は 4096 × 16 バイト） */
const BUILD_CHUNK = 4096;
/**
 * 段階5-6 第3段階 3-1：吸着の索引を「何段かの升目」にする開発用の切り替え（既定は切ってあり、今の 1 段の升目のまま）。
 * - 1 段目は今と同じ升目。2 段目から上は升の一辺を 8 倍ずつ大きくし、いちばん上の段は図面全体が 1 升になるまで作る
 * - 線分は、またぐ升が 4 個以下になるいちばん細かい段に入れる。いちばん上の段は 1 升なので、どの線分もどこかの段に必ず入る
 *   （今の作りの「24 升を超える長い線は升に入れず、毎回ぜんぶ調べる」をなくす）
 * - 指の近くを調べるときは、2 段目から上は指の周りの升だけを見てから、1 段目を今と同じ順で見る。
 *   集めた線分は今と同じ式で距離を測り、今と同じ順（距離、同じなら番号の小さい順）で選ぶので、答えは今と同じ
 */
export const snapTable = { levels: false };
/** 段ごとに升の一辺を何倍にするか */
const LEVEL_SCALE = 8;
/** 線分を入れる段を決める：またぐ升がこの数以下になるいちばん細かい段 */
const LEVEL_SPAN = 4;

/** 調べ済みの印（2 バイト）に使う回の番号の上限。ここに届いたら印を全部消して 1 から数え直す */
export const VISIT_LIMIT = 0xffff;

/** 交点を求めるために掛け合わせる線分の数（指に近い順の先頭から） */
const CROSS_MAX = 60;

/**
 * 線分の端や円弧の範囲に「乗っている」とみなす隔たり（図面上の mm）。
 * 線分の座標は 32 ビットの浮動小数で持つので、ちょうど端に乗っているはずの交点もわずかにはみ出す
 * （A0 の用紙の中なら丸めはこれより小さい）。はみ出して外れても、そこには端点の候補がある
 */
const LEN_EPS = 1e-4;

/**
 * 円・円弧・楕円（弧）の元の式。曲線上の点は (cx, cy) + (ux, uy)·cosθ + (vx, vy)·sinθ で、
 * θ は start から sweep ぶん（sweep が 2π なら一周）
 */
interface Curve {
  cx: number; cy: number;
  ux: number; uy: number;
  vx: number; vy: number;
  start: number;
  sweep: number;
}

const TAU = Math.PI * 2;

function curveAt(curves: Float64Array, k: number): Curve {
  const o = k * CURVE_STRIDE;
  return {
    cx: curves[o + 1], cy: curves[o + 2],
    ux: curves[o + 3], uy: curves[o + 4],
    vx: curves[o + 5], vy: curves[o + 6],
    start: curves[o + 7], sweep: curves[o + 8],
  };
}

function curvePoint(c: Curve, th: number): [number, number] {
  const co = Math.cos(th), si = Math.sin(th);
  return [c.cx + c.ux * co + c.vx * si, c.cy + c.uy * co + c.vy * si];
}

/**
 * 点 (x, y) を表す θ。曲線から外れた点なら、中心から見て同じ向きにある曲線上の点の θ
 * （楕円は、真円に引き伸ばしたときに同じ向きになる点）
 */
function curveAngle(c: Curve, x: number, y: number): number {
  const px = x - c.cx, py = y - c.cy;
  const det = c.ux * c.vy - c.uy * c.vx;
  return Math.atan2((c.ux * py - c.uy * px) / det, (c.vy * px - c.vx * py) / det);
}

/** 曲線の大きさ（長いほうの半径） */
function curveSize(c: Curve): number {
  return Math.max(Math.hypot(c.ux, c.uy), Math.hypot(c.vx, c.vy));
}

function isRound(c: Curve): boolean {
  const ul = Math.hypot(c.ux, c.uy), vl = Math.hypot(c.vx, c.vy);
  return Math.abs(ul - vl) <= ul * 1e-9 && Math.abs(c.ux * c.vx + c.uy * c.vy) <= ul * vl * 1e-9;
}

/**
 * θ が円弧の範囲に入っていれば、start から数えた表し方に直して返す。入っていなければ NaN。
 * 端から tol（角度）以内なら入っているとみなす
 */
function inArc(c: Curve, th: number, tol: number): number {
  const span = Math.abs(c.sweep);
  if (span >= TAU - 1e-12) return th;
  const dir = c.sweep >= 0 ? 1 : -1;
  let d = (dir * (th - c.start)) % TAU;
  if (d < 0) d += TAU;
  if (d <= span + tol) return c.start + dir * d;
  if (d >= TAU - tol) return c.start + dir * (d - TAU);
  return NaN;
}

/** θ を円弧の範囲に収める（外れていれば近いほうの端） */
function clampArc(c: Curve, th: number): number {
  const t = inArc(c, th, 0);
  if (!Number.isNaN(t)) return t;
  const dir = c.sweep >= 0 ? 1 : -1;
  let d = (dir * (th - c.start)) % TAU;
  if (d < 0) d += TAU;
  return d - Math.abs(c.sweep) < TAU - d ? c.start + c.sweep : c.start;
}

/** p·cosθ + q·sinθ = w を満たす θ（0〜2 個）を out に積む */
function solveTrig(p: number, q: number, w: number, out: number[]): void {
  const r = Math.hypot(p, q);
  if (!(r > 0)) return;
  let k = w / r;
  if (Math.abs(k) > 1) {
    // 接している所は、丸めの誤差でわずかに届かないことがある
    if (Math.abs(k) - 1 > 1e-9) return;
    k = Math.sign(k);
  }
  const phi = Math.atan2(q, p);
  const a = Math.acos(k);
  out.push(phi + a);
  if (a > 0) out.push(phi - a);
}

/** 線分 a→b と曲線の交点を out に [x, y, ...] で積む（折れ線ではなく元の曲線との交点） */
function lineCurve(ax: number, ay: number, bx: number, by: number, c: Curve, out: number[]): void {
  const dx = bx - ax, dy = by - ay;
  const len2 = dx * dx + dy * dy;
  if (!(len2 > 1e-24)) return;
  // 線の法線との内積が 0 になる θ
  const nx = -dy, ny = dx;
  const ths: number[] = [];
  solveTrig(nx * c.ux + ny * c.uy, nx * c.vx + ny * c.vy, nx * (ax - c.cx) + ny * (ay - c.cy), ths);
  const len = Math.sqrt(len2);
  const tol = LEN_EPS / curveSize(c);
  for (const t of ths) {
    const th = inArc(c, t, tol);
    if (Number.isNaN(th)) continue;
    const [x, y] = curvePoint(c, th);
    const s = ((x - ax) * dx + (y - ay) * dy) / len2;
    if (s * len < -LEN_EPS || (s - 1) * len > LEN_EPS) continue;
    out.push(x, y);
  }
}

/**
 * 水平線 y = v（horizontal でなければ垂直線 x = v）と曲線の交点の、線に沿った座標（x または y）を out に積む
 */
function axisCurve(c: Curve, horizontal: boolean, v: number, out: number[]): void {
  const ths: number[] = [];
  if (horizontal) solveTrig(c.uy, c.vy, v - c.cy, ths);
  else solveTrig(c.ux, c.vx, v - c.cx, ths);
  const tol = LEN_EPS / curveSize(c);
  for (const t of ths) {
    const th = inArc(c, t, tol);
    if (Number.isNaN(th)) continue;
    const [x, y] = curvePoint(c, th);
    out.push(horizontal ? x : y);
  }
}

/**
 * 2 つの曲線の交点を、弦どうしの交点 (x, y) から詰めて求める（ニュートン法）。
 * 収まらない、どちらかの範囲から外れる、弦の交点から reach より離れる、のどれかなら null
 */
function curveCurve(c1: Curve, c2: Curve, x: number, y: number, reach: number): [number, number] | null {
  let t1 = curveAngle(c1, x, y);
  let t2 = curveAngle(c2, x, y);
  const size = Math.max(curveSize(c1), curveSize(c2));
  // 座標の桁に見合った丸めの誤差より小さくなれば収まったとみなす
  const tiny = Math.max(size, Math.abs(c1.cx), Math.abs(c1.cy), Math.abs(c2.cx), Math.abs(c2.cy)) * 1e-12;
  for (let n = 0; ; n++) {
    const co1 = Math.cos(t1), si1 = Math.sin(t1);
    const co2 = Math.cos(t2), si2 = Math.sin(t2);
    const fx = c1.cx + c1.ux * co1 + c1.vx * si1 - (c2.cx + c2.ux * co2 + c2.vx * si2);
    const fy = c1.cy + c1.uy * co1 + c1.vy * si1 - (c2.cy + c2.uy * co2 + c2.vy * si2);
    if (Math.hypot(fx, fy) <= tiny) break;
    if (n >= 20) return null;
    // 接線の向き
    const d1x = -c1.ux * si1 + c1.vx * co1, d1y = -c1.uy * si1 + c1.vy * co1;
    const d2x = -c2.ux * si2 + c2.vx * co2, d2y = -c2.uy * si2 + c2.vy * co2;
    const det = d2x * d1y - d1x * d2y;
    if (!(Math.abs(det) > size * size * 1e-12)) return null;
    t1 += (fx * d2y - d2x * fy) / det;
    t2 += (fx * d1y - d1x * fy) / det;
  }
  if (Number.isNaN(inArc(c1, t1, LEN_EPS / curveSize(c1))) || Number.isNaN(inArc(c2, t2, LEN_EPS / curveSize(c2)))) return null;
  const p = curvePoint(c1, t1);
  return Math.hypot(p[0] - x, p[1] - y) <= reach ? p : null;
}

/** 円弧の中点（長さで二等分する点）の θ */
function arcMidAngle(c: Curve): number {
  // 真円なら角度の真ん中。楕円は細かく刻んで長さを足し、半分になる所を探す
  if (isRound(c)) return c.start + c.sweep / 2;
  const steps = 512;
  const acc = new Float64Array(steps + 1);
  let [px, py] = curvePoint(c, c.start);
  for (let k = 1; k <= steps; k++) {
    const [x, y] = curvePoint(c, c.start + (c.sweep * k) / steps);
    acc[k] = acc[k - 1] + Math.hypot(x - px, y - py);
    px = x;
    py = y;
  }
  const half = acc[steps] / 2;
  let k = 1;
  while (k < steps && acc[k] < half) k++;
  const f = acc[k] > acc[k - 1] ? (half - acc[k - 1]) / (acc[k] - acc[k - 1]) : 0;
  return c.start + (c.sweep * (k - 1 + f)) / steps;
}

/** 線分ごとの元の式の番号（Scene.curves の何件目か）を引く。円・円弧・楕円を折った線分でなければ -1 */
export interface CurveMap {
  of(i: number): number;
}

/** 線分ごとに 1 つずつ番号を持つ形。式の範囲が重なっているときだけ使う */
class DenseCurveMap implements CurveMap {
  private readonly table: Int32Array;
  constructor(table: Int32Array) {
    this.table = table;
  }
  of(i: number): number {
    return this.table[i] ?? -1;
  }
}

/**
 * 式ごとの線分の範囲だけを持つ形。範囲は線分の順に並び、重ならないので、
 * i を含む範囲を二分探索で探せば、線分ごとに番号を持つ形と同じ答えになる
 */
class RangeCurveMap implements CurveMap {
  private readonly from: Int32Array;
  private readonly to: Int32Array;
  private readonly curve: Int32Array;
  constructor(from: Int32Array, to: Int32Array, curve: Int32Array) {
    this.from = from;
    this.to = to;
    this.curve = curve;
  }
  of(i: number): number {
    const from = this.from;
    let lo = 0, hi = from.length - 1, at = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      if (from[mid] <= i) {
        at = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return at >= 0 && i < this.to[at] ? this.curve[at] : -1;
  }
}

/** 式 k が受け持つ線分の範囲 [from, to)。図形の線分の数で切る */
function curveRange(scene: Scene, k: number, lines: number): [number, number] {
  const ranges = scene.curveLines;
  let from: number, count: number;
  if (ranges && ranges.length >= (k + 1) * 2) {
    from = ranges[k * 2];
    count = ranges[k * 2 + 1];
  } else {
    // 範囲の無い古い形は、図形の線分すべて
    const ent = scene.curves[k * CURVE_STRIDE];
    [from, count] = ent < scene.entities.count ? entLines(scene, ent) : [0, 0];
  }
  return [from, Math.min(lines, from + count)];
}

/**
 * 線分ごとの元の式の番号を、線分 1 本ずつの表にしたもの（重なりがあれば後の式が勝つ）。
 * 吸着の索引は curveIndex（範囲だけを持つ軽い形）を使う。これは同じ答えになるかを確かめるための元の形
 */
export function curveIndexArray(scene: Scene): Int32Array {
  const lines = segsOf(scene).count;
  const out = new Int32Array(lines).fill(-1);
  for (let k = 0; k < scene.curves.length / CURVE_STRIDE; k++) {
    const [from, to] = curveRange(scene, k, lines);
    for (let i = from; i < to; i++) out[i] = k;
  }
  return out;
}

/**
 * 線分ごとの元の式の番号（Scene.curves の何件目か）。円・円弧・楕円を折った線分でなければ -1。
 * 1 つの図形が複数の式を持てる（折れ線の中のふくらみの弧）ので、図形ではなく線分で引く。
 * ふつうは式ごとの範囲が線分の順に並んで重ならないので、範囲だけを持つ（線分 1 本ごとに 4 バイト持たない）。
 * 並びが崩れている・重なっているときは、線分ごとの表に戻す（どちらでも答えは curveIndexArray と同じ）
 */
export function curveIndex(scene: Scene): CurveMap {
  const lines = segsOf(scene).count;
  const n = Math.floor(scene.curves.length / CURVE_STRIDE);
  const from = new Int32Array(n);
  const to = new Int32Array(n);
  const curve = new Int32Array(n);
  let m = 0;
  let end = 0;
  for (let k = 0; k < n; k++) {
    const [a, b] = curveRange(scene, k, lines);
    if (!(b > a)) continue; // 線分の無い式は、どの線分の答えにもならない
    if (a < end || a < 0) return new DenseCurveMap(curveIndexArray(scene));
    from[m] = a;
    to[m] = b;
    curve[m] = k;
    m++;
    end = b;
  }
  return new RangeCurveMap(from.slice(0, m), to.slice(0, m), curve.slice(0, m));
}

/**
 * 線分 i の上で (x, y) にいちばん近い点。円・円弧を折った線分なら、元の曲線の上に移した点。
 * 長さのない線分なら null
 */
export function onlinePoint(
  scene: Scene, curveOf: CurveMap, i: number, x: number, y: number, segs: SegReader = segsOf(scene),
): [number, number] | null {
  const ax = segs.x1(i), ay = segs.y1(i);
  const dx = segs.x2(i) - ax, dy = segs.y2(i) - ay;
  const len2 = dx * dx + dy * dy;
  if (!(len2 > 1e-12)) return null;
  let t = ((x - ax) * dx + (y - ay) * dy) / len2;
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  const qx = ax + dx * t, qy = ay + dy * t;
  const k = curveOf.of(i);
  if (k < 0) return [qx, qy];
  // 弦は曲線より内側を通るので、弦の上の点を曲線の上へ移す
  const c = curveAt(scene.curves, k);
  return curvePoint(c, clampArc(c, curveAngle(c, qx, qy)));
}

/** 線分 i が円弧（両端のある曲線）の一部なら、その円弧の中点。そうでなければ null */
export function arcMidpoint(scene: Scene, curveOf: CurveMap, i: number, segs: SegReader = segsOf(scene)): [number, number] | null {
  const e = segs.entity(i);
  const k = curveOf.of(i);
  // 円弧と、折れ線の中のふくらみの弧
  if (k < 0 || (scene.entities.kind[e] !== KIND.arc && scene.entities.kind[e] !== KIND.polyline)) return null;
  const c = curveAt(scene.curves, k);
  if (Math.abs(c.sweep) >= TAU - 1e-12) return null;
  return curvePoint(c, arcMidAngle(c));
}

/**
 * 線分 i と j の交点を out に [x, y, ...] で積む。
 * 円・円弧・楕円を折った線分は、折れ線ではなく元の曲線との交点にする。
 * 同じ図形の線分どうし（円を折った継ぎ目）は交点にしない。
 * solved を渡すと、同じ直線と曲線の組は二度解かない（どの弦から辿っても答えは同じなので）
 */
export function segmentCrossings(
  scene: Scene, curveOf: CurveMap, i: number, j: number, out: number[], solved?: Set<number>, segs: SegReader = segsOf(scene),
): void {
  const ei = segs.entity(i), ej = segs.entity(j);
  if (ei === ej) return;
  const ci = curveOf.of(i), cj = curveOf.of(j);
  if (ci < 0 && cj < 0) {
    const p = intersect(
      segs.x1(i), segs.y1(i), segs.x2(i), segs.y2(i),
      segs.x1(j), segs.y1(j), segs.x2(j), segs.y2(j),
    );
    if (p) out.push(p[0], p[1]);
    return;
  }
  if (ci < 0 || cj < 0) {
    const line = ci < 0 ? i : j;
    const k = ci < 0 ? cj : ci;
    if (solved) {
      const key = line * (scene.curves.length / CURVE_STRIDE + 1) + k;
      if (solved.has(key)) return;
      solved.add(key);
    }
    lineCurve(segs.x1(line), segs.y1(line), segs.x2(line), segs.y2(line), curveAt(scene.curves, k), out);
    return;
  }
  // 曲線どうし：弦の交点を手がかりに、両方の曲線の上に乗るまで詰める。詰められなければ弦の交点のまま
  const ax = segs.x1(i), ay = segs.y1(i), bx = segs.x2(i), by = segs.y2(i);
  const cx = segs.x1(j), cy = segs.y1(j), dx = segs.x2(j), dy = segs.y2(j);
  const p = intersect(ax, ay, bx, by, cx, cy, dx, dy);
  if (!p) return;
  const reach = Math.max(Math.hypot(bx - ax, by - ay), Math.hypot(dx - cx, dy - cy));
  const q = curveCurve(curveAt(scene.curves, ci), curveAt(scene.curves, cj), p[0], p[1], reach);
  out.push(...(q ?? p));
}

/**
 * 線分と単独点の一様グリッド索引。
 * TypedArray の CSR 形式で持ち、タップ位置周辺だけを走査する。
 */
export class SnapIndex {
  private cell: number;
  private gw: number;
  private gh: number;
  private minX: number;
  private minY: number;
  private offsets: Int32Array;
  private items: Int32Array;
  private big: Int32Array;
  /** 何段かの升目のとき、2 段目から上（[0] が 2 段目）。1 段目は offsets・items。今の作りのときは空 */
  private upper: { cell: number; gw: number; gh: number; offsets: Int32Array; items: Int32Array }[] = [];
  /** 段ごとに入れた線分の数（[0] が 1 段目。今の作りでは [升に入れた数, 毎回ぜんぶ調べる長い線の数]。確かめ・記録用） */
  readonly levelCounts: number[] = [];

  private pOffsets: Int32Array;
  private pItems: Int32Array;
  private scene: Scene;
  /** 線分を読む窓口 */
  private segs: SegReader;
  /**
   * 色番号ごとに吸着させるかどうか。null なら全部。
   * 画面で隠している色の線に吸着すると、見えない所に点が乗って混乱するため。
   */
  private visibleColor: Uint8Array | null = null;
  /** レイヤ（0〜255）ごとに吸着させるかどうか。null なら全部 */
  private visibleLayer: Uint8Array | null = null;
  /** 図形ごとの元の式の番号（円・円弧・楕円でなければ -1） */
  private curveOf: CurveMap;
  /** 求めた円弧の中点（元の式の番号ごと） */
  private arcMid = new Map<number, [number, number] | null>();
  /**
   * 線分ごとに、最後に見た回の番号（いくつものセルに載った線分を一度だけ見るため）。
   * 2 バイトで持ち、番号が 0xffff に届く前に全部を 0 に戻して 1 から数え直す（前の回の印と取り違えないように）
   */
  private visited: Uint16Array;
  private visit = 0;

  constructor(scene: Scene) {
    this.scene = scene;
    const segs = segsOf(scene);
    this.segs = segs;
    this.curveOf = curveIndex(scene);
    const { bounds } = scene;
    const w = Math.max(bounds.maxX - bounds.minX, 1e-6);
    const h = Math.max(bounds.maxY - bounds.minY, 1e-6);
    const segCount = segs.count;
    this.visited = new Uint16Array(segCount);

    // 1 セルあたり数本になるようにセル数を決める
    const targetCells = Math.max(64, Math.min(1 << 18, segCount));
    // 極端に細長い範囲（横一本の線だけなど）でも格子が膨らまないよう、縦横それぞれ 4096 セルまでにする
    this.cell = Math.max(Math.sqrt((w * h) / targetCells), w / 4096, h / 4096, 1e-6);
    this.gw = Math.max(1, Math.ceil(w / this.cell));
    this.gh = Math.max(1, Math.ceil(h / this.cell));
    this.minX = bounds.minX;
    this.minY = bounds.minY;

    const cells = this.gw * this.gh;
    if (snapTable.levels) {
      this.offsets = new Int32Array(0);
      this.items = new Int32Array(0);
      this.big = new Int32Array(0);
      this.buildLevels(segCount);
    } else {
      this.offsets = new Int32Array(0);
      this.items = new Int32Array(0);
      this.big = new Int32Array(0);
      this.buildFlat(segCount);
    }
    this.pOffsets = new Int32Array(0);
    this.pItems = new Int32Array(0);
    this.buildPoints(cells);
  }

  /** 今の作り：1 段の升目。24 升を超える長い線は升に入れず、毎回ぜんぶ調べる */
  private buildFlat(segCount: number): void {
    const segs = this.segs;
    const cells = this.gw * this.gh;
    const counts = new Int32Array(cells);
    const bigList: number[] = [];

    // 1 パス目: セルごとの件数を数える。
    // 吸着先にしない線（寸法の補助線）も、タップで図形を拾うときのために載せておく
    // 線分は小分けにまとめて読む（持たない円の線分も 1 本ずつ読むより速い。値は同じ）
    for (let from = 0; from < segCount; from += BUILD_CHUNK) {
      const n = Math.min(BUILD_CHUNK, segCount - from);
      const p = segs.posRange(from, n);
      for (let j = 0; j < n; j++) {
        const r = this.cellRange(p[j * 4], p[j * 4 + 1], p[j * 4 + 2], p[j * 4 + 3]);
        if ((r.x1 - r.x0 + 1) * (r.y1 - r.y0 + 1) > BIG_SPAN) {
          bigList.push(from + j);
          continue;
        }
        for (let gy = r.y0; gy <= r.y1; gy++) {
          for (let gx = r.x0; gx <= r.x1; gx++) counts[gy * this.gw + gx]++;
        }
      }
    }

    this.offsets = new Int32Array(cells + 1);
    for (let i = 0; i < cells; i++) this.offsets[i + 1] = this.offsets[i] + counts[i];
    this.items = new Int32Array(this.offsets[cells]);

    // 2 パス目: 実際に詰める
    const cursor = this.offsets.slice(0, cells);
    for (let from = 0; from < segCount; from += BUILD_CHUNK) {
      const n = Math.min(BUILD_CHUNK, segCount - from);
      const p = segs.posRange(from, n);
      for (let j = 0; j < n; j++) {
        const r = this.cellRange(p[j * 4], p[j * 4 + 1], p[j * 4 + 2], p[j * 4 + 3]);
        if ((r.x1 - r.x0 + 1) * (r.y1 - r.y0 + 1) > BIG_SPAN) continue;
        for (let gy = r.y0; gy <= r.y1; gy++) {
          for (let gx = r.x0; gx <= r.x1; gx++) {
            const c = gy * this.gw + gx;
            this.items[cursor[c]++] = from + j;
          }
        }
      }
    }
    this.big = Int32Array.from(bigList);
    this.levelCounts.push(segCount - bigList.length, bigList.length);
  }

  /**
   * 何段かの升目（3-1）。2 回なめる（1 回目で升ごとの数を数え、2 回目で詰める）。どちらも線分をまとめて読み、
   * 線分ごとに入れる段は同じ計算で 2 回求める（段の番号を線分ごとに持たないため）
   */
  private buildLevels(segCount: number): void {
    const segs = this.segs;
    // 段の升目を決める：1 段目は今と同じ。上へ 8 倍ずつ、図面全体が 1 升になるまで
    const geo: { cell: number; gw: number; gh: number }[] = [{ cell: this.cell, gw: this.gw, gh: this.gh }];
    while (geo[geo.length - 1].gw > 1 || geo[geo.length - 1].gh > 1) {
      const c = geo[geo.length - 1].cell * LEVEL_SCALE;
      geo.push({
        cell: c,
        gw: Math.max(1, Math.ceil((this.gw * this.cell) / c)),
        gh: Math.max(1, Math.ceil((this.gh * this.cell) / c)),
      });
    }
    const nl = geo.length;
    const minX = this.minX, minY = this.minY;
    // 線分の箱から、入れる段とその段での升の範囲を求める（out に [段, x0, x1, y0, y1]）
    const out = new Int32Array(5);
    const cl = (v: number, m: number): number => (v < 0 ? 0 : v >= m ? m - 1 : v);
    const place = (ax: number, ay: number, bx: number, by: number): void => {
      const lx = (ax < bx ? ax : bx) - minX, hx = (ax < bx ? bx : ax) - minX;
      const ly = (ay < by ? ay : by) - minY, hy = (ay < by ? by : ay) - minY;
      for (let L = 0; L < nl; L++) {
        // 調べるときと同じ式（割り算）で升を求める（掛け算にすると、升の境目ちょうどで調べる側とずれることがあるため）
        const g = geo[L], c = g.cell;
        const x0 = cl(Math.floor(lx / c), g.gw), x1 = cl(Math.floor(hx / c), g.gw);
        const y0 = cl(Math.floor(ly / c), g.gh), y1 = cl(Math.floor(hy / c), g.gh);
        // いちばん上の段は 1 升なので必ずここで入る（座標が数でない線分は、今の作りと同じくどの升にも入らない）
        if ((x1 - x0 + 1) * (y1 - y0 + 1) <= LEVEL_SPAN || L === nl - 1) {
          out[0] = L; out[1] = x0; out[2] = x1; out[3] = y0; out[4] = y1;
          return;
        }
      }
    };
    const counts = geo.map((g) => new Int32Array(g.gw * g.gh));
    const perLevel = new Array<number>(nl).fill(0);
    for (let from = 0; from < segCount; from += BUILD_CHUNK) {
      const n = Math.min(BUILD_CHUNK, segCount - from);
      const p = segs.posRange(from, n);
      for (let j = 0; j < n; j++) {
        place(p[j * 4], p[j * 4 + 1], p[j * 4 + 2], p[j * 4 + 3]);
        const L = out[0], gw = geo[L].gw, cnt = counts[L];
        perLevel[L]++;
        for (let gy = out[3]; gy <= out[4]; gy++) for (let gx = out[1]; gx <= out[2]; gx++) cnt[gy * gw + gx]++;
      }
    }
    const offsets = counts.map((cnt) => {
      const o = new Int32Array(cnt.length + 1);
      for (let i = 0; i < cnt.length; i++) o[i + 1] = o[i] + cnt[i];
      return o;
    });
    const items = offsets.map((o) => new Int32Array(o[o.length - 1]));
    const cursor = offsets.map((o) => o.slice(0, o.length - 1));
    for (let from = 0; from < segCount; from += BUILD_CHUNK) {
      const n = Math.min(BUILD_CHUNK, segCount - from);
      const p = segs.posRange(from, n);
      for (let j = 0; j < n; j++) {
        place(p[j * 4], p[j * 4 + 1], p[j * 4 + 2], p[j * 4 + 3]);
        const L = out[0], gw = geo[L].gw, cur = cursor[L], it = items[L];
        for (let gy = out[3]; gy <= out[4]; gy++) for (let gx = out[1]; gx <= out[2]; gx++) it[cur[gy * gw + gx]++] = from + j;
      }
    }
    this.offsets = offsets[0];
    this.items = items[0];
    this.upper = geo.slice(1).map((g, k) => ({ cell: g.cell, gw: g.gw, gh: g.gh, offsets: offsets[k + 1], items: items[k + 1] }));
    this.levelCounts.push(...perLevel);
  }

  /** 索引が持つ配列のバイト数（確かめ・記録用。調べ済みの印を含む） */
  get bytes(): number {
    let b = this.offsets.byteLength + this.items.byteLength + this.big.byteLength + this.visited.byteLength
      + this.pOffsets.byteLength + this.pItems.byteLength;
    for (const u of this.upper) b += u.offsets.byteLength + u.items.byteLength;
    return b;
  }

  /** 段の数（今の作りなら 1） */
  get levels(): number {
    return this.upper.length + 1;
  }

  /** 単独点（円の中心・実点）を 1 段目と同じ升目に載せる */
  private buildPoints(cells: number): void {
    // 単独点も同じグリッドに載せる
    const pts = this.scene.snapPoint;
    const pCount = pts.length / 2;
    const pCounts = new Int32Array(cells);
    for (let i = 0; i < pCount; i++) {
      pCounts[this.cellOf(pts[i * 2], pts[i * 2 + 1])]++;
    }
    this.pOffsets = new Int32Array(cells + 1);
    for (let i = 0; i < cells; i++) this.pOffsets[i + 1] = this.pOffsets[i] + pCounts[i];
    this.pItems = new Int32Array(this.pOffsets[cells]);
    const pCursor = this.pOffsets.slice(0, cells);
    for (let i = 0; i < pCount; i++) {
      const c = this.cellOf(pts[i * 2], pts[i * 2 + 1]);
      this.pItems[pCursor[c]++] = i;
    }
  }

  /** 色番号ごとの表示状態（1 なら表示）を渡す。隠した色には吸着しなくなる */
  setVisibleColors(visible: Uint8Array | null): void {
    this.visibleColor = visible;
  }

  /** レイヤ（0〜255）ごとの表示状態（1 なら表示）を渡す。隠したレイヤには吸着しなくなる */
  setVisibleLayers(visible: Uint8Array | null): void {
    this.visibleLayer = visible;
  }

  private pointVisible(i: number): boolean {
    const v = this.visibleColor;
    const l = this.visibleLayer;
    return (!v || v[this.scene.snapPointColor[i]] === 1)
      && (!l || l[this.scene.snapPointLayer[i]] === 1);
  }

  /** 線分が見えているか（色とレイヤの両方で表示になっているか） */
  lineVisible(i: number): boolean {
    const v = this.visibleColor;
    const l = this.visibleLayer;
    return (!v || v[this.segs.color(i)] === 1)
      && (!l || l[this.segs.layer(i)] === 1);
  }

  private clampGx(v: number): number {
    return v < 0 ? 0 : v >= this.gw ? this.gw - 1 : v;
  }

  private clampGy(v: number): number {
    return v < 0 ? 0 : v >= this.gh ? this.gh - 1 : v;
  }

  private cellOf(x: number, y: number): number {
    const gx = this.clampGx(Math.floor((x - this.minX) / this.cell));
    const gy = this.clampGy(Math.floor((y - this.minY) / this.cell));
    return gy * this.gw + gx;
  }

  private cellRange(x1: number, y1: number, x2: number, y2: number) {
    return {
      x0: this.clampGx(Math.floor((Math.min(x1, x2) - this.minX) / this.cell)),
      x1: this.clampGx(Math.floor((Math.max(x1, x2) - this.minX) / this.cell)),
      y0: this.clampGy(Math.floor((Math.min(y1, y2) - this.minY) / this.cell)),
      y1: this.clampGy(Math.floor((Math.max(y1, y2) - this.minY) / this.cell)),
    };
  }

  /**
   * 半径 r 以内の線分のうち、タップ位置に近いものから最大 limit 本を、近い順に並べて返す
   * （距離が同じなら線分の番号の小さい順）。
   * グリッドの走査順や本数で打ち切ると、指の真下の線分が候補から漏れて遠い線分に吸着してしまう。
   * そこで行は指のいる行から外へ向かって見ていき、まだ見ていない行がどれも limit 番目より遠いと
   * 分かった所でだけやめる。
   * pickable が true なら、吸着先にしない線（寸法の補助線）も含める
   */
  private nearbySegments(x: number, y: number, r: number, limit: number, pickable = false): number[] {
    const segs = this.segs;
    const gx0 = this.clampGx(Math.floor((x - r - this.minX) / this.cell));
    const gx1 = this.clampGx(Math.floor((x + r - this.minX) / this.cell));
    const gy0 = this.clampGy(Math.floor((y - r - this.minY) / this.cell));
    const gy1 = this.clampGy(Math.floor((y + r - this.minY) / this.cell));
    const visited = this.visited;
    if (++this.visit >= VISIT_LIMIT) {
      visited.fill(0);
      this.visit = 1;
    }
    const visit = this.visit;
    const r2 = r * r;
    // 近い limit 本を、いちばん遠いものが先頭に来るヒープで持つ
    const hd: number[] = [];
    const hi: number[] = [];
    const farther = (d: number, i: number, k: number): boolean => d > hd[k] || (d === hd[k] && i > hi[k]);
    const swap = (a: number, b: number): void => {
      const d = hd[a]; hd[a] = hd[b]; hd[b] = d;
      const i = hi[a]; hi[a] = hi[b]; hi[b] = i;
    };
    const add = (i: number): void => {
      if (visited[i] === visit) return;
      visited[i] = visit;
      if (!pickable && !segs.snap(i)) return;
      if (!this.lineVisible(i)) return;
      const d2 = segs.dist2(i, x, y);
      if (d2 > r2) return;
      if (hd.length < limit) {
        hd.push(d2);
        hi.push(i);
        for (let k = hd.length - 1; k > 0;) {
          const p = (k - 1) >> 1;
          if (!farther(hd[k], hi[k], p)) break;
          swap(k, p);
          k = p;
        }
        return;
      }
      // 満杯なら、いちばん遠いものより近いときだけ入れ替える
      if (limit === 0 || !(d2 < hd[0] || (d2 === hd[0] && i < hi[0]))) return;
      hd[0] = d2;
      hi[0] = i;
      for (let k = 0; ;) {
        const l = k * 2 + 1, rr = l + 1;
        let m = k;
        if (l < hd.length && farther(hd[l], hi[l], m)) m = l;
        if (rr < hd.length && farther(hd[rr], hi[rr], m)) m = rr;
        if (m === k) break;
        swap(k, m);
        k = m;
      }
    };
    const row = (gy: number): void => {
      for (let gx = gx0; gx <= gx1; gx++) {
        const c = gy * this.gw + gx;
        for (let k = this.offsets[c]; k < this.offsets[c + 1]; k++) add(this.items[k]);
      }
    };

    // 長い線分（通り芯や外形線）はセルに載せていないので必ず合流させる（今の作り）
    for (let k = 0; k < this.big.length; k++) add(this.big[k]);
    // 何段かの升目：2 段目から上は、指の周り（半径 r の四角）にかかる升の線分を先に全部入れる。
    // 1 段目を途中でやめてよいかの判断は「まだ見ていない線分」についてだけ成り立つので、上の段を先に済ませておく
    for (const u of this.upper) {
      const c = u.cell;
      const cl = (v: number, m: number): number => (v < 0 ? 0 : v >= m ? m - 1 : v);
      const ux0 = cl(Math.floor((x - r - this.minX) / c), u.gw), ux1 = cl(Math.floor((x + r - this.minX) / c), u.gw);
      const uy0 = cl(Math.floor((y - r - this.minY) / c), u.gh), uy1 = cl(Math.floor((y + r - this.minY) / c), u.gh);
      for (let gy = uy0; gy <= uy1; gy++) {
        for (let gx = ux0; gx <= ux1; gx++) {
          const c = gy * u.gw + gx;
          for (let q = u.offsets[c]; q < u.offsets[c + 1]; q++) add(u.items[q]);
        }
      }
    }
    const gc = this.clampGy(Math.floor((y - this.minY) / this.cell));
    let lo = gc;
    let up = gc;
    row(gc);
    for (;;) {
      // まだ見ていない行の線分は、どれもその行までの縦の隔たりより遠い
      const below = lo > gy0 ? y - (this.minY + lo * this.cell) : Infinity;
      const above = up < gy1 ? this.minY + (up + 1) * this.cell - y : Infinity;
      const gap = Math.min(below, above);
      if (gap === Infinity) break;
      if (hd.length >= limit && gap > 0 && gap * gap > hd[0]) break;
      if (below <= above) row(--lo);
      else row(++up);
    }

    const order = hd.map((_, k) => k);
    order.sort((a, b) => hd[a] - hd[b] || hi[a] - hi[b]);
    return order.map((k) => hi[k]);
  }

  /**
   * タップ位置に最も相応しいスナップ点を返す。
   * radius は図面座標での許容半径。
   */
  query(x: number, y: number, radius: number): SnapResult {
    const sg = this.segs;
    // 縮尺の判定に使うレイヤグループは、レイヤ番号の上位 4 ビット
    // 実寸に直すときのレイヤグループ（寸法は寸法そのもののグループ）
    const { entities } = this.scene;
    const group = (i: number): number => entities.group[sg.entity(i)];
    const r2 = radius * radius;

    let best: SnapResult = { x, y, kind: 'free', glayer: 0 };
    let bestScore = Infinity;

    const consider = (
      px: number, py: number, kind: SnapKind, glayer: number, ambiguous = false,
    ): void => {
      const dx = px - x;
      const dy = py - y;
      const d2 = dx * dx + dy * dy;
      if (d2 > r2) return;
      const score = Math.sqrt(d2) * WEIGHT[kind];
      if (score < bestScore) {
        bestScore = score;
        best = ambiguous
          ? { x: px, y: py, kind, glayer, ambiguousGroup: true }
          : { x: px, y: py, kind, glayer };
      }
    };

    // 単独点（円中心・実点）
    const pts = this.scene.snapPoint;
    const pointEntity = this.scene.snapPointEntity;
    const pg = (i: number): number => this.scene.entities.group[pointEntity[i]];
    const gx0 = this.clampGx(Math.floor((x - radius - this.minX) / this.cell));
    const gx1 = this.clampGx(Math.floor((x + radius - this.minX) / this.cell));
    const gy0 = this.clampGy(Math.floor((y - radius - this.minY) / this.cell));
    const gy1 = this.clampGy(Math.floor((y + radius - this.minY) / this.cell));
    for (let gy = gy0; gy <= gy1; gy++) {
      for (let gx = gx0; gx <= gx1; gx++) {
        const c = gy * this.gw + gx;
        for (let k = this.pOffsets[c]; k < this.pOffsets[c + 1]; k++) {
          const i = this.pItems[k];
          if (!this.pointVisible(i)) continue;
          consider(pts[i * 2], pts[i * 2 + 1], 'center', pg(i));
        }
      }
    }

    const segs = this.nearbySegments(x, y, radius, 400);

    for (const i of segs) {
      const ax = sg.x1(i), ay = sg.y1(i);
      const bx = sg.x2(i), by = sg.y2(i);
      const g = group(i);
      // 円・円弧を折った線分の継ぎ目や弦の真ん中は、端点・中点にしない（SNAP_FLAG）
      const f = sg.snap(i);
      if (f & SNAP_FLAG.start) consider(ax, ay, 'endpoint', g);
      if (f & SNAP_FLAG.end) consider(bx, by, 'endpoint', g);
      if (f & SNAP_FLAG.mid) consider((ax + bx) / 2, (ay + by) / 2, 'midpoint', g);
      // 円弧の中点は元の式から求める（図形ごとに一度だけ）
      const k = this.curveOf.of(i);
      if (k >= 0 && !this.arcMid.has(k)) this.arcMid.set(k, arcMidpoint(this.scene, this.curveOf, i, sg));
      const m = k >= 0 ? this.arcMid.get(k) : null;
      if (m) consider(m[0], m[1], 'midpoint', g);

      // 線上の最近点（円・円弧なら曲線そのものの上）
      const q = onlinePoint(this.scene, this.curveOf, i, x, y, sg);
      if (q) consider(q[0], q[1], 'online', g);
    }

    // 交点は組み合わせが増えるので、指に近い順に並んだ先頭だけを掛け合わせる
    const cross = segs.length > CROSS_MAX ? segs.slice(0, CROSS_MAX) : segs;
    const curved = cross.map((i) => this.curveOf.of(i) >= 0);
    const hits: number[] = [];
    const solved = new Set<number>();
    for (let a = 0; a < cross.length; a++) {
      const i = cross[a];
      const ax = sg.x1(i), ay = sg.y1(i);
      const bx = sg.x2(i), by = sg.y2(i);
      for (let b = a + 1; b < cross.length; b++) {
        const j = cross[b];
        hits.length = 0;
        if (!curved[a] && !curved[b]) {
          // 直線どうしがほとんどなので、ここは直に解く
          if (sg.entity(i) === sg.entity(j)) continue;
          const p = intersect(ax, ay, bx, by, sg.x1(j), sg.y1(j), sg.x2(j), sg.y2(j));
          if (!p) continue;
          hits.push(p[0], p[1]);
        } else {
          segmentCrossings(this.scene, this.curveOf, i, j, hits, solved, sg);
          if (hits.length === 0) continue;
        }
        // 交わる 2 本のレイヤグループが違うと、どちらの縮尺で測るべきか決まらない。
        // 近い方を採ったうえで、決め手がないことを呼び出し側に伝える。
        const gi = group(i);
        const gj = group(j);
        for (let h = 0; h < hits.length; h += 2) {
          if (gi === gj) {
            consider(hits[h], hits[h + 1], 'intersection', gi);
          } else {
            const near = sg.dist2(i, x, y) <= sg.dist2(j, x, y) ? gi : gj;
            const sameScale = this.scene.scales[gi] === this.scene.scales[gj];
            consider(hits[h], hits[h + 1], 'intersection', near, !sameScale);
          }
        }
      }
    }

    return best;
  }

  /**
   * 見えている線分のうち、指の位置にいちばん近いもの。半径内になければ index は -1。
   * 属性の取得（タップした図形を調べる）に使う。
   */
  nearestLine(x: number, y: number, radius: number): { index: number; dist: number } {
    const [index = -1] = this.nearbySegments(x, y, radius, 1, true);
    return { index, dist: index >= 0 ? Math.sqrt(this.segs.dist2(index, x, y)) : Infinity };
  }

  /**
   * 見えている線分のうち、半径内のものを指に近い順に最大 limit 本（距離が同じなら線分の番号の小さい順）。
   * 寸法の補助線も含める。レイヤ選択で、重なった線の候補を集めるのに使う
   */
  linesNear(x: number, y: number, radius: number, limit = 200): { index: number; dist: number }[] {
    return this.nearbySegments(x, y, radius, limit, true)
      .map((index) => ({ index, dist: Math.sqrt(this.segs.dist2(index, x, y)) }));
  }

  /**
   * 見えている単独点（実点・円の中心）のうち、半径内のものを近い順に（距離が同じなら番号の小さい順）
   */
  pointsNear(x: number, y: number, radius: number): { index: number; dist: number }[] {
    const pts = this.scene.snapPoint;
    const r2 = radius * radius;
    const gx0 = this.clampGx(Math.floor((x - radius - this.minX) / this.cell));
    const gx1 = this.clampGx(Math.floor((x + radius - this.minX) / this.cell));
    const gy0 = this.clampGy(Math.floor((y - radius - this.minY) / this.cell));
    const gy1 = this.clampGy(Math.floor((y + radius - this.minY) / this.cell));
    const out: { index: number; d2: number }[] = [];
    for (let gy = gy0; gy <= gy1; gy++) {
      for (let gx = gx0; gx <= gx1; gx++) {
        const c = gy * this.gw + gx;
        for (let k = this.pOffsets[c]; k < this.pOffsets[c + 1]; k++) {
          const i = this.pItems[k];
          if (!this.pointVisible(i)) continue;
          const dx = pts[i * 2] - x;
          const dy = pts[i * 2 + 1] - y;
          const d2 = dx * dx + dy * dy;
          if (d2 <= r2) out.push({ index: i, d2 });
        }
      }
    }
    out.sort((a, b) => a.d2 - b.d2 || a.index - b.index);
    return out.map((p) => ({ index: p.index, dist: Math.sqrt(p.d2) }));
  }

  /** 見えている単独点（実点・円の中心）のうち、半径内でいちばん近いもの。なければ -1 */
  nearestPoint(x: number, y: number, radius: number): number {
    const pts = this.scene.snapPoint;
    const r2 = radius * radius;
    const gx0 = this.clampGx(Math.floor((x - radius - this.minX) / this.cell));
    const gx1 = this.clampGx(Math.floor((x + radius - this.minX) / this.cell));
    const gy0 = this.clampGy(Math.floor((y - radius - this.minY) / this.cell));
    const gy1 = this.clampGy(Math.floor((y + radius - this.minY) / this.cell));
    let index = -1;
    let best = r2;
    for (let gy = gy0; gy <= gy1; gy++) {
      for (let gx = gx0; gx <= gx1; gx++) {
        const c = gy * this.gw + gx;
        for (let k = this.pOffsets[c]; k < this.pOffsets[c + 1]; k++) {
          const i = this.pItems[k];
          if (!this.pointVisible(i)) continue;
          const dx = pts[i * 2] - x;
          const dy = pts[i * 2 + 1] - y;
          const d = dx * dx + dy * dy;
          if (d <= best) {
            best = d;
            index = i;
          }
        }
      }
    }
    return index;
  }

  /**
   * 基準点から水平（または垂直）に伸ばした線の上だけで吸着先を探す。
   * 「この面から真横に、あの壁まで」のような測り方をするための経路で、
   * 拘束線と図形が交わる位置、拘束線の近くにある点、の順に優先する。
   */
  queryOnAxis(
    originX: number, originY: number, axis: Axis,
    targetX: number, targetY: number, radius: number,
  ): SnapResult {
    const horizontal = axis === 'horizontal';
    // 拘束線に落とした位置。ここが基準になる
    const px = horizontal ? targetX : originX;
    const py = horizontal ? originY : targetY;

    const sg = this.segs;
    // 縮尺の判定に使うレイヤグループは、レイヤ番号の上位 4 ビット
    // 実寸に直すときのレイヤグループ（寸法は寸法そのもののグループ）
    const { entities } = this.scene;
    const group = (i: number): number => entities.group[sg.entity(i)];

    let best: SnapResult = { x: px, y: py, kind: 'free', glayer: 0 };
    let bestScore = Infinity;

    /** 拘束線に沿った向きでの隔たり（この距離が近いほど良い） */
    const along = (x: number, y: number): number =>
      Math.abs(horizontal ? x - targetX : y - targetY);

    const consider = (x: number, y: number, kind: SnapKind, glayer: number, ambiguous = false): void => {
      const d = along(x, y);
      if (d > radius) return;
      const score = d * WEIGHT[kind];
      if (score < bestScore) {
        bestScore = score;
        best = ambiguous
          ? { x, y, kind, glayer, ambiguousGroup: true }
          : { x, y, kind, glayer };
      }
    };

    const hits: number[] = [];
    /** 交点を求め終えた曲線（元の式の番号） */
    const solved = new Set<number>();
    for (const i of this.nearbySegments(px, py, radius, 400)) {
      const ax = sg.x1(i), ay = sg.y1(i);
      const bx = sg.x2(i), by = sg.y2(i);
      const f = sg.snap(i);

      // 円・円弧・楕円は、折れ線ではなく元の曲線と拘束線との交点にする（曲線ごとに一度だけ）
      const k = this.curveOf.of(i);
      if (k >= 0) {
        if (solved.has(k)) continue;
        solved.add(k);
        hits.length = 0;
        axisCurve(curveAt(this.scene.curves, k), horizontal, horizontal ? originY : originX, hits);
        for (const v of hits) consider(horizontal ? v : originX, horizontal ? originY : v, 'intersection', group(i));
        continue;
      }

      if (horizontal) {
        // 拘束線と平行な線分とは交点が定まらないので、端点だけを見る
        if (ay === by) {
          if (Math.abs(ay - originY) <= 1e-9) {
            if (f & SNAP_FLAG.start) consider(ax, ay, 'endpoint', group(i));
            if (f & SNAP_FLAG.end) consider(bx, by, 'endpoint', group(i));
          }
          continue;
        }
        if ((ay - originY) * (by - originY) > 0) continue;
        const t = (originY - ay) / (by - ay);
        consider(ax + (bx - ax) * t, originY, 'intersection', group(i));
      } else {
        if (ax === bx) {
          if (Math.abs(ax - originX) <= 1e-9) {
            if (f & SNAP_FLAG.start) consider(ax, ay, 'endpoint', group(i));
            if (f & SNAP_FLAG.end) consider(bx, by, 'endpoint', group(i));
          }
          continue;
        }
        if ((ax - originX) * (bx - originX) > 0) continue;
        const t = (originX - ax) / (bx - ax);
        consider(originX, ay + (by - ay) * t, 'intersection', group(i));
      }
    }

    // 円の中心や実点は、拘束線の近くにあれば拾う（真上に乗ることは稀なため）
    const pts = this.scene.snapPoint;
    const pointEntity = this.scene.snapPointEntity;
    const pg = (i: number): number => this.scene.entities.group[pointEntity[i]];
    const near = radius * 0.25;
    const gx0 = this.clampGx(Math.floor((px - radius - this.minX) / this.cell));
    const gx1 = this.clampGx(Math.floor((px + radius - this.minX) / this.cell));
    const gy0 = this.clampGy(Math.floor((py - radius - this.minY) / this.cell));
    const gy1 = this.clampGy(Math.floor((py + radius - this.minY) / this.cell));
    for (let gy = gy0; gy <= gy1; gy++) {
      for (let gx = gx0; gx <= gx1; gx++) {
        const c = gy * this.gw + gx;
        for (let k = this.pOffsets[c]; k < this.pOffsets[c + 1]; k++) {
          const i = this.pItems[k];
          if (!this.pointVisible(i)) continue;
          const x = pts[i * 2];
          const y = pts[i * 2 + 1];
          const off = horizontal ? Math.abs(y - originY) : Math.abs(x - originX);
          if (off > near) continue;
          // 拘束線上に落として使う
          consider(horizontal ? x : originX, horizontal ? originY : y, 'center', pg(i));
        }
      }
    }

    return best;
  }
}

/** 2 線分の交点。交差しなければ null */
function intersect(
  ax: number, ay: number, bx: number, by: number,
  cx: number, cy: number, dx: number, dy: number,
): [number, number] | null {
  const r0 = bx - ax, r1 = by - ay;
  const s0 = dx - cx, s1 = dy - cy;
  const denom = r0 * s1 - r1 * s0;
  if (Math.abs(denom) < 1e-12) return null;
  const t = ((cx - ax) * s1 - (cy - ay) * s0) / denom;
  const u = ((cx - ax) * r1 - (cy - ay) * r0) / denom;
  if (t < 0 || t > 1 || u < 0 || u > 1) return null;
  return [ax + r0 * t, ay + r1 * t];
}
