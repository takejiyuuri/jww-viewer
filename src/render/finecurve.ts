import { CURVE_STRIDE, type Scene } from './geometry.ts';
import { curveErrors, type CurveErr } from './curveerr.ts';
import { segsOf } from './segs.ts';

/**
 * I-114（D-182、案 A）：とても大きく拡大したとき、円・円弧・楕円を細かく折り直して描く。
 *
 * 画面の円はふだん弦（折れ線）で描く。弦と元の曲線の隔たりは多くが 0.02mm 以内で、ふだんの倍率では 1 画素に満たないが、
 * 画面の幅が図面の 0.1mm ほどになるまで拡大すると何十画素にもなり、画面の交点と吸着の交点（元の曲線の式で求める）がずれて見える。
 * そこで、隔たりが画面で FINE_PX（CSS ピクセル）を超える曲線のうち、画面に見えているものだけを
 * - 元の弦は描かない（シェーダに「描かない線分の番号の範囲」を渡す）
 * - 見えている弦の区間だけ、元の式から細かく折った線分を別に描く（隔たり 0.1 画素以下）
 * ようにする。隔たりが FINE_PX 以下の倍率では何もしない（絵は今と 1 画素も変わらない）。
 *
 * 吸着・計測のデータ（Scene）は変えない。描く線分は画面ごとに作り、こまごとに作り直さない（見ている所が変わったときだけ）。
 * 範囲の数（MAX_RANGES）と細かい線分の数（MAX_PIECES）に上限があり、超えた曲線は弦のまま描く（数を left に数える。
 * 隔たりの大きい曲線から先に直す）
 */

/**
 * 弦と曲線の隔たりが画面でこれ（CSS ピクセル）を超えたら、細かく描き直す。
 * 線の太さ（最大 0.8 CSS ピクセル）の 2 倍ほど離れると、画面の交点と吸着の印のずれが目に入り始める。
 * これより小さくすると、小さな円がたくさん見えている倍率で直す曲線が増え、作る時間と上限に当たる数が増える
 * （PC で 100MB 級の x33：0.5 では 1 回 平均 6ms・最大 17ms・上限で弦のまま最大 764 件、2 では平均 1〜2ms・最大約 5ms で上限に当たらない。
 * 曲線を升目に入れる表は、初めて直すときに 1 回だけ作る〈x33 で約 70ms〉）
 */
export const FINE_PX = 2;
/** 細かく折った線分の、曲線からの隔たりの目安（デバイスピクセル） */
const FINE_SAG_PX = 0.1;
/** 描かない範囲の数の上限（シェーダの uSkip の大きさ。uvec4 1 つに 2 範囲） */
export const MAX_RANGES = 128;
/** 細かく折った線分の数の上限（拡大鏡と画面で 1 組ずつ） */
export const MAX_PIECES = 1 << 15;
/** 1 本の弦を折る数の上限 */
const MAX_SPLIT = 512;

export interface FinePlan {
  /** 描かない線分の番号の範囲 [始まり, 終わり) を、始まりの順に重ならないよう並べたもの（2 つずつ） */
  ranges: Uint32Array;
  nRanges: number;
  /** 細かく折った線分（位置は (ox, oy) を引いた値） */
  pos: Float32Array;
  color: Uint16Array;
  layer: Uint8Array;
  style: Uint8Array;
  dist: Float32Array;
  count: number;
  ox: number;
  oy: number;
  /** 細かく描き直した曲線の数 */
  curves: number;
  /** 隔たりが目に見える大きさで画面に見えているのに、上限で弦のまま描いた曲線の数 */
  left: number;
  /** 作るのにかかった時間（ms） */
  ms: number;
}

/** 線種と破線の位置を引く窓口（renderer が持つ。詰めた形〈エ〉でも引けるように） */
export interface FineAttr {
  style(i: number): number;
  dist(i: number): number;
}

