// 作業4（試作）：「読めた所だけ見る」で開いた図面の中で、縮尺と座標を確かめられる図形と、確かめられない図形を分ける（D-218）。
// 確かめられない図形は、画面には出すが吸着させない（計測・累進に使わない）。
//
// 見分け方（どれも「疑わしければ外す」側に倒す）
//   座標：こわれた所（読めなくなった位置・空の図形・あり得ない値の図形）の前後 DOUBT_BYTES の中にある図形は外す。
//         こわれるときは、ファイルの続いた範囲がまとめてこわれることが多いため
//   縮尺：ファイルに書いてあるグループの設定が正しい範囲にあり、寸法の数字と線の長さ × 縮尺が食い違っていないグループだけ
// 限界：周りに何の跡も残さず、もっともらしい別の値に化けた図形は、この方法では見つけられない（だから警告は消さない）
import type { JwwArc, JwwBlockDef, JwwCommon, JwwDim, JwwEntitySource, JwwHeader, JwwLine, JwwPoint, JwwSolid, JwwText, JwwTrust } from './types.ts';
import type { EntityList } from './types.ts';
import { parseDimValue } from '../ruishin/ordinate.ts';
import { plainText } from '../render/textlayer.ts';

/** こわれた所の前後、この長さ（バイト）の中の図形は確かめられないものとする（端末やディスクが読み書きする 1 まとまりの大きさ） */
export const DOUBT_BYTES = 4096;
/** 座標としてあり得る大きさ（用紙上の mm。builder.ts の MAX_COORD と同じ） */
const MAX_COORD = 1e9;
/** 0 ではないのに、作図の計算の誤差でも出てこないほど小さい数は、こわれた数とみなす */
const TINY = 1e-100;
/** 図形の大半がある範囲から、その幅の何倍離れたら、こわれた座標とみなすか */
const FAR_TIMES = 50;
/** 離れているかを見る図形の数の下限と、範囲を出すのに見る図形の数 */
const FAR_MIN = 20;
const FAR_SAMPLE = 20_000;

const num = (v: number, max = MAX_COORD): boolean => v === 0 || (Math.abs(v) <= max && Math.abs(v) >= TINY);
const nums = (...v: number[]): boolean => v.every((n) => num(n));
/** 図形の共通の欄（レイヤ・グループ・線色）があり得る番号か */
const commonOk = (c: JwwCommon): boolean => c.layer <= 15 && c.glayer <= 15 && c.penColor <= 400;
const lineOk = (l: JwwLine): boolean => commonOk(l) && nums(l.x1, l.y1, l.x2, l.y2);
const textOk = (t: JwwText): boolean => commonOk(t) && nums(t.x1, t.y1, t.x2, t.y2, t.sizeX, t.sizeY, t.spacing, t.angle);
const arcOk = (a: JwwArc): boolean => commonOk(a) && a.radius >= 0 && nums(a.cx, a.cy, a.radius, a.startAngle, a.arcAngle, a.tilt, a.flatness)
  // 角度はラジアン。何周もした値にはならない
  && Math.abs(a.startAngle) <= 100 && Math.abs(a.arcAngle) <= 100 && Math.abs(a.tilt) <= 100;
const pointOk = (p: JwwPoint): boolean => commonOk(p) && nums(p.x, p.y);
const solidOk = (s: JwwSolid): boolean => commonOk(s) && nums(s.x1, s.y1, s.x2, s.y2, s.x3, s.y3, s.x4, s.y4);
// 寸法に付いている端の印（arrow1 など）は、使っていない欄に意味のない値が入っていることがあるので見ない
const dimOk = (d: JwwDim): boolean => commonOk(d) && lineOk(d.line) && textOk(d.text)
  && (!d.extras || (lineOk(d.extras.aux1) && lineOk(d.extras.aux2)));

/** いちばん外側の図形の並びと、1 つずつのファイルの中の位置 */
export interface Located<T> extends EntityList<T> {
  /** i 番の図形の本体の始まり（バイト） */
  start(i: number): number;
  /** i 番の図形を確かめられないか（markDoubt が入れる） */
  doubtful?: (i: number) => boolean;
}
type LocatedSource = { [K in keyof JwwEntitySource]: JwwEntitySource[K] extends EntityList<infer T> ? Located<T> : never };

/** 図形の点（離れすぎていないかを見る所） */
function spots(kind: keyof JwwEntitySource, x: unknown): number[] {
  switch (kind) {
    case 'lines': { const l = x as JwwLine; return [l.x1, l.y1, l.x2, l.y2]; }
    case 'dims': { const l = (x as JwwDim).line; return [l.x1, l.y1, l.x2, l.y2]; }
    case 'texts': { const t = x as JwwText; return [t.x1, t.y1, t.x2, t.y2]; }
    case 'arcs': { const a = x as JwwArc; return [a.cx, a.cy, a.cx + a.radius, a.cy + a.radius]; }
    // 円の塗りは角ではなく中心と半径などを持つので、最初の点（四角なら角、円なら中心）だけを見る
    case 'solids': { const s = x as JwwSolid; return [s.x1, s.y1]; }
    default: { const p = x as { x: number; y: number }; return [p.x, p.y]; }
  }
}

const CHECKS: { [K in keyof JwwEntitySource]: (x: never) => boolean } = {
  lines: lineOk, arcs: arcOk, points: pointOk, texts: textOk, solids: solidOk, dims: dimOk,
  blocks: (b: JwwCommon & { x: number; y: number; scaleX: number; scaleY: number; angle: number }) => commonOk(b)
    && nums(b.x, b.y, b.scaleX, b.scaleY, b.angle) && b.scaleX !== 0 && b.scaleY !== 0 && Math.abs(b.angle) <= 100,
};
const KINDS = Object.keys(CHECKS) as (keyof JwwEntitySource)[];
const check = (k: keyof JwwEntitySource, x: unknown): boolean => (CHECKS[k] as (x: unknown) => boolean)(x);

