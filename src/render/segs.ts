import { CURVE_STRIDE, type Scene } from './builder.ts';

/** 窓口が読む Scene の欄 */
export type SegScene = Pick<Scene, 'linePos' | 'lineColor' | 'lineLayer' | 'lineSnap' | 'lineEntity'>
  & Partial<Pick<Scene, 'lineStyle' | 'lineDist' | 'curves' | 'curveLines' | 'segRuns' | 'segIndex' | 'segCount'
    | 'curveColor' | 'curveLayer' | 'curveStyle' | 'curveSnap' | 'curveDist'>>;

/** fill で書き出す先（どれも省ける） */
export interface SegFillOut {
  pos?: Float32Array;
  color?: Uint16Array;
  layer?: Uint8Array;
  style?: Uint8Array;
  dist?: Float32Array;
}

/**
 * 描画用の線分（Scene の線分）を、本体側（CPU）で読むための窓口。
 *
 * 大きい図面 段階5-6：
 * - 第1段階で、吸着・図形の選択・強調表示・全体の範囲・累進・縮尺の既定などが線分を読む所を、ここに集めた
 * - 第2段階で、円・円弧の線分を持たない形（Scene.segRuns がある）も読めるようにした。
 *   持たない円の線分は、読むときに元の式（Scene.curves）から作る。読み込みで 1 本ずつ作り直して
 *   1 ビットも違わないことを確かめた円だけを持たない形にしているので、返す値は今の形と同じ
 *
 * 決まり：
 * - 線分の番号 i（0 から count - 1）は、今の線分の番号と同じ（仮の番号）。描く順番・図形の番号もそのまま
 * - posRange で受け取った配列は、次に窓口を呼ぶまでのあいだだけ使う（取っておかない）。
 *   持たない形では、窓口の中の一時の置き場（使い回す）に作って返すため。取っておくときは slicePos で写しを作る
 * - 全部の線分を一度に作ることはしない。続けて読むときは番号の順に読むと速い（前の線分の終点を使い回す）
 * - 作る所（render/builder.ts）は、ここを通さない
 */
export class SegReader {
  /** 線分の本数（仮の番号の数） */
  readonly count: number;
  /** 円・円弧の線分を持たない形か */
  readonly lazy: boolean;
  private readonly pos: Float32Array;
  private readonly col: Uint16Array;
  private readonly lay: Uint8Array;
  private readonly snp: Uint8Array;
  private readonly ent: Uint32Array;
  private readonly sty: Uint8Array | null;
  private readonly dst: Float32Array | null;
  // 持たない形の表
  private readonly runs: Uint32Array;
  private readonly idx: Uint32Array;
  private readonly nRuns: number;
  private readonly cv: Float64Array;
  private readonly cl: Uint32Array;
  private readonly cCol: Uint16Array;
  private readonly cLay: Uint8Array;
  private readonly cSty: Uint8Array;
  private readonly cSnp: Uint8Array;
  private readonly cDst: Float64Array;
  // いま見ている区切り [rLo, rHi) とその中身
  private rLo = 0;
  private rHi = 0;
  private rCode = 0;
  // いま作った線分（ci 番）の値
  private ci = -1;
  private fx1 = 0;
  private fy1 = 0;
  private fx2 = 0;
  private fy2 = 0;
  /** 作った線分の終点（倍精度。次の線分の始点に使い回す） */
  private ex = 0;
  private ey = 0;
  /** posRange の一時の置き場（持たない形だけ。使い回す） */
  private scratch: Float32Array | null = null;

  constructor(scene: SegScene) {
    this.pos = scene.linePos;
    this.col = scene.lineColor;
    this.lay = scene.lineLayer;
    this.snp = scene.lineSnap;
    this.ent = scene.lineEntity;
    this.sty = scene.lineStyle ?? null;
    this.dst = scene.lineDist ?? null;
    const runs = scene.segRuns;
    this.lazy = !!runs && scene.segCount !== undefined;
    const e64 = new Float64Array(0), e32 = new Uint32Array(0), e16 = new Uint16Array(0), e8 = new Uint8Array(0);
    if (this.lazy) {
      this.runs = runs!;
      this.idx = scene.segIndex ?? e32;
      this.nRuns = runs!.length >> 1;
      this.cv = scene.curves ?? e64;
      this.cl = scene.curveLines ?? e32;
      this.cCol = scene.curveColor ?? e16;
      this.cLay = scene.curveLayer ?? e8;
      this.cSty = scene.curveStyle ?? e8;
      this.cSnp = scene.curveSnap ?? e8;
      this.cDst = scene.curveDist ?? e64;
      this.count = scene.segCount!;
    } else {
      this.runs = this.idx = this.cl = e32;
      this.nRuns = 0;
      this.cv = this.cDst = e64;
      this.cCol = e16;
      this.cLay = this.cSty = this.cSnp = e8;
      this.count = scene.linePos.length >> 2;
    }
  }

