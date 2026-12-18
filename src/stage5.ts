/**
 * 大きい図面の対策 段階 5-1 の 3 つ（H・G改・エ）の切り替え。
 * ふだんは全部入れておく。効果と回帰を 1 つずつ確かめるときだけ、開発用の記録（localStorage）で切る。
 *
 * - pending（H）：解析を始める前に図面を端末へ仮置きし、開けたら一覧の記録だけ足して正式に保存する
 * - release（G改）：次の図面を解析する前に、いまの図面のデータを手放す（開けなかったら端末の写しから出し直す）
 * - compactStyle（エ）：線種と破線の位置を GPU へ送ったあと、出し直しに要る分だけ詰めて持つ
 * - compactTable（ウ）：図形ごとの属性の表を詰めて持つ（線分の範囲は持たずに求め、まばらな欄は別の小さな表に）
 * - lazyCurves（段階5-6 第2段階）：円・円弧の線分を持たず、要る所で元の式から作る
 * - snapLevels（段階5-6 第3段階 3-1）：吸着の索引を何段かの升目にする（長い線を毎回ぜんぶ調べない）
 * - snapCurves（段階5-6 第3段階 3-2）：snapLevels と lazyCurves の両方が入っているとき、持たない円・円弧を吸着の索引に 1 件で入れる
 * - kDraw（段階 A-2、D-159）：円・円弧を GPU で描く K（render/kdraw.ts）。lazyCurves が入っている図面で、原点から 1km 以内のときだけ使う。
 *   **既定 OFF**（D-159：既定 ON は別承認）。開発用の記録に {"kDraw":true}、または自動検査で VITE_KDRAW=on のときだけ入る
 * - mDraw（段階 A-3、D-163）：M。kDraw・lazyCurves と一緒に入っているとき、線分の上限（500 万本）を K の量の予算に替えて読む
 *   （render/budget.ts）。**既定 OFF**（D-163）。開発用の記録に {"mDraw":true}、または自動検査で VITE_MDRAW=on のときだけ入る
 * - kCull（段階 B-1、D-170）：K で描くとき、吸着の索引で見える範囲の線分だけを番号表に詰めて描く（render/kcull.ts）。
 *   **既定 OFF**。開発用の記録に {"kCull":true}、または VITE_KCULL=on のときだけ入る
 * - motionImage（段階 B-2、D-170）：指で動かす間だけ直前の正確な絵をずらして見せ、止めたら 0.5 秒以内に正確に描く（render/motion.ts）。
 *   計測・吸着はいつも正確なデータで行う。**既定 OFF**。開発用の記録に {"motionImage":true}、または VITE_BMOTION=on のときだけ入る
 * - magWide・magFinish・magShare（拡大鏡を速くする M-1・M-2・M-3、D-177）：kCull が入っているときの拡大鏡の表の作り方。
 *   M-1＝表を広く作り指の進む向きへ先回り、M-2＝表が間に合わないこまはそのこまで作り終える（拡大鏡の表だけ、20ms まで）、
 *   M-3＝画面用の表が拡大鏡を完全に覆うならそれで描く。どれも描く線分を選ぶだけで、絵は全部を描いたときと同じ。
 *   **既定 OFF**。1 つずつ開発用の記録に {"magWide":true} などで、3 つまとめては VITE_MAGCULL=on のときだけ入る
 * - fineCurve（I-114 案 A、D-182）：とても大きく拡大して、円の弦と元の曲線の隔たりが画面で 2 CSS ピクセルを超えたら、
 *   見えている曲線を細かく折り直して描く（render/finecurve.ts）。それより小さい倍率では絵は変わらない。
 *   **既定 OFF**。開発用の記録に {"fineCurve":true}、または VITE_FINECURVE=on のときだけ入る
 * - noMsaa（F-3、D-182）：描画面の MSAA（端末のギザギザ取り）を使わない。線の縁は今もシェーダでぼかしている。
 *   描画面を作るときに決まるので、切り替えたら次に描画面を作るとき（開き直し）から効く。
 *   **既定 OFF**。開発用の記録に {"noMsaa":true}、または VITE_NOMSAA=on のときだけ入る
 * - quickSettle（S-1、D-182）：B-2 で指を止めたと見なすまでを 200ms から 120ms にし（S-1a）、
 *   指を離さず止めたときの小さな揺れ（合わせて 1.5 CSS ピクセル以内）は止まったままと見なす（S-1b）。
 *   止めたかどうかの判定だけで、図面の動きと計測の座標は変えない。**既定 OFF**。開発用の記録に {"quickSettle":true}、
 *   または VITE_QUICKSETTLE=on のときだけ入る
 * - costBySegs（I-115、D-187）：B-2 で絵を使うかを決める「正確な 1 こまの時間」に、そのとき描いた線分の本数も残し、
 *   今の表示で描く本数が大きく違う（1.5 倍以上）ときは、その時間をそのまま使わず本数の比で見積もる
 *   （拡大して測った速い時間を全体表示に使わない）。**既定 OFF**。開発用の記録に {"costBySegs":true}、または VITE_COSTSEGS=on のときだけ入る
 * - magTile（T-1、D-187）：拡大鏡の正確な絵を、拡大鏡の縦横 2 倍の範囲で描いて取っておき、指がその範囲の中にいる間は
 *   同じ倍率のまま 1 画素ずつ写すだけにする（拡大・縮小しない）。描画面が MSAA なし（F-3）のときだけ働く。
 *   計測・吸着の座標は変えない（拡大鏡の印は、写した絵の位置に合わせて描く）。**既定 OFF**。開発用の記録に {"magTile":true}、
 *   または VITE_MAGTILE=on のときだけ入る
 * - aroundImage（W-2、D-187）：B-2 で動かす間、直前の絵の外に見える所を、止めた場所のまわり（画面の縦横 2 倍の範囲）を
 *   半分の細かさで描いた絵で埋める（空白のままにしない）。絵は止めて 0.4 秒後に、何回かに分けて作り、指が触れたら作るのをやめる。
 *   動かす間だけの絵で、止めたら今と同じ正確な絵。**既定 OFF**。開発用の記録に {"aroundImage":true}、または VITE_AROUNDIMG=on のときだけ入る
 *
 * lazyCurves・snapLevels・snapCurves の 3 つ（CPU 本命）は、D-142 で既定 ON にした（それまでは既定 OFF で確かめていた）。
 * 従来の形へ戻す手段：
 * - その端末だけ：開発用の記録（localStorage の jww-viewer:dev-stage5）に {"lazyCurves":false,"snapLevels":false,"snapCurves":false}
 * - 自動検査をまとめて従来の形で流す：環境変数 VITE_STAGE5_BASE=off を付けて開発サーバー・ビルドを動かす
 * - 全員：次の版で下の STAGE5_BASE_ON を false にする（保存しているのは図面のファイルなので、データの移しかえは要らない）
 * 円ごとに 1 ビットでも作り直しが合わない円や、上限で途中まで切れた円は、ON でもその円だけ従来の形（線分を持つ）になる
 */
