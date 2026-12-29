/**
 * 届いた記録を、いまの記録と突き合わせて仕分ける（設計 3-4・3-5）。計算だけで、何も書かない
 */
import type { GoneMark, SavedRecord } from '../records/doc.ts';

export interface Sorted<T> {
  /** 新しく入る */
  add: T[];
  /** もう入っている */
  same: T[];
  /** 同じ記録なのに、値や点が違う（入れない） */
  mismatch: T[];
  /** 前に消した */
  deleted: T[];
  /** 消したかもしれない（消した印を外した時期より前に測った、知らない記録） */
  maybe: T[];
  /** 自分の側に名前がないので、相手の名前を入れる記録 */
  names: Map<string, string>;
}

const near = (a: number, b: number): boolean => Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a), Math.abs(b));

/** 同じ見分けの記録の、測った中身が同じか（名前・番号・色は見ない。座標は、補正を足し引きした丸めの分だけ許す） */
function sameBody(a: SavedRecord, b: SavedRecord): boolean {
  return a.mode === b.mode && a.time === b.time && near(a.raw, b.raw) && near(a.scale, b.scale) && a.fixedScale === b.fixedScale
    && (a.mode !== 'volume' || near(a.height, b.height)) && !a.partial === !b.partial && a.points.length === b.points.length
    && a.points.every((p, i) => {
      const q = b.points[i];
      return near(p.x, q.x) && near(p.y, q.y) && p.glayer === q.glayer && (p.scale === null || q.scale === null ? p.scale === q.scale : near(p.scale, q.scale));
    });
}

export function sortIncoming<T extends SavedRecord>(
  mine: readonly SavedRecord[], marks: { gone: readonly GoneMark[]; goneEdge: number }, list: readonly T[],
): Sorted<T> {
  const have = new Map(mine.map((r) => [r.uid, r]));
  const gone = new Set(marks.gone.map((m) => m[0]));
  const out: Sorted<T> = { add: [], same: [], mismatch: [], deleted: [], maybe: [], names: new Map() };
  const seen = new Set<string>();
  for (const r of list) {
    if (seen.has(r.uid)) continue;
    seen.add(r.uid);
    const m = have.get(r.uid);
    if (m) {
      if (!sameBody(m, r)) out.mismatch.push(r);
      else {
        out.same.push(r);
        if (r.name !== '' && m.name === '') out.names.set(r.uid, r.name);
      }
    } else if (gone.has(r.uid)) out.deleted.push(r);
    else if (r.time <= marks.goneEdge) out.maybe.push(r);
    else out.add.push(r);
  }
  return out;
}
