// 累進の起点の「覚え」と、列への当て方（I-123・I-121）。
//
// 起点を動かす・戻すたびに覚えを 1 つ作る。覚えには、そのときの列の寸法線（向き・位置・レイヤグループ）と、
// 列の寸法 1 本ずつの見分け（両端・レイヤ・線色・寸法値の文字）と、起点（最初の端に戻したときは null）を入れる。
// レイヤや色の表示を切り替えて列を作り直すときは、覚えを書き換えず、毎回同じ決まりで今の列に当て直す。
//   1. 覚えは、同じ寸法線の上で、同じ寸法を 1 本以上含む列にだけ当てる（寸法を共有しない列には当てない）
//   2. 候補が複数なら、起点がその列の範囲の中にある列 → 同じ寸法をより多く含む列 → 起点に近い列
//   3. それでも決まらなければ、どこにも当てない（覚えは消さずに取っておく）
//   4. 1 つの列に複数の覚えが当たるときは、最後に作った覚え
//   5. 覚えが当たらない列は、列の最初の端
// 画面にも Jw_cad にも依存しない計算だけを置く（寸法 1 本ずつの見分けの文字は呼ぶ側が作る）。

import { defaultOrigin, type Chain, type DimSpan, type Origin } from './ordinate.ts';

/** 同じ向きとみなす差（ordinate.ts の ANGLE_TOL と同じ） */
const ANGLE_TOL = 1e-4;
/** 同じ寸法線の上とみなす法線方向の隔たり（ordinate.ts の OFFSET_TOL と同じ） */
const OFFSET_TOL = 0.05;
/** 同じ端とみなす隔たり（ordinate.ts の JOIN_TOL と同じ） */
const JOIN_TOL = 0.05;

/** 寸法 1 本の見分け。両端（列の向きの座標）と、レイヤ・線色・寸法値などをまとめた文字 */
export interface SpanSig {
  a: number;
  b: number;
  tag: string;
}

/** 起点の覚え */
export interface OriginMemory {
  ux: number;
  uy: number;
  offset: number;
  group: number;
  spans: SpanSig[];
  /** 起点。null は「列の最初の端」（戻したとき） */
  origin: Origin | null;
  /** 作った順番（大きいほど新しい） */
  seq: number;
}

/** 寸法 1 本の見分けの文字を作る関数（レイヤ・線色・寸法値の文字など） */
export type SpanTag = (span: DimSpan) => string;

/** 列の寸法 1 本ずつの見分け */
export function chainSigs(c: Chain, tagOf: SpanTag): SpanSig[] {
  return c.spans.map((s) => ({ a: s.a, b: s.b, tag: tagOf(s) }));
}

/** 列の覚えを作る */
export function memoryOf(c: Chain, sigs: SpanSig[], origin: Origin | null, seq: number): OriginMemory {
  return { ux: c.ux, uy: c.uy, offset: c.offset, group: c.group, spans: sigs.map((s) => ({ ...s })), origin: origin ? { x: origin.x, y: origin.y } : null, seq };
}

function sameLine(m: OriginMemory, c: Chain): boolean {
  return m.group === c.group
    && Math.abs(m.ux - c.ux) <= ANGLE_TOL && Math.abs(m.uy - c.uy) <= ANGLE_TOL
    && Math.abs(m.offset - c.offset) <= OFFSET_TOL;
}

/** 覚えの寸法のうち、列にも同じものがある数 */
function shared(m: OriginMemory, sigs: SpanSig[]): number {
  let n = 0;
  for (const s of m.spans) {
    if (sigs.some((t) => t.tag === s.tag && Math.abs(t.a - s.a) <= JOIN_TOL && Math.abs(t.b - s.b) <= JOIN_TOL)) n++;
  }
  return n;
}

/** 起点（列の向きの座標）から列の範囲までの隔たり。範囲の中なら 0 */
function distance(c: Chain, t: number): number {
  return Math.max(0, c.stops[0] - t, t - c.stops[c.stops.length - 1]);
}