export interface Stage5 {
  pending: boolean;
  release: boolean;
  compactStyle: boolean;
  compactTable: boolean;
  lazyCurves: boolean;
  snapLevels: boolean;
  snapCurves: boolean;
  kDraw: boolean;
  mDraw: boolean;
  /** 段階 B-1（D-170）：K で描くとき、見える範囲の線分だけを詰めた番号表で描く（render/kcull.ts）。既定 OFF */
  kCull: boolean;
  /** 段階 B-2（D-170）：指で動かす間は直前の正確な絵をずらして見せ、止めたら正確に描く（render/motion.ts）。既定 OFF */
  motionImage: boolean;
  /** 拡大鏡の M-1（D-177）：拡大鏡の表を広く作り、指の進む向きへ先回りする。既定 OFF */
  magWide: boolean;
  /** 拡大鏡の M-2（D-177）：拡大鏡の表が間に合わないこまは、そのこまで作り終える（得なときだけ、20ms まで）。既定 OFF */
  magFinish: boolean;
  /** 拡大鏡の M-3（D-177）：画面用の表が拡大鏡を完全に覆うなら、それで拡大鏡を描く。既定 OFF */
  magShare: boolean;
  /** I-114 案 A（D-182）：とても大きく拡大したとき、見えている曲線を細かく折り直して描く。既定 OFF */
  fineCurve: boolean;
  /** F-3（D-182）：描画面の MSAA を使わない（描画面を作るときに決まる）。既定 OFF */
  noMsaa: boolean;
  /** S-1（D-182）：B-2 で止めたと見なすまで 120ms、指を離さず止めたときの小さな揺れは無視する。既定 OFF */
  quickSettle: boolean;
  /** I-115（D-187）：B-2 の時間の記録に本数も残し、本数が大きく違う表示では本数の比で見積もる。既定 OFF */
  costBySegs: boolean;
  /** T-1（D-187）：拡大鏡の正確な絵を広めに取っておき、指がその中にいる間は写すだけにする（MSAA なしのときだけ）。既定 OFF */
  magTile: boolean;
  /** W-2（D-187）：B-2 の絵の外を、止めた場所のまわりの小さな絵で埋める。既定 OFF */
  aroundImage: boolean;
  /** 手放すのは、いまの図面と次の図面の大きさの和がこれ以上のときだけ（小さい図面なら、失敗したときすぐ元の図面を出せるように） */
  releaseMinBytes: number;
  /** 手放した図面の配列のうち、ごみ集めを待たずにその場で解放するのはこの大きさ以上のもの */
  freeMinBytes: number;
}

