/**
 * 大きい図面の対策 段階 5-1 の 3 つ（H・G改・エ）の切り替え。
 * ふだんは全部入れておく。効果と回帰を 1 つずつ確かめるときだけ、開発用の記録（localStorage）で切る。
 *
 * - pending（H）：解析を始める前に図面を端末へ仮置きし、開けたら一覧の記録だけ足して正式に保存する
 * - release（G改）：次の図面を解析する前に、いまの図面のデータを手放す（開けなかったら端末の写しから出し直す）
 * - compactStyle（エ）：線種と破線の位置を GPU へ送ったあと、出し直しに要る分だけ詰めて持つ
 * - compactTable（ウ）：図形ごとの属性の表を詰めて持つ（線分の範囲は持たずに求め、まばらな欄は別の小さな表に）
 * - lazyCurves（段階5-6 第2段階）：円・円弧の線分を持たず、要る所で元の式から作る。確かめてから入れるので、既定は切っておく
 * - snapLevels（段階5-6 第3段階 3-1）：吸着の索引を何段かの升目にする（長い線を毎回ぜんぶ調べない）。確かめてから入れるので、既定は切っておく
 * - snapCurves（段階5-6 第3段階 3-2）：snapLevels と lazyCurves の両方が入っているとき、持たない円・円弧を吸着の索引に 1 件で入れる。既定は切っておく
 */
export interface Stage5 {
  pending: boolean;
  release: boolean;
  compactStyle: boolean;
  compactTable: boolean;
  lazyCurves: boolean;
  snapLevels: boolean;
  snapCurves: boolean;
  /** 手放すのは、いまの図面と次の図面の大きさの和がこれ以上のときだけ（小さい図面なら、失敗したときすぐ元の図面を出せるように） */
  releaseMinBytes: number;
  /** 手放した図面の配列のうち、ごみ集めを待たずにその場で解放するのはこの大きさ以上のもの */
  freeMinBytes: number;
}

const DEV_KEY = 'jww-viewer:dev-stage5';

export const STAGE5_DEFAULT: Readonly<Stage5> = {
  pending: true,
  release: true,
  compactStyle: true,
  compactTable: true,
  lazyCurves: false,
  snapLevels: false,
  snapCurves: false,
  releaseMinBytes: 32 * 1024 * 1024,
  freeMinBytes: 256 * 1024,
};

/**
 * 確かめ用画面の比べる検査だけが使う、その場かぎりの切り替え（端末には残さない）。
 * アプリを閉じれば消え、検査の終わり・中止・失敗では必ず null に戻す。
 */
let checkOverride: Partial<Pick<Stage5, 'lazyCurves' | 'snapLevels' | 'snapCurves'>> | null = null;

/** 比べる検査の間だけ切り替えを上書きする（null で元へ） */
export function setStage5CheckOverride(o: Partial<Pick<Stage5, 'lazyCurves' | 'snapLevels' | 'snapCurves'>> | null): void {
  checkOverride = o ? { ...o } : null;
}

/** いま比べる検査の上書きが入っているか */
export function stage5CheckOverride(): Readonly<Partial<Stage5>> | null {
  return checkOverride;
}

/** 開発用の記録そのもの（比べる検査の前後で変わっていないかを確かめるためだけ） */
export function stage5DevRaw(): string | null {
  try {
    return localStorage.getItem(DEV_KEY);
  } catch {
    return null;
  }
}

/** いまの切り替え（開発用の記録が無ければ既定のまま） */
export function stage5(): Stage5 {
  const s: Stage5 = { ...STAGE5_DEFAULT };
  readDev(s);
  if (checkOverride) {
    for (const k of ['lazyCurves', 'snapLevels', 'snapCurves'] as const) if (typeof checkOverride[k] === 'boolean') s[k] = checkOverride[k] as boolean;
  }
  return s;
}

function readDev(s: Stage5): void {
  try {
    const v = JSON.parse(localStorage.getItem(DEV_KEY) ?? 'null') as Partial<Record<keyof Stage5, unknown>> | null;
    if (!v || typeof v !== 'object') return;
    for (const k of ['pending', 'release', 'compactStyle', 'compactTable', 'lazyCurves', 'snapLevels', 'snapCurves'] as const) if (typeof v[k] === 'boolean') s[k] = v[k] as boolean;
    if (typeof v.releaseMinBytes === 'number' && v.releaseMinBytes >= 0) s.releaseMinBytes = v.releaseMinBytes;
    if (typeof v.freeMinBytes === 'number' && v.freeMinBytes >= 0) s.freeMinBytes = v.freeMinBytes;
  } catch {
    // 読めなければ既定のまま
  }
}