/** 曲線の外接する箱を升目に入れたもの（拡大したときに、見ている所の曲線だけを調べるため） */
interface Grid {
  x0: number;
  y0: number;
  cw: number;
  ch: number;
  g: number;
  start: Int32Array;
  items: Int32Array;
  /** 升目をたくさん覆う大きな曲線（いつも調べる） */
  big: Int32Array;
  stamp: Int32Array;
  tick: number;
}

const grids = new WeakMap<Scene, Grid>();
const GRID = 128;
const BIG_CELLS = 256;

function gridOf(scene: Scene, ce: CurveErr): Grid {
  const hit = grids.get(scene);
  if (hit) return hit;
  const cv = scene.curves;
  const n = ce.err.length;
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (let k = 0; k < n; k++) {
    if (!ce.count[k]) continue;
    const o = k * CURVE_STRIDE;
    const bx = Math.hypot(cv[o + 3], cv[o + 5]), by = Math.hypot(cv[o + 4], cv[o + 6]);
    x0 = Math.min(x0, cv[o + 1] - bx); x1 = Math.max(x1, cv[o + 1] + bx);
    y0 = Math.min(y0, cv[o + 2] - by); y1 = Math.max(y1, cv[o + 2] + by);
  }
  const g = GRID;
  if (!(x1 >= x0)) { x0 = y0 = 0; x1 = y1 = 1; }
  const cw = Math.max((x1 - x0) / g, 1e-9), ch = Math.max((y1 - y0) / g, 1e-9);
  const cell = (v: number, a: number, s: number): number => Math.max(0, Math.min(g - 1, Math.floor((v - a) / s)));
  const counts = new Int32Array(g * g + 1);
  const bigList: number[] = [];
  const box = (k: number): [number, number, number, number] => {
    const o = k * CURVE_STRIDE;
    const bx = Math.hypot(cv[o + 3], cv[o + 5]), by = Math.hypot(cv[o + 4], cv[o + 6]);
    return [cell(cv[o + 1] - bx, x0, cw), cell(cv[o + 2] - by, y0, ch), cell(cv[o + 1] + bx, x0, cw), cell(cv[o + 2] + by, y0, ch)];
  };
  for (let k = 0; k < n; k++) {
    if (!ce.count[k]) continue;
    const [a, b, c, d] = box(k);
    if ((c - a + 1) * (d - b + 1) > BIG_CELLS) { bigList.push(k); continue; }
    for (let y = b; y <= d; y++) for (let x = a; x <= c; x++) counts[y * g + x + 1]++;
  }
  for (let i = 1; i <= g * g; i++) counts[i] += counts[i - 1];
  const items = new Int32Array(counts[g * g]);
  const fillAt = counts.slice(0, g * g);
  for (let k = 0; k < n; k++) {
    if (!ce.count[k]) continue;
    const [a, b, c, d] = box(k);
    if ((c - a + 1) * (d - b + 1) > BIG_CELLS) continue;
    for (let y = b; y <= d; y++) for (let x = a; x <= c; x++) items[fillAt[y * g + x]++] = k;
  }
  const out: Grid = { x0, y0, cw, ch, g, start: counts, items, big: Int32Array.from(bigList), stamp: new Int32Array(n), tick: 0 };
  grids.set(scene, out);
  return out;
}

/**
 * いま見ている範囲で細かく描き直す曲線を決め、その線分を作る。直す曲線が無ければ null。
 * view は図面座標の中心と倍率（デバイスピクセル / mm）、w・h はビューポート（デバイスピクセル）、
 * halfPx は線の半分の太さ（デバイスピクセル。見えているかの判定に余白として足す）
 */