const DEV_KEY = 'jww-viewer:dev-stage5';

/** CPU 本命（lazyCurves・snapLevels・snapCurves）の既定。自動検査で VITE_STAGE5_BASE=off のときだけ従来の形にする */
const STAGE5_BASE_ON: boolean = (import.meta as { env?: Record<string, unknown> }).env?.VITE_STAGE5_BASE !== 'off';

/** K の既定。**確認用ビルド（feature/100mb-tf1、D-165）だけ既定 ON**（通常ビルドは D-159 のとおり既定 OFF）。自動検査で VITE_KDRAW=off のときだけ切る */
const KDRAW_BASE_ON: boolean = (import.meta as { env?: Record<string, unknown> }).env?.VITE_KDRAW !== 'off';

/** M の既定。**確認用ビルド（feature/100mb-tf1、D-165）だけ既定 ON**（通常ビルドは D-163 のとおり既定 OFF）。自動検査で VITE_MDRAW=off のときだけ切る */
const MDRAW_BASE_ON: boolean = (import.meta as { env?: Record<string, unknown> }).env?.VITE_MDRAW !== 'off';

/** 段階 B-1・B-2 の既定。**確認用ビルド（feature/100mb-tf2、D-170）だけ既定 ON**（通常ビルドは既定 OFF）。自動検査で VITE_KCULL=off・VITE_BMOTION=off のときだけ切る */
const KCULL_BASE_ON: boolean = (import.meta as { env?: Record<string, unknown> }).env?.VITE_KCULL !== 'off';
const BMOTION_BASE_ON: boolean = (import.meta as { env?: Record<string, unknown> }).env?.VITE_BMOTION !== 'off';
/** 拡大鏡の M-1〜M-3 の既定。**確認用ビルド（feature/100mb-tf2、D-177）だけ既定 ON**（通常ビルドは既定 OFF）。自動検査で VITE_MAGCULL=off のときだけ切る */
const MAGCULL_BASE_ON: boolean = (import.meta as { env?: Record<string, unknown> }).env?.VITE_MAGCULL !== 'off';
/** I-114 案 A・F-3・S-1 の既定（D-182 で既定 OFF、確認用ビルドだけ ON）。VITE_FINECURVE=on・VITE_NOMSAA=on・VITE_QUICKSETTLE=on のときだけ入る */
// 確認用ビルド（feature/100mb-tf2、D-182）：円の細かい描き直し（I-114 案 A）と止めた判定（S-1）は既定 ON。
// MSAA なし（F-3）は既定 OFF のまま（確かめ用の画面のボタンで入り・切りを替えて実機で比べる）
const FINECURVE_BASE_ON: boolean = (import.meta as { env?: Record<string, unknown> }).env?.VITE_FINECURVE !== 'off';
/** F-3（MSAA なし）：確認用ビルド40（D-187）から既定 ON（T-1 は MSAA なしでだけ働くため）。VITE_NOMSAA=off で切れる。確かめ用の画面のボタンで入り切りできる */
const NOMSAA_BASE_ON: boolean = (import.meta as { env?: Record<string, unknown> }).env?.VITE_NOMSAA !== 'off';
const QUICKSETTLE_BASE_ON: boolean = (import.meta as { env?: Record<string, unknown> }).env?.VITE_QUICKSETTLE !== 'off';
/** I-115・T-1・W-2 の既定。**確認用ビルド（feature/100mb-tf2、D-187）だけ既定 ON**（通常ビルドは既定 OFF）。自動検査で VITE_COSTSEGS=off・VITE_MAGTILE=off・VITE_AROUNDIMG=off のときだけ切る */
const COSTSEGS_BASE_ON: boolean = (import.meta as { env?: Record<string, unknown> }).env?.VITE_COSTSEGS !== 'off';
const MAGTILE_BASE_ON: boolean = (import.meta as { env?: Record<string, unknown> }).env?.VITE_MAGTILE !== 'off';
const AROUNDIMG_BASE_ON: boolean = (import.meta as { env?: Record<string, unknown> }).env?.VITE_AROUNDIMG !== 'off';

