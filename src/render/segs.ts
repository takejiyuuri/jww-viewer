import { CURVE_STRIDE, type Scene } from './builder.ts';

/** 点を取っておく円の数（1 件あたり点の数 × 16 バイト。ふつうの円は数百点まで） */
const CACHE_SLOTS = 16;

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
 * - 全部の線分を一度に作ることはしない。最近読んだ円（16 件）の点は取っておき、同じ円を読み直すときは作り直さない。
 *   たくさん続けて読むときは posRange・fill で小分けに読むと速い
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
  /** posRange の一時の置き場（持たない形だけ。使い回す） */
  private scratch: Float32Array | null = null;
  /**
   * 最近読んだ円の点の置き場（持たない形だけ）。CACHE_SLOTS 件の円について、作った点（倍精度）を取っておく。
   * 吸着で同じ所を何度も調べるとき（指を動かしている間など）、同じ円の点を作り直さないため。
   * 点は必要な番号だけ作る（have で作ったかどうかを持つ）ので、円の一部しか読まないときも損をしない
   */
  private readonly slotKey = new Int32Array(CACHE_SLOTS).fill(-1);
  private readonly slotPts: Float64Array[] = [];
  private readonly slotHave: Uint8Array[] = [];
  private slotNext = 0;
  private slotLast = -1;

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
      const k = code >>> 1, s = i - this.rLo;
      const slot = this.slotOf(k);
      const pts = this.slotPts[slot], have = this.slotHave[slot];
      if (!have[s]) this.makePoint(k, s, pts, have);
      if (!have[s + 1]) this.makePoint(k, s + 1, pts, have);
      this.fx1 = Math.fround(pts[s * 2]);
      this.fy1 = Math.fround(pts[s * 2 + 1]);
      this.fx2 = Math.fround(pts[s * 2 + 2]);
      this.fy2 = Math.fround(pts[s * 2 + 3]);
    }
    this.ci = i;
  }

  /** 円 k の点の置き場の番号（無ければ古い置き場を空けて使う） */
  private slotOf(k: number): number {
    const last = this.slotLast;
    if (last >= 0 && this.slotKey[last] === k) return last;
    const keys = this.slotKey;
    for (let q = 0; q < CACHE_SLOTS; q++) {
      if (keys[q] === k) return (this.slotLast = q);
    }
    const q = this.slotNext;
    this.slotNext = (q + 1) % CACHE_SLOTS;
    const need = this.cl[k * 2 + 1] + 1;
    if (!this.slotPts[q] || this.slotHave[q].length < need) {
      this.slotPts[q] = new Float64Array(Math.max(need, 64) * 2);
      this.slotHave[q] = new Uint8Array(Math.max(need, 64));
    } else {
      this.slotHave[q].fill(0, 0, need);
    }
    keys[q] = k;
    return (this.slotLast = q);
  }

  /** 円 k の s 番目の点（読み込みで確かめたのと同じ式・同じ θ）を作って置き場に入れる */
  private makePoint(k: number, s: number, pts: Float64Array, have: Uint8Array): void {
    const o = k * CURVE_STRIDE, cv = this.cv, n = this.cl[k * 2 + 1];
    const t = cv[o + 7] + (cv[o + 8] * s) / n;
    const c = Math.cos(t), sn = Math.sin(t);
    pts[s * 2] = cv[o + 1] + cv[o + 3] * c + cv[o + 5] * sn;
    pts[s * 2 + 1] = cv[o + 2] + cv[o + 4] * c + cv[o + 6] * sn;
    have[s] = 1;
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
  /**
   * 仮の番号 p から先へ、図形の番号が e より小さい（less が true）／e と同じ（less が false）線分を読み飛ばし、
   * そうでない最初の番号（無ければ count）を返す。entity を 1 本ずつ呼ぶのと同じ結果。
   * 持たない円の区切りは中の線分がみな同じ図形なので、区切りごとまとめて飛ばす（全体の範囲を求めるときに使う）
   */
  skipEntity(p: number, e: number, less: boolean): number {
    const n = this.count;
    if (!this.lazy) {
      const ent = this.ent;
      if (less) while (p < n && ent[p] < e) p++;
      else while (p < n && ent[p] === e) p++;
      return p;
    }
    while (p < n) {
      this.seek(p);
      const c = this.rCode, hi = this.rHi;
      if (c & 1) {
        const ce = this.cv[(c >>> 1) * CURVE_STRIDE];
        if (less ? ce < e : ce === e) { p = hi; continue; }
        return p;
      }
      const ent = this.ent, base = (c >>> 1) - this.rLo;
      if (less) while (p < hi && ent[base + p] < e) p++;
      else while (p < hi && ent[base + p] === e) p++;
      if (p < hi) return p;
    }
    return n;
  }
  /**
   * 線分 i の始点（end が true なら終点）の座標を xy[0], xy[1] に入れる。x1・y1（x2・y2）と同じ値。
   * 持たない円でも円の点の置き場を使わずにその 1 点だけ作る（全体の範囲を求めるときのように、円ごとに数点だけ読む所用）
   */
  pointOf(i: number, end: boolean, xy: Float64Array): void {
    const e = end ? 2 : 0;
    if (!this.lazy) {
      xy[0] = this.pos[i * 4 + e];
      xy[1] = this.pos[i * 4 + e + 1];
      return;
    }
    this.seek(i);
    const code = this.rCode;
    if ((code & 1) === 0) {
      const p = (code >>> 1) + (i - this.rLo);
      xy[0] = this.pos[p * 4 + e];
      xy[1] = this.pos[p * 4 + e + 1];
      return;
    }
    // makePoint と同じ式・同じ θ（s 番目の点）。x1 などと同じく単精度に丸める
    const k = code >>> 1, s = i - this.rLo + (end ? 1 : 0);
    const o = k * CURVE_STRIDE, cv = this.cv, n = this.cl[k * 2 + 1];
    const t = cv[o + 7] + (cv[o + 8] * s) / n;
    const c = Math.cos(t), sn = Math.sin(t);
    xy[0] = Math.fround(cv[o + 1] + cv[o + 3] * c + cv[o + 5] * sn);
    xy[1] = Math.fround(cv[o + 2] + cv[o + 4] * c + cv[o + 6] * sn);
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

  /**
   * 線分 i が線分の配列にそのまま入っているとき、その配列の中の番号（linePos では 4 倍した所から）。
   * 持たない円の線分なら -1。同じひと続きの区切りの中では番号も続いているので、eachRun の k が -1 の範囲 [lo, hi) は
   * physIndex(lo) から hi - lo 本続けて読める（D-138：まとめて読むのに部分配列を作らないため。値は x1 などと同じ）
   */
  physIndex(i: number): number {
    if (!this.lazy) return i;
    this.seek(i);
    const code = this.rCode;
    return code & 1 ? -1 : (code >>> 1) + (i - this.rLo);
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
