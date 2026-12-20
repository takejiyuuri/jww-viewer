import { CURVE_STRIDE, KIND, SNAP_FLAG, type Scene } from '../render/geometry.ts';
import { entLines } from '../render/entities.ts';
import { segsOf, type SegReader } from '../render/segs.ts';
import { curveErrors, type CurveErr } from '../render/curveerr.ts';

export type SnapKind = 'endpoint' | 'center' | 'intersection' | 'midpoint' | 'online' | 'quadrant' | 'free';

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
  /** 円周点（kind が 'quadrant'）のときの角度（0・45・…・315 度。図面の右が 0 度、反時計回り） */
  angle?: number;
  /**
   * 円の 9 点の印を出す対象の円（計測の吸着で円の 9 点を使ったときだけ）。
   * 吸着先がこの円の 9 点のどれかなら、印のその点を吸着中として描く
   */
  circle?: SnapCircle;
}

/** 円の 9 点の印を出す円（元の式の倍精度の中心と半径） */
export interface SnapCircle {
  cx: number;
  cy: number;
  r: number;
  /** Scene.curves の何件目か */
  curve: number;
}

/** 計測の吸着で、円の 9 点（中心と円周の 45 度刻みの 8 点）を使うときの設定 */
export interface CircleSnapOptions {
  /** 円周の 8 点を出す最小の半径（図面座標。画面で 8px に当たる長さ） */
  minRadius: number;
  /** 長押し・点を動かしているあいだ保持している対象の円。指が円の内側（と吸着半径）にあるうちは印を出し続ける */
  hold?: SnapCircle | null;
}

/** samePoint で同じ点とみなす隔たり（倍精度の 1 ulp の何倍か） */
const SAME_ULPS = 64;

/** 直交で円周点を「拘束線の上に正確にある」とみなす隔たり（倍精度の 1 ulp の何倍か。計算 2〜3 回ぶんの丸め） */
const AXIS_ULPS = 16;

/** 単精度の単独点と倍精度の中心の差の見込み（座標の大きさに掛ける。単精度の丸め 2^-24 より十分大きい） */
const CENTER_TOL = 1e-6;

/** 円周点の角度（度）。circlePoints の [1]〜[8] の順 */
export const CIRCLE_ANGLES = [0, 45, 90, 135, 180, 225, 270, 315] as const;

/** 同じ点とみなすか（倍精度の丸めの分だけ許す）。円の 9 点の印で、吸着中の点を見分けるのに使う */
export function samePoint(ax: number, ay: number, bx: number, by: number): boolean {
  // 倍精度の丸めの分（座標の大きさの 2^-52 の数十倍）だけ。原点から遠い図面でも、それより離れた点は同じ点にしない
  const tol = SAME_ULPS * Number.EPSILON * Math.max(1, Math.abs(ax), Math.abs(ay), Math.abs(bx), Math.abs(by));
  return Math.abs(ax - bx) <= tol && Math.abs(ay - by) <= tol;
}

/**
 * 円の 9 点。[0] が中心、[1]〜[8] が円周の 0・45・…・315 度（図面の右が 0 度、反時計回り）。
 * 0・90・180・270 度は足し算だけで求め（三角関数の丸めが入らない）、45 度刻みは r·√½ を足し引きする。
 * 吸着も印もこの関数の値を使うので、印の位置と吸着する位置は 1 ビットも違わない
 */
export function circlePoints(cx: number, cy: number, r: number): Array<[number, number]> {
  const d = r * Math.SQRT1_2;
  return [
    [cx, cy],
    [cx + r, cy], [cx + d, cy + d], [cx, cy + r], [cx - d, cy + d],
    [cx - r, cy], [cx - d, cy - d], [cx, cy - r], [cx + d, cy - d],
  ];
}