/** 図形の大半がある範囲（少なすぎて決められなければ null） */
function mainRange(e: LocatedSource): { lo: [number, number]; hi: [number, number]; reach: number } | null {
  const total = KINDS.reduce((n, k) => n + e[k].length, 0);
  if (total < FAR_MIN) return null;
  const xs: number[] = [], ys: number[] = [];
  const step = Math.max(1, Math.floor(total / FAR_SAMPLE));
  for (const k of KINDS) {
    for (let i = 0; i < e[k].length; i += step) {
      const p = spots(k, e[k].at(i));
      if (p.every((v) => num(v))) { xs.push(p[0]); ys.push(p[1]); }
    }
  }
  if (xs.length < FAR_MIN) return null;
  const range = (v: number[]): [number, number] => {
    v.sort((a, b) => a - b);
    return [v[Math.floor(v.length * 0.01)], v[Math.ceil(v.length * 0.99) - 1]];
  };
  const [x0, x1] = range(xs), [y0, y1] = range(ys);
  const reach = Math.max(x1 - x0, y1 - y0) * FAR_TIMES;
  return reach > 0 ? { lo: [x0, y0], hi: [x1, y1], reach } : null;
}

/** グループの設定（ファイルの初めのほうに書いてある）があり得る値か */
function groupOk(g: JwwHeader['groups'][number] | undefined): boolean {
  return !!g && g.scale >= 1e-4 && g.scale <= 1e6 && g.state <= 3 && g.writeLayer <= 15 && g.layers.every((l) => l.state <= 3);
}

/**
 * 確かめられない図形・部品・縮尺に印を付ける。marks は、読むときに見つけたこわれた所の位置（小さい順でなくてよい）。
 * defSpans は部品の定義 1 つずつの [番号, 始まり, 終わり]
 */
export function markDoubt(
  header: JwwHeader, e: LocatedSource, defs: Map<number, JwwBlockDef>, defSpans: readonly (readonly [number, number, number])[],
  marks: readonly number[],
): JwwTrust {
  // 1. あり得ない値の図形を探し、その位置もこわれた所とする
  const at = [...marks];
  const main = mainRange(e);
  const far = (p: number[]): boolean => {
    if (!main) return false;
    for (let i = 0; i < p.length; i++) {
      const a = i & 1;
      if (p[i] < main.lo[a] - main.reach || p[i] > main.hi[a] + main.reach) return true;
    }
    return false;
  };
  for (const k of KINDS) {
    const list = e[k];
    for (let i = 0; i < list.length; i++) {
      const x = list.at(i);
      if (!check(k, x) || far(spots(k, x))) at.push(list.start(i));
    }
  }
  // 同じ番号の定義が 2 つあれば、どちらかの番号がこわれている
  const seen = new Map<number, number>();
  for (const [no, start] of defSpans) {
    const def = defs.get(no);
    const twice = seen.get(no);
    if (twice !== undefined) at.push(twice, start);
    seen.set(no, start);
    if (def && KINDS.some((k) => (def.entities[k] as unknown[]).some((x) => !check(k, x)))) {
      def.doubtful = true;
      at.push(start);
    }
  }

  // 2. こわれた所の前後をつないで、確かめられない範囲にする
  at.sort((a, b) => a - b);
  const zones: number[] = [];
  for (const p of at) {
    if (zones.length && p - DOUBT_BYTES <= zones[zones.length - 1]) zones[zones.length - 1] = p + DOUBT_BYTES;
    else zones.push(p - DOUBT_BYTES, p + DOUBT_BYTES);
  }
  const inZone = (from: number, to: number): boolean => {
    let lo = 0, hi = zones.length >> 1;
    while (lo < hi) {
      const m = (lo + hi) >> 1;
      if (zones[m * 2 + 1] < from) lo = m + 1;
      else hi = m;
    }
    return lo < zones.length >> 1 && zones[lo * 2] <= to;
  };
  let doubtful = 0, total = 0;
  for (const k of KINDS) {
    const list = e[k];
    list.doubtful = (i) => inZone(list.start(i), list.start(i));
    total += list.length;
    for (let i = 0; i < list.length; i++) if (list.doubtful(i)) doubtful++;
  }
  for (const [no, start, end] of defSpans) {
    const def = defs.get(no);
    if (def && inZone(start, end)) def.doubtful = true;
  }

  // 3. 縮尺。寸法の数字と、線の長さ × 縮尺が食い違う寸法のほうが多いグループは外す
  const fit = new Int32Array(16);
  for (let i = 0; i < e.dims.length; i++) {
    if (e.dims.doubtful!(i)) continue;
    const d = e.dims.at(i)!;
    const g = d.glayer & 15;
    const v = parseDimValue(plainText(d.text.text));
    const real = Math.hypot(d.line.x2 - d.line.x1, d.line.y2 - d.line.y1) * (header.groups[g]?.scale ?? 0);
    if (!v || !(v.value > 0) || !(real > 0)) continue;
    // mm で書いた数字か m で書いた数字のどちらかと合えばよい（累進寸法で線と数字を組にするときと同じ許し方）
    const err = Math.min(Math.abs(v.value - real), Math.abs(v.value * 1000 - real));
    fit[g] += err <= Math.max(0.5, real * 0.002) ? 1 : -1;
  }
  const groups = Uint8Array.from({ length: 16 }, (_, g) => (groupOk(header.groups[g]) && fit[g] >= 0 ? 1 : 0));
  return { groups, doubtful, total };
}