  // ---- 区切りを探す・線分を作る（持たない形だけ） ----

  /** 仮の番号 i が入る区切りを、いま見ている区切りにする */
  private seek(i: number): void {
    if (i >= this.rLo && i < this.rHi) return;
    const runs = this.runs;
    // 64 本ごとの目次で区切りの範囲を絞ってから二分探索
    const j = i >>> 6;
    let lo = this.idx[j] ?? 0;
    let hi = j + 1 < this.idx.length ? this.idx[j + 1] : this.nRuns - 1;
    while (lo < hi) {
      const m = (lo + hi + 1) >>> 1;
      if (runs[m * 2] <= i) lo = m;
      else hi = m - 1;
    }
    this.rLo = runs[lo * 2];
    this.rHi = lo + 1 < this.nRuns ? runs[(lo + 1) * 2] : this.count;
    this.rCode = runs[lo * 2 + 1];
  }

  /** 仮の番号 i の線分の値を作る（ci に入れる） */
  private load(i: number): void {
    if (i === this.ci) return;
    this.seek(i);
    const code = this.rCode;
    if ((code & 1) === 0) {
      const p = (code >>> 1) + (i - this.rLo), pos = this.pos;
      this.fx1 = pos[p * 4];
      this.fy1 = pos[p * 4 + 1];
      this.fx2 = pos[p * 4 + 2];
      this.fy2 = pos[p * 4 + 3];
    } else {
      const k = code >>> 1, o = k * CURVE_STRIDE, cv = this.cv;
      const s = i - this.rLo, n = this.cl[k * 2 + 1];
      const cx = cv[o + 1], cy = cv[o + 2], ux = cv[o + 3], uy = cv[o + 4], vx = cv[o + 5], vy = cv[o + 6];
      const st = cv[o + 7], sw = cv[o + 8];
      let ax: number, ay: number;
      if (i === this.ci + 1 && s > 0) {
        // 前の線分の終点（同じ円の続き）をそのまま始点にする（同じ θ の同じ式なので値も同じ）
        ax = this.ex;
        ay = this.ey;
      } else {
        const t0 = st + (sw * s) / n;
        const c0 = Math.cos(t0), s0 = Math.sin(t0);
        ax = cx + ux * c0 + vx * s0;
        ay = cy + uy * c0 + vy * s0;
      }
      const t1 = st + (sw * (s + 1)) / n;
      const c1 = Math.cos(t1), s1 = Math.sin(t1);
      const bx = cx + ux * c1 + vx * s1;
      const by = cy + uy * c1 + vy * s1;
      this.fx1 = Math.fround(ax);
      this.fy1 = Math.fround(ay);
      this.fx2 = Math.fround(bx);
      this.fy2 = Math.fround(by);
      this.ex = bx;
      this.ey = by;
    }
    this.ci = i;
  }

  // ---- 1 本ずつ読む ----

  /** 始点の x */
  x1(i: number): number {
    if (!this.lazy) return this.pos[i * 4];
    this.load(i);
    return this.fx1;
  }
  /** 始点の y */
  y1(i: number): number {
    if (!this.lazy) return this.pos[i * 4 + 1];
    this.load(i);
    return this.fy1;
  }
  /** 終点の x */
  x2(i: number): number {
    if (!this.lazy) return this.pos[i * 4 + 2];
    this.load(i);
    return this.fx2;
  }
  /** 終点の y */
  y2(i: number): number {
    if (!this.lazy) return this.pos[i * 4 + 3];
    this.load(i);
    return this.fy2;
  }
  /** 色番号 */
  color(i: number): number {
    if (!this.lazy) return this.col[i];
    this.seek(i);
    const c = this.rCode;
    return c & 1 ? this.cCol[c >>> 1] : this.col[(c >>> 1) + (i - this.rLo)];
  }
  /** レイヤ（0〜255） */
  layer(i: number): number {
    if (!this.lazy) return this.lay[i];
    this.seek(i);
    const c = this.rCode;
    return c & 1 ? this.cLay[c >>> 1] : this.lay[(c >>> 1) + (i - this.rLo)];
  }
  /** 吸着の印（SNAP_FLAG のビット） */
  snap(i: number): number {
    if (!this.lazy) return this.snp[i];
    this.seek(i);
    const c = this.rCode;
    if ((c & 1) === 0) return this.snp[(c >>> 1) + (i - this.rLo)];
    const k = c >>> 1, s = i - this.rLo, n = this.cl[k * 2 + 1];
    return this.cSnp[k * 3 + (s === 0 ? 0 : s === n - 1 ? 2 : 1)];
  }
  /** 元になった図形の番号 */
  entity(i: number): number {
    if (!this.lazy) return this.ent[i];
    this.seek(i);
    const c = this.rCode;
    return c & 1 ? this.cv[(c >>> 1) * CURVE_STRIDE] : this.ent[(c >>> 1) + (i - this.rLo)];
  }
  /** 線種番号（Scene に線種が無ければ 0） */
  style(i: number): number {
    if (!this.lazy) return this.sty ? this.sty[i] : 0;
    this.seek(i);
    const c = this.rCode;
    return c & 1 ? this.cSty[c >>> 1] : this.sty ? this.sty[(c >>> 1) + (i - this.rLo)] : 0;
  }
  /** 破線の位置（図形の始まりからその線分の始点までの長さ。Scene に無ければ 0）。持たない円では円の始めから足して作る */
  dist(i: number): number {
    if (!this.lazy) return this.dst ? this.dst[i] : 0;
    this.seek(i);
    const c = this.rCode;
    if ((c & 1) === 0) return this.dst ? this.dst[(c >>> 1) + (i - this.rLo)] : 0;
    const out = new Float32Array(1);
    this.fill(i, i + 1, { dist: out });
    return out[0];
  }