export function planFine(
  scene: Scene, view: { cx: number; cy: number; zoom: number }, w: number, h: number, dpr: number, halfPx: number,
  attr: FineAttr,
): FinePlan | null {
  const t0 = performance.now();
  const ce = curveErrors(scene);
  const zoom = view.zoom;
  const thr = FINE_PX * dpr;
  if (!(ce.max * zoom > thr) || !(zoom > 0)) return null;
  const grid = gridOf(scene, ce);
  const cv = scene.curves;
  const pad = (halfPx + 2) / zoom;
  const rx0 = view.cx - w / 2 / zoom, rx1 = view.cx + w / 2 / zoom;
  const ry0 = view.cy - h / 2 / zoom, ry1 = view.cy + h / 2 / zoom;

  // 見ている所の升目の曲線（と大きな曲線）を候補にする
  const cand: number[] = [];
  const tick = ++grid.tick;
  const take = (k: number): void => {
    if (grid.stamp[k] === tick) return;
    grid.stamp[k] = tick;
    cand.push(k);
  };
  const m = ce.max + pad;
  const g = grid.g;
  const cl = (v: number, a: number, s: number): number => Math.max(0, Math.min(g - 1, Math.floor((v - a) / s)));
  const ca = cl(rx0 - m, grid.x0, grid.cw), cc = cl(rx1 + m, grid.x0, grid.cw);
  const cb = cl(ry0 - m, grid.y0, grid.ch), cd = cl(ry1 + m, grid.y0, grid.ch);
  const outside = rx1 + m < grid.x0 || rx0 - m > grid.x0 + grid.cw * g || ry1 + m < grid.y0 || ry0 - m > grid.y0 + grid.ch * g;
  if (!outside) {
    for (let y = cb; y <= cd; y++) {
      for (let x = ca; x <= cc; x++) {
        const c = y * g + x;
        for (let p = grid.start[c]; p < grid.start[c + 1]; p++) take(grid.items[p]);
      }
    }
  }
  for (const k of grid.big) take(k);

  // 隔たりが目に見え、弦が画面にかかる曲線と、その見えている弦
  interface Hit { k: number; eDev: number; chords: number[] }
  const hits: Hit[] = [];
  for (const k of cand) {
    const e = ce.err[k];
    const eDev = e * zoom;
    if (!(eDev > thr)) continue;
    const o = k * CURVE_STRIDE;
    const cx = cv[o + 1], cy = cv[o + 2], ux = cv[o + 3], uy = cv[o + 4], vx = cv[o + 5], vy = cv[o + 6];
    const bx = Math.hypot(ux, vx), by = Math.hypot(uy, vy);
    const mm = e + pad;
    if (cx + bx < rx0 - mm || cx - bx > rx1 + mm || cy + by < ry0 - mm || cy - by > ry1 + mm) continue;
    const n = ce.count[k];
    const st = cv[o + 7], sw = cv[o + 8];
    const chords: number[] = [];
    if (cx - bx >= rx0 - mm && cx + bx <= rx1 + mm && cy - by >= ry0 - mm && cy + by <= ry1 + mm) {
      // 曲線がまるごと見えている（小さな円など）：弦をひとつずつ調べない
      for (let j = 0; j < n; j++) chords.push(j);
      hits.push({ k, eDev, chords });
      continue;
    }
    let px = cx + ux * Math.cos(st) + vx * Math.sin(st);
    let py = cy + uy * Math.cos(st) + vy * Math.sin(st);
    for (let j = 0; j < n; j++) {
      const t = st + (sw * (j + 1)) / n;
      const c = Math.cos(t), s = Math.sin(t);
      const qx = cx + ux * c + vx * s, qy = cy + uy * c + vy * s;
      if (Math.max(px, qx) >= rx0 - mm && Math.min(px, qx) <= rx1 + mm && Math.max(py, qy) >= ry0 - mm && Math.min(py, qy) <= ry1 + mm) {
        chords.push(j);
      }
      px = qx; py = qy;
    }
    if (chords.length) hits.push({ k, eDev, chords });
  }
  if (!hits.length) return null;

  // 隔たりの大きい曲線から、上限まで
  hits.sort((a, b) => b.eDev - a.eDev);
  const chosen: { k: number; split: number; chords: number[] }[] = [];
  let pieces = 0, left = 0;
  for (const hit of hits) {
    const split = Math.min(MAX_SPLIT, Math.max(1, Math.ceil(Math.sqrt(hit.eDev / FINE_SAG_PX))));
    const add = split * hit.chords.length;
    if (chosen.length >= MAX_RANGES || pieces + add > MAX_PIECES) { left++; continue; }
    chosen.push({ k: hit.k, split, chords: hit.chords });
    pieces += add;
  }
  if (!chosen.length) return null;
  chosen.sort((a, b) => ce.from[a.k] - ce.from[b.k]);

  // 描かない範囲（曲線の弦ぜんぶ。画面の外の弦は描かなくても見た目は同じ）。続く範囲はつなぐ
  const ranges = new Uint32Array(MAX_RANGES * 2);
  let nr = 0;
  for (const c of chosen) {
    const a = ce.from[c.k], b = a + ce.count[c.k];
    if (nr > 0 && ranges[nr * 2 - 1] >= a) { ranges[nr * 2 - 1] = Math.max(ranges[nr * 2 - 1], b); continue; }
    ranges[nr * 2] = a;
    ranges[nr * 2 + 1] = b;
    nr++;
  }

  // 細かく折った線分。位置は見ている所の中心からの差で持つ（大きく拡大しても桁が落ちないように）
  const ox = view.cx, oy = view.cy;
  const pos = new Float32Array(pieces * 4);
  const color = new Uint16Array(pieces);
  const layer = new Uint8Array(pieces);
  const style = new Uint8Array(pieces);
  const dist = new Float32Array(pieces);
  const segs = segsOf(scene);
  let q = 0;
  for (const c of chosen) {
    const k = c.k, o = k * CURVE_STRIDE;
    const cx = cv[o + 1] - ox, cy = cv[o + 2] - oy, ux = cv[o + 3], uy = cv[o + 4], vx = cv[o + 5], vy = cv[o + 6];
    const st = cv[o + 7], sw = cv[o + 8];
    const n = ce.count[k], sp = c.split, all = n * sp;
    const at = (f: number): [number, number] => {
      const t = st + (sw * f) / all;
      const co = Math.cos(t), si = Math.sin(t);
      return [cx + ux * co + vx * si, cy + uy * co + vy * si];
    };
    for (const j of c.chords) {
      const id = ce.from[k] + j;
      const col = segs.color(id), lay = segs.layer(id), sty = attr.style(id), d0 = attr.dist(id);
      const pts: [number, number][] = [];
      for (let r = 0; r <= sp; r++) pts.push(at(j * sp + r));
      // 破線の位置：弦の始めの位置から、弦の長さを曲線の長さで割り振る（弦の継ぎ目で模様がつながるように）
      let arc = 0;
      for (let r = 0; r < sp; r++) arc += Math.hypot(pts[r + 1][0] - pts[r][0], pts[r + 1][1] - pts[r][1]);
      const chord = Math.hypot(pts[sp][0] - pts[0][0], pts[sp][1] - pts[0][1]);
      const scale = arc > 0 ? chord / arc : 0;
      let cum = 0;
      for (let r = 0; r < sp; r++) {
        const a = pts[r], b = pts[r + 1];
        pos[q * 4] = a[0]; pos[q * 4 + 1] = a[1]; pos[q * 4 + 2] = b[0]; pos[q * 4 + 3] = b[1];
        color[q] = col; layer[q] = lay; style[q] = sty;
        dist[q] = d0 + cum * scale;
        cum += Math.hypot(b[0] - a[0], b[1] - a[1]);
        q++;
      }
    }
  }
  return {
    ranges, nRanges: nr, pos, color, layer, style, dist, count: q, ox, oy,
    curves: chosen.length, left, ms: performance.now() - t0,
  };
}
