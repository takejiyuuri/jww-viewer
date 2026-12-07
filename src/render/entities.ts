/**
 * 図形ごとの属性の表（SceneEntities）の、図形 1 つ分の値を読む関数。
 *
 * 大きい図面の対策 段階 5 ウ：表を詰めて持つ形（ふだん）と、全部の欄を図形の数だけ持つ従来の形の、
 * どちらで作られた表でも同じ値を返す。表を読む所はこの関数を通す（直接に欄を読まない）。
 *
 * 詰めた形では
 * - 線分・塗りの範囲は持たず、線分・三角形ごとの「どの図形のものか」（lineEntity・triEntity。図形の順に並ぶ）から二分探索で求める
 * - 文字の番号・任意色・短い半径・円弧の長さは、既定と違う図形だけを「図形の番号の表＋値の表」に持つ
 * - 部品の名前は「ここからここまでは同じ部品」の区切りだけを持つ
 */
import { size2Default, type Scene, type SceneEntities } from './builder.ts';
import { segsOf, type SegReader } from './segs.ts';

export { size2Default };

/** 並んだ a（小さい順）の中で、v 以上が始まる位置 */
export function lowerBound(a: ArrayLike<number>, v: number, lo = 0, hi = a.length): number {
  while (lo < hi) {
    const m = (lo + hi) >>> 1;
    if (a[m] < v) lo = m + 1;
    else hi = m;
  }
  return lo;
}

/** まばらな表（keys は小さい順の図形の番号）から i の値。無ければ def */
function sparse<T extends number>(keys: Uint32Array | undefined, vals: ArrayLike<T> | undefined, i: number, def: number): number {
  if (!keys || !vals) return def;
  const k = lowerBound(keys, i);
  return k < keys.length && keys[k] === i ? vals[k] : def;
}

/** 対応する文字（texts の添字）。なければ -1 */
export function entText(e: SceneEntities, i: number): number {
  return e.text ? e.text[i] : sparse(e.textKey, e.textVal, i, -1);
}

/** 任意色の COLORREF。任意色でなければ -1 */
export function entRgb(e: SceneEntities, i: number): number {
  return e.rgb ? e.rgb[i] : sparse(e.rgbKey, e.rgbVal, i, -1);
}

/** 円・円弧の短いほうの半径（真円なら size と同じ）。ほかの図形では 0 */
export function entSize2(e: SceneEntities, i: number): number {
  if (e.size2) return e.size2[i];
  // 閉じられなかった図形の行（壊れた積み方のときだけ）は、従来の形と同じく値が無い
  if (i >= e.size.length) return NaN;
  return sparse(e.size2Key, e.size2Val, i, size2Default(e.kind[i], e.size[i]));
}

/** 円弧の長さ（図面座標） */
export function entLength(e: SceneEntities, i: number): number {
  if (e.length) return e.length[i];
  if (i >= e.size.length) return NaN;
  return sparse(e.lengthKey, e.lengthVal, i, 0);
}

/** 部品名（blockNames の添字）。部品の外なら -1 */
export function entBlock(e: SceneEntities, i: number): number {
  if (e.block) return e.block[i];
  const at = e.blockAt, val = e.blockVal;
  if (!at || !val || at.length === 0) return -1;
  // i を含む区切り：i 以下で最後に始まったもの
  const k = lowerBound(at, i + 1) - 1;
  return k >= 0 ? val[k] : -1;
}

/** 図形 i の線分の範囲 [最初の線分, 本数] */
export function entLines(scene: Scene, i: number): [number, number] {
  const e = scene.entities;
  if (e.lineStart && e.lineCount) return [e.lineStart[i], e.lineCount[i]];
  const g = segsOf(scene);
  const s = g.firstOfEntity(i);
  return [s, g.firstOfEntity(i + 1, s) - s];
}

/** 図形 i の塗りの範囲 [最初の三角形, 個数] */
export function entTris(scene: Scene, i: number): [number, number] {
  const e = scene.entities;
  if (e.triStart && e.triCount) return [e.triStart[i], e.triCount[i]];
  const s = lowerBound(scene.triEntity, i);
  return [s, lowerBound(scene.triEntity, i + 1, s) - s];
}

/** 図形 i の線分の本数 */
export function entLineCount(scene: Scene, i: number): number {
  return entLines(scene, i)[1];
}