  /** 線分 i と点 (x, y) の距離の 2 乗（吸着で使っていた式と同じ。長さのほとんどない線分は始点との距離） */
  dist2(i: number, x: number, y: number): number {
    let ax: number, ay: number, bx: number, by: number;
    if (!this.lazy) {
      const pos = this.pos;
      ax = pos[i * 4]; ay = pos[i * 4 + 1];
      bx = pos[i * 4 + 2]; by = pos[i * 4 + 3];
    } else {
      this.load(i);
      ax = this.fx1; ay = this.fy1;
      bx = this.fx2; by = this.fy2;
    }
    const dx = bx - ax, dy = by - ay;
    const len2 = dx * dx + dy * dy;
    let t = len2 > 1e-12 ? ((x - ax) * dx + (y - ay) * dy) / len2 : 0;
    t = t < 0 ? 0 : t > 1 ? 1 : t;
    const px = ax + dx * t - x;
    const py = ay + dy * t - y;
    return px * px + py * py;
  }

  // ---- まとめて読む ----

  /**
   * 線分 [from, from + n) の位置（x1, y1, x2, y2 の並び）を読むための窓。読むだけ・取っておかない。
   * 今の形では Scene の配列の一部をそのまま見せる。持たない形では一時の置き場に作る（次に呼ぶと書き換わる）
   */
  posRange(from: number, n: number): Float32Array {
    if (!this.lazy) return this.pos.subarray(from * 4, (from + n) * 4);
    if (!this.scratch || this.scratch.length < n * 4) this.scratch = new Float32Array(Math.max(n * 4, 1024));
    const out = this.scratch.subarray(0, n * 4);
    this.fill(from, from + n, { pos: out });
    return out;
  }

  /** 線分 [from, from + n) の位置の写し（取っておいてよい） */
  slicePos(from: number, n: number): Float32Array {
    if (!this.lazy) return this.pos.slice(from * 4, (from + n) * 4);
    const out = new Float32Array(n * 4);
    this.fill(from, from + n, { pos: out });
    return out;
  }

  /**
   * 線分 [from, to) の値を、out の欄の先頭から書き出す（GPU へ小分けに送るとき・確かめ用）。
   * 書き出す値は 1 本ずつ読むのと同じ。破線の位置は、持たない円では円の始めから順に足して作る
   * （読み込みで線分を積んだときと同じ足し方）
   */
  fill(from: number, to: number, out: SegFillOut): void {
    const { pos, color, layer, style, dist } = out;
    if (!this.lazy) {
      const m = to - from;
      if (pos) pos.set(this.pos.subarray(from * 4, to * 4));
      if (color) color.set(this.col.subarray(from, to));
      if (layer) layer.set(this.lay.subarray(from, to));
      if (style) { if (this.sty) style.set(this.sty.subarray(from, to)); else style.fill(0, 0, m); }
      if (dist) { if (this.dst) dist.set(this.dst.subarray(from, to)); else dist.fill(0, 0, m); }
      return;
    }
    let i = from;
    while (i < to) {
      this.seek(i);
      const lo = this.rLo, end = Math.min(to, this.rHi), code = this.rCode, at = i - from, m = end - i;
      if ((code & 1) === 0) {
        const p = (code >>> 1) + (i - lo);
        if (pos) pos.set(this.pos.subarray(p * 4, (p + m) * 4), at * 4);
        if (color) color.set(this.col.subarray(p, p + m), at);
        if (layer) layer.set(this.lay.subarray(p, p + m), at);
        if (style) { if (this.sty) style.set(this.sty.subarray(p, p + m), at); else style.fill(0, at, at + m); }
        if (dist) { if (this.dst) dist.set(this.dst.subarray(p, p + m), at); else dist.fill(0, at, at + m); }
      } else {
        const k = code >>> 1;
        if (color) color.fill(this.cCol[k], at, at + m);
        if (layer) layer.fill(this.cLay[k], at, at + m);
        if (style) style.fill(this.cSty[k], at, at + m);
        if (pos || dist) this.fillCurve(k, i - lo, end - lo, pos, dist, at);
      }
      i = end;
    }
  }