/** 種別ごとの優先度。距離に掛けて比較するので小さいほど優先される。 */
const WEIGHT: Record<SnapKind, number> = {
  endpoint: 0.4,
  center: 0.45,
  intersection: 0.55,
  midpoint: 0.95,
  online: 2.2,
  /** 円周点（円の 45 度刻みの 8 点）。D-160 で暫定 0.95（中点と同じ）。評価値が同じなら今までの候補を優先する */
  quadrant: 0.95,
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
 * - 指の近くを調べるときは、段ごとに、指のいる行から外へ向かって行を見ていき、まだ見ていない行がどれも
 *   いま選んでいる limit 本目より遠いと分かった所でやめる（1 段目から順に）。
 *   集めた線分は今と同じ式で距離を測り、今と同じ順（距離、同じなら番号の小さい順）で選ぶので、答えは今と同じ
 * - 線分を入れる段と升は 1 回だけ求めて一時の表（1 件 4 バイト）に書き、詰めるときはそれを読む（線分を 2 回読まない）
 * - 調べ済みの印（線分 1 本 2 バイト）は持たない。2 升以上にまたがる項目だけ、1 回の吸着の中で重ねて見ないよう覚える
 *
 * 3-2（curves）：円の線分を持たない形（第2段階）のとき、持たない円・円弧を「1 件」として索引に入れる（既定は切ってある）。
 * - 円の箱は点を作らずに元の式から求め、単精度の丸めの分だけ広げる（線分＝弦は弧の内側にあるので、箱は線分をすべて含む）
 * - 指の近くを調べるとき、円は「指から半径以内に来うる角度の窓」にかかる線分（と前後 1 本）だけを作って、今と同じ式で距離を測る。
 *   窓の外の線分は、どれも半径より遠いことが式で言えるので、選ばれる線分と順番は今と同じ
 * - 線分のまま持つ円（上限で切れた・作り直せない・範囲が重なる）は、今と同じく線分 1 本ずつ入れる
 */
export const snapTable = { levels: false, curves: false, curveErr: true };
// curveErr（I-114 案 B、D-182）：円の弦を「弦と曲線の隔たり」の分だけ広く候補に入れる。ふだんはいつも入れる（切るのは比べる検査だけ）
/** 段ごとに升の一辺を何倍にするか */
const LEVEL_SCALE = 8;
/** 線分を入れる段を決める：またぐ升がこの数以下になるいちばん細かい段 */
const LEVEL_SPAN = 4;
/** 何段かの升目の項目：2 升以上にまたがる印。線分は番号そのまま、円は ~(円の番号) で負の数にする */
const ITEM_MULTI = 1 << 30;
const ITEM_MASK = ITEM_MULTI - 1;
/** 入れる段と升の一時の表で「どの升にも入れない」（座標が数でない線分） */
const CODE_NONE = 0xffffffff;

/**
 * 1 回の吸着の中で見た項目の覚え（番号の集まり）。回ごとに中身を空にするのは回の番号を進めるだけで済ませる
 * （JavaScript の Set より速く、ごみも出さない）。入り切らなくなったら大きくする
 */
class SeenSet {
  private keys = new Int32Array(1024);
  private gens = new Uint32Array(1024);
  private gen = 1;
  private size = 0;
  clear(): void {
    this.size = 0;
    if (++this.gen === 0xffffffff) { this.gens.fill(0); this.gen = 1; }
  }
  /** v を入れる。もう入っていれば false */
  add(v: number): boolean {
    if (this.size * 2 >= this.keys.length) this.grow();
    const mask = this.keys.length - 1, keys = this.keys, gens = this.gens, gen = this.gen;
    let h = Math.imul(v ^ (v >>> 15), 0x2c1b3c6d);
    h = (h ^ (h >>> 12)) & mask;
    for (;;) {
      if (gens[h] !== gen) { gens[h] = gen; keys[h] = v; this.size++; return true; }
      if (keys[h] === v) return false;
      h = (h + 1) & mask;
    }
  }
  private grow(): void {
    const oldK = this.keys, oldG = this.gens, gen = this.gen;
    this.keys = new Int32Array(oldK.length * 2);
    this.gens = new Uint32Array(oldK.length * 2);
    this.size = 0;
    for (let q = 0; q < oldK.length; q++) if (oldG[q] === gen) this.add(oldK[q]);
  }
}

/**
 * 円 k（持たない円）の線分のうち、点 (x, y) から r 以内に来うるものの範囲 [s0, s1] を out に積む（重ならないよう並べてまとめる）。
 * 線分 s は θ = start + sweep·s/n から start + sweep·(s+1)/n までの弦。点を単位円の世界へ戻すと（楕円も同じ）、
 * 弦の上の点 w は、角度が弦の両端の角度のあいだにあり、原点から cos(刻み/2) 以上・1 以下の所にある。
 * 指から r 以内の点は、単位円の世界では q（指を戻した点）から ρ = (r + 丸め分) ÷ (いちばん縮む向きの倍率) 以内にあるので、
 * 角度は q の向き ± asin(ρ / |q|) の中にしかない。その窓にかかる線分と前後 1 本を返す。
 * 返り値：積んだ範囲の数（0 なら、この円の線分はどれも r より遠い）
 */
export function curveWindow(cv: Float64Array, k: number, n: number, x: number, y: number, r: number, out: number[]): number {
  out.length = 0;
  if (n <= 0) return 0;
  const o = k * CURVE_STRIDE;
  const cx = cv[o + 1], cy = cv[o + 2], ux = cv[o + 3], uy = cv[o + 4], vx = cv[o + 5], vy = cv[o + 6];
  const st = cv[o + 7], sw = cv[o + 8];
  const det = ux * vy - uy * vx;
  const a = ux * ux + uy * uy + vx * vx + vy * vy;
  const smax = Math.sqrt((a + Math.sqrt(Math.max(0, a * a - 4 * det * det))) / 2);
  const smin = Math.abs(det) / smax;
  const span = Math.abs(sw), step = span / n;
  const all = (): number => { out.push(0, n - 1); return 1; };
  if (!(smin > 0) || !Number.isFinite(smin) || !(step < Math.PI)) return all();
  // 線分の端は単精度に丸めた点なので、その分（座標の大きさ × 2^-22。丸めは 2^-24 以下）だけ半径を広げる
  const eps = (Math.max(Math.abs(cx), Math.abs(cy)) + smax) * 2 ** -22;
  const rho = (r + eps) / smin;
  const px = x - cx, py = y - cy;
  const qx = (vy * px - vx * py) / det, qy = (ux * py - uy * px) / det;
  const Q = Math.hypot(qx, qy);
  if (!Number.isFinite(Q) || !Number.isFinite(rho)) return all();
  // 弦の上の点は原点から cos(刻み/2) 以上 1 以下
  if (Q - rho > 1) return 0;
  if (Q + rho < Math.cos(step / 2)) return 0;
  if (rho >= Q) return all();
  const alpha = Math.asin(rho / Q);
  const dir = sw >= 0 ? 1 : -1;
  let d = (dir * (Math.atan2(qy, qx) - st)) % TAU;
  if (d < 0) d += TAU;
  const full = span >= TAU - 1e-12;
  const ranges: number[] = [];
  for (const shift of [-TAU, 0, TAU]) {
    const lo = d + shift - alpha, hi = d + shift + alpha;
    if (hi < 0 || lo > span) continue;
    let s0 = Math.floor(lo / step) - 1, s1 = Math.floor(hi / step) + 1;
    if (full) {
      // 一周の円は、窓が始まりをまたいでも同じ線分を指すよう番号を回す（窓が一周を超えたら全部）
      if (s1 - s0 + 1 >= n) return all();
      ranges.push(s0, s1);
    } else {
      s0 = Math.max(0, s0); s1 = Math.min(n - 1, s1);
      if (s0 <= s1) ranges.push(s0, s1);
    }
  }
  if (full) {
    // 番号を 0〜n-1 に回してから並べ直す
    const flat: number[] = [];
    for (let q = 0; q < ranges.length; q += 2) {
      const s0 = ranges[q], s1 = ranges[q + 1];
      const a0 = ((s0 % n) + n) % n;
      const a1 = a0 + (s1 - s0);
      if (a1 < n) flat.push(a0, a1);
      else flat.push(a0, n - 1, 0, a1 - n);
    }
    ranges.length = 0;
    ranges.push(...flat);
  }
  // 並べて、重なり・隣り合う範囲をまとめる
  const pairs: [number, number][] = [];
  for (let q = 0; q < ranges.length; q += 2) pairs.push([ranges[q], ranges[q + 1]]);
  pairs.sort((p, q) => p[0] - q[0]);
  for (const [s0, s1] of pairs) {
    const m = out.length;
    if (m && s0 <= out[m - 1] + 1) out[m - 1] = Math.max(out[m - 1], s1);
    else out.push(s0, s1);
  }
  return out.length / 2;
}

/**
 * 円 k の箱（線分をすべて含む）を out に [lx, hx, ly, hy] で入れる。点は作らずに元の式から求め、
 * 単精度の丸めの分だけ外へ広げる
 */
export function curveBox(cv: Float64Array, k: number, out: Float64Array): void {
  const o = k * CURVE_STRIDE;
  const cx = cv[o + 1], cy = cv[o + 2], ux = cv[o + 3], uy = cv[o + 4], vx = cv[o + 5], vy = cv[o + 6];
  const st = cv[o + 7], sw = cv[o + 8];
  const ax = Math.hypot(ux, vx), ay = Math.hypot(uy, vy);
  let lx: number, hx: number, ly: number, hy: number;
  if (Math.abs(sw) >= TAU - 1e-12) {
    lx = cx - ax; hx = cx + ax; ly = cy - ay; hy = cy + ay;
  } else {
    const p = (t: number): [number, number] => [cx + ux * Math.cos(t) + vx * Math.sin(t), cy + uy * Math.cos(t) + vy * Math.sin(t)];
    const [x0, y0] = p(st), [x1, y1] = p(st + sw);
    lx = Math.min(x0, x1); hx = Math.max(x0, x1); ly = Math.min(y0, y1); hy = Math.max(y0, y1);
    // x・y がいちばん大きく・小さくなる角度が弧の中（端から少しの余裕を含む）にあれば、そこまで広げる
    const dir = sw >= 0 ? 1 : -1, span = Math.abs(sw);
    const inside = (t: number): boolean => {
      let d = (dir * (t - st)) % TAU;
      if (d < 0) d += TAU;
      return d <= span + 1e-9 || d >= TAU - 1e-9;
    };
    const tx = Math.atan2(vx, ux), ty = Math.atan2(vy, uy);
    if (inside(tx)) hx = Math.max(hx, cx + ax);
    if (inside(tx + Math.PI)) lx = Math.min(lx, cx - ax);
    if (inside(ty)) hy = Math.max(hy, cy + ay);
    if (inside(ty + Math.PI)) ly = Math.min(ly, cy - ay);
  }
  const eps = (Math.max(Math.abs(cx), Math.abs(cy)) + Math.max(ax, ay)) * 2 ** -22;
  out[0] = lx - eps; out[1] = hx + eps; out[2] = ly - eps; out[3] = hy + eps;
}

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
  /** I-114（D-182）：曲線ごとの、弦と曲線の隔たりの上限（初めて吸着するときに求める） */
  private curveErr: CurveErr | null = null;
  /** 求めた円弧の中点（元の式の番号ごと） */
  private arcMid = new Map<number, [number, number] | null>();
  /**
   * 線分ごとに、最後に見た回の番号（いくつものセルに載った線分を一度だけ見るため）。
   * 2 バイトで持ち、番号が 0xffff に届く前に全部を 0 に戻して 1 から数え直す（前の回の印と取り違えないように）
   */
  private visited: Uint16Array;
  private visit = 0;
  /** 何段かの升目の形か（3-1） */
  private levelMode = false;
  /** 何段かの升目で、2 升以上にまたがる項目を 1 回の吸着の中で重ねて見ないための覚え */
  private readonly seen = new SeenSet();
  /** 3-2：持たない円を 1 件として入れたか */
  curveItems = false;
  /** 3-2：1 件として入れた円の数と、その円の線分の数の合計（確かめ・記録用） */
  curveCount = 0;
  curveSegs = 0;
  /** 索引を作るときの一時の表のバイト数（確かめ・記録用） */
  buildTempBytes = 0;
  /** 円の窓を求める一時の置き場 */
  private readonly win: number[] = [];
  /**
   * 円の 9 点（D-160）：Scene.curves の図形番号が小さい順に並んでいるか（図形から式を二分探索で引けるか）。
   * 並んでいなければ円の中心は今の単独点の値（単精度）のまま使う。最初に要ったときに 1 回だけ調べる
   */
  private curvesSorted: boolean | null = null;

  constructor(scene: Scene) {
    this.scene = scene;
    const segs = segsOf(scene);
    this.segs = segs;
    this.curveOf = curveIndex(scene);
    const { bounds } = scene;
    const w = Math.max(bounds.maxX - bounds.minX, 1e-6);
    const h = Math.max(bounds.maxY - bounds.minY, 1e-6);
    const segCount = segs.count;
    // 調べ済みの印は今の作り（1 段の升目）だけで使う
    this.visited = new Uint16Array(snapTable.levels ? 0 : segCount);

    // 1 セルあたり数本になるようにセル数を決める
    const targetCells = Math.max(64, Math.min(1 << 18, segCount));
    // 極端に細長い範囲（横一本の線だけなど）でも格子が膨らまないよう、縦横それぞれ 4096 セルまでにする
    this.cell = Math.max(Math.sqrt((w * h) / targetCells), w / 4096, h / 4096, 1e-6);
    this.gw = Math.max(1, Math.ceil(w / this.cell));
    this.gh = Math.max(1, Math.ceil(h / this.cell));
    this.minX = bounds.minX;
    this.minY = bounds.minY;

    const cells = this.gw * this.gh;
    this.levelMode = snapTable.levels;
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
   * 何段かの升目（3-1、3-2）。1 回目で項目ごとに入れる段と升を求めて一時の表（1 件 4 バイト）に書き、升ごとの数を数える。
   * 2 回目は一時の表を読んで詰める（線分を 2 回読まない）。
   * 項目の並び：線分は番号の順。3-2 では、持たない円はその円の線分の所で 1 件になる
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
    if (this.gw * this.gh >= 1 << 24 || nl > 15) throw new Error('吸着の索引の升目が大きすぎます');
    const minX = this.minX, minY = this.minY;
    const cellL = Float64Array.from(geo, (g) => g.cell);
    const gwL = Int32Array.from(geo, (g) => g.gw);
    const ghL = Int32Array.from(geo, (g) => g.gh);
    // 箱から、入れる段と升を 1 つの数にする（段 4 ビット・横にまたぐ升の数-1 が 2 ビット・縦が 2 ビット・左下の升の番号 24 ビット）。
    // 調べるときと同じ式（割り算）で升を求める（掛け算にすると、升の境目ちょうどで調べる側とずれることがあるため）
    const encode = (lx: number, hx: number, ly: number, hy: number): number => {
      lx -= minX; hx -= minX; ly -= minY; hy -= minY;
      for (let L = 0; L < nl; L++) {
        const c = cellL[L], gw = gwL[L], gh = ghL[L];
        let x0 = Math.floor(lx / c), x1 = Math.floor(hx / c), y0 = Math.floor(ly / c), y1 = Math.floor(hy / c);
        x0 = x0 < 0 ? 0 : x0 >= gw ? gw - 1 : x0;
        x1 = x1 < 0 ? 0 : x1 >= gw ? gw - 1 : x1;
        y0 = y0 < 0 ? 0 : y0 >= gh ? gh - 1 : y0;
        y1 = y1 < 0 ? 0 : y1 >= gh ? gh - 1 : y1;
        // 座標が数でない線分は、今の作りと同じくどの升にも入れない
        if (!(x0 <= x1 && y0 <= y1)) return CODE_NONE;
        // いちばん上の段は 1 升なので必ずここで入る
        if ((x1 - x0 + 1) * (y1 - y0 + 1) <= LEVEL_SPAN || L === nl - 1) {
          return ((L << 28) | ((x1 - x0) << 26) | ((y1 - y0) << 24) | (y0 * gw + x0)) >>> 0;
        }
      }
      return CODE_NONE;
    };

    // 3-2：持たない円を 1 件にする（区切りの表と円の線分の範囲が合っている円だけ。合わなければ線分 1 本ずつ）
    const cv = this.scene.curves, cl = this.scene.curveLines;
    const curves = snapTable.curves && segs.lazy && !!cl;
    this.curveItems = curves;
    const asCurve = (lo: number, hi: number, k: number): boolean =>
      k >= 0 && cl![k * 2] === lo && cl![k * 2 + 1] === hi - lo && hi > lo;
    // 項目を順に渡す：線分は (番号, -1)、円は (-1, 円の番号)
    const walk = (onSegs: (from: number, n: number) => void, onCurve: (k: number, lo: number, hi: number) => void): void => {
      const chunks = (lo: number, hi: number): void => {
        for (let from = lo; from < hi; from += BUILD_CHUNK) onSegs(from, Math.min(BUILD_CHUNK, hi - from));
      };
      if (!curves) { chunks(0, segCount); return; }
      segs.eachRun(0, segCount, (lo, hi, k) => {
        if (asCurve(lo, hi, k)) onCurve(k, lo, hi);
        else chunks(lo, hi);
      });
    };
    let nItems = segCount;
    if (curves) {
      nItems = 0;
      segs.eachRun(0, segCount, (lo, hi, k) => { nItems += asCurve(lo, hi, k) ? 1 : hi - lo; });
    }

    const codes = new Uint32Array(nItems);
    const counts = geo.map((g) => new Int32Array(g.gw * g.gh));
    const perLevel = new Array<number>(nl).fill(0);
    const box = new Float64Array(4);
    let j = 0, curveCount = 0, curveSegs = 0;
    const count = (code: number): void => {
      codes[j++] = code;
      if (code === CODE_NONE) { perLevel[nl - 1]++; return; }
      const L = code >>> 28, dx = (code >>> 26) & 3, dy = (code >>> 24) & 3, c0 = code & 0xffffff, gw = gwL[L], cnt = counts[L];
      perLevel[L]++;
      for (let yy = 0; yy <= dy; yy++) for (let xx = 0; xx <= dx; xx++) cnt[c0 + yy * gw + xx]++;
    };
    walk(
      (from, n) => {
        const p = segs.posRange(from, n);
        for (let q = 0; q < n; q++) {
          const ax = p[q * 4], ay = p[q * 4 + 1], bx = p[q * 4 + 2], by = p[q * 4 + 3];
          count(encode(ax < bx ? ax : bx, ax < bx ? bx : ax, ay < by ? ay : by, ay < by ? by : ay));
        }
      },
      (k, lo, hi) => {
        curveBox(cv, k, box);
        count(encode(box[0], box[1], box[2], box[3]));
        curveCount++;
        curveSegs += hi - lo;
      },
    );
    const offsets = counts.map((cnt) => {
      const o = new Int32Array(cnt.length + 1);
      for (let i = 0; i < cnt.length; i++) o[i + 1] = o[i] + cnt[i];
      return o;
    });
    // 升ごとの数の表は、詰める位置（cursor）に使い回す
    const cursor = counts;
    for (let L = 0; L < nl; L++) cursor[L].set(offsets[L].subarray(0, cursor[L].length));
    const items = offsets.map((o) => new Int32Array(o[o.length - 1]));
    const fill = (code: number, v: number): void => {
      if (code === CODE_NONE) return;
      const L = code >>> 28, dx = (code >>> 26) & 3, dy = (code >>> 24) & 3, c0 = code & 0xffffff, gw = gwL[L];
      const cur = cursor[L], it = items[L];
      if (dx === 0 && dy === 0) { it[cur[c0]++] = v; return; }
      const m = v >= 0 ? v | ITEM_MULTI : ~(~v | ITEM_MULTI);
      for (let yy = 0; yy <= dy; yy++) for (let xx = 0; xx <= dx; xx++) { const c = c0 + yy * gw + xx; it[cur[c]++] = m; }
    };
    j = 0;
    if (!curves) {
      for (let i = 0; i < segCount; i++) fill(codes[i], i);
    } else {
      walk(
        (from, n) => { for (let q = 0; q < n; q++) fill(codes[j++], from + q); },
        (k) => { fill(codes[j++], ~k); },
      );
    }
    this.offsets = offsets[0];
    this.items = items[0];
    this.upper = geo.slice(1).map((g, k) => ({ cell: g.cell, gw: g.gw, gh: g.gh, offsets: offsets[k + 1], items: items[k + 1] }));
    this.levelCounts.push(...perLevel);
    this.curveCount = curveCount;
    this.curveSegs = curveSegs;
    this.buildTempBytes = codes.byteLength;
  }

  /** 索引が持つ配列のバイト数（確かめ・記録用。調べ済みの印を含む） */
  get bytes(): number {
    let b = this.offsets.byteLength + this.items.byteLength + this.big.byteLength + this.visited.byteLength
      + this.pOffsets.byteLength + this.pItems.byteLength;
    for (const u of this.upper) b += u.offsets.byteLength + u.items.byteLength;
    return b;
  }

  /**
   * 描画の試作（詰めた写し）だけで使う：範囲にかかる升の項目の線分すべてに印を付ける（升の単位なので、範囲の外の線分も少し入る）。
   * 吸着先にしない線・隠した色やレイヤの線も含める（描くものを選ぶため）。円を 1 件にした項目（3-2）は、その円の線分すべてに印を付ける。
   * 印を付けた数（重なりを含む）を返す。何段かの升目のときだけ使える
   */
  markRect(x0: number, y0: number, x1: number, y1: number, bits: Uint32Array): number {
    let marks = 0;
    const cl = (v: number, m: number): number => (v < 0 ? 0 : v >= m ? m - 1 : v);
    const lines = this.scene.curveLines;
    const range = (lo: number, hi: number): void => {
      // [lo, hi) の印をまとめて付ける
      let i = lo;
      while (i < hi && (i & 31)) { bits[i >>> 5] |= 1 << (i & 31); i++; }
      while (i + 32 <= hi) { bits[i >>> 5] = 0xffffffff; i += 32; }
      while (i < hi) { bits[i >>> 5] |= 1 << (i & 31); i++; }
    };
    const lv = [{ cell: this.cell, gw: this.gw, gh: this.gh, offsets: this.offsets, items: this.items }, ...this.upper];
    for (const u of lv) {
      const c = u.cell;
      const ax = cl(Math.floor((x0 - this.minX) / c), u.gw), bx = cl(Math.floor((x1 - this.minX) / c), u.gw);
      const ay = cl(Math.floor((y0 - this.minY) / c), u.gh), by = cl(Math.floor((y1 - this.minY) / c), u.gh);
      for (let gy = ay; gy <= by; gy++) {
        const row = gy * u.gw;
        for (let q = u.offsets[row + ax], e = u.offsets[row + bx + 1]; q < e; q++) {
          const v = u.items[q];
          if (v >= 0) {
            const i = v & ITEM_MASK;
            bits[i >>> 5] |= 1 << (i & 31);
          } else {
            const k = ~v & ITEM_MASK, lo = lines![k * 2];
            range(lo, lo + lines![k * 2 + 1]);
          }
          marks++;
        }
      }
    }
    return marks;
  }

  /**
   * markRect を何回かに分けて進める形（D-138 3 の試作。描画の試作だけで使う）。cur は前回の続きの位置で、初めは null。
   * 升の項目を maxItems 件ほど進めたら止め、続きの位置を返す（全部済んだら null）。付ける印は markRect とまったく同じ
   * （印は「または」で付けるので、分けても結果は変わらない）
   */
  markRectStep(x0: number, y0: number, x1: number, y1: number, bits: Uint32Array,
    cur: { L: number; gy: number; q: number } | null, maxItems: number): { L: number; gy: number; q: number } | null {
    const cl = (v: number, m: number): number => (v < 0 ? 0 : v >= m ? m - 1 : v);
    const lines = this.scene.curveLines;
    const lv = [{ cell: this.cell, gw: this.gw, gh: this.gh, offsets: this.offsets, items: this.items }, ...this.upper];
    let L = cur ? cur.L : 0, gy = cur ? cur.gy : -1, q = cur ? cur.q : -1, done = 0;
    for (; L < lv.length; L++, gy = -1, q = -1) {
      const u = lv[L], c = u.cell;
      const ax = cl(Math.floor((x0 - this.minX) / c), u.gw), bx = cl(Math.floor((x1 - this.minX) / c), u.gw);
      const ay = cl(Math.floor((y0 - this.minY) / c), u.gh), by = cl(Math.floor((y1 - this.minY) / c), u.gh);
      if (gy < 0) gy = ay;
      for (; gy <= by; gy++, q = -1) {
        const row = gy * u.gw, e = u.offsets[row + bx + 1];
        if (q < 0) q = u.offsets[row + ax];
        for (; q < e; q++) {
          if (done >= maxItems) return { L, gy, q };
          const v = u.items[q];
          if (v >= 0) {
            const i = v & ITEM_MASK;
            bits[i >>> 5] |= 1 << (i & 31);
          } else {
            const k = ~v & ITEM_MASK, lo = lines![k * 2], hi = lo + lines![k * 2 + 1];
            let i = lo;
            while (i < hi && (i & 31)) { bits[i >>> 5] |= 1 << (i & 31); i++; }
            while (i + 32 <= hi) { bits[i >>> 5] = 0xffffffff; i += 32; }
            while (i < hi) { bits[i >>> 5] |= 1 << (i & 31); i++; }
            done += (hi - lo) >> 5;
          }
          done++;
        }
      }
    }
    return null;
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
    if (this.levelMode) return this.nearbyLevels(x, y, r, limit, pickable);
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
   * nearbySegments の何段かの升目の形（3-1、3-2）。答えは今の作りと同じ（半径 r 以内の線分は必ず候補に入り、
   * 測り方と並べ方が同じなので）。
   * 段ごとに、指のいる行から外へ行を見ていき、まだ見ていない行がどれもいま選んでいる limit 本目より遠いと分かった所でやめる
   * （その段の項目は、見ていない行にしかかからなければ、その行までの縦の隔たりより遠い。limit 本目の距離はこの先短くなるだけなので、
   * 途中でやめても答えは変わらない）。細かい段から見るので、近い線分で早く limit 本がそろい、粗い段は少し見るだけで済む
   */
  private nearbyLevels(x: number, y: number, r: number, limit: number, pickable: boolean): number[] {
    const segs = this.segs;
    const r2 = r * r;
    const seen = this.seen;
    seen.clear();
    const hd: number[] = [];
    const hi: number[] = [];
    const farther = (d: number, i: number, k: number): boolean => d > hd[k] || (d === hd[k] && i > hi[k]);
    const swap = (a: number, b: number): void => {
      const d = hd[a]; hd[a] = hd[b]; hd[b] = d;
      const i = hi[a]; hi[a] = hi[b]; hi[b] = i;
    };
    // 見える・吸着先にするかを確かめずに、距離で選ぶ所だけ（線分 i が対象と分かっているとき）
    const take = (i: number): void => {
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
    const addSeg = (i: number): void => {
      if (!pickable && !segs.snap(i)) return;
      if (!this.lineVisible(i)) return;
      take(i);
    };
    const cv = this.scene.curves, cl = this.scene.curveLines!;
    const win = this.win;
    const addCurve = (k: number): void => {
      const lo = cl[k * 2], n = cl[k * 2 + 1];
      // 持たない円は、色・レイヤが円の中で変わらない
      if (!this.lineVisible(lo)) return;
      const m = curveWindow(cv, k, n, x, y, r, win);
      for (let q = 0; q < m; q++) {
        for (let s = win[q * 2]; s <= win[q * 2 + 1]; s++) {
          const i = lo + s;
          if (!pickable && !segs.snap(i)) continue;
          take(i);
        }
      }
    };
    const addItem = (v: number): void => {
      if (v >= 0) {
        if (v & ITEM_MULTI && !seen.add(v)) return;
        addSeg(v & ITEM_MASK);
        return;
      }
      const w = ~v;
      if (w & ITEM_MULTI && !seen.add(v)) return;
      addCurve(w & ITEM_MASK);
    };
    const minX = this.minX, minY = this.minY;
    const levels = [{ cell: this.cell, gw: this.gw, gh: this.gh, offsets: this.offsets, items: this.items }, ...this.upper];
    for (const g of levels) {
      const c = g.cell, gw = g.gw, gh = g.gh, offsets = g.offsets, items = g.items;
      const cx = (v: number): number => (v < 0 ? 0 : v >= gw ? gw - 1 : v);
      const cy = (v: number): number => (v < 0 ? 0 : v >= gh ? gh - 1 : v);
      const gx0 = cx(Math.floor((x - r - minX) / c)), gx1 = cx(Math.floor((x + r - minX) / c));
      const gy0 = cy(Math.floor((y - r - minY) / c)), gy1 = cy(Math.floor((y + r - minY) / c));
      const row = (gy: number): void => {
        for (let gx = gx0; gx <= gx1; gx++) {
          const cc = gy * gw + gx;
          for (let q = offsets[cc]; q < offsets[cc + 1]; q++) addItem(items[q]);
        }
      };
      const gc = cy(Math.floor((y - minY) / c));
      let lo = gc;
      let up = gc;
      row(gc);
      for (;;) {
        const below = lo > gy0 ? y - (minY + lo * c) : Infinity;
        const above = up < gy1 ? minY + (up + 1) * c - y : Infinity;
        const gap = Math.min(below, above);
        if (gap === Infinity) break;
        if (hd.length >= limit && gap > 0 && gap * gap > hd[0]) break;
        if (below <= above) row(--lo);
        else row(++up);
      }
    }
    const order = hd.map((_, k) => k);
    order.sort((a, b) => hd[a] - hd[b] || hi[a] - hi[b]);
    return order.map((k) => hi[k]);
  }

  // ---------- 円の 9 点（D-158・D-160） ----------

  /** 図形 e の元の式の番号（最初のもの）。無い・引けなければ -1 */
  private curveOfEntity(e: number): number {
    const curves = this.scene.curves;
    const n = Math.floor(curves.length / CURVE_STRIDE);
    if (this.curvesSorted === null) {
      let ok = true;
      for (let k = 1; k < n && ok; k++) ok = curves[k * CURVE_STRIDE] >= curves[(k - 1) * CURVE_STRIDE];
      this.curvesSorted = ok;
    }
    if (!this.curvesSorted) return -1;
    let lo = 0, hi = n - 1, at = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const v = curves[mid * CURVE_STRIDE];
      if (v >= e) {
        if (v === e) at = mid;
        hi = mid - 1;
      } else {
        lo = mid + 1;
      }
    }
    return at;
  }

  /**
   * 式 k が「真円で一周している円」（図形の種類が円）なら、倍精度の中心と半径。そうでなければ null。
   * 円弧・楕円・部品で楕円になった円・折れ線の中の弧は対象外
   */
  private roundCircle(k: number): SnapCircle | null {
    if (k < 0 || (k + 1) * CURVE_STRIDE > this.scene.curves.length) return null;
    const e = this.scene.curves[k * CURVE_STRIDE];
    if (this.scene.entities.kind[e] !== KIND.circle) return null;
    const c = curveAt(this.scene.curves, k);
    if (!(Math.abs(c.sweep) >= TAU - 1e-12) || !isRound(c)) return null;
    const r = Math.hypot(c.ux, c.uy);
    if (!(r > 0) || !Number.isFinite(c.cx) || !Number.isFinite(c.cy)) return null;
    return { cx: c.cx, cy: c.cy, r, curve: k };
  }

  /**
   * 円 k が全周描かれているか。上限で途中から先が出なかった円は、線分が始まりの点に戻らない（線分は描いた順に積み、
   * 上限に当たった所から後ろを捨てる）。欠けていれば、最初の線分の始まりと最後の線分の終わりは少なくとも線分 1 本の長さ
   * 離れ、全周あれば座標の丸め（単精度、座標の大きさの 2^-24 程度）の分しか離れない。そこで、隔たりが線分 1 本の長さの
   * 半分以下なら全周とみなす。丸めの最大（2 点ぶんに 2 倍の余裕を見る）が線分 1 本の長さの半分以上あって見分けられない円は
   * false（その円の 9 点吸着はしない。D-160）。見分けられるかは座標と半径だけで決める（CPU 本命の ON・OFF で同じ答え）
   */
  private circleComplete(c: SnapCircle): boolean {
    const sg = this.segs;
    const [from, to] = curveRange(this.scene, c.curve, sg.count);
    if (!(to - from >= 3)) return false;
    const sx = sg.x1(from), sy = sg.y1(from);
    const ex = sg.x2(to - 1), ey = sg.y2(to - 1);
    const chord = Math.hypot(sg.x2(from) - sx, sg.y2(from) - sy);
    const round = 2 * 2 * 2 ** -24 * (Math.max(Math.abs(c.cx), Math.abs(c.cy)) + c.r);
    if (!(chord > round * 2)) return false;
    return Math.hypot(ex - sx, ey - sy) <= chord / 2;
  }

  /** 円 k の線分が見えているか（色とレイヤ。円の線分はどれも同じ色・レイヤ） */
  private circleVisible(c: SnapCircle): boolean {
    const [from, to] = curveRange(this.scene, c.curve, this.segs.count);
    return to > from && this.lineVisible(from);
  }

  /** 円周の 8 点を使ってよい円か：大きさ（画面で 8px 以上）・全周が描かれている・見えている */
  private circleUsable(c: SnapCircle, minRadius: number): boolean {
    return c.r >= minRadius && this.circleComplete(c) && this.circleVisible(c);
  }

  /**
   * 円の中心の吸着値。単独点 i が真円の中心なら元の式の倍精度の中心（D-160）、そうでなければ今の単独点の値。
   * 返す配列の [2] は式の番号（真円でなければ -1）
   */
  private centerOf(i: number): [number, number, number] {
    const pts = this.scene.snapPoint;
    const e = this.scene.snapPointEntity[i];
    if (this.scene.entities.kind[e] === KIND.circle) {
      const c = this.roundCircle(this.curveOfEntity(e));
      if (c) return [c.cx, c.cy, c.curve];
    }
    return [pts[i * 2], pts[i * 2 + 1], -1];
  }

  /**
   * 吸着の候補にする線分（I-114、D-182）。半径 r 以内の線分は今と同じ（同じ本数・同じ順）。
   * そのうえで、円・円弧・楕円の弦は「弦と曲線の隔たり」の分だけ遠くても候補に入れる
   * （とても大きく拡大すると弦が指から遠く、曲線そのものは指の近くにあることがあるため）。
   * 足した弦は今の候補よりあとに並ぶ（距離の順）。点そのものが半径 r 以内かは、今と同じく consider で確かめる
   */
  private snapCandidates(x: number, y: number, r: number, limit: number): number[] {
    if (!snapTable.curveErr) return this.nearbySegments(x, y, r, limit);
    const ce = this.curveErr ??= curveErrors(this.scene);
    if (!(ce.max > 0)) return this.nearbySegments(x, y, r, limit);
    const sg = this.segs;
    const r2 = r * r;
    const out: number[] = [];
    for (const i of this.nearbySegments(x, y, r + ce.max, limit)) {
      const d2 = sg.dist2(i, x, y);
      if (d2 <= r2) { out.push(i); continue; }
      const k = this.curveOf.of(i);
      if (k < 0) continue;
      const rr = r + ce.err[k];
      // 途中までしか描いていない曲線は広げない（見えていない所へ新しく吸い付かないように。D-184）
      if (d2 <= rr * rr && ce.even(k)) out.push(i);
    }
    return out;
  }

  /**
   * タップ位置に最も相応しいスナップ点を返す。
   * radius は図面座標での許容半径。
   * circle を渡すと（計測の点だけ）、円の 9 点を使う：円周の 45 度刻みの 8 点を候補に足し、真円の中心は倍精度の値にし、
   * 印を出す対象の円を結果に入れる。渡さなければ今までと 1 ビットも同じ答え（累進の起点）
   */
  query(x: number, y: number, radius: number, circle?: CircleSnapOptions): SnapResult {
    const sg = this.segs;
    // 縮尺の判定に使うレイヤグループは、レイヤ番号の上位 4 ビット
    // 実寸に直すときのレイヤグループ（寸法は寸法そのもののグループ）
    const { entities } = this.scene;
    const group = (i: number): number => entities.group[sg.entity(i)];
    const r2 = radius * radius;

    let best: SnapResult = { x, y, kind: 'free', glayer: 0 };
    let bestScore = Infinity;
    /** 円の 9 点：いまの最良の候補が属する円の式（中心・線上・円周点のとき。ほかは -1） */
    let bestCurve = -1;
    /**
     * 円の 9 点：指から吸着半径以内に中心がある真円（同心円の中心で、どの円の印を出すかを決めるのに使う）。
     * 0 以上は式の番号。今の最良に勝てないので倍精度の中心を引かずに飛ばした単独点は -2 - 点の番号で入れ、要るときだけ引く
     */
    const centerCurves: number[] = [];

    const consider = (
      px: number, py: number, kind: SnapKind, glayer: number, ambiguous = false, curve = -1,
    ): void => {
      const dx = px - x;
      const dy = py - y;
      const d2 = dx * dx + dy * dy;
      if (d2 > r2) return;
      const score = Math.sqrt(d2) * WEIGHT[kind];
      if (score < bestScore) {
        bestScore = score;
        bestCurve = curve;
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
          if (circle) {
            // 倍精度の中心は単精度の値と座標の 2^-24 倍ほどしか違わないので、それより十分広い余裕を見て遠い点は先に外す
            // （答えは全部の点で倍精度の中心を引いたときと同じ。密集した図面で式を引く回数を減らす）
            const fx = pts[i * 2], fy = pts[i * 2 + 1];
            const tol = CENTER_TOL * Math.max(1, Math.abs(fx), Math.abs(fy));
            const d32 = Math.hypot(fx - x, fy - y);
            if (d32 > radius + tol) continue;
            if ((d32 - tol) * WEIGHT.center >= bestScore) {
              centerCurves.push(-2 - i);
              continue;
            }
            const [cx, cy, ck] = this.centerOf(i);
            consider(cx, cy, 'center', pg(i), false, ck);
            if (ck >= 0 && (cx - x) ** 2 + (cy - y) ** 2 <= r2) centerCurves.push(ck);
          } else {
            consider(pts[i * 2], pts[i * 2 + 1], 'center', pg(i));
          }
        }
      }
    }

    // I-114（D-182）：円・円弧は描いた弦と本当の円の差のぶん広く候補を探す（円の 9 点も同じ候補から円を集める。
    // 9 点は本当の円の式の点で、吸着半径は本当の距離で見るので、広げても半径・優先順位・精度は変わらない）
    const segs = this.snapCandidates(x, y, radius, 400);
    /** 円の 9 点：指の近くにある円（元の式の番号、近い線分の順） */
    const nearCurves: number[] = [];
    const nearSeen = circle ? new Set<number>() : null;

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
      if (q) consider(q[0], q[1], 'online', g, false, circle ? k : -1);
      if (nearSeen && k >= 0 && !nearSeen.has(k)) {
        nearSeen.add(k);
        nearCurves.push(k);
      }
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

    if (circle) return this.withCircle(x, y, radius, circle, best, bestScore, bestCurve, nearCurves, centerCurves);
    return best;
  }

  /**
   * 円の 9 点（query の続き）。今までの候補をすべて見たあとに円周の 8 点を比べる（評価値が同じなら今までの候補が勝つ）。
   * 印を出す対象の円は、①吸着先がその円の中心・線上・円周点ならその円 ②円周が指から吸着半径以内にある円のうち、
   * 円周がいちばん近い円 ③保持している円（指が円の内側か、円周から吸着半径以内にあるうち）の順
   */
  private withCircle(
    x: number, y: number, radius: number, opts: CircleSnapOptions,
    best0: SnapResult, score0: number, curve0: number, nearCurves: number[], centerCurves: number[],
  ): SnapResult {
    const { entities } = this.scene;
    const r2 = radius * radius;
    let best = best0;
    let bestScore = score0;
    let bestCurve = curve0;
    // 円の形（真円か・中心・半径）は安く分かるので先に見る。全周が描かれているか・見えているかは線分を読むので、
    // 円周点が今の最良より良くなるときと、印を出す円を決めるときだけ調べる（答えは全部の円を先に調べたときと同じ）
    const shapes = new Map<number, SnapCircle | null>();
    const shape = (k: number): SnapCircle | null => {
      if (shapes.has(k)) return shapes.get(k)!;
      const c = this.roundCircle(k);
      const ok = c && c.r >= opts.minRadius ? c : null;
      shapes.set(k, ok);
      return ok;
    };
    const usable = new Map<number, boolean>();
    const get = (k: number): SnapCircle | null => {
      const c = shape(k);
      if (!c) return null;
      let ok = usable.get(k);
      if (ok === undefined) {
        ok = this.circleUsable(c, opts.minRadius);
        usable.set(k, ok);
      }
      return ok ? c : null;
    };
    const hold = opts.hold ?? null;
    const curves = hold && !nearCurves.includes(hold.curve) ? [...nearCurves, hold.curve] : nearCurves;
    /** 円周が吸着半径以内にある円（円周までの距離、curves の順） */
    const rings: Array<[number, number]> = [];
    for (const k of curves) {
      const c = shape(k);
      if (!c) continue;
      const g = entities.group[this.scene.curves[k * CURVE_STRIDE]];
      const p = circlePoints(c.cx, c.cy, c.r);
      for (let j = 1; j <= 8; j++) {
        const dx = p[j][0] - x, dy = p[j][1] - y;
        const d2 = dx * dx + dy * dy;
        if (d2 > r2) continue;
        const score = Math.sqrt(d2) * WEIGHT.quadrant;
        if (score < bestScore) {
          if (!get(k)) break;
          bestScore = score;
          best = { x: p[j][0], y: p[j][1], kind: 'quadrant', glayer: g, angle: CIRCLE_ANGLES[j - 1] };
          bestCurve = k;
        }
      }
      const ring = Math.abs(Math.hypot(x - c.cx, y - c.cy) - c.r);
      if (ring <= radius) rings.push([ring, k]);
    }
    let target: SnapCircle | null = null;
    // 吸着先が円（中心・線上・円周点）なのに、その円が 9 点を使えない（小さい・一部しか出ていない）ときは印を出さない
    // （印の円と吸着している円を食い違わせない）
    const onCircle = bestCurve >= 0;
    if (onCircle) {
      target = get(bestCurve);
      // 同心円の中心に吸着したときは、円周が指にいちばん近い円の印を出す
      if (target && best.kind === 'center') {
        let d = Math.abs(Math.hypot(x - target.cx, y - target.cy) - target.r);
        const tol = CENTER_TOL * Math.max(1, Math.abs(target.cx), Math.abs(target.cy));
        const pts = this.scene.snapPoint;
        const centerK = (v: number): number => {
          if (v >= -1) return v;
          // 飛ばした単独点：中心が同じ所にあるものだけ倍精度の中心を引く（ほかは同心円になりえない）
          const i = -2 - v;
          if (Math.abs(pts[i * 2] - target!.cx) > tol || Math.abs(pts[i * 2 + 1] - target!.cy) > tol) return -1;
          const [cx, cy, ck] = this.centerOf(i);
          return ck >= 0 && (cx - x) ** 2 + (cy - y) ** 2 <= r2 ? ck : -1;
        };
        for (const k of [...curves, ...centerCurves.map(centerK)]) {
          if (k < 0) continue;
          const s0 = shape(k);
          if (!s0 || s0.cx !== target.cx || s0.cy !== target.cy) continue;
          const dk = Math.abs(Math.hypot(x - s0.cx, y - s0.cy) - s0.r);
          if (dk < d && get(k)) { d = dk; target = s0; }
        }
        // 印を出す円を切り替えたら、測る縮尺（レイヤグループ）もその円のものにする（D-160 審査 1）。位置は同じ中心
        const g = entities.group[this.scene.curves[target!.curve * CURVE_STRIDE]];
        if (g !== best.glayer) best = { ...best, glayer: g };
      }
    }
    // 円周がいちばん近い（同じなら先に見つけた）使える円
    if (!target && !onCircle && rings.length > 0) {
      const order = rings.map((_, i) => i).sort((a, b) => rings[a][0] - rings[b][0] || a - b);
      for (const i of order) {
        const c = get(rings[i][1]);
        if (c) { target = c; break; }
      }
    }
    if (!target && !onCircle && hold) {
      const c = get(hold.curve);
      if (c && Math.hypot(x - c.cx, y - c.cy) <= c.r + radius) target = c;
    }
    return target ? { ...best, circle: target } : best;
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
    targetX: number, targetY: number, radius: number, circle?: CircleSnapOptions,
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
    /** 円の 9 点：拘束線の近くにある円（元の式の番号） */
    const axisCurves: number[] = [];
    for (const i of this.snapCandidates(px, py, radius, 400)) {
      const ax = sg.x1(i), ay = sg.y1(i);
      const bx = sg.x2(i), by = sg.y2(i);
      const f = sg.snap(i);

      // 円・円弧・楕円は、折れ線ではなく元の曲線と拘束線との交点にする（曲線ごとに一度だけ）
      const k = this.curveOf.of(i);
      if (k >= 0) {
        if (solved.has(k)) continue;
        solved.add(k);
        if (circle) axisCurves.push(k);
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
          // 拘束線上に落として使う（円の 9 点を使うときは、真円の中心を倍精度の値にしてから落とす）
          if (circle) {
            const [cx, cy] = this.centerOf(i);
            if ((horizontal ? Math.abs(cy - originY) : Math.abs(cx - originX)) > near) continue;
            consider(horizontal ? cx : originX, horizontal ? originY : cy, 'center', pg(i));
          } else {
            consider(horizontal ? x : originX, horizontal ? originY : y, 'center', pg(i));
          }
        }
      }
    }

    // 円の 9 点：円周点は、拘束線の上に正確にあるときだけ（拘束線へ落として円周から外れた点は円周点にしない）。
    // 今までの候補をすべて見たあとに比べる（評価値が同じなら今までの候補が勝つ。拘束線の上の円周点は、たいてい
    // 拘束線と円の交点と同じ位置なので、今までどおり「交点」が選ばれる）
    if (circle) {
      const usable: SnapCircle[] = [];
      for (const k of axisCurves) {
        const c = this.roundCircle(k);
        if (!c || !this.circleUsable(c, circle.minRadius)) continue;
        usable.push(c);
        const g = entities.group[this.scene.curves[k * CURVE_STRIDE]];
        const p = circlePoints(c.cx, c.cy, c.r);
        for (let j = 1; j <= 8; j++) {
          const [qx, qy] = p[j];
          const v = horizontal ? qy : qx;
          const o = horizontal ? originY : originX;
          // 倍精度の丸めの分を超えて離れていれば、拘束線の上の円周点ではない（原点から遠い図面でも同じ基準）
          const tol = AXIS_ULPS * Number.EPSILON * Math.max(1, Math.abs(o), Math.abs(c.cx) + c.r, Math.abs(c.cy) + c.r);
          if (Math.abs(v - o) > tol) continue;
          const d = along(qx, qy);
          if (d > radius) continue;
          const score = d * WEIGHT.quadrant;
          if (score < bestScore) {
            bestScore = score;
            // 拘束線の上の点にする（円周点との差は丸めの分だけ）
            best = {
              x: horizontal ? qx : originX, y: horizontal ? originY : qy,
              kind: 'quadrant', glayer: g, angle: CIRCLE_ANGLES[j - 1], circle: c,
            };
          }
        }
      }
      // 選んだ点（交点・中心など）が、どれかの円の 9 点と同じ位置なら、その円の印を出す（選んだ点の種類は変えない）
      // 縮尺（レイヤグループ）が選んだ点と違う円の印は出さない（印の円と測る縮尺を食い違わせない。D-160 審査 1）
      if (!best.circle && best.kind !== 'free') {
        for (const c of usable) {
          if (entities.group[this.scene.curves[c.curve * CURVE_STRIDE]] !== best.glayer) continue;
          if (circlePoints(c.cx, c.cy, c.r).some(([px, py]) => samePoint(px, py, best.x, best.y))) {
            best = { ...best, circle: c };
            break;
          }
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
