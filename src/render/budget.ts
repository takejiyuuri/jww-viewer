/**
 * 段階 A-3（D-163）：M＝線分の数の上限（500 万本）の代わりに、量の予算で「どこまで読むか」を決める。
 *
 * - 予算（D-159・D-163 の暫定値）：GPU の線データ 140,000,000 バイト・本体の線分 500 万本相当。
 *   1.5.0 でいちばん大きい図面（線分 500 万本、今の描き方で 1 本 28 バイト）と同じ量で、最大のメモリを増やさないため。
 * - M が入っていて K を使う予定の読み込み（K の予定）だけ、線分の数の代わりに次の 4 つで止める（どれかに当たったら、
 *   それより後の線分は作らない＝今の「線分の上限で欠ける」と同じ扱いで、一部未表示の警告・表示・吸着がそろう）：
 *   1. GPU：K の表をテクスチャに確保する量（行の余白も入れた実際の確保量）が 140,000,000 バイトを超える
 *   2. 本体：線分を持つ線分・円の式・区切り・目次の量が、線分 500 万本分（1 本 29 バイト）を超える
 *   3. 描く線分（仮の番号）の数が安全上限（1,200 万本、暫定）を超える（1 こまに GPU で作る点の数の歯止め）
 *   4. K の表の行の数が、その端末のテクスチャの大きさの上限を超える
 * - K の予定でない読み込み（M・K・CPU 本命のどれかが切ってある、確かめ用の比べ、K が使えなかった図面の読み直し）は、
 *   今までどおり線分 500 万本（今の描き方で 140,000,000 バイト）で止める。
 * - 今の描き方の量（500 万本×28 バイト）を超える図面は、K でしか描かない。K が使えなくなったら（GPU のメモリ不足・
 *   シェーダ・描画面の作り直しなど）、今の描き方のデータは作らず、K の予定なしで読み直す（renderer.ts・main.ts）。
 *
 * この式は、読み込み（builder.ts）・K の表（kdraw.ts）・量を数える道具（tools/measure-budget.ts）・検査で同じものを使う。
 */

/** GPU の線データの予算（バイト） */
export const GPU_LINE_BUDGET = 140_000_000;
/** 今の描き方の線分 1 本の GPU の量（位置 16・色/レイヤ/線種 4・つながり 4・破線の位置 4） */
export const NOW_SEG_GPU_BYTES = 28;
/** 今の描き方で予算に入る線分の数（＝1.5.0 の線分の上限 500 万本） */
export const NOW_MAX_SEGMENTS = Math.floor(GPU_LINE_BUDGET / NOW_SEG_GPU_BYTES);
/** 本体が持つ線分 1 本の量（位置 16・色 2・レイヤ 1・吸着 1・図形 4・線種 1・破線の位置 4） */
export const CPU_SEG_BYTES = 29;
/** 本体の線データの予算（線分 500 万本相当） */
export const CPU_LINE_BUDGET = 5_000_000 * CPU_SEG_BYTES;
/** 曲線の式 1 件の本体の量（式 72・線分の範囲 8・色 2・レイヤ 1・線種 1・吸着 3・破線の位置 8・範囲 16） */
export const CPU_CURVE_BYTES = 111;
/** 区切り 1 件の本体の量 */
export const CPU_RUN_BYTES = 8;
/** 描く線分（仮の番号）の安全上限（暫定。100MB 級の見本でいちばん多い 920 万本に余裕を足した値。正式値は実機の速さで決める） */
export const K_MAX_SEGMENTS = 12_000_000;
/** 図形の数の安全上限（D-165：正式版候補の値。D-163 の暫定 300 万個から変更。メモリの安全性と従来の表示能力を検証してから確定）：
 *  ふつうの図形と展開した部品の中の図形の合計。150 万個（部品の展開を止める）はそのまま。線分 500 万本の上限が先に当たるので 1.5.0 の表示を減らさない */
export const MAX_ENTITIES_HARD = 5_000_000;
/** 原点から遠い図面では K を使わない（暫定の安全対策、2026-12-07 承認・D-159 で維持。詳しくは kdraw.ts の説明） */
export const K_FAR_LIMIT = 1_000_000;