  /** 円 k の s0〜s1-1 本目の位置・破線の位置を、out の at 番から書き出す */
  private fillCurve(
    k: number, s0: number, s1: number, pos: Float32Array | undefined, dist: Float32Array | undefined, at: number,
  ): void {
    const o = k * CURVE_STRIDE, cv = this.cv;
    const n = this.cl[k * 2 + 1];
    const cx = cv[o + 1], cy = cv[o + 2], ux = cv[o + 3], uy = cv[o + 4], vx = cv[o + 5], vy = cv[o + 6];
    const st = cv[o + 7], sw = cv[o + 8];
    // 破線の位置は円の始めから足すので、始めから作る（s0 より前は足すだけ）
    const first = dist ? 0 : s0;
    let d = this.cDst[k];
    let t = st + (sw * first) / n;
    let ax = cx + ux * Math.cos(t) + vx * Math.sin(t);
    let ay = cy + uy * Math.cos(t) + vy * Math.sin(t);
    for (let s = first; s < s1; s++) {
      t = st + (sw * (s + 1)) / n;
      const c1 = Math.cos(t), s1n = Math.sin(t);
      const bx = cx + ux * c1 + vx * s1n;
      const by = cy + uy * c1 + vy * s1n;
      if (s >= s0) {
        const w = at + (s - s0);
        if (pos) {
          pos[w * 4] = ax;
          pos[w * 4 + 1] = ay;
          pos[w * 4 + 2] = bx;
          pos[w * 4 + 3] = by;
        }
        if (dist) dist[w] = d;
      }
      if (dist) d += Math.hypot(bx - ax, by - ay);
      ax = bx;
      ay = by;
    }
  }

  // ---- 図形の線分の範囲 ----

  /**
   * 図形の番号が e 以上になる最初の線分（線分は図形の順に並ぶ）。[lo, hi) の中を二分探索する。
   * 図形の線分の範囲を求めるのに使う
   */
  firstOfEntity(e: number, lo = 0, hi = this.count): number {
    if (!this.lazy) {
      const a = this.ent;
      while (lo < hi) {
        const m = (lo + hi) >>> 1;
        if (a[m] < e) lo = m + 1;
        else hi = m;
      }
      return lo;
    }
    while (lo < hi) {
      const m = (lo + hi) >>> 1;
      if (this.entity(m) < e) lo = m + 1;
      else hi = m;
    }
    return lo;
  }

  /** firstOfEntity と同じ答えを、from から先を倍々に飛ばして探す（図形の順にたどるとき速い） */
  seekEntity(e: number, from: number): number {
    const n = this.count;
    if (from >= n || this.entity(from) >= e) return from;
    let step = 1;
    let lo = from;
    while (lo + step < n && this.entity(lo + step) < e) {
      lo += step;
      step *= 2;
    }
    return this.firstOfEntity(e, lo + 1, Math.min(n, lo + step + 1));
  }

  // ---- 区切りごとに読む（持たない円を 1 件ずつ扱う所のため） ----

  /**
   * 線分 [from, to) を区切りごとに渡す。曲線の区切りでは k に曲線の番号（curves の何件目か）、ほかは -1。
   * 全体の範囲などで、円をまるごと見てよいとき（範囲の箱だけで済むとき）に使う
   */
  eachRun(from: number, to: number, fn: (lo: number, hi: number, k: number) => void): void {
    if (!this.lazy) {
      if (to > from) fn(from, to, -1);
      return;
    }
    let i = from;
    while (i < to) {
      this.seek(i);
      const end = Math.min(to, this.rHi), code = this.rCode;
      fn(i, end, code & 1 ? code >>> 1 : -1);
      i = end;
    }
  }
}

/** Scene の線分を読む窓口を作る（軽い。持ち方を変えるときも、ここで切り替える） */
export function segsOf(scene: SegScene): SegReader {
  return new SegReader(scene);
}
