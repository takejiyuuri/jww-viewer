/**
 * 調べる用の版だけの切り替え（main には入れない）。図面の名前に入った言葉で、改善前のやり方に戻す。
 * iPhone でだけ大きい図面が落ちる原因を、1 つずつ切り替えて絞り込むため
 */
export interface Diag {
  /** 段階 3（2 回読み）をやめて、1 回で読む */
  oldParse: boolean;
  /** 段階 2（区切り積み）をやめて、倍々に広げる */
  oldBuf: boolean;
  /** イ（小分けに送る）をやめて、一度に送る */
  oldUpload: boolean;
  /** 端末への保存をしない */
  noSave: boolean;
  /** ZIP の展開を改善前のやり方にする */
  oldInflate: boolean;
}

export function diagFrom(name: string): Diag {
  const all = name.includes('全部旧');
  return {
    oldParse: all || name.includes('旧読み'),
    oldBuf: all || name.includes('旧積み'),
    oldUpload: all || name.includes('旧送り'),
    noSave: all || name.includes('保存なし'),
    oldInflate: all || name.includes('旧展開'),
  };
}
