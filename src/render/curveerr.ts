import { CURVE_STRIDE, type Scene } from './geometry.ts';
import { entLines } from './entities.ts';
import { segsOf } from './segs.ts';

/**
 * I-114（D-182）：円・円弧・楕円を折った線分（弦）が、元の曲線からどれだけ離れうるか。
 *
 * 画面の円は弦で描き、吸着は元の曲線の式で求める。ふだんの倍率では弦と曲線の隔たり（多くは 0.02mm 以内）は
 * 1 画素に満たないが、とても大きく拡大するとこの隔たりが何十画素にもなる。
 * - 吸着：指の近くの弦を手がかりに曲線を候補に入れるので、弦が指から遠く曲線が近いと候補から漏れる → 弦はこの分だけ広く探す
 * - 表示：隔たりが画面で目に見える大きさになったら、その曲線を細かく折り直して描く
 *
 * 分割数は 720 で頭打ちになる・部品の拡大で大きくなるので、一律 0.02mm ではなく曲線ごとに求める。
 * 弦は分割の角度が等しい（builder・geometry）ので、角度の刻み Δ で隔たりは「大きい方の半径 ×（1 − cos(Δ/2)）」以下
 * （楕円は円を引き伸ばした形なので、大きい方の半径で抑えられる）。
 * そこへ座標を Float32 で持つ丸めの分を足す（弦の端は曲線の上の点を丸めたもの）
 */
export interface CurveErr {
  /** 曲線（Scene.curves の何件目か）ごとの、弦と曲線の隔たりの上限（図面座標） */
  err: Float32Array;
  /** 曲線ごとの、弦の範囲（最初の線分の番号、本数）。線分の無い式は本数 0 */
  from: Int32Array;
  count: Int32Array;
  /** err のいちばん大きい値（曲線が無ければ 0） */
  max: number;
  /**
   * 弦が元の式を等分した点を結んだものか（D-184）。表示上限・予算で途中までしか描いていない円や、壊れた座標の弦を落とした円は false。
   * false の曲線は、細かい描き直し（見えていない所まで描いてしまう）も吸着の候補の広げ方もしない（今までどおり）。
   * 開いた直後の吸着で全部の曲線を調べると時間がかかる（x33 で約 0.1 秒）ので、要るときに 1 件ずつ調べて覚える
   */
  even(k: number): boolean;
}

const cache = new WeakMap<Scene, CurveErr>();
const NO_CURVES = new Float64Array(0);

/** Float32 の丸め（相対 2^-24）を、座標の大きさに対して余裕をもって見込む */
const F32_REL = 1.2e-7;

export function curveErrors(scene: Scene): CurveErr {
  const hit = cache.get(scene);
  if (hit) return hit;
  // 曲線を持たない場面（描画の検査が直接渡す線だけの場面など）は曲線 0 件として扱う
  const cv = scene.curves ?? NO_CURVES;
  const n = Math.floor(cv.length / CURVE_STRIDE);
  const err = new Float32Array(n);
  const from = new Int32Array(n);
  const count = new Int32Array(n);
  const segs = segsOf(scene);
  const lines = segs.count;
  const ranges = scene.curveLines;
  let max = 0;
  for (let k = 0; k < n; k++) {
    const o = k * CURVE_STRIDE;
    let a: number, c: number;
    if (ranges && ranges.length >= (k + 1) * 2) {
      a = ranges[k * 2];
      c = ranges[k * 2 + 1];
    } else {
      const ent = cv[o];
      [a, c] = ent < scene.entities.count ? entLines(scene, ent) : [0, 0];
    }
    c = Math.max(0, Math.min(lines, a + c) - a);
    from[k] = a;
    count[k] = c;
    if (!c) continue;
    const cx = cv[o + 1], cy = cv[o + 2];
    const R = Math.max(Math.hypot(cv[o + 3], cv[o + 4]), Math.hypot(cv[o + 5], cv[o + 6]));
    const step = Math.abs(cv[o + 8]) / c;
    // 1 − cos(Δ/2) は Δ が小さいと桁が落ちるので 2·sin²(Δ/4) で求める
    const s = Math.sin(Math.min(step, Math.PI * 2) / 4);
    const e = R * 2 * s * s + F32_REL * (Math.abs(cx) + Math.abs(cy) + R) * 2;
    err[k] = e;
    if (e > max) max = e;
  }
  // 0 まだ調べていない・1 等分・2 等分でない（途中まで）
  const state = new Uint8Array(n);
  const even = (k: number): boolean => {
    if (!state[k]) {
      const o = k * CURVE_STRIDE;
      const R = Math.max(Math.hypot(cv[o + 3], cv[o + 4]), Math.hypot(cv[o + 5], cv[o + 6]));
      state[k] = count[k] > 0 && evenChords(segs, from[k], count[k], cv, o, R) ? 1 : 2;
    }
    return state[k] === 1;
  };
  const out = { err, from, count, max, even };
  cache.set(scene, out);
  return out;
}

/**
 * 弦 a〜a+c−1 が、曲線（cv の o 番目から）を c 等分した点を順に結んだものか。座標は Float32 なので、その丸めの分は許す。
 * 最初の弦の終わり・真ん中の弦の終わり・最後の弦の終わりで確かめる（上限で途中から先を描かなかった曲線は、最後の弦の終わりが曲線の終わりに来ない）
 */
function evenChords(
  segs: { x2(i: number): number; y2(i: number): number }, a: number, c: number, cv: ArrayLike<number>, o: number, R: number,
): boolean {
  const cx = cv[o + 1], cy = cv[o + 2], ux = cv[o + 3], uy = cv[o + 4], vx = cv[o + 5], vy = cv[o + 6];
  const st = cv[o + 7], sw = cv[o + 8];
  const tol = F32_REL * (Math.abs(cx) + Math.abs(cy) + R) * 2 + 1e-12;
  for (const j of new Set([0, c >> 1, c - 1])) {
    const t = st + (sw * (j + 1)) / c;
    const x = cx + ux * Math.cos(t) + vx * Math.sin(t), y = cy + uy * Math.cos(t) + vy * Math.sin(t);
    if (!(Math.abs(segs.x2(a + j) - x) <= tol && Math.abs(segs.y2(a + j) - y) <= tol)) return false;
  }
  return true;
}