export const STAGE5_DEFAULT: Readonly<Stage5> = {
  pending: true,
  release: true,
  compactStyle: true,
  compactTable: true,
  lazyCurves: STAGE5_BASE_ON,
  snapLevels: STAGE5_BASE_ON,
  snapCurves: STAGE5_BASE_ON,
  kDraw: KDRAW_BASE_ON,
  mDraw: MDRAW_BASE_ON,
  kCull: KCULL_BASE_ON,
  motionImage: BMOTION_BASE_ON,
  // M-1 は確認用ビルドでも既定 OFF（PC の結果：16 倍では表が間に合っていて、広げると描く本数が増えるだけ。全体では表の上限を超える）。VITE_MAGWIDE=on で入る
  magWide: MAGCULL_BASE_ON && (import.meta as { env?: Record<string, unknown> }).env?.VITE_MAGWIDE === 'on',
  magFinish: MAGCULL_BASE_ON,
  // M-3 は D-182 で見送り：確認用ビルドでも既定 OFF に戻す（VITE_MAGSHARE=on で入る）。M-2 は採用候補のまま既定 ON
  magShare: MAGCULL_BASE_ON && (import.meta as { env?: Record<string, unknown> }).env?.VITE_MAGSHARE === 'on',
  fineCurve: FINECURVE_BASE_ON,
  noMsaa: NOMSAA_BASE_ON,
  quickSettle: QUICKSETTLE_BASE_ON,
  costBySegs: COSTSEGS_BASE_ON,
  magTile: MAGTILE_BASE_ON,
  aroundImage: AROUNDIMG_BASE_ON,
  releaseMinBytes: 32 * 1024 * 1024,
  freeMinBytes: 256 * 1024,
};

/** 開発用の記録そのもの（比べる検査の前後で変わっていないかを確かめるためだけ） */
export function stage5DevRaw(): string | null {
  try {
    return localStorage.getItem(DEV_KEY);
  } catch {
    return null;
  }
}

/**
 * 確かめ用（D-182、F-3）：開発用の記録の 1 つの切り替えだけを書き換える（ほかの切り替えはそのまま）。
 * 確かめ用の画面のボタンから、MSAA の入り・切りを実機で比べるときに使う
 */
export function setStage5Dev(key: 'noMsaa' | 'fineCurve' | 'quickSettle' | 'costBySegs' | 'magTile' | 'aroundImage', value: boolean): void {
  let v: Record<string, unknown> = {};
  try {
    const cur = JSON.parse(localStorage.getItem(DEV_KEY) ?? 'null') as unknown;
    if (cur && typeof cur === 'object') v = cur as Record<string, unknown>;
  } catch {
    // 読めなければ空から
  }
  v[key] = value;
  localStorage.setItem(DEV_KEY, JSON.stringify(v));
}

/** いまの切り替え（開発用の記録が無ければ既定のまま） */
export function stage5(): Stage5 {
  const s: Stage5 = { ...STAGE5_DEFAULT };
  readDev(s);
  return s;
}

function readDev(s: Stage5): void {
  try {
    const v = JSON.parse(localStorage.getItem(DEV_KEY) ?? 'null') as Partial<Record<keyof Stage5, unknown>> | null;
    if (!v || typeof v !== 'object') return;
    for (const k of ['pending', 'release', 'compactStyle', 'compactTable', 'lazyCurves', 'snapLevels', 'snapCurves', 'kDraw', 'mDraw', 'kCull', 'motionImage', 'magWide', 'magFinish', 'magShare', 'fineCurve', 'noMsaa', 'quickSettle', 'costBySegs', 'magTile', 'aroundImage'] as const) if (typeof v[k] === 'boolean') s[k] = v[k] as boolean;
    if (typeof v.releaseMinBytes === 'number' && v.releaseMinBytes >= 0) s.releaseMinBytes = v.releaseMinBytes;
    if (typeof v.freeMinBytes === 'number' && v.freeMinBytes >= 0) s.freeMinBytes = v.freeMinBytes;
  } catch {
    // 読めなければ既定のまま
  }
}

/** CPU 本命の 3 つ（第2段階・3-1・3-2）だけを取り出した形。読み込み 1 回ごとに、どちらの形で開いたかを見分けるのに使う */
export type CpuMode = Pick<Stage5, 'lazyCurves' | 'snapLevels' | 'snapCurves'>;
/** 従来の形（3 つとも切る） */
export const CPU_OFF: Readonly<CpuMode> = { lazyCurves: false, snapLevels: false, snapCurves: false };
/** 本命（3 つとも入れる） */
export const CPU_ON: Readonly<CpuMode> = { lazyCurves: true, snapLevels: true, snapCurves: true };

export function cpuMode(s: CpuMode): CpuMode {
  return { lazyCurves: s.lazyCurves, snapLevels: s.snapLevels, snapCurves: s.snapCurves };
}

export function sameCpuMode(a: CpuMode | null, b: CpuMode | null): boolean {
  return !!a && !!b && a.lazyCurves === b.lazyCurves && a.snapLevels === b.snapLevels && a.snapCurves === b.snapCurves;
}

/** 開いた形の番号（確かめ用の記録）：1＝本命（3 つとも入り）、0＝従来の形（3 つとも切り）、2＝それ以外の組み合わせ、-1＝分からない */
export function modeCode(m: CpuMode | null): number {
  if (!m) return -1;
  return sameCpuMode(m, CPU_ON) ? 1 : sameCpuMode(m, CPU_OFF) ? 0 : 2;
}