/**
 * 図形を番号の小さい順にたどるときの、線分・塗りの範囲の読み手。
 * 二分探索をくり返さず、前の図形の終わりから続けて読む（番号が戻ったときだけ探し直す）。
 * at(i) のあと、start・count（線分）と triStart・triCount（塗り）に図形 i の範囲が入る
 */
export class RangeWalker {
  start = 0;
  count = 0;
  triStart = 0;
  triCount = 0;
  private last = -1;
  private lineEnd = 0;
  private triEnd = 0;
  private readonly segs: SegReader;
  private readonly triEntity: Uint32Array;
  private readonly lines: [Uint32Array, Uint32Array] | null;
  private readonly tris: [Uint32Array, Uint32Array] | null;

  constructor(scene: Scene) {
    const e = scene.entities;
    this.segs = segsOf(scene);
    this.triEntity = scene.triEntity;
    this.lines = e.lineStart && e.lineCount ? [e.lineStart, e.lineCount] : null;
    this.tris = e.triStart && e.triCount ? [e.triStart, e.triCount] : null;
  }

  at(i: number): this {
    const next = i > this.last;
    if (this.lines) {
      this.start = this.lines[0][i];
      this.count = this.lines[1][i];
    } else {
      const g = this.segs;
      const s = next ? g.seekEntity(i, this.lineEnd) : g.firstOfEntity(i);
      let end = s;
      while (end < g.count && g.entity(end) === i) end++;
      this.start = s;
      this.count = end - s;
      this.lineEnd = end;
    }
    if (this.tris) {
      this.triStart = this.tris[0][i];
      this.triCount = this.tris[1][i];
    } else {
      const te = this.triEntity;
      const s = next ? seek(te, i, this.triEnd) : lowerBound(te, i);
      let end = s;
      while (end < te.length && te[end] === i) end++;
      this.triStart = s;
      this.triCount = end - s;
      this.triEnd = end;
    }
    this.last = i;
    return this;
  }
}

/** 並んだ a の from 以降で、v 以上が始まる位置。近くにあることが多いので、間を倍々に広げてから二分探索する */
function seek(a: Uint32Array, v: number, from: number): number {
  const n = a.length;
  if (from >= n || a[from] >= v) return from;
  let step = 1;
  let lo = from;
  while (lo + step < n && a[lo + step] < v) {
    lo += step;
    step *= 2;
  }
  return lowerBound(a, v, lo + 1, Math.min(n, lo + step + 1));
}

/** 図形ごとの全部の欄を、従来の形（図形の数だけの配列）に広げたもの。確かめる道具と、詰めた形と従来の形の比べに使う */
export interface ExpandedEntities {
  count: number;
  kind: Uint8Array;
  layer: Uint8Array;
  group: Uint8Array;
  pen: Uint16Array;
  style: Uint16Array;
  color: Uint16Array;
  block: Int32Array;
  lineStart: Uint32Array;
  lineCount: Uint32Array;
  triStart: Uint32Array;
  triCount: Uint32Array;
  text: Int32Array;
  size: Float32Array;
  size2: Float32Array;
  length: Float32Array;
  rgb: Int32Array;
}

/** 表を従来の形に広げる（詰めた形でも従来の形でも同じ結果） */
export function expandEntities(scene: Scene): ExpandedEntities {
  const e = scene.entities;
  const n = e.count;
  const out: ExpandedEntities = {
    count: n, kind: e.kind, layer: e.layer, group: e.group, pen: e.pen, style: e.style, color: e.color, size: e.size,
    block: new Int32Array(n), lineStart: new Uint32Array(n), lineCount: new Uint32Array(n),
    triStart: new Uint32Array(n), triCount: new Uint32Array(n), text: new Int32Array(n),
    size2: new Float32Array(n), length: new Float32Array(n), rgb: new Int32Array(n),
  };
  const w = new RangeWalker(scene);
  for (let i = 0; i < n; i++) {
    w.at(i);
    out.lineStart[i] = w.start;
    out.lineCount[i] = w.count;
    out.triStart[i] = w.triStart;
    out.triCount[i] = w.triCount;
    out.block[i] = entBlock(e, i);
    out.text[i] = entText(e, i);
    out.size2[i] = entSize2(e, i);
    out.length[i] = entLength(e, i);
    out.rgb[i] = entRgb(e, i);
  }
  return out;
}

/** 表が使っているバイト数（測るための目安） */
export function entityTableBytes(e: SceneEntities): number {
  let n = 0;
  for (const v of Object.values(e)) if (ArrayBuffer.isView(v)) n += v.byteLength;
  return n;
}
