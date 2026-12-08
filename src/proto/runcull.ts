// 描画を速くする試作 A3（確かめ用の検査だけで使う。ふだんの描画には入れない）。
// 線分の番号の順に「場所のまとまったひと続き」に分け、ひと続きごとの箱（図面座標の範囲）だけを持つ。
// 画面にかかるひと続きだけを、番号の順のまま描く（描く順番・シェーダは今と同じなので、画素は今と同じになる作り）。
// - 次の線分を足しても箱の大きい辺が L 以下なら同じひと続き、超えたら新しいひと続き。多すぎれば（持つ量が maxBytes 超）L を 2 倍にして作り直す
// - 64 個ごとの大きな箱で、画面にかからない所はまとめて飛ばす
// - 選んだ量が全体の share 以上なら null（選ばずに全部を描く＝今と同じ描き方）
import type { Scene } from '../render/builder.ts';

export class RunCull {
  readonly n: number;
  /** ひと続きの平均の本数 */
  readonly avg: number;
  /** ひと続きの数 */
  readonly runs: number;
  /** 作り直した回数を含む、作った回数 */
  readonly passes: number;
  readonly buildMs: number;
  private readonly starts: Uint32Array;
  private readonly box: Float32Array;
  private readonly sbox: Float32Array;

  constructor(scene: Pick<Scene, 'linePos' | 'bounds'>, maxBytes = 2 << 20) {
    const t0 = performance.now();
    const lp = scene.linePos;
    const n = Math.floor(lp.length / 4);
    this.n = n;
    const b = scene.bounds;
    const span = Math.max(b.maxX - b.minX, b.maxY - b.minY, 1e-6);
    const maxRuns = Math.max(64, Math.floor(maxBytes / (20 * (1 + 1 / 64))));
    let L = span / 64;
    let passes = 0;
    let starts: number[] = [], box: number[] = [];
    for (;;) {
      passes++;
      starts = []; box = [];
      let a = Infinity, c = Infinity, d = -Infinity, e = -Infinity, open = false, over = false;
      for (let i = 0; i < n && !over; i++) {
        const ax = lp[i * 4], ay = lp[i * 4 + 1], bx = lp[i * 4 + 2], by = lp[i * 4 + 3];
        const x0 = ax < bx ? ax : bx, y0 = ay < by ? ay : by, x1 = ax < bx ? bx : ax, y1 = ay < by ? by : ay;
        if (open) {
          const na = x0 < a ? x0 : a, nc = y0 < c ? y0 : c, nd = x1 > d ? x1 : d, ne = y1 > e ? y1 : e;
          if (nd - na <= L && ne - nc <= L) { a = na; c = nc; d = nd; e = ne; continue; }
          box.push(a, c, d, e);
        }
        starts.push(i); a = x0; c = y0; d = x1; e = y1; open = true;
        if (starts.length > maxRuns) over = true;
      }
      if (!over) { if (open) box.push(a, c, d, e); break; }
      L *= 2;
    }
    const nr = starts.length;
    this.runs = nr;
    this.passes = passes;
    this.avg = nr ? n / nr : 0;
    this.starts = Uint32Array.from(starts);
    // 単精度に丸めて内側に縮まないよう 1 刻み外へ（原点から遠い図面で、見えている線を落とさないため）
    const lo = (v: number): number => (Number.isFinite(v) ? v - Math.abs(v) * 2 ** -23 - 1e-30 : v);
    const hi = (v: number): number => (Number.isFinite(v) ? v + Math.abs(v) * 2 ** -23 + 1e-30 : v);
    const bx = new Float32Array(nr * 4);
    for (let k = 0; k < nr * 4; k += 4) {
      bx[k] = lo(box[k]); bx[k + 1] = lo(box[k + 1]); bx[k + 2] = hi(box[k + 2]); bx[k + 3] = hi(box[k + 3]);
    }
    this.box = bx;
    const ns = Math.ceil(nr / 64);
    const sb = new Float32Array(ns * 4);
    for (let q = 0; q < ns; q++) {
      let a = Infinity, c = Infinity, d = -Infinity, e = -Infinity;
      for (let k = q * 64; k < Math.min(nr, q * 64 + 64); k++) {
        a = Math.min(a, bx[k * 4]); c = Math.min(c, bx[k * 4 + 1]); d = Math.max(d, bx[k * 4 + 2]); e = Math.max(e, bx[k * 4 + 3]);
      }
      sb[q * 4] = a; sb[q * 4 + 1] = c; sb[q * 4 + 2] = d; sb[q * 4 + 3] = e;
    }
    this.sbox = sb;
    this.buildMs = performance.now() - t0;
  }

  /** 持っている量（バイト） */
  get bytes(): number {
    return this.starts.byteLength + this.box.byteLength + this.sbox.byteLength;
  }

  /** 範囲にかかる線分を [始まり, 本数, ...] で返す。gap 本以下のすき間はまたいでまとめる。share 以上なら null（全部を描く） */
  query(x0: number, y0: number, x1: number, y1: number, gap = 256, share = 0.7): Uint32Array | null {
    const { box, sbox, starts, n, runs: nr } = this;
    const hit = (a: Float32Array, o: number): boolean => !(a[o + 2] < x0 || a[o] > x1 || a[o + 3] < y0 || a[o + 1] > y1);
    const out: number[] = [];
    let start = -1, end = -1, drawn = 0;
    for (let q = 0; q < sbox.length / 4; q++) {
      if (!hit(sbox, q * 4)) continue;
      for (let k = q * 64; k < Math.min(nr, q * 64 + 64); k++) {
        if (!hit(box, k * 4)) continue;
        const s0 = starts[k], s1 = k + 1 < nr ? starts[k + 1] : n;
        drawn += s1 - s0;
        if (start >= 0 && s0 - end <= gap) end = s1;
        else { if (start >= 0) out.push(start, end - start); start = s0; end = s1; }
      }
      if (drawn >= share * n) return null;
    }
    if (start >= 0) out.push(start, end - start);
    let tot = 0;
    for (let i = 1; i < out.length; i += 2) tot += out[i];
    if (tot >= share * n) return null;
    return Uint32Array.from(out);
  }
}

/** 線の太さ・点の大きさ・なめらかにする縁の分だけ、図面座標で広げる量（画面の外の線が太さでかかる分を落とさないため） */
export function strokeMargin(zoom: number, dpr: number, widthScale = 1): number {
  return ((0.8 * widthScale * dpr) / 2 + 1.25 * dpr * widthScale + 1.1 * dpr * widthScale + 2) / zoom;
}
