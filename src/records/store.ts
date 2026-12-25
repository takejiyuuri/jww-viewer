import type { DocSummary, RecordDoc } from './doc.ts';

/** 1 回の変更で変わった記録（uid）。Web 版はこの分だけ書く（ほかの窓が書いた記録を消さないように） */
export interface Change {
  put: Set<string>;
  del: Set<string>;
}

export type LoadResult =
  /** まだ残していない */
  | { kind: 'none' }
  /**
   * recovered：最後の保存が読めない（途中で終わった・こわれた）ので、その 1 つ前の内容を戻した。dropped：読めなかった記録の数。
   * stale：消した記録のうち、古い側のファイルにまだ残っているもの（そろえようとして書けなかった）。書けるまで「残せた」としない
   */
  | { kind: 'ok'; doc: RecordDoc; recovered: boolean; dropped: number; stale?: string[] }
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
  /** doc を残す。戻ったら端末に入っている（消したときは、消した記録がどこにも残っていない） */
  save(doc: RecordDoc, change: Change): Promise<void>;
  list(): Promise<DocSummary[]>;
  /** 図面 1 枚分の記録をすべて消す */
  remove(id: string): Promise<void>;
}
