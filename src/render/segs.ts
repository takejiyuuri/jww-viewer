import type { Scene } from './builder.ts';

/**
 * 描画用の線分（Scene の線分）を、本体側（CPU）で読むための窓口。
 *
 * 大きい図面 段階5-6（本体側で円・円弧の線分を持たない）の第1段階：
 * 吸着・図形の選択・強調表示・全体の範囲・累進・縮尺の既定などが線分を読む所を、ここに集める。
 * 第1段階では持ち方を変えず、Scene の配列をそのまま読む（値・順番・番号は今と同じ）。
 * 第2段階で円・円弧の線分を持たない形にしても、呼び出し側はこの窓口だけを使えばよいようにする。
 *
 * 決まり：
 * - 線分の番号 i（0 から count - 1）は、今の線分の番号と同じ。描く順番・図形の番号もそのまま
 * - posRange・copyPos で受け取った配列は、次に窓口を呼ぶまでのあいだだけ使う（取っておかない）。
 *   取っておくときは slicePos で写しを作る（第2段階では、円の線分はその場で作った一時の置き場になるため）
 * - GPU へ送る所（render/renderer.ts）と作る所（render/builder.ts）、画面との受け渡し（jww/worker.ts）は、ここを通さない
 */
export class SegReader {
  /** 線分の本数 */
  readonly count: number;
  private readonly pos: Float32Array;
  private readonly col: Uint16Array;
  private readonly lay: Uint8Array;
  private readonly snp: Uint8Array;
  private readonly ent: Uint32Array;

  constructor(scene: Pick<Scene, 'linePos' | 'lineColor' | 'lineLayer' | 'lineSnap' | 'lineEntity'>) {
    this.pos = scene.linePos;
    this.col = scene.lineColor;
    this.lay = scene.lineLayer;
    this.snp = scene.lineSnap;
    this.ent = scene.lineEntity;
    this.count = scene.linePos.length >> 2;
  }

  /** 始点の x */
  x1(i: number): number { return this.pos[i * 4]; }
  /** 始点の y */
  y1(i: number): number { return this.pos[i * 4 + 1]; }
  /** 終点の x */
  x2(i: number): number { return this.pos[i * 4 + 2]; }
  /** 終点の y */
  y2(i: number): number { return this.pos[i * 4 + 3]; }
  /** 色番号 */
  color(i: number): number { return this.col[i]; }
  /** レイヤ（0〜255） */
  layer(i: number): number { return this.lay[i]; }
  /** 吸着の印（SNAP_FLAG のビット） */
  snap(i: number): number { return this.snp[i]; }
  /** 元になった図形の番号 */
  entity(i: number): number { return this.ent[i]; }

  /** 線分 i と点 (x, y) の距離の 2 乗（吸着で使っていた式と同じ。長さのほとんどない線分は始点との距離） */
  dist2(i: number, x: number, y: number): number {
    const pos = this.pos;
    const ax = pos[i * 4], ay = pos[i * 4 + 1];
    const bx = pos[i * 4 + 2], by = pos[i * 4 + 3];
    const dx = bx - ax, dy = by - ay;
    const len2 = dx * dx + dy * dy;
    let t = len2 > 1e-12 ? ((x - ax) * dx + (y - ay) * dy) / len2 : 0;
    t = t < 0 ? 0 : t > 1 ? 1 : t;
    const px = ax + dx * t - x;
    const py = ay + dy * t - y;
    return px * px + py * py;
  }

  /**
   * 線分 [from, from + n) の位置（x1, y1, x2, y2 の並び）を読むための窓。読むだけ・取っておかない。
   * 第1段階では Scene の配列の一部をそのまま見せる
   */
  posRange(from: number, n: number): Float32Array {
    return this.pos.subarray(from * 4, (from + n) * 4);
  }

  /** 線分 [from, from + n) の位置の写し（取っておいてよい） */
  slicePos(from: number, n: number): Float32Array {
    return this.pos.slice(from * 4, (from + n) * 4);
  }

  /**
   * 図形の番号が e 以上になる最初の線分（線分は図形の順に並ぶ）。[lo, hi) の中を二分探索する。
   * 図形の線分の範囲を求めるのに使う
   */
  firstOfEntity(e: number, lo = 0, hi = this.count): number {
    const a = this.ent;
    while (lo < hi) {
      const m = (lo + hi) >>> 1;
      if (a[m] < e) lo = m + 1;
      else hi = m;
    }
    return lo;
  }

  /** firstOfEntity と同じ答えを、from から先を倍々に飛ばして探す（図形の順にたどるとき速い） */
  seekEntity(e: number, from: number): number {
    const a = this.ent, n = this.count;
    if (from >= n || a[from] >= e) return from;
    let step = 1;
    let lo = from;
    while (lo + step < n && a[lo + step] < e) {
      lo += step;
      step *= 2;
    }
    return this.firstOfEntity(e, lo + 1, Math.min(n, lo + step + 1));
  }
}

/** Scene の線分を読む窓口を作る（軽い。持ち方を変えるときも、ここで切り替える） */
export function segsOf(scene: Pick<Scene, 'linePos' | 'lineColor' | 'lineLayer' | 'lineSnap' | 'lineEntity'>): SegReader {
  return new SegReader(scene);
}