/**
 * 覚えを当てる列。当てる列が無い・決まらないときは null（無理に当てない）。
 * sigsOf は列の寸法 1 本ずつの見分け
 */
export function bestChain(m: OriginMemory, chains: Chain[], sigsOf: (c: Chain) => SpanSig[]): Chain | null {
  const cand: Array<{ c: Chain; n: number; d: number }> = [];
  const t = m.origin ? m.origin.x * m.ux + m.origin.y * m.uy : null;
  for (const c of chains) {
    if (c.stops.length === 0 || !sameLine(m, c)) continue;
    const n = shared(m, sigsOf(c));
    if (n > 0) cand.push({ c, n, d: t === null ? 0 : distance(c, t) });
  }
  if (cand.length === 0) return null;
  if (cand.length === 1) return cand[0].c;
  if (t !== null) {
    const inside = cand.filter((x) => x.d <= JOIN_TOL);
    if (inside.length === 1) return inside[0].c;
    // 同じ寸法線の列は重ならないので 2 つ以上の中に入ることはないが、入ったら決めない
    if (inside.length > 1) return null;
  }
  cand.sort((p, q) => q.n - p.n || p.d - q.d);
  const [p, q] = cand;
  if (p.n === q.n && Math.abs(p.d - q.d) <= JOIN_TOL) return null;
  return p.c;
}

/** 今の列ごとの起点。覚えが当たらない列は最初の端 */
export function resolveOrigins(chains: Chain[], mems: readonly OriginMemory[], sigsOf: (c: Chain) => SpanSig[]): Map<number, Origin> {
  const pick = new Map<number, OriginMemory>();
  for (const m of mems) {
    const c = bestChain(m, chains, sigsOf);
    if (!c) continue;
    const prev = pick.get(c.id);
    if (!prev || m.seq > prev.seq) pick.set(c.id, m);
  }
  return new Map(chains.map((c) => {
    const m = pick.get(c.id);
    return [c.id, m && m.origin ? { x: m.origin.x, y: m.origin.y } : defaultOrigin(c)];
  }));
}

/** 覚えを持っておく数の目安。これを超えたら、履歴から指されていない古いものから捨てる */
export const MEMORY_SOFT_LIMIT = 5000;

/**
 * 覚えが増え続けないよう、もう使わない覚えを捨てる。
 * 履歴（戻す・進む）から指されておらず、同じ寸法線・同じ寸法・同じ起点のもっと新しい覚え（これも履歴から指されていない
 * ＝もう外れることのない覚え）があるものを捨てる（当たる列が必ず同じで新しいほうが勝つので、捨てても結果は変わらない）。
 * それでも MEMORY_SOFT_LIMIT を超えたら、履歴から指されていない古いものから捨てる
 */
export function pruneMemories(mems: OriginMemory[], inHistory: ReadonlySet<OriginMemory>): OriginMemory[] {
  // 同じ寸法線・同じ寸法・同じ起点を 1 つの文字にまとめ、いちばん新しい覚えの順番を覚える
  const keyOf = (m: OriginMemory): string =>
    `${m.group}|${m.ux}|${m.uy}|${m.offset}|${m.origin ? `${m.origin.x},${m.origin.y}` : '-'}|${m.spans.map((t) => `${t.a},${t.b},${t.tag}`).join(';')}`;
  const keys = mems.map(keyOf);
  const newest = new Map<string, number>();
  // 履歴から指されている覚えは戻すで外れることがあるので、比べる相手にしない（外れたときに古い覚えが要る）
  mems.forEach((m, i) => { if (!inHistory.has(m)) newest.set(keys[i], Math.max(newest.get(keys[i]) ?? -Infinity, m.seq)); });
  let out = mems.filter((m, i) => inHistory.has(m) || (newest.get(keys[i]) ?? -Infinity) <= m.seq);
  if (out.length > MEMORY_SOFT_LIMIT) {
    const free = out.filter((m) => !inHistory.has(m)).sort((p, q) => p.seq - q.seq);
    const drop = new Set(free.slice(0, out.length - MEMORY_SOFT_LIMIT));
    out = out.filter((m) => !drop.has(m));
  }
  return out;
}