/** 原点から遠いかどうか（K を使わない理由になるか）。maxAbs は横・縦の座標の大きさの最大 */
export function kFarCheck(scene: {
  bounds: { minX: number; minY: number; maxX: number; maxY: number }; origin?: [number, number]; farByOrigin?: boolean;
}): { far: boolean; maxAbs: number } {
  const b = scene.bounds;
  // 作業5（試作）で寄せた JWW は、寄せる前の座標で見る（決まりは今のまま）
  const [ox, oy] = scene.farByOrigin && scene.origin ? scene.origin : [0, 0];
  const maxAbs = Math.max(Math.abs(b.minX + ox), Math.abs(b.maxX + ox), Math.abs(b.minY + oy), Math.abs(b.maxY + oy));
  return { far: !(maxAbs <= K_FAR_LIMIT), maxAbs };
}

/** WebGL2 で必ず使えるテクスチャの大きさ（端末の値が分からないとき） */
export const MIN_TEX_ROWS = 2048;

/** K の表のテクスチャ 1 行の件数・目次の間隔（kdraw.ts と同じ） */
export const K_TEX_W = 4096;
export const K_BLOCK_SHIFT = 6;
/** 目印の点の間隔（図面座標、mm） */
export const K_ANCHOR_L = 100;

const rowsOf = (count: number): number => Math.ceil(Math.max(count, 1) / K_TEX_W);

/** K の表の行の数。n：描く線分、lines：実の線分、nRuns：区切り、curves：曲線の式の数（全部）、anchors：目印の点 */
export interface KRows {
  lineRows: number;
  runRows: number;
  blockRows: number;
  curveRows: number;
  anchorRows: number;
  /** 確保する行の合計（4 バイト×4096 件を 1 行と数えたもの） */
  allocRows: number;
}

export function kRows(n: number, lines: number, nRuns: number, curves: number, anchors: number): KRows {
  const lineRows = rowsOf(lines), runRows = rowsOf(nRuns), curveRows = rowsOf(curves), anchorRows = rowsOf(anchors);
  const blockRows = Math.ceil((Math.ceil(n / (1 << K_BLOCK_SHIFT)) + 2) / K_TEX_W);
  // 線の表は 位置 RGBA32F(4)・色など RG32UI(2)・破線 R32F(1)、区切り RG32UI(2)、目次 R32UI(1)、曲線 RGBA×4(16)、目印 RGBA32F(4)
  const allocRows = lineRows * 4 + lineRows * 2 + lineRows + runRows * 2 + blockRows + curveRows * 16 + anchorRows * 4;
  return { lineRows, runRows, blockRows, curveRows, anchorRows, allocRows };
}

/** K の表を GPU に確保する量（バイト、行の余白を含む） */
export function kAllocBytes(n: number, lines: number, nRuns: number, curves: number, anchors: number): number {
  return kRows(n, lines, nRuns, curves, anchors).allocRows * K_TEX_W * 4;
}

/** K の表でいちばん行の多いテクスチャの行の数（テクスチャの大きさの上限と比べる） */
export function kMaxRows(n: number, lines: number, nRuns: number, curves: number, anchors: number): number {
  const r = kRows(n, lines, nRuns, curves, anchors);
  return Math.max(r.lineRows, r.runRows, r.blockRows, r.curveRows, r.anchorRows);
}

/** 本体が持つ線データの量（実の線分・曲線の式・区切り・64 本ごとの目次） */
export function cpuLineBytes(n: number, lines: number, nRuns: number, curves: number): number {
  return lines * CPU_SEG_BYTES + curves * CPU_CURVE_BYTES + nRuns * CPU_RUN_BYTES + Math.ceil(n / 64) * 4;
}

/** 今の描き方で描くと予算を超えるか（n：描く線分の数） */
export function nowOverBudget(n: number): boolean {
  return n > NOW_MAX_SEGMENTS;
}

/**
 * 曲線 1 件に何本ごとに目印の点を置くか（0 なら置かない）。rmax：中心から軸の端までの長さの大きいほう、
 * sweepAbs：開いた角の大きさ、segs：その曲線の線分の数。kdraw.ts の表と同じ式（試作の設定 {anchorL: 100, smallR: 0}）
 */
export function anchorStepOf(rmax: number, sweepAbs: number, segs: number): number {
  if (!(rmax > 0)) return 0;
  const dd = sweepAbs / segs;
  const chordMax = 2 * rmax * Math.sin(Math.min(dd, Math.PI) / 2);
  return Math.max(1, Math.min(Math.floor(K_ANCHOR_L / Math.max(chordMax, 1e-9)), Math.floor((Math.PI / 2) / Math.max(dd, 1e-12)), segs, 65535));
}

/** 曲線 1 件の目印の点の数 */
export function anchorsOf(rmax: number, sweepAbs: number, segs: number): number {
  const kk = anchorStepOf(rmax, sweepAbs, segs);
  return kk > 0 ? Math.ceil(segs / kk) : 0;
}
