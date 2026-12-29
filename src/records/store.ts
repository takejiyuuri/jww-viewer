import type { DocSummary, GoneMark, RecordDoc } from './doc.ts';

/** 1 回の変更で変わった記録（uid）。Web 版はこの分だけ書く（ほかの窓が書いた記録を消さないように） */
export interface Change {
  put: Set<string>;
  /** 消した記録と、その記録を計測した時刻（消した印に残す） */
  del: Map<string, number>;
  /** put のうち、消したあとで「元に戻す」で戻したもの。消した印のある記録は、これに入っているときだけ書く */
  back: Set<string>;
  /** 取り込みを「元に戻す」で外した記録。消した印は付けない（「受け取った記録」に戻すので、また取り込めるように。1.7.0 段階 B） */
  drop: Set<string>;
}

export const newChange = (): Change => ({ put: new Set(), del: new Map(), back: new Set(), drop: new Set() });

/** あとから起きた変更 b を、まだ書いていない変更 a に足す（同じ記録は、あとのほうを採る） */
export function addChange(a: Change, b: { put?: Iterable<string>; del?: Iterable<readonly [string, number]>; back?: Iterable<string>; drop?: Iterable<string> }): void {
  // 消したものは、「元に戻す」のほかでは戻らない
  for (const u of b.put ?? []) {
    if (a.del.has(u)) continue;
    a.put.add(u);
    a.drop.delete(u);
  }
  for (const u of b.back ?? []) {
    a.del.delete(u);
    a.drop.delete(u);
    a.put.add(u);
    a.back.add(u);
  }
  for (const [u, t] of b.del ?? []) {
    a.del.set(u, t);
    a.put.delete(u);
    a.back.delete(u);
    a.drop.delete(u);
  }
  for (const u of b.drop ?? []) {
    if (a.del.has(u)) continue;
    a.drop.add(u);
    a.put.delete(u);
    a.back.delete(u);
  }
}

export type LoadResult =
  /** まだ残していない */
  | { kind: 'none' }
  /**
   * recovered：最後の保存が読めない（途中で終わった・こわれた）ので、その 1 つ前の内容を戻した。dropped：読めなかった記録の数。
   * stale：消した記録のうち、古い側のファイルにまだ残っているもの（そろえようとして書けなかった）。書けるまで「残せた」としない
   */
  | { kind: 'ok'; doc: RecordDoc; recovered: boolean; dropped: number; stale?: GoneMark[] }
  /** 新しい版のアプリが書いたもの。読まないし、上書きもしない */
  | { kind: 'newer' }
  /** こわれていて読めない（こわれたものは消さずに別の名前で取っておく） */
  | { kind: 'broken' };

/**
 * 記録の置き場。読み書きに失敗したら投げる（「無い」と「読めない」を取り違えない。
 * 読めなかったものを「無い」とみなすと、次の保存で前の記録を消してしまう）
 */
export interface RecordStore {
  load(id: string): Promise<LoadResult>;
  /**
   * doc を残す。戻ったら端末に入っている（消したときは、消した記録がどこにも残っていない）。
   * 消した印（doc.gone・goneEdge）は置き場が持っていて、change から付け外しする（doc の側の値は使わない）。
   * 返すのは、消した印があるので書かなかった記録（ほかの窓で消したものを、こちらの窓で直したとき）
   */
  save(doc: RecordDoc, change: Change): Promise<string[]>;
  /** 消した印と境目（受け取った記録が、前に消したものかを見る） */
  marks(id: string): Promise<{ gone: readonly GoneMark[]; goneEdge: number }>;
  list(): Promise<DocSummary[]>;
  /** 図面 1 枚分の記録をすべて消す（起点・縮尺も）。消した印だけは残す。extra：まだ書いていなかった記録の印 */
  remove(id: string, extra?: ReadonlyMap<string, number>): Promise<void>;
}
