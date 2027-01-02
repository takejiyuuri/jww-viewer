import { NoWebGL2Error, Renderer, type View } from './render/renderer.ts';
import { TextLayer } from './render/textlayer.ts';
import { Overlay, type Highlight, type MagnifierBox, type OverlayState, type RecordBadge } from './render/overlay.ts';
import type { JwwCut, JwwTrust } from './jww/types.ts';
import type { Scene } from './render/geometry.ts';
import type { LoadRequest, LoadResponse, LoadedInfo } from './jww/worker.ts';
import { SnapIndex, snapTable, type Axis, type CircleSnapOptions, type SnapCircle, type SnapResult } from './measure/snap.ts';
import {
  MEASURE_MODES, SNAP_LABEL, formatAngle, formatArea, formatLength, formatVolume, inclination, measureAngles, measureArea,
  measureLengths, parseLength, polygonCenter, type MeasureMode, type MeasurePoint,
} from './measure/measure.ts';
import { MEASURE_COLORS, measureColor, measureInk } from './measure/colors.ts';
import {
  listRecent, loadDisplay, loadLast, loadMeasurePrefs, loadRecent, loadViewState, recentKey, removeRecent, restoreRecent,
  saveDisplay, saveMeasurePrefs, saveOpened, saveViewState, type MeasurePrefs, type RecentFile, type RemovedRecent,
  commitPending, discardPending, isStored, stagePending,
  loadPanelSizes, savePanelSizes, type PanelSizes, type SizedPanel,
  loadEntInfoFolded, saveEntInfoFolded, takeTapGuide,
} from './storage.ts';
import { cpuMode, modeCode, stage5, type CpuMode, type Stage5 } from './stage5.ts';
import { freeArrays } from './release.ts';
import { mb, stage, stageLaunch } from './stagelog.ts';
import { CHECK_SCREEN } from './checkbuild.ts';
import type { K2Control } from './kcheck2.ts';
import * as entityApi from './render/entities.ts';
import { entBlock, entText } from './render/entities.ts';
import { segsOf } from './render/segs.ts';
import { fetchSample } from './sample.ts';
import { isNative, listenForFiles, statusBarFor, tapFeedback } from './native.ts';
import { RECORDS_MAX, type SavedRecord } from './records/doc.ts';
import { REC_STORE } from './records/index.ts';
import { ShareUi } from './share/ui.ts';
import { NEAR_BUILT } from './share/near.ts';
import type { NearSimApp } from './share/nearsim.ts';
import { PackError, openPack } from './share/pack.ts';
import { marksOf } from './share/people.ts';
import { RecordsPanel } from './records/panel.ts';
import { KEPT_AT, RecordsSession, type Fate, type LiveRecord } from './records/session.ts';
import type { SimApp } from './records/simcheck.ts';
import { OUTSIDE_NOTE, PARTIAL_NOTE, callNo, circled, recordLines, type Marks } from './records/text.ts';
import { ViewBar } from './records/viewbar.ts';
import {
  BACKGROUND_RGB, buildPalette, displayColor, type DisplaySettings,
} from './render/theme.ts';
import { LayerVisibility, renderLayerList, type LayerSnapshot } from './ui/layers.ts';
import { describeEntity, entityShape, pickCandidates, pickEntity } from './ui/inspect.ts';
import {
  KIND, MAX_DEPTH, MAX_ENTITIES, MAX_EXPANSIONS, MAX_LINE_FLOATS, MAX_TEXTS, MAX_TRI_FLOATS, fitScene,
  isDamageCause, type Bounds, type MissingCause, type MissingKind, type MissingReport,
} from './render/geometry.ts';
import { MAX_ENTITIES_HARD } from './render/budget.ts';
import { hex1, layerTag } from './jww/names.ts';
import { DETECT_BYTES, NATIVE_FORMATS, WEB_FORMATS, detectFormat, unsupportedReason, type DetectedFormat } from './formats/detect.ts';
import { drawingsInZip, isZipHead, type ZipEntry } from './jww/zip.ts';
import { DXF_SCALES, DXF_UNITS } from './dxf/units.ts';
import { extractChains } from './ruishin/extract.ts';
import { SAME_POINT, along, defaultOrigin, flippedOrigin, onChain, type Chain, type DimSpan, type Origin } from './ruishin/ordinate.ts';
import { bestChain, chainSigs, memoryOf, pruneMemories, resolveOrigins, type OriginMemory, type SpanSig } from './ruishin/memory.ts';
import { MIN_OPERABLE_TEXT, textHeightCss, type OrdinateLayer } from './ruishin/draw.ts';

/** 吸着先を探す半径（CSS ピクセル） */
const SNAP_RADIUS = 22;
/** 円の 9 点（D-160）：画面上の半径がこれ（CSS ピクセル）より小さい円には、円周の 8 点を出さない */
const CIRCLE_MIN_PX = 8;

/**
 * ルーペの拡大率。
 * 吸着先は指から最大 SNAP_RADIUS 離れるので、それを拡大しても
 * ルーペの中に収まる倍率にしておく（一辺 170px なら 85 ÷ 22 ≒ 3.8）。
 */
const MAGNIFY = 3.5;
/**
 * 段階 B-2（D-170）：指を離さずに止めたとき、正確な図面を描き直すまでの時間（ms、暫定）。
 * 指を離したときはすぐ描き直す。100MB 級の正確な 1 こま（iPhone で 90〜150ms）より長くして、
 * ゆっくり動かしている途中で 1 こまごとに正確な描き直しへ戻らないようにする（止めてから 0.5 秒以内に正確な絵、の目標の中）
 */
const MOTION_SETTLE_MS = 200;
/**
 * S-1（D-182、切り替え quickSettle・既定 OFF、暫定値）：
 * - S-1a：止めたと見なすまでの時間を MOTION_SETTLE_MS から短くする
 * - S-1b：指を離さず止めたときの小さな揺れ（最後に動いたと見なした所から、合わせてこれ以内の CSS ピクセル）は、
 *   止めたかの判定では動いていないものとして扱う。図面は今までどおり指に合わせて動かす（座標は変えない）
 */
const MOTION_SETTLE_QUICK_MS = 120;
const MOTION_JITTER_PX = 1.5;
/**
 * 確かめ用（D-194）：拡大鏡のこまの間隔の記録で、前のこまのあとこれより長く描く頼みが無ければ「指を止めていた間」として除く（ms）。
 * 指を動かしている間は、前のこまを描き終えてすぐ次の頼みが来る（重いこまの間に来た指の動きも、描き終えた直後に届く）
 */
const MAG_IDLE_MS = 100;
/** 拡大鏡（I-066）：指と拡大鏡の枠のあいだに最低限あける距離（CSS ピクセル）。今までの指との間隔と同じ */
const MAG_FINGER_GAP = 28;
/** 拡大鏡（I-066）：隅を変えるとき、新しい隅にさらにあける余裕。すぐ元の隅へ戻る行ったり来たりを防ぐ */
const MAG_SWITCH_ROOM = 56;

/** 下から出る一覧を、見出しを下へずらして閉じる距離（CSS ピクセル）。これより短ければ元の位置へ戻す */
const SHEET_CLOSE_DRAG = 60;

const PAPER_NAMES = ['A0', 'A1', 'A2', 'A3', 'A4', '', '', '', '2A', '3A', '4A', '5A', '10m', '50m', '100m'];

/**
 * 図面情報の下に出す、プライバシーポリシーとサポートへの案内。
 * 新しいタブ（iOS アプリでは Capacitor が外のサイトとして Safari）で開き、図面の画面はそのまま残す
 */
const ABOUT_LINKS = '<p class="about-links">'
  + '<a href="https://takejiyuuri.github.io/mitehakaru-support/privacy.html" target="_blank" rel="noopener">プライバシーポリシー</a>'
  + '<a href="https://takejiyuuri.github.io/mitehakaru-support/support.html" target="_blank" rel="noopener">サポート・お問い合わせ</a>'
  + '</p>';

/**
 * 使い方の説明。最初の画面と図面情報（上のバーの i）の「使い方を見る」で同じものを出す
 */
const HOWTO: Array<[string, string[]]> = [
  ['図面を見る', [
    '1 本指で動かし、2 本指で拡大・縮小します。「全体」で図面全体に戻ります',
    '「レイヤ」「色・背景」：表示を切り替えます。開いたまま図面の線をタップすると、その線のレイヤや色を選べます',
    '「レイヤ」「色・背景」の一覧は、つまみを上下にずらすと高さが変わります。↶ ↷ で表示を戻し・やり直せます',
    '「属性」：図形をタップすると、レイヤ・線色・線種・長さが分かります',
  ]],
  ['測る', [
    '「計測」（最初はこれ）：タップで点を置くと、距離・面積・体積・角度を測れます。点は交点や線の上に吸い付きます',
    '長押しで拡大鏡が出ます。置いた点は、つまんで動かせます',
    '「すべて消去」で消した点は、次の点を置くまで「元に戻す」で戻せます',
  ]],
  ['累進寸法で見る', [
    '「累進」のパネルの「累進表示」を入れると、図面の寸法を起点からの累進寸法に直します。「計測」に替えても、そのまま測れます',
    '起点の移動：寸法の列をタップして選び、起点の丸を指で動かします。交点や線の上に吸い付きます',
    '「寸法線上のみ」：起点が寸法線の上だけを動きます',
    '戻る・進む：パネル右上の ↶ ↷ で起点を戻し・やり直せます。「反転」で起点を反対の端にできます',
  ]],
  ['記録する', REC_STORE ? [
    `値の横の「記録」：①②… と残します（1 枚の図面に ${RECORDS_MAX} 件まで）。${KEPT_AT}`,
    '上の「記録」：一覧です。押すとその場所を見せます。見終わったら「前の範囲」で元の所へ戻ります',
    'ペンの印で名前を付けられます。「選ぶ」で、合計・コピー・消すができます',
    '前に測った図面の記録は、「ファイル」の「残した計測の記録」にあります',
  ] : [
    `値の横の「記録」：①②… と記録します（${RECORDS_MAX} 件まで）。別の図面を開くと消えます`,
    '上の「記録」：一覧です。押すとその場所を見せます',
  ]],
  ...(REC_STORE ? [['共有する', [
    '渡す：「記録」の一覧や「ファイル」の一覧の「共有」から、図面と記録を AirDrop・LINE・メールなどで渡せます',
    ...(NEAR_BUILT ? ['近くの人へ：「共有」の「近くのミテハカールへ」を押し、相手に「ファイル」の「近くから受け取る」を開いてもらいます。2 台に同じ数字が出たら「同じ数字です」を押します。途中で切れても、続きから送れます（24 時間まで）'] : []),
    `受け取る：届いたファイル（ZIP）${isNative ? 'の共有ボタンから「ミテハカール」を選び' : 'を「ファイル」で選び'}、「受け取って開く」を押します。自分の記録は変わりません`,
    '自分の記録は丸の印（⑤）、もらった記録は四角の印（佐5）です',
    '入れなかった記録は、「ファイル」の「受け取った記録」にあります',
  ]] as [string, string[]]] : []),
];
const HOWTO_ITEMS = HOWTO.map(([head, list]) => `<li class="tips-head">${head}</li>${list.map((t) => `<li>${t}</li>`).join('')}`).join('');

/** 図面を開いた直後に、次にすることを知らせる案内（最初の数回だけ。回数は storage の takeTapGuide） */
const TAP_GUIDE = 'タップで点を置くと測れます';

/** 図面情報に出す「使い方を見る」（押すと開き、もう一度押すと閉じる。図面や操作はそのまま） */
const INFO_HOWTO = '<details id="info-howto" class="howto info-howto">'
  + '<summary><span class="howto-show">使い方を見る</span><span class="howto-hide">使い方を閉じる</span></summary>'
  + `<ul class="tips">${HOWTO_ITEMS}</ul></details>`;

type Tool = 'ruishin' | 'measure' | 'inspect';
/** 拡大鏡を置く画面の隅（I-066）：左上・右上・左下・右下 */
type MagCorner = 'tl' | 'tr' | 'bl' | 'br';

/** 図面の見えている範囲を狭めているものの幅（CSS ピクセル） */
interface Insets {
  top: number;
  bottom: number;
  /** 横向きで左に縦に並べたツールバー */
  left: number;
  /** 横向きで右に寄せたパネルと、右に縦に並べたツールバー */
  right: number;
  /** right のうち、右に縦に並べたツールバー（上から下まで塞ぐ）の分 */
  rail: number;
  /** 右に寄せたパネルの上端（CSS ピクセル）。無ければ画面の高さ */
  rightTop: number;
}
type Sheet = 'info-panel' | 'display-panel' | 'layer-panel' | 'files-panel' | 'records-panel' | 'missing-panel' | 'share-panel';
/** 指で大きさを変えられるシート（レイヤと表示。操作は同じ） */
type SizedSheet = 'layer-panel' | 'display-panel';
const SHEETS: Sheet[] = ['info-panel', 'display-panel', 'layer-panel', 'files-panel', 'records-panel', 'missing-panel', 'share-panel'];

/** 記録を見始める前の表示。「前の範囲」で、場所・倍率と、「全体」のボタンの状態をそのまま戻す */
interface SeenFrom {
  view: View;
  viewBeforeFit: View | null;
  backRect: Bounds | null;
  fittedView: View | null;
  fitBasis: { bounds: Bounds; w: number; h: number; dpr: number; rail: string } | null;
  fitStale: boolean;
}

/** 計測の記録（端末に残すのは records/session.ts） */
interface MeasureRecord {
  /** 図面ごとの通し番号（①②…） */
  no: number;
  mode: MeasureMode;
  /** 記録したときの値と内訳（一覧とコピーに使う） */
  value: string;
  detail: string;
  /** 点の写し（図面座標・吸着の種類・レイヤグループ・縮尺） */
  points: MeasurePoint[];
  /** 計測に使った縮尺と、利用者が選んだ縮尺か（見せるときに辺の長さを出し直すのに使う） */
  scale: number;
  fixedScale: boolean;
  /** 縮尺のボタンに出ていた縮尺（1/50 など） */
  scaleText: string;
  /** 計測の色 */
  color: string;
  /** 体積の高さ（mm） */
  height: number;
  /** 記録した時刻 */
  time: number;
  /**
   * I-108（D-165）：K が使えず K の予定なしで読み直したとき、表示していない図形（一部未表示で外れた図形）に乗った点を含む記録。
   * 値と内訳は一覧とコピーに残すが、図面の上には出さず（札・形を描かない）、押しても図面を動かさない（誤った位置・図形へつなぎ直さない）
   */
  outside?: boolean;
  /** 作業4：「読めた所だけ」で開いた図面（図面の一部だけ）での計測。一覧とコピーに書く */
  partial?: boolean;
  /** 記録を端末に残す（records/）ときだけ付く：1 件ずつの見分け・名前・丸める前の値と、測った人の欄（使うのは段階 B から） */
  uid?: string;
  name?: string;
  raw?: number;
  by?: string;
  byNo?: number;
  byId?: string;
  /** 受け取った記録・いまの図面の上で位置を確かめられない・記録したときの DXF の単位と縮尺（段階 B） */
  got?: boolean;
  unsure?: boolean;
  unit?: string;
}

/** 覚えておける記録の数 */
const MAX_RECORDS = RECORDS_MAX;
/** 記録の札を押したとみなす、札の中心からの距離（CSS ピクセル） */
const RECORD_HIT = 22;
/**
 * 記録へ図面を動かすときに見せる枠の最小の大きさ（図面座標＝用紙上の mm）。
 * 短い距離や 1 本の線の記録を、図面のどこか分からないほど拡大しないように
 */
const RECORD_MIN_SIZE = 60;
/** DXF は用紙の大きさが分からないので、図面の長い辺に対する割合で最小の大きさを決める（A1 の用紙なら 60mm ほど） */
const RECORD_MIN_DXF = 0.07;
/** 記録の大きさの何倍の範囲を見せるか（まわりの様子が分かるように） */
const RECORD_ROOM = 2.2;

const MODE_NAME: Record<MeasureMode, string> = { length: '距離', area: '面積', volume: '体積', angle: '角度' };

/** レイヤの表示の変更の履歴の 1 段。そのときのレイヤの状態と、見ていた図形 */
interface LayerStep {
  layers: LayerSnapshot;
  selected: number;
  /** そのとき図面ごとの記録に残していた状態（属性からの一時的な変更の前の状態）。null なら layers をそのまま記録していた */
  saved: LayerSnapshot | null;
}

/** レイヤの表示の変更を覚えておく数 */
const LAYER_HISTORY = 50;
/** 色の表示の戻る・進むで覚える回数（D-206 2-6） */
const COLOR_HISTORY = 200;

/** 開けるファイルの大きさの上限。実際の図面は数 MB で、画像を同梱した図面でも十分に収まる */
const MAX_FILE_BYTES = 200 * 1024 * 1024;
/**
 * この版で開く図面の形式。iOS アプリは NATIVE_FORMATS（1.1 は .jww だけ）、Web 版は DXF・SXF も。
 * 開発中（npm run dev と e2e）だけは、?native-formats を付けるとアプリと同じ制限で確かめられる（本番の build では消える）
 */
const OPEN_FORMATS = isNative || (import.meta.env.DEV && new URLSearchParams(location.search).has('native-formats'))
  ? NATIVE_FORMATS : WEB_FORMATS;
/** 開く図面の拡張子（.jww・.dxf …） */
const OPEN_EXTS = OPEN_FORMATS.map((f) => `.${f}`);
/** アプリに入れた見本の図面の、表示する名前 */
const SAMPLE_NAME = '見本（累進寸法の平面図）.jww';

/** 解析をあきらめるまでの、画面が見えていた秒数 */
const LOAD_TIMEOUT_S = 60;

/**
 * 図面を開き始めてから最初に描き終えるまで置いておく印（中身は図面の名前）。
 * 次に起動したときに残っていれば、開いている途中でアプリが終わった（落ちた）ことが分かる
 */
const OPENING_KEY = 'jww-viewer:opening';

/** 開いている途中の印。source は、iOS アプリで渡された図面ならその写しの印（native.ts の incomingId） */
interface OpeningMark {
  name: string;
  source?: string;
}

/**
 * 開いている途中の印を置く。null なら消す（使えない環境では何もしない）。
 * 渡された図面でなければ、1.4 までと同じく名前だけを置く（更新の前後で同じ印として読めるように）
 */
function markOpening(mark: OpeningMark | null): void {
  try {
    if (mark === null) localStorage.removeItem(OPENING_KEY);
    else localStorage.setItem(OPENING_KEY, mark.source ? JSON.stringify(mark) : mark.name);
  } catch {
    // 印を置けなくても開くことはできる
  }
}

/** 段階の記録に使う形式の番号（1:JWW 2:DXF 3:SXF 4:ZIP 0:そのほか） */
function formatCode(f: DetectedFormat | null): number {
  if (f === 'jww') return 1;
  if (f === 'dxf' || f === 'dxfb') return 2;
  if (f === 'sfc' || f === 'p21') return 3;
  if (f === 'zip') return 4;
  return 0;
}

/** 描画用データ（GPU へ送る配列）のバイト数の目安 */
function sceneBytes(scene: Scene): number {
  let n = 0;
  for (const v of Object.values(scene)) if (ArrayBuffer.isView(v)) n += v.byteLength;
  return n;
}

/** 確かめ用の記録：端末の保存の使用量と上限の目安（MB、分かる範囲。WebKit が教える値で、端末の空きそのものではない） */
function logStorage(): void {
  try {
    void navigator.storage?.estimate?.().then((e) => stage('storage', mb(e.usage ?? 0), mb(e.quota ?? 0))).catch(() => {});
  } catch {
    // 分からなければ記録しない
  }
}

/** 確かめ用の画面（checkui.ts）。確かめ用の版で初めて図面情報を開いたときに読み込む */
let checkUi: typeof import('./checkui.ts') | null = null;

/** バイト数を「195.3 MB」「512 KB」に */
function formatBytes(n: number): string {
  if (!(n > 0)) return '—';
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(n / 1024)).toLocaleString()} KB`;
}

/** 前に開いている途中で終わった図面。無ければ null */
function openingMark(): OpeningMark | null {
  let raw: string | null;
  try {
    raw = localStorage.getItem(OPENING_KEY);
  } catch {
    return null;
  }
  if (raw === null) return null;
  if (raw.startsWith('{')) {
    try {
      const v = JSON.parse(raw) as Partial<OpeningMark>;
      if (typeof v.name === 'string') return { name: v.name, source: typeof v.source === 'string' ? v.source : undefined };
    } catch {
      // 名前として読む
    }
  }
  return { name: raw };
}

/** 欠けた図形の種類の呼び名（一部未表示の内訳） */
const MISSING_KIND_NAMES: Record<MissingKind, string> = {
  block: '部品（ブロック）の配置',
  dim: '寸法',
  line: '線',
  arc: '円・円弧',
  polyline: '折れ線・曲線',
  solid: 'ソリッド（塗り）',
  hatch: 'ハッチング',
  text: '文字',
  point: '点',
  other: 'その他の図形',
};

/** 欠けた原因（当たった上限）の説明 */
const MISSING_CAUSES: Record<MissingCause, string> = {
  entities: `図形の数が上限（${MAX_ENTITIES.toLocaleString()} 個）に達しました`,
  lines: `線分の数が上限（${(MAX_LINE_FLOATS / 4).toLocaleString()} 本）に達しました`,
  tris: `塗りの三角形の数が上限（${(MAX_TRI_FLOATS / 6).toLocaleString()} 枚）に達しました`,
  texts: `文字の数が上限（${MAX_TEXTS.toLocaleString()} 個）に達しました`,
  expansions: `部品を展開した回数が上限（${MAX_EXPANSIONS.toLocaleString()} 回）に達しました`,
  depth: `部品の入れ子が ${MAX_DEPTH} 段を超えました`,
  budget: '線のデータの量が、アプリで扱える予算（GPU の線データ 140MB・本体の線分 500 万本相当）に達しました',
  broken: '図形のデータがこわれています（位置や大きさに、図面では使えない値が入っています）',
  nodef: '部品のデータがこわれています（中身が見つからないか、自分自身を呼び出しています）',
  cutoff: 'ファイルが途中で切れているか、途中からこわれているため、読めた所だけを表示しています',
  entitiesHard: `図形の数が安全のための上限（部品の中も合わせて ${MAX_ENTITIES_HARD.toLocaleString()} 個）に達しました`,
};

/** 計測で、一部未表示の図面だと知らせる文 */
const MISSING_MEASURE_NOTE = '⚠ この図面は一部未表示です。表示していない図形には吸着しないので、その位置は測れません';
/** 作業4：「読めた所だけ」の図面で、最初に測り始めたときの文 */
const PARTIAL_MEASURE_NOTE = '⚠ 図面の一部だけを表示しています。測れるのは、縮尺と位置を確かめられた図形だけです。大事な寸法は、元の図面で確かめてください';
/** 作業4：「読めた所だけ」の図面で、測れない所を指したときの文 */
const PARTIAL_FREE_NOTE = '図面の一部だけを表示しているあいだは、確かめられた図形の端・交点・線の上だけ測れます。何もない所や、こわれた所に近い図形は測れません';
const PARTIAL_SCALE_NOTE = 'この図形の縮尺を確かめられないので、測れません（図面がこわれているため）';
/** 選んだ列が一部欠けているときの文 */
const RUISHIN_BROKEN_NOTE = '⚠ この列は、表示していない寸法とつながっています（⚠ の所の先）。累計は列の全体ではありません';
/** 累進寸法で、一部未表示の図面だと知らせる文 */
const MISSING_RUISHIN_NOTE = '⚠ この図面は一部未表示です。寸法が欠けている可能性があります';

/** 途中までしか読めなかった図面の、読めた所の説明（作業4）。ファイルに書いてある数があり得ない値なら、読めた数だけを出す */
function cutText(c: JwwCut): string {
  const sane = c.count >= c.read && c.count <= 10_000_000;
  const shapes = sane ? `図形 ${c.count.toLocaleString()} 個のうち ${c.read.toLocaleString()} 個まで` : `図形 ${c.read.toLocaleString()} 個まで`;
  // 部品の中身は図形の並びの後ろにあるので、図形の途中で切れると 1 つも読めない
  const parts = c.defCount < 0 ? '。部品の中身は読めていません（部品は表示されません）'
    : c.defCount <= 1_000_000 ? `、部品の中身 ${c.defCount.toLocaleString()} 種類のうち ${c.defs.toLocaleString()} 種類まで` : `、部品の中身 ${c.defs.toLocaleString()} 種類まで`;
  return `読めた所：${shapes}${parts}`;
}

/** こわれた図形のある図面の案内に出す内訳（作業4） */
function brokenText(m: MissingReport): string {
  const parts = (Object.keys(MISSING_KIND_NAMES) as MissingKind[])
    .map((k) => [MISSING_KIND_NAMES[k], (m.none[k] ?? 0) + (m.part[k] ?? 0)] as const)
    .filter(([, n]) => n > 0).map(([name, n]) => `${name} ${n.toLocaleString()} 個`);
  if (m.uncounted) parts.push('ほかにも、種類の分からない欠けがあります');
  return `表示できない・一部が欠ける図形：${parts.join('、')}`;
}

/** 一部未表示の内訳（数えた数だけを出し、推測した数は出さない） */
function missingDetail(m: MissingReport, trust?: JwwTrust, badGroups = ''): string {
  // 作業4：図面のデータの側の理由（こわれた図形・途中まで）があるか、量の上限にも当たっているか
  const damaged = m.causes.some(isDamageCause);
  const limited = m.causes.some((c) => !isDamageCause(c));
  const rows: string[] = [];
  if (m.cut) rows.push(`<li><span>${escapeHtml(cutText(m.cut))}</span></li>`);
  const order = Object.keys(MISSING_KIND_NAMES) as MissingKind[];
  for (const k of order) {
    const none = m.none[k] ?? 0;
    const part = m.part[k] ?? 0;
    const name = MISSING_KIND_NAMES[k];
    if (none > 0) {
      rows.push(`<li><span>${name}：まったく表示していない</span><span class="n">${none.toLocaleString()} 個</span></li>`);
    }
    if (part > 0) {
      const what = damaged ? '一部を表示していない' : k === 'dim' ? '線が欠けている（数字は表示）' : k === 'block' ? '中身の一部を表示していない' : '線の一部を表示していない';
      rows.push(`<li><span>${name}：${what}</span><span class="n">${part.toLocaleString()} 個</span></li>`);
    }
  }
  if (m.deep > 0) {
    rows.push(`<li><span>入れ子が深すぎて出していない部品の配置（部品の中の配置も 1 つずつ数えています）</span><span class="n">${m.deep.toLocaleString()} 個</span></li>`);
  }
  const notes: string[] = [];
  if (trust) {
    if (trust.doubtful > 0) {
      notes.push(`読めた図形 ${trust.total.toLocaleString()} 個のうち ${trust.doubtful.toLocaleString()} 個は、こわれた所の近くにあって位置を確かめられないため、表示だけして、吸着・計測・累進寸法には使いません。`);
    }
    const bad = badGroups ? `縮尺を確かめられないレイヤグループ（${badGroups}）の図形も、計測・累進寸法には使いません。` : '';
    if (bad) notes.push(bad);
    notes.push('値が別の値に変わっていても、見分けられないことがあります。施工に使う数値は、必ず元の図面で確かめてください。');
  }
  if (m.uncounted) notes.push('ほかにも、種類と数を数えられなかった欠けがあります。');
  const causes = m.causes.map((c) => `<li><span>${MISSING_CAUSES[c]}</span></li>`).join('');
  const dimNumbers = (m.part.dim ?? 0) > 0
    ? '<li><span>寸法：線が出ていない寸法の数字は、黄色で前に ⚠ を付けて表示しています。どこからどこまでの寸法かは分かりません。</span></li>'
    : '';
  return [
    `<p class="missing-lead">この図面は、${damaged
      ? `${m.cut ? 'ファイルの途中までしか読めなかった' : '図形のデータの一部がこわれている'}${limited ? 'ことと、アプリで扱える量の上限に当たったこと' : ''}`
      : 'アプリで扱える量の上限に当たった'}ため、一部の図形を表示していません。`,
    '表示していない図形は、画面に出ず、吸着・計測・累進寸法にも使われません。図面のファイルそのものは変わっていません。</p>',
    '<div class="missing-head">表示していない図形（いちばん外側の図形ごとの数。部品と寸法は、中身ごと 1 つと数えます）</div>',
    `<ul class="missing-list">${rows.join('')}</ul>`,
    notes.map((n) => `<p class="missing-note">${n}</p>`).join(''),
    '<div class="missing-head">原因</div>',
    `<ul class="missing-list">${causes}</ul>`,
    '<div class="missing-head">使うときの注意</div>',
    '<ul class="missing-list">',
    '<li><span>計測・吸着：表示していない図形には吸着しないので、その位置は測れません。</span></li>',
    '<li><span>累進寸法：線を表示していない寸法は使いません。欠けた寸法とつながっている列は「一部欠け」として、',
    '値を黄色で書き、欠けた所に ⚠ を付けます。その列の累計は列の全体ではありません。施工に使う数値は、元の図面で確かめてください。</span></li>',
    dimNumbers,
    '</ul>',
  ].join('');
}

/**
 * 開いている途中でアプリが終わったときの知らせ。原因は分からないので決めつけず、考えられることと、できることだけを書く
 * （終わったのが図面のせいとは限らない。利用者がアプリを閉じた・端末が再起動したなどでも残る）
 */
function interruptedNote(name: string, canRetry: boolean): string {
  return `前回「${name}」を開いている途中でアプリが終了したため、自動では開いていません。`
    + '図面がとても大きい場合などに起こることがあります。ほかのアプリを閉じてから、'
    + (canRetry ? 'もう一度お試しください。' : '「図面を開く」から開き直してください。');
}

/** 大きさと先頭のバイト列（DETECT_BYTES まで）から、開けないファイルならその理由を返す（開けそうなら null） */
function rejectReason(size: number, head: Uint8Array, name: string): string | null {
  if (size > MAX_FILE_BYTES) {
    return `ファイルが大きすぎます（${Math.round(size / 1024 / 1024)}MB。${MAX_FILE_BYTES / 1024 / 1024}MB まで開けます）`;
  }
  return unsupportedReason(detectFormat(head, name), OPEN_FORMATS);
}

/** 解析の前の仮置きを待つ長さ。過ぎたら、これまでどおり開けてから保存する */
const PENDING_TIMEOUT_MS = 30_000;

/** p が ms のうちに決着しなければ投げる */
function within<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = window.setTimeout(() => reject(new Error('時間切れ')), ms);
    p.then((v) => { clearTimeout(t); resolve(v); }, (e: unknown) => { clearTimeout(t); reject(e); });
  });
}

/**
 * I-108（D-165）：K が使えず同じ図面を K の予定なしで読み直すときに、計測・累進の状態を持ち越す控え（端末には書かない）。
 * 読み直した図面は、前の図面の頭の部分（図形の番号が同じ）なので、表示している図形に乗った点はそのまま使える
 */
interface NoKCarry {
  key: string | null;
  name: string;
  entities: number;
  scales: Float64Array;
  view: View;
  points: MeasurePoint[];
  records: MeasureRecord[];
  nextRecordNo: number;
  focusNo: number | null;
  seenFrom: SeenFrom | null;
  measureScale: number;
  manualScale: boolean;
  /** 起点の覚え（I-123：寸法 1 本ずつの見分けで持つので、読み直した図面の列にも当てられる） */
  originMems: OriginMemory[];
  /** 選んでいた列（覚えと同じ形。起点は使わない） */
  active: OriginMemory | null;
  ruishinOn: boolean;
}

/** 手放した前の図面の控え（G改） */
interface Released {
  key: string;
  name: string;
  sample: boolean;
  size: number;
  info: LoadedInfo;
  /** 手放したときの計測の縮尺（DXF で選んだ単位・縮尺を入れたもの） */
  scales: Float64Array;
  /** 図形と線分の数（出し直したものが同じ中身かを確かめる） */
  entities: number;
  lineFloats: number;
  /** K の予定なしで読んだ図面（段階 A-3。出し直すときも同じ読み方にする） */
  noK: boolean;
  /** 作業4：「読めた所だけ」で開いた図面（出し直すときも同じ読み方にする。端末に写しがあれば、はじめに選んだとおり聞かずに開く） */
  partial?: boolean;
  /** I-006 の試作：端末に取っていない図面を、確かめたうえで手放した（出し直せない） */
  lost?: boolean;
}

/**
 * 手放した図面を出し直せなかったときに、その図面の計測・累進の状態を取っておく控え（端末には書かない）。
 * 出し直せないことを理由に計測の記録を消さないため。同じ図面（同じ中身）を開き直したら当て直し、
 * ほかの図面を開いたら、これまでと同じく「前の図面の計測の記録は消えました」と知らせて手放す
 */
interface Kept {
  key: string;
  /** 記録を残している図面の見分け（残していなければ null） */
  recId: string | null;
  name: string;
  entities: number;
  lineFloats: number;
  scales: Float64Array;
  view: View;
  points: MeasurePoint[];
  records: MeasureRecord[];
  nextRecordNo: number;
  focusNo: number | null;
  seenFrom: SeenFrom | null;
  measureScale: number;
  manualScale: boolean;
  chains: Chain[];
  chainKey: string | null;
  origins: Map<number, Origin>;
  originPast: OriginStep[];
  originFuture: OriginStep[];
  originMems: OriginMemory[];
  ruishinOn: boolean;
  activeChain: number;
}

const el = <T extends HTMLElement>(id: string): T => {
  const node = document.getElementById(id);
  if (!node) throw new Error(`要素が見つかりません: ${id}`);
  return node as T;
};


/** 読み込み中の案内文（段階5-14）。実際の段階に合わせて切り替える */
const LOADING_TEXT = {
  file: 'ファイルを読み込み中…',
  parse: '図面データを解析中…',
  measure: '計測機能を準備中…',
  show: '図面を表示中…',
} as const;

/**
 * 画面が 1 こま描かれるのを待つ（案内文を替えたあと、画面の側の重い処理の前に、その文を見せるため）。
 * 裏へ回っていると描かれないので、少し待っても描かれなければ先へ進む
 */
function nextPaint(): Promise<void> {
  return new Promise((resolve) => {
    let done = false;
    const go = (): void => {
      if (done) return;
      done = true;
      resolve();
    };
    requestAnimationFrame(() => window.setTimeout(go, 0));
    window.setTimeout(go, 100);
  });
}

/**
 * 確かめ用の「ふだんの開き方で比べる」が、その 1 回の読み込みだけに渡す形（本命＝第2段階＋3-1＋3-2）。
 * どこにも置いておかない（読み込み 1 回ごとの引数だけ）ので、ほかの読み込みには届かない
 */
export type CheckMode = CpuMode;

/**
 * 確かめ用の比べる検査が始めた読み込みだけの止め所（自動検査が、解析の前・吸着の索引の前後で止めて、中止や別の図面を試すため）。
 * ふだんの読み込みでは呼ばない。__lcHook が無ければ何もしない（待たない）
 */
function checkHook(at: string): Promise<unknown> | null {
  const h = (window as unknown as { __lcHook?: (at: string, no: number) => unknown }).__lcHook;
  const r = h ? h(at, -1) : null;
  return r instanceof Promise ? r : null;
}

/** 吸着の索引を作る。何段かの升目（3-1）は開発用の切り替えで入れたときだけ（既定は今の 1 段の升目） */
function buildSnapIndex(scene: Scene, s5: Stage5 = stage5()): SnapIndex {
  snapTable.levels = s5.snapLevels;
  snapTable.curves = s5.snapCurves;
  try {
    return new SnapIndex(scene);
  } finally {
    // 索引の作り方の設定は、作り終えたらふだんの形に戻す（比べる検査が渡した形を、ほかの索引作りに残さない）
    const now = stage5();
    snapTable.levels = now.snapLevels;
    snapTable.curves = now.snapCurves;
  }
}

export class App {
  renderer: Renderer;
  private textLayer: TextLayer;
  private overlay: Overlay;
  private worker: Worker | null = null;

  scene: Scene | null = null;
  info: LoadedInfo | null = null;
  /**
   * 最近開いた図面（新しい順）。「ファイル」を押したその場でファイルの選択を出せるよう（iOS は押した直後でないと出せない）、
   * 読み込み・保存のたびに先に読んでおく
   */
  recent: RecentFile[] = [];
  /** 開いた ZIP に図面がいくつも入っていたときの、選んでもらう図面 */
  private zipChoices: ZipEntry[] = [];
  /** 表示している図面の、最近の一覧での鍵（名前と中身から作る）。同じ名前の別の図面と取り違えずに「表示中」を付ける */
  shownKey: string | null = null;
  /** 表示している図面の大きさ（バイト）と、アプリに入れた見本か。次の図面を開くとき、前の図面を手放すかを決めるのに使う */
  shownSize = 0;
  /** 確かめ用の記録：いまの図面を開き終えた時刻（0 ならまだ） */
  private shownAt = 0;
  /** 確かめ用（D-165）：いまの図面を選んでから描き終えるまでの時間（ms）。K が使えず読み直したときは読み直しの分も足す */
  lastOpenMs = 0;
  private openStartAt = 0;
  shownSample = false;
  /** 表示中の図面を K の予定なしで読んだ（段階 A-3：K が使えなかったので読み直した） */
  private shownNoK = false;
  /** K の予定なしで読み直している図面の鍵（同じ図面で繰り返さない）と、読み直したことを開き終えたときに知らせる印 */
  private noKReloadKey: string | null = null;
  private noKNote = false;
  /**
   * 開いた直後に K が使えなかったとき、開いたときの図面のバイト列（端末への保存に使っているもの）。読み直しは保存が済むのを待ってから
   * これを使う（保存の途中に端末の写しを読み出すと、まだ無いことがあるため。写しを作らずに同じ配列を使う）
   */
  private noKBuffer: ArrayBuffer | null = null;
  /** いまの読み込みの決着（端末への保存が済むか、失敗・中止した） */
  private loadSettled: Promise<void> = Promise.resolve();
  /**
   * 次の図面を解析するあいだ手放している、前の図面の控え（G改）。図面のデータ以外（拡大位置・レイヤ・計測・累進など）は
   * App にそのまま残っている。開けなかったら、端末の写しから出し直してこれらを当て直す
   */
  private released: Released | null = null;
  /** 出し直せなかった図面の計測・累進の控え（Kept） */
  private kept: Kept | null = null;
  /** I-108（D-165）：K の予定なしで読み直す間の、計測・累進の状態の控え */
  private noKCarry: NoKCarry | null = null;
  /** いま進めている読み込み（前の図面の出し直しも）。無ければ null。ほかの読み込みに替わったかを見分ける */
  active: object | null = null;
  /** いま解析している作業場を打ち切る */
  private abortParse: (() => void) | null = null;
  /** 一覧から外した直後の図面と、外す前の行の位置。一覧を閉じるまで「元に戻す」で戻せる */
  private undoRemove: { removed: RemovedRecent; index: number } | null = null;
  /** 図面を読み込み始めた回数。前回の図面を出し直す前に、ほかの図面が開かれていないかを見る */
  loadSeq = 0;
  /**
   * 選んだ直後に読み込み中を出して、ファイルを読み出している途中の番号（beginEarlyLoading の番号。無ければ 0）。
   * 大きな図面を 2 つ同時に読み出してメモリを押し上げないよう、読み出し中に選ばれた図面は pendingOpen に預け、
   * 読み出しが終わってから開く
   */
  private earlyReading = 0;
  /**
   * I-105：読み出し中に利用者が選んだ図面（いちばん新しい 1 つだけ）。読み出しが終わったら、読み出したものは開かずにこちらを開く
   * （利用者が最後に選んだ図面を優先する。前は読み出し中の選択を捨てていたので、続けて選ぶと古いほうが開いたり、
   * 古いほうが開けずに前の図面に戻ったりした）
   */
  private pendingOpen: (() => void) | null = null;
  /** いま読み出している図面の見分け（最近の一覧の鍵、選んだファイルの名前・大きさ・日時）。同じ図面をまた選んだら預けない */
  private earlyId = '';
  /**
   * I-105：開けなかったので前の図面を出し直すところで、利用者が選んだ別の図面を読み出している途中だった。
   * 出し直しは始めずに（選んだ図面を優先）ここに預け、選んだ図面が開けなかったときだけ出し直す。値は開けなかった理由
   */
  private restoreAfterPick: string | null = null;
  /** 読み込み中の図面の決着を、待っている側（渡された図面の写しの片付け）へ知らせる */
  private loadSettle: () => void = () => {};
  /** 読み込み中の案内文（いまの段階）。受け取り中の知らせのあとで案内文を戻すのに使う */
  private loadingPhase: string = LOADING_TEXT.file;
  /**
   * 起動時に渡されたが、前回その図面を開いている途中でアプリが終わっていたので、自動では開かずに止めている図面。
   * 「もう一度開く」で開き、ほかの図面を開けたら写しを片付ける
   */
  private heldIncoming: { name: string; retry: () => Promise<boolean>; discard: () => Promise<void> } | null = null;
  /** 一部未表示の図面で、計測・累進の注意をこの図面で出したか（図面ごとに 1 回ずつ） */
  /** 上のバーに「図面の一部だけです」を出している（作業4） */
  private partialMark = false;
  private missingNoted = { measure: false, ruishin: false };
  /** 開いている途中の印を置いた読み込みの番号。印を消すのは、いちばん新しい読み込みが終わったときだけ */
  private openingId = 0;
  snapIndex: SnapIndex | null = null;

  view: View = { cx: 0, cy: 0, zoom: 1 };
  dpr = 1;
  cssW = 0;
  cssH = 0;
  private lastDpr = 0;
  /** 画面の上と左右の安全領域（CSS ピクセル）。上はステータスバー、左右は横向きでノッチやダイナミックアイランドのある側 */
  private safeTop = 0;
  private safeLeft = 0;
  private safeRight = 0;

  private points: MeasurePoint[] = [];
  /** 水平・垂直に拘束して測る */
  private ortho = true;
  /** つまんで動かしている計測点。null なら新しい点を置く */
  private dragIndex: number | null = null;
  /** 拘束の基準点と向き。表示用に覚えておく */
  private constraint: { x: number; y: number; axis: Axis } | null = null;
  private measureScale = 1;
  private manualScale = false;
  /** 計測の色・種類（距離・面積・体積）・体積の高さ。端末ごとの好みとして次回も使う */
  private measurePrefs: MeasurePrefs = loadMeasurePrefs();
  /** 値の段が出た時刻。出た直後に続けて押したタップで、戻す・消去が押されないようにする */
  private topShownAt = 0;
  /** 戻す・消去で点がなくなったあと、値の段をしまうまでのタイマー */
  private idleTimer = 0;
  /**
   * 「すべて消去」で消した点と、消したときの図面・計測の種類。次に点を置く・種類を変える・別の図面を開く・
   * DXF の単位や縮尺を変えるまでは「元に戻す」で戻せる。戻したら空にする（二度は戻さない）
   */
  private cleared: { points: MeasurePoint[]; drawing: number; mode: MeasureMode } | null = null;
  /** 開いた図面の通し番号（onLoaded のたびに増やす）。消した点を別の図面に戻さないために使う */
  private drawingNo = 0;
  /** 色の一覧を閉じるために図面に触れた。このタップでは点を置かない */
  private swallowTap = false;
  /** 高さの窓を、ほかの種類から体積に切り替えるために開いている。高さを決めたときに体積にする */
  private heightSwitch = false;

  /** 計測の記録（記録した順）。別の図面を開くと消える */
  private records: MeasureRecord[] = [];
  /** 確かめ用の K の検査（円の描き方の比べ）：動いている間の持ち手と、最後の結果の文 */
  k2Ctl: K2Control | null = null;
  k2Text = '';
  /** 確かめ用の「ふだんの開き方で比べる」：動いている間の持ち手、検査が自分で開き直している最中か、最後の結果の文 */
  lcCtl: K2Control | null = null;
  lcLoading = false;
  /** 比べる検査が開き直している読み込み（中止・時間切れのとき、その読み込みだけを取りやめるため） */
  lcTok: object | null = null;
  /** 取りやめた読み込み（loadSteps は次の区切りで手を引き、前の図面を出し直す） */
  private cancelled = new WeakSet<object>();
  /** 直近の load() が始めた読み込み（中身を確かめて断ったときは null） */
  lastMe: object | null = null;
  /** 開き直しの時間切れ（ms）。自動検査で短くできるよう欄にしてある */
  lcTimeoutMs = 180000;
  /** 後片付けで、進めている読み込みが終わるのを待つ上限（ms）。待ちきれなければ「確かめられなかった」と出す */
  lcIdleMs = 180000;
  lcText = '';
  /** 確かめ用の「まとめて比べる」：動いている間か、最後の結果の文 */
  allRunning = false;
  allText = '';
  /** 確かめ用の欄に出している知らせ（図面情報を書き直しても消えないように） */
  checkSayText = '';
  /** 直近の読み込みで吸着の索引を作った時間（ms。確かめ用の比べで使う） */
  lastIndexMs = 0;
  /** いちばん最近、画面側で「全体」の範囲を求め直した時間（ms。確かめ用の検査で表示完了までの内訳を出すため。D-138） */
  lastFitMs = 0;
  lcRuns = 0;
  /** 表示中の図面を、CPU 本命の切り替えをどの形にして開いたか（確かめ用の比べの後片付けで、ふだんの形に戻ったかを見る） */
  shownMode: CpuMode | null = null;
  allStopped = false;
  /** 次に記録するときの番号 */
  private nextRecordNo = 1;
  /** 記録を端末に残す（切のビルドでは null。1.6.1 と同じく、図面を替えると消える） */
  private readonly recStore: RecordsSession | null = REC_STORE ? new RecordsSession(this.recordsHost()) : null;
  /** 記録の一覧・名前・残した図面の一覧（端末に残すときだけ） */
  private readonly recPanel: RecordsPanel | null = this.recStore ? new RecordsPanel(this.panelHost(), this.recStore) : null;
  /** 記録を見ているあいだの帯（端末に残すときだけ） */
  /** 共有（渡す・受け取る）。端末に残さない形では使わない */
  private readonly shareUi: ShareUi | null = this.recStore ? new ShareUi(this.shareHost(), this.recStore) : null;
  private readonly viewBar: ViewBar | null = this.recStore ? new ViewBar({ step: (by) => this.stepRecord(by), remove: () => this.recPanel?.removeShown(), undo: () => this.recPanel?.undo() }) : null;
  /** 押して見せている記録の番号。null なら無し */
  private focusNo: number | null = null;
  /** 見ていて消した記録（帯に「消しました・元に戻す」を出しているあいだ）。無ければ null */
  private gone: { no: number; text: string } | null = null;
  /** 記録を見始める前の表示（見ていないときは null） */
  private seenFrom: SeenFrom | null = null;
  /** 記録へ動かしたときの表示。画面の向きが変わったとき、指で動かしていなければ合わせ直す */
  private focusView: View | null = null;
  /** 図面に記録の札を出す */
  private showBadges = true;
  /** ファイルの選択を出す前に、記録が消えることを確かめてある（選んだのが ZIP で、中から選ぶときに聞き直さない） */
  private pickAgreed = false;
  /** 一覧に並べた ZIP の中の図面は、記録が消えることを確かめてから開いたもの */
  private zipAgreed = false;
  /** 確かめる窓で「消す」などを押したときにすること。窓を出していなければ null */
  private confirmAction: (() => void) | null = null;
  /** 確かめる窓を「やめる」で閉じたときにすること（無ければ何もしない） */
  private confirmCancel: (() => void) | null = null;
  /** I-006 の試作：前の図面を先に閉じてよいかを聞いているあいだだけある。別の読み込みが始まったら呼んで、窓を閉じる */
  private dropAsk: (() => void) | null = null;
  /** 確かめる窓を出した時刻。出した直後に続けて押したタップで、危険なボタンが押されないようにする */
  private confirmShownAt = 0;

  /** 背景の白黒。端末ごとの好みとして次回も使う */
  display: DisplaySettings = loadDisplay();
  /** 隠している色グループ（scene.groups の添字） */
  hiddenGroups = new Set<number>();
  /** レイヤグループ・レイヤの表示状態 */
  layers = new LayerVisibility();
  /**
   * レイヤの表示の変更（レイヤ一覧での切り替えと、属性からのレイヤだけ表示・隠す・反転）の履歴。
   * 属性の見出しとレイヤ一覧の見出しの戻る・進むで行き来する
   */
  /** 色の表示の履歴（隠した色の番号の並び）。レイヤの履歴とは別。図面ごと（開くたびに空にする） */
  private colorPast: number[][] = [];
  private colorFuture: number[][] = [];
  private layerPast: LayerStep[] = [];
  private layerFuture: LayerStep[] = [];
  /**
   * 属性からの一時的な変更をしているあいだ、その前の状態。図面ごとの記録にはこちらを残す。
   * null ならいまの表示をそのまま記録する（レイヤ一覧で変えると、そのときの表示が記録になる）
   */
  private layerSaved: LayerSnapshot | null = null;
  /** 反転を続けて押す前の状態。反転で同じ見え方に戻ったら、グループの持ち方まで元どおりにするのに使う */
  private invertOrigin: LayerSnapshot | null = null;
  /** レイヤ一覧で開いているグループ */
  private expandedGroups = new Set<number>();
  /** いま見えている色番号とレイヤ（1 なら表示）。図形を拾うときに見えないものを除く */
  colorVisible: Uint8Array = new Uint8Array(0);
  layerMask: Uint8Array = new Uint8Array(256).fill(1);

  /** タップで累進寸法の列を選ぶか、計測点を置くか、図形の属性を見るか */
  private tool: Tool = 'measure';

  // ---- 累進寸法 ----
  /** 累進寸法に直した列（図面を開いたときに拾う） */
  private chains: Chain[] = [];
  /** 列を作ったときの、見える色・レイヤ（変わったら作り直す）。null なら未作成 */
  private chainKey: string | null = null;
  /** 列の id ごとの起点 */
  private origins = new Map<number, Origin>();
  /**
   * 起点を動かした履歴（計測の「戻す」と同じく、1 つずつ前に戻せる）。
   * 1 回の操作で足した起点の覚え（ruishin/memory.ts）を持つ。戻すとその覚えを外し、進むと足し直す。
   * 列が隠れていても覚えは外れる・足されるので、表示に戻したときに正しい起点になる（I-121）
   */
  private originPast: OriginStep[] = [];
  /** 戻した起点の操作（「進む」でやり直す）。新しく起点を動かしたら捨てる */
  private originFuture: OriginStep[] = [];
  /**
   * 起点の覚え（I-123）。起点を動かす・戻すたびに 1 つ足し、列を作り直すたびに今の列へ当て直す
   * （寸法線だけでなく寸法 1 本ずつで見分けるので、同じ寸法線の別の列の起点を取り違えない。図面を開くたびに空にする）
   */
  private originMems: OriginMemory[] = [];
  /** 覚えの順番（大きいほど新しい。アプリを使っているあいだ増え続ける） */
  private originSeq = 0;
  /** 列の id ごとの、寸法 1 本ずつの見分け（列を作り直したら空にする） */
  private chainSigCache = new Map<number, SpanSig[]>();
  /** 累進のパネルを最後に書いたときの「選べるか・動かせるか」 */
  private panelOpKey = '';
  /** 累進寸法で表示する（元の寸法値を隠して累進の値を描く）。切ると元の寸法のまま */
  private ruishinOn = false;
  /** 選んでいる列の id。-1 なら無し */
  private activeChain = -1;
  /** 起点を動かしている列の id。-1 なら無し */
  private originDrag = -1;
  /** 起点を寸法線に沿って動かす（寸法線を延ばした線と図形の交点に吸着する） */
  private alongChain = false;
  /** 属性を表示している図形（scene.entities の添字）。-1 なら無し */
  private selected = -1;
  /** 属性で長押ししている間、指の下にある図形 */
  private previewEntity = -1;
  private shapeCache: { index: number; shape: Highlight } | null = null;
  /**
   * レイヤ選択モード（レイヤ一覧を開いているあいだ）に図面で選んだ図形。その図形と、一覧の行を黄色で示す。
   * 属性の選択（selected）とは別に持ち、属性の選択は変えない。無ければ -1
   */
  private layerPick = -1;
  /** 色選択モード（「色・背景」のパネルを開いているあいだ）で選んだ図形。その線の色を強調する（D-206 2-4） */
  private colorPick = -1;
  /** 選択モードの「図形の情報」をたたんでいるか（端末ごとに覚える、最初は開く） */
  private entFolded = loadEntInfoFolded();
  /** いま描画の色の表に入れている強調の色のグループ（無ければ null） */
  private emphasisApplied: number | null = null;
  private layerPickShape: { index: number; shape: Highlight } | null = null;
  /**
   * レイヤ選択で、最後にタップした所の重なりの候補（同じレイヤは 1 つにまとめたもの）と、いま選んでいる順番。
   * 同じ所をもう一度タップすると次の候補にする。別の所のタップ・図面を動かす・表示を変えると決め直す
   */
  private overlap: { x: number; y: number; cx: number; cy: number; zoom: number; list: number[]; at: number } | null = null;
  /** レイヤ選択で長押ししているあいだ、帯に出している図形（指の下の線。無ければ -1）。長押ししていなければ null */
  private holdBarPick: number | null = null;
  /** レイヤ・表示のパネルの、指で変えた大きさ（パネルごと、縦は高さ・横は幅） */
  private panelSizes: PanelSizes = loadPanelSizes();
  /** 累進で表示しているあいだ隠している、元の寸法の数字（scene.texts の添字）。レイヤ選択では拾わない */
  private ruishinHiddenTexts: ReadonlySet<number> = new Set();
  /**
   * 見えている図形での「全体」の範囲。色・レイヤの見え方ごとに、最近のものをいくつか覚えておく
   * （レイヤを隠して戻したときなどに求め直さない）
   */
  private fitCache = new Map<string, Bounds>();
  /** 長押しを始めたときの、上下左右のバー・パネル・ツールバーの幅。拡大鏡をそこに重ねないために使う */
  private insets: Insets = { top: 52, bottom: 104, left: 0, right: 0, rail: 0, rightTop: 0 };
  /** 読み込み時に決めた既定の縮尺。「自動」に戻したときに使う */
  private defaultScale = 1;
  /** DXF で選んだ単位（$INSUNITS の番号。null なら図面の指定）と縮尺の分母。図面ごとに覚える */
  private dxfUnit: number | null = null;
  private dxfScale = 1;
  /** 今回この図面を開いてから、単位・縮尺を利用者が選んだ（残した記録の単位・縮尺で上書きしないように） */
  private dxfChosen = false;
  /** 「全体」を押す前の表示。「前の範囲」で戻す */
  private viewBeforeFit: View | null = null;
  /** 「全体」を押す前に見えていた範囲（図面座標）。全体を見ているあいだ、図面の上に囲って見せる */
  private backRect: Bounds | null = null;
  /**
   * 全体に合わせた表示（読み込んだときと「全体」を押したとき）。ここからほとんど動かしていないあいだは全体を見ているものとし、
   * 戻る先があればボタンが「前の範囲」になる
   */
  private fittedView: View | null = null;
  /** 全体に合わせたあと、見えるもの（色・レイヤ）や画面の大きさが変わって、全体の範囲が変わった */
  private fitStale = false;
  /** 全体に合わせたときの、見えている図形の範囲と画面の大きさ。全体の範囲が変わったかをこれと比べる */
  private fitBasis: { bounds: Bounds; w: number; h: number; dpr: number; rail: string } | null = null;
  /** 見えるものが変わったあと、全体の範囲が変わったかを少し待ってから確かめるタイマー */
  private fitCheckTimer = 0;
  /** いま見えている色番号とレイヤ（全体の範囲を覚えておく鍵） */
  private visibleKey = '';
  /** いま「全体」のボタンを「前の範囲」として出しているか */
  private fitBackShown = false;

  // ジェスチャ
  private pointers = new Map<number, { x: number; y: number }>();
  private pinch: { dist: number; midX: number; midY: number } | null = null;
  private downAt = 0;
  private moved = 0;
  /** 一連の操作で同時に触れた最大本数。2 本以上ならタップとして確定しない */
  private maxPointers = 0;
  private holdTimer = 0;
  private holding = false;
  private preview: SnapResult | null = null;
  /**
   * 円の 9 点（D-160）：長押し・点を動かしているあいだ保持している対象の円。
   * 大きな円の円周から中心へ指を動かす途中で、円周が吸着半径から外れても印を出し続けるため
   */
  private circleHold: SnapCircle | null = null;
  private cursor: { x: number; y: number } | null = null;
  private magnifier: MagnifierBox | null = null;
  /**
   * 拡大鏡を置いている画面の隅（I-066）。長押しをまたいで覚えておき、指がその隅の拡大鏡に近づいたときだけ変える。
   * null は隅に置けず指の近くに置いているとき（または、まだ一度も置いていないとき）
   */
  private magCorner: MagCorner | null = null;
  /** 拡大鏡を隅に置けず、指の近くに置いているところ（I-066） */
  private magNear = false;

  private frameHandle = 0;
  /** 図面を GPU へ送ったあと、最初に描き終えたら段階の記録に残す */
  private logFirstDraw = false;
  private textTimer = 0;
  /** 段階 B-2：動かすのが止まったら正確な図面を描き直すための時計 */
  private motionTimer = 0;
  /** S-1b：最後に「動いた」と見なした所（1 本指は指の位置、2 本指は中点と指の間の長さ。CSS ピクセル） */
  private motionAnchor: { x: number; y: number; d: number } | null = null;
  /** S-1：触れたときに読んだ切り替え（指を動かすたびに開発用の記録を読まない） */
  private quickSettle = false;
  /**
   * 確かめ用（D-182）：止めたかの判定の記録。動いたと見なした回数・小さな揺れとして判定を進めたままにした回数・
   * 止まって描き直した回数（時間で）・揺れの大きさの最大（CSS ピクセル）
   */
  motionStats = { moves: 0, jitters: 0, settles: 0, maxJitterPx: 0 };
  /**
   * 確かめ用（D-182）：ふだんの操作の記録（数と時間だけ。図面を開くたびに空にする）。
   * - mag：計測で拡大鏡が出ているこまの間隔（前のこまから。画面に出る速さの目安）と、拡大鏡の描き方（自分の表・画面用の表〈M-3〉・
   *   そのこまで作り終えた表〈M-2〉・全部の線）。表ができる前（全部の線）と後に分ける
   * - rotate：画面の大きさ（縦横）が変わった回数と、そのあと正確に描き直した回数・時間（描く命令＋次のこまが来るまで）
   * - settle：指を離さず止めたとき、最後に動いてから正確に描き始めるまでの待ち（S-1）と、その正確な 1 こま（描く命令＋次のこままで）
   */
  opLog = App.newOpLog();
  static newOpLog() {
    return {
      mag: { frames: [] as number[], pre: [] as number[], post: [] as number[], how: { own: 0, share: 0, finish: 0, full: 0, off: 0, reuse: 0 }, holds: 0, tile: { first: [] as number[], rebuild: [] as number[], reuse: [] as number[] }, idle: [] as number[] },
      rotate: { changes: 0, redraws: 0, ms: [] as number[] },
      settle: { waits: [] as number[], draws: [] as number[] },
    };
  }
  /** 拡大鏡のこまの間隔を測るための前のこまの時刻（拡大鏡が出ていなければ 0） */
  private magFrameAt = 0;
  /**
   * 描いてほしいと頼まれた時刻（まだ描いていない頼みのうち最初のもの）。こまは頼まれたときだけ描くので、
   * 指を止めていた間（頼みが無かった間）はこまの間隔に入れない（D-194：1 秒を超えた記録は、指を止めていた間だった）
   */
  private drawAskedAt = 0;
  /**
   * 最後の指の動きが起きた時刻（イベントの timeStamp。ほかの処理で画面の処理が詰まっていて、指の動きの処理が遅れて
   * 始まっても、起きた時刻は変わらない）。指を止めていた間を除くとき、詰まっていた分まで除かないようにする（D-195）
   */
  private inputAt = 0;
  /** 大きさが変わって、まだ正確に描き直していない（変わった時刻） */
  private rotatePending = 0;
  /** 最後に「動いた」と見なした時刻と、止まって正確に描くのを待っているか（S-1 の記録） */
  private lastRealMoveAt = 0;
  private settlePending = false;
  private hintTimer = 0;
  private hintHideTimer = 0;
  /** 図面を開いたときに出した大事な知らせと、それを出している時刻まで（performance.now） */
  private openNote = { text: '', until: 0 };

  constructor() {
    this.renderer = new Renderer(el<HTMLCanvasElement>('gl'));
    this.textLayer = new TextLayer(el<HTMLCanvasElement>('text'));
    this.overlay = new Overlay(el<HTMLCanvasElement>('overlay'));
    // 描画コンテキストが戻ったら描き直す
    this.renderer.onRestored = () => this.requestDraw(true);
    // 段階 A-3（M）：K が使えず今の描き方では予算を超える図面になったら、K の予定なしで読み直す
    this.renderer.onOverBudget = () => void this.reloadWithoutK();
    this.overlay.drawMagnifierText = (ctx, view, x, y, w, h) => this.textLayer.renderInset(ctx, view, x, y, w, h);

    this.bindUI();
    this.bindGestures();
    this.resize();
    // 図面の要素の大きさが変わったら測り直す。ホーム画面から開いたときは resize がほとんど起きず、
    // 起動直後に高さが決まり直すこともあるので、要素そのものを見張り、少し経ってからも測り直す
    const stage = el('stage');
    if (window.ResizeObserver) {
      let raf = 0;
      new ResizeObserver(() => {
        cancelAnimationFrame(raf);
        raf = requestAnimationFrame(() => this.resize());
      }).observe(stage);
    }
    window.addEventListener('resize', () => this.resize());
    window.visualViewport?.addEventListener('resize', () => this.resize());
    window.addEventListener('orientationchange', () => window.setTimeout(() => this.resize(), 300));
    // 横向きのまま逆さにしたときは大きさが変わらないので、向きの変化でも測り直す
    screen.orientation?.addEventListener?.('change', () => this.resize());
    window.addEventListener('pageshow', () => this.resize());
    window.setTimeout(() => this.resize(), 400);
    window.setTimeout(() => this.resize(), 1200);

    this.applyDisplay();
    this.buildMeasureControls();
    void this.start();
  }

  // ---------- 座標変換 ----------

  /** CSS ピクセル → 図面座標 */
  private toWorld(cssX: number, cssY: number): { x: number; y: number } {
    const px = cssX * this.dpr;
    const py = cssY * this.dpr;
    const w = this.cssW * this.dpr;
    const h = this.cssH * this.dpr;
    return {
      x: (px - w / 2) / this.view.zoom + this.view.cx,
      y: (h / 2 - py) / this.view.zoom + this.view.cy,
    };
  }

  /** 図面座標での 1 CSS ピクセル相当 */
  private worldPerCssPx(): number {
    return this.dpr / this.view.zoom;
  }

  // ---------- 読み込み ----------

  /**
   * 起動したとき。iOS アプリで「ファイル」アプリや共有メニューから図面を渡されて起動したらそれを開き、
   * そうでなければ前回の図面を出し直す。以後に渡された図面も開けるようにしておく
   */
  private async start(): Promise<void> {
    // シミュレーターの中の検査（tools/recstore-sim.sh）のビルドだけ。製品のビルドには入らない
    if (import.meta.env.VITE_RECSIM === 'on' && this.recStore) {
      const { runSimCheck } = await import('./records/simcheck.ts');
      void runSimCheck(this as unknown as SimApp, this.recStore);
    }
    // シミュレーター 2 台の間の検査（tools/nearby-sim.sh）のビルドだけ。製品のビルドには入らない
    if (import.meta.env.VITE_NEARSIM === 'on') {
      const { runNearSim } = await import('./share/nearsim.ts');
      void runNearSim(this as unknown as NearSimApp);
    }
    void this.refreshRecent();
    // ページを閉じる・読み込み直すときは、開いている途中でも落ちたのではないので印を消す（落ちたときはこれが届かない）。
    // この起動で何も開いていなければ、前に落ちたときの印はそのまま残す
    window.addEventListener('pagehide', () => {
      if (this.openingId > 0) markOpening(null);
    });
    // 前回、開いている途中で終わっていた図面（起動した時点のもの。このあと開く図面で印は置き直される）
    const interrupted = openingMark();
    // 処理の段階の記録：起動の区切りと、裏へ回った・前へ戻ったとき（強制終了の調べに使う。名前は記録しない）
    stageLaunch(interrupted !== null);
    if (CHECK_SCREEN) logStorage();
    document.addEventListener('visibilitychange', () => {
      stage(document.visibilityState === 'hidden' ? 'hidden' : 'visible');
      // 確かめ用の K の検査中に裏へ回ったら、検査を止めて検査用のデータを消す
      if (document.visibilityState === 'hidden') {
        this.k2Ctl?.stop('hidden');
        this.stopLoadCheck('hidden');
        // 段階 B-1・B-2：作りかけの表をやめ、動かす間の状態を外す（戻ったら最初の 1 こまから作り直す）
        this.renderer.pauseWork();
        this.settleMotion();
      }
    });
    window.addEventListener('pagehide', () => stage('pagehide'));
    let launched = false;
    // 渡された図面を読み取れなかったときは、前回の図面を出し直さない（読めなかった知らせがすぐ消えて、
    // 前回の図面が渡された図面のように見えないように）。前回の図面は「最近開いた図面」から開ける
    let launchFailed = false;
    try {
      launched = await listenForFiles({
        // アプリが閉じた状態から渡されたときは起動に時間がかかるので、受け取った時点ですぐ読み込み中と知らせる。
        // 読み込みを始めたものとして数え、前回の図面を読み出しているあいだに届いても、その上に最初の画面を出さない
        receiving: (name) => {
          stage('receive');
          this.loadSeq++;
          this.showLoading(name);
        },
        open: (buffer, name, source) => this.openBuffer(buffer, name, false, source),
        fail: (m) => {
          launchFailed = true;
          this.fail(m);
        },
        // 前回この写しを開いている途中で終わっていたら（WebView が読み直されると、同じ図面が起動時の URL としてまた届く）、
        // 自動では開かずに最初の画面で知らせ、開き直すかどうかを選んでもらう
        hold: (name, source, retry, discard) => {
          if (!interrupted || interrupted.source !== source) return false;
          this.heldIncoming = { name, retry, discard };
          return true;
        },
      });
    } catch {
      // 受け取れなくても起動は続ける
    }
    if (!launched && !launchFailed) await this.restoreLast();
  }

  /** 記録を端末に残す仕組み（records/session.ts）に、画面の側がすること */
  private recordsHost(): ConstructorParameters<typeof RecordsSession>[0] {
    return {
      records: () => this.records,
      setRecords: (list: LiveRecord[], nextNo) => {
        this.records = list;
        this.nextRecordNo = nextNo;
        if (!list.some((r) => r.no === this.focusNo)) this.focusNo = null;
        this.updateRecordsUi();
        this.updateViewBar();
      },
      nextNo: () => this.nextRecordNo,
      origins: () => this.originMems,
      addOrigins: (list) => {
        // この起動で作る覚えは 1 から数えるので、0 以下なら必ず古いものになる
        const old = list.slice().sort((a, b) => a.seq - b.seq).map((m, i) => ({ ...m, seq: i + 1 - list.length }));
        this.originMems = [...old, ...this.originMems];
        this.origins = this.resolvedOrigins();
        this.updateRuishinPanel();
        this.requestDraw(true);
      },
      ready: () => this.scene !== null && this.snapIndex !== null,
      shift: () => this.scene?.origin,
      dxf: () => (this.info?.format === 'dxf' ? { unit: this.dxfUnit, scale: this.dxfScale, chosen: this.dxfChosen } : null),
      dxfLabel: (unit, scale) => `${unit === null ? '単位は図面の指定' : DXF_UNITS.find((u) => u.code === unit)?.name ?? '単位なし'}・1/${scale}`,
      setDxf: (unit, scale) => {
        if (!this.scene || !this.info || (unit === this.dxfUnit && scale === this.dxfScale)) return;
        this.dxfUnit = unit;
        this.dxfScale = scale;
        this.applyDxfScale(this.scene, this.info);
        this.saveViewState();
        this.updateReadout();
        this.buildInfoPanel();
      },
      shown: (points) => (this.snapIndex ? this.carriedPointsShown(this.snapIndex, points) : points.map(() => true)),
      placed: (list) => this.recordsPlaced(list),
      raw: (r) => {
        if (r.mode === 'length') return measureLengths(r.points, r.scale, r.fixedScale).total;
        if (r.mode === 'angle') return measureAngles(r.points).at(-1) ?? 0;
        const a = measureArea(r.points, r.scale, r.fixedScale).area;
        return r.mode === 'volume' ? a * r.height : a;
      },
      notice: (text, ms) => this.moreHint(text, ms),
      changed: () => this.renderRecords(),
    };
  }

  /**
   * 受け取った記録の点を、いまの図面の上で確かめられるか（設計 3-6 の 3〜5）。同じ中身の図面であることは、先に指紋で確かめてある。
   * 吸着した点は、いまの図面の図形の上にあるか（端点・交点などの種類は、隠した色・レイヤで変わるので問わない）。
   * 何もない所に置いた点は図面の範囲の中か。点の縮尺（JWW・SXF）は、いまの同じグループの縮尺と同じか。
   * 読めた所だけの図面では、無い図形の上の点を確かめられないので、どれも確かめられないとする
   */
  private recordsPlaced(list: readonly LiveRecord[]): boolean[] {
    const scene = this.scene;
    if (!scene || !this.snapIndex || scene.trust) return list.map(() => false);
    const on = this.carriedPointsShown(this.snapIndex, list.map((r) => r.points));
    const b = scene.bounds;
    const dxf = this.info?.format === 'dxf';
    return list.map((r, i) => on[i] && r.points.every((p) => {
      if (p.kind === 'free' && !(p.x >= b.minX && p.x <= b.maxX && p.y >= b.minY && p.y <= b.maxY)) return false;
      if (dxf || p.scale === null) return true;
      const s = scene.scales[p.glayer];
      return s !== undefined && Math.abs(s - p.scale) <= 1e-6 * p.scale;
    }));
  }

  /** 記録の一覧（records/panel.ts）に、画面の側がすること */
  private panelHost(): ConstructorParameters<typeof RecordsPanel>[0] {
    const { records, setRecords, nextNo, notice } = this.recordsHost();
    return {
      records, setRecords, nextNo, notice,
      focusNo: () => this.focusNo,
      viewGone: (no, text) => { this.gone = { no, text }; },
      goneShown: () => this.gone !== null,
      viewRestored: () => {
        if (!this.gone) return;
        this.focusNo = this.gone.no;
        this.gone = null;
        this.updateViewBar();
        this.requestDraw();
      },
      goneOver: () => {
        if (!this.gone) return;
        this.gone = null;
        this.updateViewBar();
      },
      focus: (no) => this.focusRecord(no, true),
      drawingName: () => this.info?.name ?? '',
      badges: () => this.showBadges,
      toggleBadges: () => this.toggleBadges(),
      copy: (text, message) => this.copyText(text, message),
      hint: (text, ms) => this.hint(text, ms),
      confirm: (text, action) => this.askConfirm(text, action),
      openSheet: (id) => this.openSheet(id),
      openRecent: (key) => this.openRecent(key),
      recentKeys: () => this.recent.map((r) => r.key),
      marks: () => this.marks(),
      unit: () => this.dxfUnitNow(),
      share: () => this.shareUi?.sendHere(),
    };
  }

  /** DXF の、いまの単位と縮尺の言い方。DXF でなければ undefined */
  private dxfUnitNow(): string | undefined {
    const { dxf, dxfLabel } = this.recordsHost();
    const d = dxf();
    return d ? dxfLabel(d.unit, d.scale) : undefined;
  }

  /** 図面を開けたら出す知らせ（新しい版のアプリが作ったファイルだった、など） */
  private openedNote: string | null = null;

  private marksMemo: { of: LiveRecord[]; n: number; marks: Marks } | null = null;
  /** 受け取った記録の印（四角の「佐5」）。1 こまごとに使うので、記録が変わるまで覚えておく */
  private marks(): Marks {
    const m = this.marksMemo;
    if (m && m.of === this.records && m.n === this.records.length) return m.marks;
    const marks = marksOf(this.records as SavedRecord[]);
    this.marksMemo = { of: this.records, n: this.records.length, marks };
    return marks;
  }

  /** 共有の画面（share/ui.ts）に、画面の側がすること */
  private shareHost(): ConstructorParameters<typeof ShareUi>[0] {
    return {
      current: () => (this.scene && this.info ? { id: this.recStore?.id ?? null, name: this.info.name, size: this.shownSize, key: this.shownKey, sample: this.shownSample, partial: !!this.scene.trust } : null),
      records: () => this.records,
      recent: () => this.recent,
      drawing: async (key, sample) => (sample ? fetchSample() : key === null ? null : loadRecent(key)),
      load: (buffer, name) => this.load(buffer, name),
      openRecent: (key) => void this.loadRecentNow(key),
      whenDiscardOk: (then) => this.whenDiscardOk(then),
      open: () => {
        el('welcome').classList.add('hidden');
        if (el('share-panel').classList.contains('hidden')) this.openSheet('share-panel');
      },
      close: () => {
        this.openSheet(null);
        if (!this.scene && !this.active) el('welcome').classList.remove('hidden');
      },
      openFiles: () => this.openFiles(),
      openRecords: () => {
        this.openSheet('records-panel');
        this.renderRecords();
      },
      loading: (name) => {
        if (name === null) el('loading').classList.add('hidden');
        else this.showLoading(name);
      },
      fail: (m) => this.fail(m),
      hint: (text, ms) => this.hint(text, ms),
      notice: (text, ms) => this.moreHint(text, ms),
      confirm: (text, action) => this.askConfirm(text, action),
      copy: (text, message) => this.copyText(text, message),
      show: (list) => {
        const first = list.find((r) => !r.outside);
        if (first) this.focusRecord(this.records.find((r) => r.uid === first.uid)?.no ?? first.no, true);
        else {
          this.openSheet('records-panel');
          this.renderRecords();
        }
      },
      took: (text, undo) => this.recPanel?.took(text, undo),
      refreshFiles: () => {
        if (!el('files-panel').classList.contains('hidden')) this.renderRecent();
      },
    };
  }

  /** 最近開いた図面の一覧を読み直す（開いていれば一覧の表示も） */
  async refreshRecent(): Promise<void> {
    try {
      this.recent = await listRecent();
    } catch {
      // 一時的に読めないだけで一覧が空に見えないよう、前に読んだものを使い続ける
    }
    if (!el('files-panel').classList.contains('hidden')) this.renderRecent();
  }

  /**
   * 前回の図面を出し直す。出し直すものがなければ、最初の画面（図面を開く案内）を出す。
   * 最初の画面ははじめ隠しておき、前回の図面を開くときに一瞬だけ見えないようにしている
   */
  private async restoreLast(): Promise<void> {
    // 読み出しを待つあいだに、渡された図面や選んだ図面を開き始めていたら、そちらを優先する
    const seq = this.loadSeq;
    // 前回その図面を開いている途中（読み込みから最初に描き終えるまで）でアプリが終わっていたら、自動では開かない。
    // 描くと落ちる図面を、起動するたびに開き直して落ち続けないように（一覧から選べば開ける）
    const opening = openingMark();
    let last: Awaited<ReturnType<typeof loadLast>> = null;
    try {
      last = await loadLast();
    } catch {
      // 復元できなくても起動は続ける
    }
    if (this.loadSeq !== seq) return;
    if (opening) {
      // 開いている途中で終わった図面が前回の図面でなくても（ほかの図面を開こうとして終わったときも）、自動では何も開かない。
      // 前回の図面は「最近開いた図面」から、渡された図面は「もう一度開く」から開ける
      this.showInterrupted(opening.name);
    } else if (last) {
      this.load(last.buffer, last.name, false);
    } else {
      this.showWelcome();
    }
  }

  /**
   * 読み込み中の知らせを出す（最初の画面はしまう）。段階5-14：真ん中に「ミテハカール」の波、その下に案内文。
   * 案内文は実際の段階に合わせて setLoadingText で替える（ファイル → 解析 → 計測の準備 → 表示）。進み具合の割合は出さない
   */
  private showLoading(_name: string): void {
    el('welcome').classList.add('hidden');
    el('loading').classList.remove('hidden');
    this.setLoadingText(LOADING_TEXT.file);
  }

  /** 読み込み中の案内文を替える */
  private setLoadingText(text: string): void {
    this.loadingPhase = text;
    el('loading-text').textContent = text;
  }

  /**
   * D-151：図面を選んだ直後（最近開いた図面を押した・ファイルの選択が決まった）に読み込み中を出す。
   * これまではファイルを丸ごと読み出してから出していたので、大きな図面ではその間だけ画面が止まって見えた。
   * 待ち時間は足さず、読み込み中が 1 こま描かれるのを待ってから（裏にいて描かれないときは nextPaint の上限まで）読み出しへ進む。
   * 返す番号が this.loadSeq と違えば、そのあいだに別の読み込みが始まったので、読み出したものは開かない
   */
  private async beginEarlyLoading(name: string, closeList = false, id = ''): Promise<number> {
    const seq = ++this.loadSeq;
    this.earlyReading = seq;
    this.earlyId = id;
    if (closeList) {
      // 最近開いた図面から開くとき：一覧はここで閉じる（これまでは読み出したあとに閉じていた）
      this.undoRemove = null;
      this.clearZipChoices();
      this.openSheet(null);
    }
    this.showLoading(name);
    await nextPaint();
    return seq;
  }

  /**
   * 選んだ直後に出した読み込み中の、読み出しが済んだ（開くかどうかに関わらず）。
   * 読み出している間に別の図面が選ばれていたら、そちらを始めて true を返す（呼んだ側は読み出したものを開かず、何も知らせずに手を引く）
   */
  private endEarlyReading(seq: number): boolean {
    if (this.earlyReading === seq) this.earlyReading = 0;
    const next = this.pendingOpen;
    if (!next || this.earlyReading) return false;
    this.pendingOpen = null;
    stage('pick-next');
    next();
    return true;
  }

  /** 預けていた前の図面の出し直し（restoreAfterPick）を始める。始めたら true */
  private resumeRestore(): boolean {
    const m = this.restoreAfterPick;
    if (!m || !this.released || this.active || this.earlyReading) return false;
    this.restoreAfterPick = null;
    void this.restoreReleased(m);
    return true;
  }

  /**
   * 読み出し中に選ばれた図面を預ける（いちばん新しい選択だけを残す）。いま読み出している図面と同じなら、
   * それがいちばん新しい選択なので預けない（前に預けた別の図面も取りやめる。同じ図面を二重に読み出さない）
   */
  private queueOpen(open: () => void, id: string): void {
    if (id && id === this.earlyId) {
      this.pendingOpen = null;
      return;
    }
    stage('pick-wait');
    this.pendingOpen = open;
  }

  /**
   * 選んだ直後に出した読み込み中を、読み出せなかったときに片付ける。別の読み込みが始まっていれば何もしない
   * （新しい読み込みの「読み込み中」を古い処理が消さないように）。図面が無ければ最初の画面に戻す。片付けたら true
   */
  private cancelEarlyLoading(seq: number, reopenList = false): boolean {
    if (this.loadSeq !== seq || this.active) return false;
    // 選んだ図面を開けなかった。前の図面の出し直しを預けていれば、ここで出し直す（読み込み中はそのまま）
    if (this.resumeRestore()) return true;
    el('loading').classList.add('hidden');
    const dropped = this.dropLineless();
    if (reopenList) {
      // 最近開いた図面から開けなかったときは、これまでどおり一覧を出したままにする（選び直せるように）
      this.renderRecent();
      el('welcome').classList.add('hidden');
      this.openSheet('files-panel');
    } else if (!this.scene && !dropped) {
      this.showWelcome();
    }
    return true;
  }

  /**
   * 図面を読み込む。返す Promise は、読み込みと端末への保存が済むか、失敗・中止したときに決着する
   * （渡された図面の写しを、保存が済むまで消さないために使う）
   */
  load(buffer: ArrayBuffer, name: string, persist = true, source?: string, check?: CheckMode, noK = false, partial = false): Promise<void> {
    this.loadSeq++;
    // 確かめ用（D-165）：開くのにかかった時間を測り始める（検査が開き直す回は数えない。K が使えず読み直す回は最初からの合計）
    if (check) this.openStartAt = 0;
    else if (!noK) this.openStartAt = Date.now();
    // 預けていた前の図面の出し直しは、この読み込みが引き継ぐ（開ければ要らない。開けなければ、この読み込みの失敗で出し直す）
    this.restoreAfterPick = null;
    this.openedNote = null;
    this.lastMe = null;
    this.closePartialOffer();
    // 前の図面の読み込みはここで打ち切るので、待っている側には終わったと知らせる
    this.loadSettle();
    let settle = (): void => {};
    const settled = new Promise<void>((r) => { settle = r; });
    this.loadSettle = settle;
    this.loadSettled = settled;

    // 中身を確かめてから複製や解析に進む（誤って選んだ大きな別形式のファイルで、メモリを使い果たさないように）
    const head = new Uint8Array(buffer, 0, Math.min(DETECT_BYTES, buffer.byteLength));
    const format: DetectedFormat | null = detectFormat(head, name);
    const reason = rejectReason(buffer.byteLength, head, name) ?? (format === 'zip' ? 'ZIP の中の ZIP は開けません' : null);
    if (reason) {
      this.fail(reason);
      settle();
      return settled;
    }

    // 最近の一覧で表示中の図面を見分ける鍵は、転送で中身が渡ってしまう前に作っておく
    const key = recentKey(name, buffer);
    const size = buffer.byteLength;
    stage('open', mb(size), formatCode(format));
    // 確かめ用の記録：直前に開いていた図面の大きさと、開き終えてからの秒数（強制終了の順番を後から追えるように）。端末の保存の空き（分かる範囲）
    if (CHECK_SCREEN) {
      stage('open-prev', mb(this.shownSize), this.shownAt ? (Date.now() - this.shownAt) / 1000 : undefined);
      logStorage();
    }
    // 確かめ用の K の検査中なら止める（別の図面を開くので、検査用のデータを消す）
    this.k2Ctl?.stop('other');
    // ふだんの開き方で比べる検査が自分で開き直すときのほかは、その検査も止める
    if (!this.lcLoading) this.lcCtl?.stop('other');

    // 前の読み込み（解析中・仮置き中・前の図面の出し直し中・前の図面を閉じてよいか聞いている途中）はここで打ち切る
    this.abortParse?.();
    this.dropAsk?.();
    const me = {};
    this.active = me;
    this.lastMe = me;
    this.showLoading(name);
    // 開いている途中でアプリが落ちたら、次に起動したとき同じ図面を自動で開き直して落ち続けないよう、描き終えるまで印を置く
    const id = ++this.openingId;
    markOpening({ name, source });
    const unmark = (): void => {
      if (this.openingId === id) markOpening(null);
    };
    void this.loadSteps(me, buffer, name, format, key, size, persist, settle, unmark, check, noK, partial);
    return settled;
  }

  /**
   * 確かめ用：比べる検査が始めた読み込みを取りやめる（中止・裏へ回った・時間切れ）。まだ進めている途中のときだけ。
   * 次の区切りで手を引き、前の図面を手放していたら、ふだんの形で出し直す（開けなかったときと同じ）。取りやめたら true
   */
  cancelLoad(tok: object | null): boolean {
    if (!tok || this.active !== tok) return false;
    this.cancelled.add(tok);
    // 解析中なら作業場をすぐ閉じる（loadSteps は解析の返事を待たずに手を引く）
    this.abortParse?.();
    return true;
  }

  /** 確かめ用：ふだんの開き方の比べを止める。その検査が開き直している最中の読み込みも取りやめる */
  stopLoadCheck(reason: 'user' | 'hidden'): void {
    if (!this.lcCtl) return;
    this.lcCtl.stop(reason);
    this.cancelLoad(this.lcTok);
  }

  /** load の続き（解析の前の片付けと仮置き、解析、表示、保存）。ほかの読み込みに替わったら、そこで手を引く */
  private async loadSteps(
    me: object, buffer: ArrayBuffer, name: string, format: DetectedFormat | null, key: string, size: number,
    persist: boolean, settle: () => void, unmark: () => void, check?: CheckMode, noK = false, partial = false,
  ): Promise<void> {
    // 確かめ用の比べる検査が渡した形は、この 1 回の読み込み（解析と吸着の索引）だけに使う。ほかの読み込みは必ずふだんの形
    const s5: Stage5 = check ? { ...stage5(), ...check } : stage5();
    let token: string | null = null;
    // 確かめ用の比べる検査が取りやめた読み込みなら、ここで手を引く（前の図面を手放していたら、ふだんの形で出し直す）
    const cancelledHere = (): boolean => {
      // 取りやめるのは確かめ用の比べる検査だけ（ふだんの版ではここごと消える）
      if (!CHECK_SCREEN || this.active !== me || !this.cancelled.has(me)) return false;
      this.active = null;
      el('loading').classList.add('hidden');
      stage('lc-cancel');
      this.loadFailed('確かめ用の比べを取りやめたので、開き直しをやめました', token, unmark);
      settle();
      return true;
    };
    // ほかの読み込みに替わった（仮置きは消す）か、取りやめられたら true
    const gone = (): boolean => {
      if (this.active !== me) {
        if (token) void discardPending(token).catch(() => {});
        return true;
      }
      return cancelledHere();
    };
    // 比べる検査の読み込みだけ：自動検査の止め所。止めていたあいだに替わった・取りやめられたら true
    const pause = async (at: string): Promise<boolean> => {
      const p = check ? checkHook(at) : null;
      if (!p) return false;
      await p;
      return gone();
    };
    // 記録を端末に残すための、図面の中身の指紋。中身を解析の作業場へ渡すと読めなくなるので、その前に取り終える
    const recId = this.recStore?.identify(buffer, () => this.active !== me) ?? null;
    // G改：前の図面のデータを先に手放す（開けなかったら、端末の写しから出し直す）
    if (s5.release) {
      const go = await this.releaseFor(size, s5, name, !check && (!noK || partial));
      if (!go && this.active === me) {
        // 「やめる」を選んだ：前の図面・計測の途中・記録には何もしていないので、そのまま使い続ける
        this.active = null;
        el('loading').classList.add('hidden');
        unmark();
        this.hint('開くのをやめました。前の図面のままです');
        settle();
        return;
      }
    }
    if (this.active !== me || cancelledHere()) return;
    // H：解析を始める前に、図面の中身を端末へ仮置きする（解析したデータが無いうちに書くので、メモリの山を押し上げない）。
    // 置けなければ（容量不足など）、これまでどおり開けてから保存する（その中身は解析を終えた裏の作業場から返してもらう）
    if (persist && s5.pending) {
      stage('pending');
      try {
        token = await within(stagePending(name, buffer, key), PENDING_TIMEOUT_MS);
      } catch {
        token = null;
      }
      stage(token ? 'pending-ok' : 'pending-fail');
      if (this.active !== me) {
        if (token) void discardPending(token).catch(() => {});
        return;
      }
      if (cancelledHere()) return;
    }
    if (await pause('before-parse')) return;
    const docId = recId ? await recId : null;
    if (recId && gone()) return;
    this.setLoadingText(LOADING_TEXT.parse);
    // M（段階 A-3）：確かめ用の比べる検査の読み込みと、K が使えなかった図面の読み直しは、K の予定なし（線分 500 万本まで）
    const res = await this.parse(buffer, name, format, persist && !token, s5, noK || !!check, partial);
    if (cancelledHere()) return;
    if (res === null || this.active !== me) return;
    if (!res.ok) {
      this.active = null;
      el('loading').classList.add('hidden');
      // 案内を出すときは、細かい位置などは出さない（案内に、読めた所と理由を書く）
      this.loadFailed(res.cut ? 'ファイルが途中で切れているか、こわれています' : res.error, token, unmark);
      // 作業4（試作）：途中までなら読める図面では、押したときだけ開く案内を出す
      if ((res.cut || res.broken) && res.buffer) this.offerPartial(res.buffer, name, res.cut, res.broken);
      settle();
      return;
    }
    res.info.fileBytes = size;
    // 表示の準備で止まったら（壊れた座標で吸着の索引が作れないなど）、前の図面をそのまま残して知らせる
    const showFailed = (): void => {
      this.active = null;
      el('loading').classList.add('hidden');
      stage('show-fail');
      this.loadFailed('図面の内容が壊れているか大きすぎるため、表示できません', token, unmark);
      settle();
    };
    // 計測の準備（吸着の索引）と表示（GPU へ送る）は画面の側で続けて動くので、案内文を替えて 1 こま描かせてから始める
    // （待つのは案内文を出すための 1 こまだけ）。そのあいだにほかの図面に替わったら手を引く
    this.setLoadingText(LOADING_TEXT.measure);
    await nextPaint();
    if (this.active !== me) {
      if (token) void discardPending(token).catch(() => {});
      return;
    }
    if (cancelledHere()) return;
    if (await pause('before-index')) return;
    let index: SnapIndex;
    try {
      const ti = performance.now();
      index = buildSnapIndex(res.scene, s5);
      this.lastIndexMs = performance.now() - ti;
    } catch {
      showFailed();
      return;
    }
    if (await pause('after-index')) return;
    this.setLoadingText(LOADING_TEXT.show);
    await nextPaint();
    if (this.active !== me) {
      if (token) void discardPending(token).catch(() => {});
      return;
    }
    if (cancelledHere()) return;
    this.active = null;
    try {
      this.onLoaded(res.scene, res.info, key, index, noK);
      this.shownMode = cpuMode(s5);
    } catch {
      showFailed();
      return;
    }
    el('loading').classList.add('hidden');
    if (this.recStore) {
      const read = this.recStore.open(docId, name, size, persist || this.recent.some((r) => r.key === key) ? key : null);
      void this.recPanel?.opened(docId, name, read);
      void this.shareUi?.opened(docId, read);
      if (this.openedNote) this.moreHint(this.openedNote, 8000);
      this.openedNote = null;
    }
    // 前の図面にはもう戻らないので、控えも手放す
    this.released = null;
    this.shownKey = key;
    this.shownSize = size;
    this.shownSample = !persist && name === SAMPLE_NAME;
    this.shownNoK = noK || !!check;
    // K の予定で開けたら、読み直しの印は消す（同じ図面をまた開いて K が使えなかったときは、もう一度読み直せる）
    if (!this.shownNoK) this.noKReloadKey = null;
    // 段階 A-3（M）：開いた直後に K が使えなかった（今の描き方では予算を超えるので線を描いていない）。
    // 読み直し（reloadWithoutK、このあとすぐ動く）が、保存が済んでから同じバイト列を使えるように渡す
    if (this.renderer.overBudget !== null && res.buffer) this.noKBuffer = res.buffer;
    // 止めていた渡された図面の写しは、ほかの図面を開けたら片付ける（もう一度開くかは聞かない）
    this.discardHeld();
    if (token) void this.commit(token, name, key, size).then(settle);
    else if (persist && res.ok && res.buffer) void this.remember(name, res.buffer, key).then(settle);
    else settle();
    // 最初に描き終えたら（文字は少し遅れて描くので、それも待ってから）、開いている途中の印を消す
    requestAnimationFrame(() => {
      // 確かめ用：選んでから最初に描き終えるまで（読み直しのときは最初に選んでからの合計）
      if (this.openStartAt) this.lastOpenMs = Date.now() - this.openStartAt;
    });
    // 確かめ用：ふだんの操作の記録は図面ごと
    this.opLog = App.newOpLog();
    this.motionStats = { moves: 0, jitters: 0, settles: 0, maxJitterPx: 0 };
    requestAnimationFrame(() => window.setTimeout(() => {
      stage('shown');
      this.shownAt = Date.now();
      // 確かめ用の記録：開き終えたときに持っている図面のデータと吸着の索引の量（数えた量。端末の実測ではない）
      if (CHECK_SCREEN && this.scene) stage('held', mb(sceneBytes(this.scene)), mb(this.snapIndex?.bytes ?? 0));
      // 確かめ用の記録：どの形で開いたか（D-143：本命が既定 ON で実際に動いているかを、ふだんの読み込みの記録から見られるように）
      if (CHECK_SCREEN && this.scene) stage('mode', modeCode(this.shownMode), this.scene.curveKeep?.lazy ?? 0);
      unmark();
    }, 400));
  }

  /**
   * 裏の作業場で解析する。解析を終えたら作業場は使ったメモリごと閉じる。
   * ほかの読み込みに替わったら null（解析が返ってこないまま読み込み画面で固まらないよう、時間の区切りもつける）
   */
  private parse(
    buffer: ArrayBuffer, name: string, format: DetectedFormat | null, keep: boolean, s5: Stage5 = stage5(), noK = false,
    partial = false,
  ): Promise<LoadResponse | null> {
    return new Promise((resolve) => {
      const worker = new Worker(new URL('./jww/worker.ts', import.meta.url), { type: 'module' });
      this.worker = worker;
      let timer = 0;
      stage('parse', mb(buffer.byteLength));
      const finish = (r: LoadResponse | null): void => {
        if (r === null) stage('parse-stop');
        else if (r.ok) {
          stage('parse-ok', r.scene.entities.count / 1000, segsOf(r.scene).count / 1000);
          if (r.scene.kPlanDropped === 'far') stage('m-far');
        }
        else stage('parse-fail');
        clearInterval(timer);
        worker.terminate();
        if (this.worker === worker) this.worker = null;
        if (this.abortParse === abort) this.abortParse = null;
        resolve(r);
      };
      const abort = (): void => finish(null);
      this.abortParse = abort;
      // 画面が見えているあいだだけ 1 秒ずつ数える。アプリが止められていたあいだは数えないので、戻ったときに
      // 期限の過ぎたタイマーが、届く直前の結果を捨ててしまうことはない（時刻の差ではなく回数で数える）
      let waited = 0;
      timer = window.setInterval(() => {
        if (document.visibilityState !== 'visible' || ++waited < LOAD_TIMEOUT_S) return;
        finish({ ok: false, error: '解析に時間がかかりすぎたため中止しました' });
      }, 1000);
      worker.onmessage = (ev: MessageEvent<LoadResponse>) => finish(ev.data);
      worker.onerror = (ev) => finish({ ok: false, error: ev.message || '読み込みに失敗しました' });
      // M（段階 A-3、既定 OFF）：M・K・CPU 本命が入っていて、K の予定なしと言われていなければ、量の予算で止める読み方
      const kPlan = !noK && this.kPlanWanted(s5);
      stage('m-plan', kPlan ? 1 : 0);
      const req: LoadRequest = {
        buffer, name, format, keep, compactTable: s5.compactTable, lazyCurves: s5.lazyCurves, kPlan, kMaxRows: this.renderer.maxTexRows,
        damage: s5.damage, partial, farShift: s5.farShift,
      };
      worker.postMessage(req, [buffer]);
    });
  }

  /**
   * 作業4（試作）：途中で切れた・こわれた図面で（cut は途中で切れた所、broken はこわれた図形の内訳）、読めた所だけを見るかを聞く。押したときだけ開き、
   * 端末には保存しない（前回の図面・最近開いた図面に入れない。元のファイルを直して開き直してもらうため）
   */
  private offerPartial(buffer: ArrayBuffer, name: string, cut?: JwwCut, broken?: MissingReport): void {
    this.closePartialOffer();
    const box = document.createElement('div');
    box.id = 'partial-offer';
    box.className = 'overlay-panel partial-offer';
    box.setAttribute('role', 'dialog');
    box.setAttribute('aria-label', '読めた所だけ見る');
    box.innerHTML = `<p><strong>${escapeHtml(name)}</strong> は、${cut ? 'ファイルが途中で切れているか、こわれています' : '図形のデータの一部がこわれています'}。</p>`
      + `<p class="sub">${escapeHtml(cut ? cutText(cut) : brokenText(broken!))}</p>`
      + '<p class="sub">「読めた所だけ見る」では、図面の一部だけが出ます。測れるのは、縮尺と位置を確かめられた図形だけです。</p>'
      + '<p class="sub">元のファイルをもう一度受け取り直すと、全部開けることがあります。</p>'
      + '<div class="partial-offer-buttons"><button type="button" class="chip" id="partial-close">閉じる</button>'
      + '<button type="button" class="chip" id="partial-open">読めた所だけ見る</button></div>';
    document.body.append(box);
    el('partial-close').addEventListener('click', () => this.closePartialOffer());
    // K の予定は使わない（K が使えないときの読み直しは、端末に取った図面が要るため）
    // 前の図面で測った記録があれば、消えてよいかをもう一度聞く（案内を出しているあいだも前の図面で測れるため）
    el('partial-open').addEventListener('click', () => this.whenDiscardOk(() => void this.load(buffer, name, false, undefined, undefined, true, true)));
  }

  private closePartialOffer(): void {
    document.getElementById('partial-offer')?.remove();
  }

  /** 開けなかった。仮置きを消し、前の図面を手放していたら出し直す（出し直せなければ最初の画面） */
  private loadFailed(message: string, token: string | null, unmark: () => void): void {
    unmark();
    if (token) void discardPending(token).catch(() => {});
    if (this.released) {
      void this.restoreReleased(message);
      return;
    }
    this.fail(message);
  }

  /**
   * G改：次の図面を解析する前に、いまの図面のデータ（GPU に送ったもの・図形の表・吸着の索引・文字）を手放す。
   * 端末に取ってある図面（か見本）で、次の図面と合わせて大きいときだけ。開けなかったら restoreReleased で出し直す。
   * 拡大位置・レイヤ・計測・累進などの状態は手放さない（同じ図面を同じように解析すれば、同じ番号の図形になるので、
   * 出し直したデータにそのまま当て直せる）
   */
  private async releaseFor(nextSize: number, s5: Stage5, nextName: string, mayAsk: boolean): Promise<boolean> {
    const scene = this.scene;
    const info = this.info;
    const key = this.shownKey;
    if (!scene || !info || !key || this.released || this.shownSize + nextSize < s5.releaseMinBytes) return true;
    const active = this.active;
    let lost = false;
    // 端末に取ってなければ出し直せないので、手放さない（これまでどおり、開けるまで前の図面を残す）。I-006 の試作では、大きければ聞く
    if (!this.shownSample && !await isStored(key)) {
      stage('release-skip', mb(this.shownSize));
      if (!s5.askRelease || !mayAsk || this.shownSize + nextSize < s5.askReleaseMinBytes) return true;
      if (this.active !== active || this.scene !== scene) return true;
      // I-006 の試作：2 枚分を同時に持たないよう、確かめてから前の図面を先に閉じる
      const ok = await this.askReleaseFor(info.name, nextName);
      if (this.active !== active || this.scene !== scene) return true;
      stage(ok ? 'release-ask-ok' : 'release-ask-no');
      if (!ok) return false;
      lost = true;
    }
    if (this.active !== active || this.scene !== scene) return true;
    stage('release', mb(this.shownSize));
    this.released = {
      key, name: info.name, sample: this.shownSample, size: this.shownSize, info, scales: scene.scales.slice(),
      entities: scene.entities.count, lineFloats: segsOf(scene).count * 4, noK: this.shownNoK, partial: !!scene.trust, lost,
    };
    const index = this.snapIndex;
    this.scene = null;
    this.info = null;
    this.snapIndex = null;
    this.shownMode = null;
    this.renderer.clearScene();
    this.textLayer.setTexts([]);
    this.textLayer.render(this.view);
    this.shapeCache = null;
    this.layerPickShape = null;
    this.overlap = null;
    // 参照を外しただけでは、ごみ集めが走るまで中身が残る（解析は別のヒープで進むので、画面側ではなかなか走らない）。
    // どこからも使わなくなった描画用データ・図形の表・吸着の索引の大きな配列は、ここで解放する
    stage('release-ok', mb(freeArrays([scene, index], stage5().freeMinBytes)));
    this.requestDraw(true);
    return true;
  }

  /**
   * I-006 の試作：端末に取っていない前の図面を、先に閉じてよいかを聞く。「やめる」なら false。
   * 聞いているあいだは読み込み中の幕を下ろす（前の図面が見えたまま選べるように）。別の読み込みが始まったら窓を閉じて false
   */
  private askReleaseFor(name: string, next: string): Promise<boolean> {
    return new Promise((resolve) => {
      const n = this.records.length;
      const done = (ok: boolean): void => {
        this.dropAsk = null;
        if (ok) this.showLoading(next);
        resolve(ok);
      };
      this.dropAsk = () => this.closeConfirm(false);
      el('loading').classList.add('hidden');
      this.askConfirm({
        title: '前の図面を閉じてから開きます',
        text: `端末の空きが少ないため、前の図面（${name}）を先に閉じます。「${next}」を開けなかったときは、前の図面を元のファイルから開き直してください。`
          + (n > 0 ? {
            safe: `計測の記録（${n} 件）は残っていて、前の図面を開き直すと戻ります。`,
            held: `計測の記録（${n} 件）は、まだ端末に残せていません。アプリを閉じるまでは覚えていて、前の図面を開き直すと戻ります。`,
            lost: `計測の記録（${n} 件）は、開けると消え、開けなかったときは、前の図面を開き直すと戻ります。`,
          }[this.recStore?.fate() ?? 'lost'] : ''),
        ok: '開く',
      }, () => done(true), () => done(false));
    });
  }

  /**
   * 開けなかったので、手放した前の図面を端末の写しから出し直し、拡大位置・レイヤ・計測・累進などの状態を当て直す。
   * 出し直している途中で落ちても、次に起動したとき自動では開かない（開いている途中の印を置く）。
   * 出し直せなければ、最初の画面に戻して知らせる（同じことを繰り返さない）
   */
  private async restoreReleased(message: string): Promise<void> {
    const r = this.released;
    if (!r) return;
    // 利用者が選んだ別の図面を読み出している途中なら、そちらを優先する（出し直しで読み込みの回数を進めると、選んだ図面が開かなくなる）
    if (this.earlyReading) {
      this.restoreAfterPick = message;
      stage('restore-later');
      // 選んだ図面の読み込み中は出したままにする（開けなかった読み込みの片付けで消えているため）
      el('loading').classList.remove('hidden');
      return;
    }
    this.restoreAfterPick = null;
    if (r.lost) {
      // I-006 の試作：確かめたうえで閉じた、端末に取っていない図面。計測の記録などは控えて、同じ図面を開き直したら戻す
      stage('restore-lost');
      el('loading').classList.add('hidden');
      const failedLost = `読み込めませんでした: ${message}`;
      this.giveUpRestore(r, failedLost, `${failedLost}。前の図面（${r.name}）は端末に保存していないので、出し直せません。`);
      return;
    }
    const seq = ++this.loadSeq;
    const me = {};
    this.active = me;
    // I-105：出し直している途中に利用者が別の図面を選んだら（読み込みの回数が進む・ほかの読み込みに替わる）、利用者の操作を優先して手を引く。
    // 選んだ図面を読み出している間（まだ読み込みは始まっていない）も、こちらが図面を置き換えないようにする
    // （選んだ図面の読み出しが終わって開けなかったなら、出し直しを続ける）
    const gone = (): boolean => {
      if (this.active !== me) return true;
      if (this.loadSeq === seq || !this.earlyReading) return false;
      this.active = null;
      return true;
    };
    const failed = `読み込めませんでした: ${message}`;
    stage('restore');
    this.showLoading(r.name);
    el('loading-text').textContent = `前の図面（${r.name}）に戻しています…（${failed}）`;
    const id = ++this.openingId;
    markOpening({ name: r.name });
    const unmark = (): void => {
      if (this.openingId === id) markOpening(null);
    };
    // I-028：アプリが裏にいるあいだは読み出しを始めない（iPhone で裏にいる間に始めた読み出しが、前に戻った直後に失敗した。
    // 裏にいる間は端末の保存場所の読み出しが止められる、という見立てで、まだ確かめていない）。前に戻るまで待つ。
    // 待っている間に利用者が別の図面を開いたら（this.active が替わる）、利用者の操作を優先して、ここでは何もしない
    const waitFront = async (): Promise<boolean> => {
      if (document.visibilityState !== 'visible') stage('restore-wait');
      while (document.visibilityState !== 'visible') {
        await new Promise((res) => setTimeout(res, 200));
        if (gone()) return false;
      }
      return !gone();
    };
    const read = async (): Promise<ArrayBuffer | null> => {
      try {
        return r.sample ? await fetchSample() : await loadRecent(r.key);
      } catch {
        return null;
      }
    };
    if (!await waitFront()) return;
    let buffer = await read();
    if (gone()) return;
    if (!buffer) {
      // 読み出せなかったら、前にいることを確かめてから 1 回だけやり直す（それでもだめなら最初の画面へ。保存した図面と計測の記録には触らない）
      if (!await waitFront()) return;
      stage('restore-retry');
      buffer = await read();
      if (gone()) return;
    }
    if (buffer) stage('restore-read', mb(buffer.byteLength));
    let res: LoadResponse | null = null;
    if (buffer) {
      const format = detectFormat(new Uint8Array(buffer, 0, Math.min(DETECT_BYTES, buffer.byteLength)), r.name);
      res = await this.parse(buffer, r.name, format, false, stage5(), r.noK, r.partial);
      if (res === null || gone()) return;
    }
    this.active = null;
    el('loading').classList.add('hidden');
    try {
      if (!res?.ok) throw new Error('出し直せませんでした');
      this.reattach(res.scene, r);
    } catch {
      stage('restore-fail');
      unmark();
      this.giveUpRestore(r, failed);
      return;
    }
    stage('restore-ok');
    this.hint(`${failed}\n前の図面に戻しました`, 6000);
    requestAnimationFrame(() => window.setTimeout(unmark, 400));
  }

  /**
   * 段階 A-3（M）：表示中の図面が、K を使えず（GPU のメモリ不足・描画面の作り直しでシェーダが作れない など）、
   * 今の描き方では予算（線分 500 万本）を超える。今の描き方のデータは作らずに（Renderer は線を描いていない）、
   * 同じ図面を端末の写しから K の予定なしで読み直す（線分 500 万本まで＝1.5.0 と同じ一部未表示の形。警告・表示・吸着がそろう）。
   * 読み直す読み込みは前の図面を先に手放すので、2 つの図面のデータを同時に持たない。読み直せなければ最初の画面に戻して知らせる。
   * 同じ図面で 2 回目に起きたら（読み直しても K の予定のまま戻ってきたなど）、繰り返さずに最初の画面に戻す
   */
  private async reloadWithoutK(): Promise<void> {
    const held = this.noKBuffer;
    this.noKBuffer = null;
    const scene = this.scene, info = this.info, key = this.shownKey;
    if (!scene || !info || this.renderer.overBudget === null) return;
    // ほかの読み込みが進んでいれば、そちらが図面を置き換えるので何もしない
    if (this.active) return;
    const sample = this.shownSample;
    const tag = sample ? `sample:${info.name}` : key;
    // 読み出しているあいだに利用者が別の図面を選んだら（読み込みの回数が進む）、そちらを優先する
    const seq = this.loadSeq;
    stage('m-reload', mb(this.shownSize));
    // 線を描いていない図面に、触って吸着・計測できないよう、すぐ読み込み中で覆う
    this.showLoading(info.name);
    el('loading-text').textContent = `大きな図面の描き方が使えなかったので、読み直しています…（${info.name}）`;
    const failed = '線のデータが大きく、この端末では円を GPU で描く方法が使えなかったため、表示できませんでした';
    if (!tag || this.noKReloadKey === tag || this.shownNoK) {
      this.dropShownForNoK(failed);
      return;
    }
    this.noKReloadKey = tag;
    // 開いたばかりなら、端末への保存が済むのを待つ（保存に使っている配列をそのまま使う・保存の途中で写しを読み出さない）
    await this.loadSettled;
    let buffer: ArrayBuffer | null = held;
    if (!buffer) {
      try {
        buffer = sample ? await fetchSample() : await loadRecent(key!);
      } catch {
        buffer = null;
      }
    }
    // 読み出しているあいだに、利用者が別の図面を選んだ・開いた・閉じたなら、そちらを優先する
    if (this.scene !== scene || this.active || this.loadSeq !== seq) return;
    if (!buffer) {
      this.dropShownForNoK(failed);
      return;
    }
    this.noKNote = true;
    this.noKCarry = this.carryForNoK(scene, info, key);
    // 開いてしばらく経ってから（描画面が戻ったときなど）の読み直しは、読み直しの時間だけを数える
    if (!held) this.openStartAt = Date.now();
    void this.load(buffer, info.name, false, undefined, undefined, true);
  }

  /** M（D-163）：ふだんの読み込みで K の予定（予算の中で線を全部持つ）を立てるか */
  kPlanWanted(s5 = stage5()): boolean {
    return s5.mDraw && s5.kDraw && s5.lazyCurves && this.renderer.kCapable;
  }

  /**
   * 表示中の図面が、K の予定についてふだんの形で開いたものか（比べる検査の後片付けが見る）。
   * 検査が K の予定なしで開いて線分の上限で欠けた図面はふだんの形でない。線分の上限で欠けていない図面と、
   * この端末で K が使えず読み直した図面は、ふだんの形とみなす（開き直しても同じになるため）
   */
  get shownKUsual(): boolean {
    if (!this.shownNoK || !this.kPlanWanted()) return true;
    // 線分 500 万本の上限で欠けていなければ、K の予定で読んでも同じ中身（予算の中なら 1 バイトも違わない、verify-budget）
    if (this.scene && !this.scene.missing?.causes.includes('lines')) return true;
    const tag = this.shownSample ? `sample:${this.info?.name ?? ''}` : this.shownKey;
    return !!tag && this.noKReloadKey === tag;
  }

  /**
   * 段階 A-3（M）：K の予定なしで読み直す途中に利用者が別の図面を選び、その図面が開けなかったとき、線を描いていない図面
   * （K が使えず予算を超えた）が残らないよう外す（触って吸着・計測できないように）。外したら true
   */
  private dropLineless(): boolean {
    if (!this.scene || this.renderer.overBudget === null) return false;
    this.dropShownForNoK('線のデータが大きく、この端末では円を GPU で描く方法が使えなかったため、表示できませんでした');
    return true;
  }

  /** K の予定なしで読み直せなかった。表示中の図面（線を描いていない）を外し、最初の画面に戻して知らせる */
  private dropShownForNoK(failed: string): void {
    const scene = this.scene, info = this.info;
    if (!scene || !info) return;
    const r: Released = {
      key: this.shownKey ?? '', name: info.name, sample: this.shownSample, size: this.shownSize, info, scales: scene.scales.slice(),
      entities: scene.entities.count, lineFloats: segsOf(scene).count * 4, noK: true,
    };
    const index = this.snapIndex;
    el('loading').classList.add('hidden');
    this.scene = null;
    this.info = null;
    this.snapIndex = null;
    this.shownMode = null;
    this.renderer.clearScene();
    this.textLayer.setTexts([]);
    this.textLayer.render(this.view);
    this.shapeCache = null;
    this.layerPickShape = null;
    this.overlap = null;
    freeArrays([scene, index], stage5().freeMinBytes);
    this.giveUpRestore(r, failed, `${info.name}：${failed}。`);
  }

  /** 出し直した前の図面のデータを、手放す前の状態（拡大位置・レイヤ・計測・累進など）のまま使い始める */
  private reattach(scene: Scene, r: Released): void {
    // 吸着の索引は状態を書き換える前に作る（作れなければここで止まる）
    snapTable.levels = stage5().snapLevels;
    snapTable.curves = stage5().snapCurves;
    const index = new SnapIndex(scene);
    // 同じ中身でなければ当て直さない（図形の番号が合わなくなるため）
    if (scene.entities.count !== r.entities || segsOf(scene).count * 4 !== r.lineFloats || scene.scales.length !== r.scales.length) {
      throw new Error('前の図面と中身が違います');
    }
    this.released = null;
    // 計測の縮尺は、手放す前に使っていたもの（DXF で選んだ単位・縮尺など）に戻す
    scene.scales.set(r.scales);
    this.scene = scene;
    this.info = r.info;
    this.snapIndex = index;
    this.shownMode = cpuMode(stage5());
    this.shownKey = r.key;
    this.shownSize = r.size;
    this.shownSample = r.sample;
    this.shownNoK = r.noK;
    this.uploadScene(scene, index);
    // 色・レイヤの見え方を出し直したデータへ当て直す（累進の列は同じ寸法から作ったものなので、そのまま使う）
    this.applyDisplay();
    this.updateMissingUi();
    this.updateInspect();
    this.updateReadout();
    this.requestDraw(true);
    this.recStore?.resumed();
    void this.recStore?.retry();
  }

  /**
   * 前の図面を出し直せなかった。図面の無い最初の画面に戻し、知らせる。
   * 計測の記録・累進の状態は消さずに控え（kept）、同じ図面を開き直したら戻す。端末に保存したもの
   * （最近の一覧・図面の写し・隠したレイヤの記録・設定）には触らない
   */
  private giveUpRestore(r: Released, failed: string, lead?: string): void {
    // 計測の記録・累進の起点などは消さずに控えておく（同じ図面を開き直したら戻す）。画面からは外す
    const n = this.records.length;
    const worth = n > 0 || this.points.length > 0 || this.origins.size > 0 || this.originMems.length > 0 || this.ruishinOn;
    this.kept = !worth ? null : {
      key: r.key, recId: this.recStore?.id ?? null, name: r.name, entities: r.entities, lineFloats: r.lineFloats, scales: r.scales,
      view: { ...this.view }, points: this.points, records: this.records, nextRecordNo: this.nextRecordNo, focusNo: this.focusNo, seenFrom: this.seenFrom,
      measureScale: this.measureScale, manualScale: this.manualScale,
      chains: this.chains, chainKey: this.chainKey, origins: this.origins, originPast: this.originPast, originFuture: this.originFuture,
      originMems: this.originMems, ruishinOn: this.ruishinOn, activeChain: this.activeChain,
    };
    this.recStore?.leave();
    this.recPanel?.leave();
    this.released = null;
    this.shownKey = null;
    this.shownSize = 0;
    this.shownSample = false;
    this.points = [];
    this.records = [];
    this.nextRecordNo = 1;
    this.forgetFocus();
    this.selected = -1;
    this.chains = [];
    this.activeChain = -1;
    this.origins = new Map();
    this.originPast = [];
    this.originFuture = [];
    this.originMems = [];
    this.chainSigCache = new Map();
    this.chainKey = null;
    this.updateRecordsUi();
    el('title').textContent = '';
    this.updateMissingUi();
    this.requestDraw(true);
    const keptNote = n > 0 ? `計測の記録（${n} 件）は消していません。同じ図面を開き直すと戻ります。` : '';
    this.shownNoK = false;
    this.showWelcome(`${lead ?? `${failed}。前の図面（${r.name}）も出し直せませんでした。`}「図面を開く」から開き直してください。${keptNote}`, true);
  }

  /** 出し直せなかった図面の控えを、開き直した同じ図面に当て直す（図形の番号が同じなので、列や起点はそのまま使える）。知らせる文を返す */
  private applyKept(k: Kept, scene: Scene): string {
    scene.scales.set(k.scales);
    this.view = { ...k.view };
    this.points = k.points;
    this.records = k.records;
    this.nextRecordNo = k.nextRecordNo;
    this.focusNo = k.focusNo;
    this.seenFrom = k.seenFrom;
    this.measureScale = k.measureScale;
    this.manualScale = k.manualScale;
    this.chains = k.chains;
    this.chainKey = k.chainKey;
    this.origins = k.origins;
    this.originPast = k.originPast;
    this.originFuture = k.originFuture;
    this.originMems = k.originMems;
    this.chainSigCache = new Map();
    this.setRuishinOn(k.ruishinOn);
    this.activeChain = k.activeChain;
    this.applyRuishinTexts();
    this.updateRuishinPanel();
    this.updateRuishinMark();
    this.updateRecordsUi();
    this.updateReadout();
    this.updateViewBar();
    this.updateFitButton();
    this.textLayer.render(this.view);
    this.requestDraw(true);
    return k.records.length > 0 ? `前回の計測の記録（${k.records.length} 件）と累進の状態を戻しました` : '前回の計測と累進の状態を戻しました';
  }

  /** I-108（D-165）：K の予定なしで読み直す前に、計測・累進の状態を控える（何もなければ null） */
  private carryForNoK(scene: Scene, info: LoadedInfo, key: string | null): NoKCarry | null {
    // 起点の覚えはそのまま持ち越す（寸法 1 本ずつの位置・レイヤ・線色・寸法値で見分けるので、読み直した図面の列にも当てられる）
    const originMems = this.originMems.slice();
    const active = this.activeChain >= 0 ? this.chainById(this.activeChain) : undefined;
    const worth = this.records.length > 0 || this.points.length > 0 || originMems.some((m) => m.origin) || this.ruishinOn;
    if (!worth) return null;
    return {
      key, name: info.name, entities: scene.entities.count, scales: scene.scales.slice(), view: { ...this.view },
      points: this.points, records: this.records, nextRecordNo: this.nextRecordNo, focusNo: this.focusNo, seenFrom: this.seenFrom,
      measureScale: this.measureScale, manualScale: this.manualScale, originMems,
      active: active ? memoryOf(active, this.sigsOf(active), null, 0) : null,
      ruishinOn: this.ruishinOn,
    };
  }

  /**
   * I-108（D-165）：読み直した図面でも、その点が表示している図形の上にあるか（吸着の索引で同じ位置に吸着する点があるか）。
   * 隠したレイヤ・色の図形も「表示している図形」として数える（隠すのは利用者の選んだ見え方で、図形は図面の中にある）。
   * 任意点（何もない場所）は図形に関係しないので常に使える
   */
  private carriedPointsShown(index: SnapIndex, list: MeasurePoint[][]): boolean[] {
    index.setVisibleLayers(null);
    index.setVisibleColors(null);
    try {
      return list.map((pts) => pts.every((p) => {
        if (p.kind === 'free') return true;
        const r = 1e-6 * Math.max(1, Math.abs(p.x), Math.abs(p.y));
        const h = index.query(p.x, p.y, r);
        return h.kind !== 'free' && Math.hypot(h.x - p.x, h.y - p.y) <= r;
      }));
    } finally {
      index.setVisibleLayers(this.layerMask);
      index.setVisibleColors(this.colorVisible);
    }
  }

  /**
   * I-108（D-165）：K の予定なしで読み直した同じ図面に、計測・累進の状態を当て直す。
   * 表示している図形の上の点だけを使い、表示していない図形に乗った点を含む記録は一覧にだけ残す（図面の上に出さない）。
   * 計測中の点・累進の起点で表示していない図形に乗ったものは外す（誤った位置・図形へつなぎ直さない）。知らせる文を返す
   */
  private applyNoKCarry(k: NoKCarry, scene: Scene, index: SnapIndex): string[] {
    scene.scales.set(k.scales);
    this.view = { ...k.view };
    this.measureScale = k.measureScale;
    this.manualScale = k.manualScale;
    const recShown = this.carriedPointsShown(index, k.records.map((r) => r.points));
    let outside = 0;
    this.records = k.records.map((r, i) => {
      if (recShown[i] && !r.outside) return r;
      if (!r.outside) outside++;
      return { ...r, outside: true };
    });
    this.nextRecordNo = k.nextRecordNo;
    const focus = this.records.find((r) => r.no === k.focusNo);
    this.focusNo = focus && !focus.outside ? focus.no : null;
    this.seenFrom = this.focusNo === null ? null : k.seenFrom;
    const [pointsShown] = this.carriedPointsShown(index, [k.points]);
    this.points = pointsShown ? k.points : [];
    const moved = k.originMems.filter((m) => m.origin);
    const originShown = this.carriedPointsShown(index, moved.map((m) => [{ x: m.origin!.x, y: m.origin!.y, glayer: 0, kind: 'endpoint' as const, scale: null }]));
    // 起点は吸着した点（任意点は起点にならない）。表示していない図形の上の起点の覚えは外す（その列は前の覚えか最初の端になる）
    const out = new Set(moved.filter((_, i) => !originShown[i]));
    const originsOut = out.size;
    this.originMems = k.originMems.filter((m) => !out.has(m));
    this.origins = new Map();
    this.originPast = [];
    this.originFuture = [];
    this.chains = [];
    this.activeChain = -1;
    this.rebuildChains(scene);
    this.activeChain = k.active ? bestChain(k.active, this.chains, (c) => this.sigsOf(c))?.id ?? -1 : -1;
    this.setRuishinOn(k.ruishinOn);
    this.applyRuishinTexts();
    this.updateRuishinPanel();
    this.updateRuishinMark();
    this.updateRecordsUi();
    this.updateReadout();
    this.updateViewBar();
    this.updateFitButton();
    this.textLayer.render(this.view);
    this.requestDraw(true);
    stage('m-carry', k.records.length, outside);
    const notes: string[] = [];
    const n = this.records.length;
    notes.push(n > 0 ? `計測の記録（${n} 件）と累進の状態は残しています` : '計測と累進の状態は残しています');
    if (outside > 0) notes.push(`うち ${outside} 件は表示できなくなった図形の計測なので、記録の一覧にだけ残しています（図面の上には出しません）`);
    if (!pointsShown || originsOut > 0) notes.push('表示できなくなった図形の上にあった計測中の点・累進の起点は外しました');
    return notes;
  }

  /** 仮置きした図面を正式に保存する（一覧の記録を足すだけ）。できなければ、仮置きは消して知らせる */
  private async commit(token: string, name: string, key: string, size: number): Promise<void> {
    stage('commit');
    try {
      await commitPending(token, name, key, size);
      stage('commit-ok');
    } catch {
      stage('commit-fail');
      void discardPending(token).catch(() => {});
      this.moreHint('端末に保存できませんでした（空き容量をご確認ください）。\n次に起動したときの表示と最近の一覧には入りません');
    }
    await this.refreshRecent();
  }

  /**
   * 読み込めた図面を端末に取っておく（次に起動したときの復元と、最近の一覧）。
   * 保存できなくても閲覧は続けられるが、次の起動や圏外で一覧から開けると思わないよう知らせる
   */
  private async remember(name: string, buffer: ArrayBuffer, key: string): Promise<void> {
    stage('save');
    try {
      const dropped = await saveOpened(name, buffer, key);
      stage('save-ok');
      if (dropped > 0) this.moreHint('端末の空きが少ないため、最近の図面の古いものを一覧から外しました');
    } catch {
      stage('save-fail');
      this.moreHint('端末に保存できませんでした（空き容量をご確認ください）。\n次に起動したときの表示と最近の一覧には入りません');
    }
    await this.refreshRecent();
  }

  /**
   * 読み込めなかったことを知らせる。図面を表示しているときや、ほかの図面を読み込んでいる途中なら、
   * 最初の画面は出さずに知らせだけ出す（閉じるボタンのない最初の画面で、図面や読み込み中の表示を覆わないように）
   */
  private fail(message: string): void {
    const text = `読み込めませんでした: ${message}`;
    // 選んだ図面を開けなかった。前の図面の出し直しを預けていれば、ここで出し直す
    if (!this.active && this.resumeRestore()) {
      this.hint(text, 6000);
      return;
    }
    if (this.active) {
      // ほかの図面を読み込んでいる途中なら、その「読み込み中」は消さない（受け取り中に出した名前は戻す）。
      // 縦向きでは知らせが読み込み中の幕の下に隠れるので、幕の文にも添える
      el('loading-text').textContent = `${this.loadingPhase}（${text}）`;
      this.hint(text, 6000);
      return;
    }
    el('loading').classList.add('hidden');
    if (this.dropLineless()) {
      this.hint(text, 6000);
      return;
    }
    if (this.scene) {
      // 表示中の図面はそのまま使える
      this.hint(text, 6000);
      return;
    }
    this.showWelcome(text, true);
  }

  /**
   * 選んだ（落とした）ファイルを開く。中身を丸ごと読む前に、大きさと先頭のバイト列で形式を確かめる
   * （動画などを誤って選んだとき、読み込みと複製でメモリを使い果たしてページごと落ちないように）。
   * agreed は、選ぶ前に記録が消えることを確かめてあるか
   */
  private async openPicked(f: File, agreed = false): Promise<void> {
    const fileId = `file:${f.name}:${f.size}:${f.lastModified}`;
    // 別の図面を読み出している途中なら、読み出しが終わってから開く（大きな図面を 2 つ同時に読み出さない。最後の選択を優先、I-105）
    if (this.earlyReading) {
      this.queueOpen(() => void this.openPicked(f, agreed), fileId);
      return;
    }
    // 選択が決まったらすぐ読み込み中を出す（D-151）
    const seq = await this.beginEarlyLoading(f.name, false, fileId);
    let buffer: ArrayBuffer | Blob;
    try {
      const head = new Uint8Array(await f.slice(0, DETECT_BYTES).arrayBuffer());
      // ZIP は中の図面を取り出してから確かめる（大きさだけ先に見る）
      const reason = isZipHead(head) && f.size <= MAX_FILE_BYTES ? null : rejectReason(f.size, head, f.name);
      if (reason) {
        if (this.endEarlyReading(seq)) return;
        if (this.loadSeq === seq && !this.active) this.fail(reason);
        return;
      }
      // ZIP は丸ごと読まずに渡す（中の図面だけを取り出す。ZIP と図面の両方をメモリに載せない）
      buffer = isZipHead(head) ? f : await f.arrayBuffer();
    } catch {
      if (this.endEarlyReading(seq)) return;
      if (this.loadSeq === seq && !this.active) this.fail('ファイルを読み取れませんでした');
      return;
    }
    // 読み出しているあいだに別の図面が選ばれていたら、そちらを開く（読み出したものは開かない）
    if (this.endEarlyReading(seq)) return;
    // 読み出しているあいだに別の読み込み（渡された図面など）が始まっていたら、こちらは開かない
    if (this.loadSeq !== seq) return;
    await this.openBuffer(buffer, f.name, agreed);
  }

  /**
   * 受け取ったファイルを開く。ZIP なら中の図面（この版で開く形式のもの）を取り出す（LINE などは .jww を ZIP にして届けるため）。
   * 1 つならそのまま開き、いくつもあれば「図面を開く」の一覧に並べて選んでもらう。
   * agreed は、記録が消えることを確かめてあるか（一覧から選ぶときに聞き直さない）
   */
  private async openBuffer(buffer: ArrayBuffer | Blob, name: string, agreed = false, source?: string): Promise<void> {
    if (buffer instanceof Blob) {
      // 名前が .zip でも中身が ZIP でなければ、ふつうの図面として開く
      const before = this.loadSeq;
      const blob = buffer;
      const zip = await blob.slice(0, 4).arrayBuffer().then((h) => isZipHead(new Uint8Array(h)), () => false);
      if (!zip) buffer = await blob.arrayBuffer();
      // 読むあいだに別の図面を開き始めていたら、こちらは開かない
      if (this.loadSeq !== before) return;
    }
    if (!(buffer instanceof Blob) && !isZipHead(new Uint8Array(buffer, 0, Math.min(4, buffer.byteLength)))) return this.load(buffer, name, true, source);
    const seq = ++this.loadSeq;
    this.showLoading(name);
    let newer = false;
    if (this.shareUi) {
      // ミテハカールの共有のファイルか（ふつうの ZIP なら null）
      let pack: Awaited<ReturnType<typeof openPack>>;
      try {
        pack = await openPack(buffer);
      } catch (e) {
        if (this.loadSeq !== seq) return;
        el('loading').classList.add('hidden');
        this.fail(e instanceof PackError ? e.message : 'ファイルを読み取れませんでした');
        return;
      }
      if (this.loadSeq !== seq) return;
      newer = pack?.kind === 'newer';
      if (pack?.kind === 'ok') {
        el('loading').classList.add('hidden');
        return this.shareUi.arrived(pack, agreed);
      }
    }
    const NEWER = '新しい版のミテハカールで作ったファイルです。アプリを新しくすると、計測の記録も受け取れます';
    let entries: ZipEntry[];
    try {
      entries = await drawingsInZip(buffer, MAX_FILE_BYTES, OPEN_FORMATS);
    } catch (e) {
      el('loading').classList.add('hidden');
      this.fail(e instanceof Error && e.message ? e.message : 'ZIP を展開できませんでした');
      return;
    }
    el('loading').classList.add('hidden');
    if (entries.length === 0) {
      this.fail(newer ? NEWER : `${name} の中に図面（${OPEN_EXTS.join('・')}）がありません`);
      return;
    }
    if (entries.length === 1) {
      // 図面が 1 つだけなら、その場で展開して開く（ZIP の中身はこのあと手放す）
      const entry = entries[0];
      this.showLoading(entry.name);
      let data: ArrayBuffer;
      try {
        data = await entry.extract();
      } catch (e) {
        el('loading').classList.add('hidden');
        this.fail(e instanceof Error && e.message ? e.message : 'ZIP を展開できませんでした');
        return;
      }
      const done = this.load(data, entry.name, true, source);
      // 図面は開けるので開き、記録を受け取れないことを知らせる
      if (newer) this.openedNote = NEWER;
      return done;
    }
    if (newer) this.hint(NEWER, 8000);
    this.zipChoices = entries;
    this.zipAgreed = agreed;
    const size = (b: number): string => (b >= 1024 * 1024 ? `${(b / 1024 / 1024).toFixed(1)}MB` : `${Math.max(1, Math.round(b / 1024))}KB`);
    el('zip-caption').textContent = `${name} の中の図面（${entries.length} 件）`;
    el('zip-list').innerHTML = entries.map((e, i) => '<div class="recent-row">'
      + `<button class="recent-open" data-zip="${i}"><span class="recent-name">${escapeHtml(e.name)}</span>`
      + `<span class="recent-meta">${size(e.size)}</span></button></div>`).join('');
    el('zip-choices').classList.remove('hidden');
    this.undoRemove = null;
    this.renderRecent();
    el('welcome').classList.add('hidden');
    this.openSheet('files-panel');
  }

  /** アプリに入れた見本の図面を開く。最近の一覧や次の起動には残さない */
  private openSample(): void {
    this.whenDiscardOk(() => void this.loadSample());
  }

  private async loadSample(): Promise<void> {
    try {
      void this.load(await fetchSample(), SAMPLE_NAME, false);
    } catch {
      this.fail('見本の図面を読み出せませんでした');
    }
  }

  /** ZIP の中から選んだ図面を開く */
  private openZipChoice(index: number): void {
    const entry = this.zipChoices[index];
    if (!entry) return;
    const open = async (): Promise<void> => {
      // 確かめているあいだに一覧が出し直されていたら（別の ZIP を開いたなど）、古い図面は開かない
      if (this.zipChoices[index] !== entry) return;
      // 選んだ図面だけをここで展開する。一覧を片付けて ZIP の中身を手放すのは、展開できてから
      // （展開に失敗しても、「図面を開く」の一覧から選び直せるように）
      const seq = ++this.loadSeq;
      this.openSheet(null);
      this.showLoading(entry.name);
      let data: ArrayBuffer;
      try {
        data = await entry.extract();
      } catch (e) {
        el('loading').classList.add('hidden');
        this.fail(e instanceof Error && e.message ? e.message : 'ZIP を展開できませんでした');
        return;
      }
      // 展開しているあいだにほかの図面を開き始めていたら、こちらは開かない
      if (this.loadSeq !== seq) return;
      if (this.zipChoices[index] === entry) this.clearZipChoices();
      void this.load(data, entry.name);
    };
    if (this.zipAgreed) void open();
    else this.whenDiscardOk(() => void open());
  }

  private clearZipChoices(): void {
    this.zipChoices = [];
    el('zip-choices').classList.add('hidden');
    el('zip-list').innerHTML = '';
  }

  /** 最初の画面を出す。note があれば、はじめの案内の文の代わりに出す（読み込めなかった知らせなど） */
  private showWelcome(note?: string, error = false): void {
    const w = el('welcome');
    el('btn-retry-open').classList.add('hidden');
    const body = w.querySelector<HTMLElement>('.welcome-body p');
    if (body) {
      if (body.dataset.text === undefined) body.dataset.text = body.textContent ?? '';
      body.textContent = note ?? body.dataset.text;
      body.classList.toggle('error', error);
    }
    // ボタンを隠したままだと、「図面を開く」で出す一覧も隠れて見えないので戻す
    this.setUiHidden(false);
    w.classList.remove('hidden');
  }

  /**
   * 前回、図面を開いている途中でアプリが終了していたことを、最初の画面で知らせる。
   * 止めている渡された図面があれば「もう一度開く」を出す（押したときだけ開く）
   */
  private showInterrupted(name: string): void {
    const held = this.heldIncoming;
    this.showWelcome(interruptedNote(held?.name ?? name, !!held));
    el('btn-retry-open').classList.toggle('hidden', !held);
  }

  /** 一部未表示の印（上のバーと、ボタンを隠しているあいだの丸）を、いまの図面に合わせる */
  private updateMissingUi(): void {
    const missing = !!this.scene?.missing;
    el('btn-missing').classList.toggle('hidden', !missing);
    el('btn-missing-full').classList.toggle('hidden', !missing);
    el('readout-missing').classList.toggle('hidden', !missing);
    // 作業4：「読めた所だけ」の図面では、図面の一部だけであることをずっと出す
    if (missing || this.partialMark) {
      this.partialMark = !!this.scene?.trust;
      const mark = this.partialMark ? '⚠ 図面の一部だけです' : '⚠ 一部未表示';
      el('btn-missing').textContent = mark;
      el('readout-missing').textContent = mark;
    }
    if (!missing && !el('missing-panel').classList.contains('hidden')) this.openSheet(null);
  }

  /** 一部未表示の内訳を出す（ボタンを隠していれば戻してから） */
  private showMissing(): void {
    const m = this.scene?.missing;
    if (!m) return;
    this.setUiHidden(false);
    const trust = this.scene?.trust;
    const bad = trust ? this.info?.groups.filter((g) => g.used && !trust.groups[g.no]).map((g) => hex1(g.no)).join('・') : '';
    el('missing-body').innerHTML = missingDetail(m, trust, bad);
    this.openSheet('missing-panel');
  }

  /** 一部未表示の図面で、この図面で初めて累進を使うときは、寸法が欠けている可能性を添える */
  private withRuishinNote(text: string): string {
    if (!this.scene?.missing || this.missingNoted.ruishin) return text;
    this.missingNoted.ruishin = true;
    return `${MISSING_RUISHIN_NOTE}\n${text}`;
  }

  /** 止めていた渡された図面を開き直す */
  private retryHeld(): void {
    const held = this.heldIncoming;
    if (!held) return;
    this.heldIncoming = null;
    el('btn-retry-open').classList.add('hidden');
    void held.retry();
  }

  /** 止めていた渡された図面の写しを片付ける（元の場所のファイルには触れない） */
  private discardHeld(): void {
    const held = this.heldIncoming;
    if (!held) return;
    this.heldIncoming = null;
    el('btn-retry-open').classList.add('hidden');
    void held.discard();
  }

  /** 描画用データを GPU へ送り、文字を用意する（段階の記録も） */
  private uploadScene(scene: Scene, index: SnapIndex): void {
    stage('gpu', mb(sceneBytes(scene)));
    this.renderer.setScene(scene);
    // 段階 B-1：見える範囲の線分を選ぶのに、この図面の吸着の索引を使う（新しい索引は作らない）
    this.renderer.setCullIndex(index, scene);
    this.textLayer.setTexts(scene.texts);
    stage('gpu-ok');
    this.logFirstDraw = true;
  }

  private onLoaded(scene: Scene, info: LoadedInfo, key: string | null = null, built?: SnapIndex, noK = false): void {
    // 吸着の索引は、いまの図面の状態を書き換える前に作る。壊れた座標などで作れなければここで止まり、前の図面がそのまま残る
    // （読み込みの流れでは、案内文を「計測機能を準備中」にしてから先に作って渡す）
    const index = built ?? buildSnapIndex(scene);
    this.scene = scene;
    this.info = info;
    // 前の図面のために出していた確かめる窓は閉じる（窓の答えを新しい図面に当てない）。消した点も前の図面のものなので戻さない
    this.closeConfirm(false);
    this.drawingNo++;
    this.cleared = null;
    this.uploadScene(scene, index);
    this.snapIndex = index;
    this.loadChains(scene);
    // 前に読み込めなかったときの最初の画面が出ていたら、図面の上に残さない
    el('welcome').classList.add('hidden');
    this.points = [];
    this.manualScale = false;
    this.selected = -1;
    this.previewEntity = -1;
    this.shapeCache = null;
    this.layerPick = -1;
    this.colorPick = -1;
    this.layerPickShape = null;
    this.overlap = null;
    this.updateLayerPickBar();
    // 別の図面では、属性のパネルは縮めずに出す（縮めたままだと長さや線色の行が見えない）
    el('inspect-panel').classList.remove('collapsed');
    this.layerPast = [];
    this.layerFuture = [];
    this.colorPast = [];
    this.colorFuture = [];
    this.layerSaved = null;
    this.invertOrigin = null;
    this.fitCache.clear();
    this.lastFitMs = 0;
    this.viewBeforeFit = null;
    this.backRect = null;
    this.fittedView = null;
    this.fitStale = false;
    this.fitBasis = null;
    clearTimeout(this.fitCheckTimer);
    this.layers.useCounts(scene.layerCounts);
    // 計測の記録はその図面のものなので、別の図面では消す（同じ図面を開き直したときも、縮尺などが変わりうるので消す）
    // （端末に残しているときは、画面から外すだけ。端末に残した分は変えない）
    const dropped: Array<[number, Fate]> = [[this.records.length, this.recStore?.fate() ?? 'lost']];
    this.recStore?.leave();
    this.recPanel?.leave();
    // 前の図面を出し直せなかったときの控えは、同じ図面なら下で当て直し、ほかの図面なら消えたものとして数える
    const kept = this.kept;
    this.kept = null;
    const reuse = kept !== null && key !== null && kept.key === key
      && scene.entities.count === kept.entities && segsOf(scene).count * 4 === kept.lineFloats && scene.scales.length === kept.scales.length;
    if (kept && !reuse) dropped.push([kept.records.length, this.recStore?.fateOf(kept.recId, kept.records.length) ?? 'lost']);
    // I-108（D-165）：K が使えず同じ図面を K の予定なしで読み直したときは、計測・累進の状態を持ち越す（下で当て直す）。
    // 読み直した図面が前の図面の頭の部分（図形の数が同じか少ない・縮尺の数が同じ）のときだけ
    const carry = this.noKCarry;
    this.noKCarry = null;
    const carried = carry !== null && noK && carry.key === key && carry.name === info.name && carry.records === this.records
      && scene.entities.count <= carry.entities && scene.scales.length === carry.scales.length ? carry : null;
    if (carried) dropped[0][0] = 0;
    this.records = [];
    this.nextRecordNo = 1;
    this.forgetFocus();
    this.updateRecordsUi();

    // 同じ図面を開き直したときは、前に隠していた色とレイヤをそのまま隠す。
    // 記録がなければ、レイヤは Jw_cad で保存したときの表示状態から始める。
    // 図面の側が変わっていたら（同じ名前の別の図面・保存し直した図面）、色もレイヤも記録は使わない
    // （別の図面で線が黙って隠れ、吸着もしなくならないように）
    const saved = loadViewState(info.name);
    const sameDrawing = saved.jw === drawingFingerprint(info);
    // 平らな形式（DXF）はグループを見せないので、グループのスイッチは常に入れておく
    this.layers.flat = info.layerMode === 'flat';
    delete el('layer-list').dataset.filter;
    el('btn-layer-jw').textContent = info.format === 'jww' ? 'Jw_cad の状態' : '元の図面の状態';
    this.dxfChosen = false;
    this.dxfUnit = sameDrawing && info.format === 'dxf' ? saved.dxfUnit ?? null : null;
    this.dxfScale = sameDrawing && info.format === 'dxf' ? saved.dxfScale ?? 1 : 1;
    if (info.format === 'dxf') this.applyDxfScale(scene, info);
    const hiddenPens = new Set(sameDrawing ? saved.pens : []);
    this.hiddenGroups = new Set();
    scene.groups.forEach((g, i) => {
      if (hiddenPens.has(g.penColor)) this.hiddenGroups.add(i);
    });
    if (sameDrawing && saved.groups && saved.layers) {
      this.layers.applyHidden({ groups: saved.groups, layers: saved.layers, stash: saved.stash });
    } else {
      this.layers.resetToJw(info.groups, info.writeGroup);
    }
    // 図形の入ったグループが一つだけなら、最初からレイヤを並べておく
    this.expandedGroups.clear();
    const usedGroups = info.groups.filter((g) => g.used);
    if (usedGroups.length === 1) this.expandedGroups.add(usedGroups[0].no);

    this.applyDisplay(false);
    this.buildDisplayPanel();
    this.buildLayerPanel();

    // 見えている線が最も多いレイヤグループの縮尺を既定にする
    const tally = new Map<number, number>();
    const segs = segsOf(scene);
    for (let i = 0; i < segs.count; i++) {
      if (!index.lineVisible(i)) continue;
      const g = scene.entities.group[segs.entity(i)];
      tally.set(g, (tally.get(g) ?? 0) + 1);
    }
    let bestGroup = info.writeGroup;
    let bestCount = -1;
    for (const [g, c] of tally) {
      if (c > bestCount) { bestCount = c; bestGroup = g; }
    }
    this.measureScale = scene.scales[bestGroup] || 1;
    this.defaultScale = this.measureScale;

    el('title').textContent = info.name;
    this.missingNoted = { measure: false, ruishin: false };
    this.updateMissingUi();
    this.updatePanels();
    this.updateReadout();
    this.updateInspect();
    // くわしい情報の開け閉めは、前の図面から引き継がない
    document.getElementById('info-more')?.remove();
    this.buildInfoPanel();
    this.fit();
    // 文字もその場で描き直す。待つと、前の図面の文字が新しい図面の上に少しのあいだ残って見える
    this.textLayer.render(this.view);
    // 読み込んだときの全体表示も全体を見ているものとする（ここで「全体」を押しても戻る先は作らない）
    this.recordFit();
    // 隠れているものがあれば知らせる（前回隠した線色も、レイヤと同じく）
    const notes: string[] = [];
    if (reuse && kept) notes.push(this.applyKept(kept, scene));
    if (carried) notes.push(...this.applyNoKCarry(carried, scene, index));
    const hiddenLayers = this.layers.hiddenCount(scene.layerCounts);
    if (hiddenLayers > 0) notes.push(`${hiddenLayers} 個のレイヤが非表示です`);
    if (this.hiddenGroups.size > 0) notes.push(`前回隠した ${this.hiddenGroups.size} 色の線を隠しています`);
    // 渡された図面（共有・ドラッグ）では開く前に聞けないので、前の図面の記録が消えたことをここで知らせる
    const lostRecords = dropped.reduce((n, [k, f]) => n + (f === 'lost' ? k : 0), 0);
    const heldRecords = dropped.reduce((n, [k, f]) => n + (f === 'held' ? k : 0), 0);
    if (lostRecords > 0) notes.push(`前の図面の計測の記録（${lostRecords} 件）は消えました`);
    if (heldRecords > 0) notes.push(`前の図面の計測の記録（${heldRecords} 件）は、まだ端末に残せていません（アプリを閉じるまでは覚えています）`);
    if (this.noKNote) {
      // 段階 A-3（M）：K が使えなかったので、K の予定なし（1.5.0 と同じ量まで）で読み直した
      notes.push('この端末では大きな図面の描き方が使えなかったので、扱える量まで読み直しました');
      this.noKNote = false;
    }
    if (scene.missing) {
      // 上限に当たって実際に図形が欠けたときは、長めに知らせる（上のバーの「⚠ 一部未表示」は出し続ける）
      const lead = scene.trust
        ? '⚠ 読めた所だけを表示しています。図面の一部だけです。図面名の下の「⚠ 図面の一部だけです」を押すと内訳を確かめられます'
        : '⚠ 一部の図形を表示していません。図面名の下の「⚠ 一部未表示」を押すと内訳を確かめられます';
      this.openHint([lead, ...notes].join('\n'), 8000);
    } else if (notes.length > 0) {
      this.openHint(`読み込みました。${notes.join('。')}`, 2600);
    } else {
      // 読み込みの数や時間は図面情報に残し、ここでは次にすること（測り方）だけを、最初の数回だけ知らせる
      this.openNote.until = 0;
      if (this.tool === 'measure' && takeTapGuide()) this.hint(TAP_GUIDE, 4000);
      else this.clearHint();
    }
  }

  // ---------- ビュー ----------

  /** 見えている図形での「全体」の範囲（色・レイヤの見え方ごとに覚えておく） */
  private visibleFit(): Bounds {
    const scene = this.scene!;
    const key = this.visibleKey;
    let bounds = this.fitCache.get(key);
    if (bounds) {
      // 使ったものを新しい側へ
      this.fitCache.delete(key);
    } else {
      const tf = performance.now();
      // どの色もどのレイヤも見えているなら、解析の作業場で求めた範囲（すべて見えているとき）と同じなので、それを使う。
      // 円・円弧の多い図面で、開くたびに同じ計算を 2 回しないため（D-142 2。答えは同じ）
      const cv = this.colorVisible;
      const all = cv.length === scene.colorGroup.length && cv.every((v) => v === 1) && this.layerMask.every((v) => v === 1);
      bounds = all && scene.fitAll ? { ...scene.fitBounds }
        : fitScene(scene, (color, layer) => this.colorVisible[color] === 1 && this.layerMask[layer] === 1);
      this.lastFitMs = performance.now() - tf;
      if (this.fitCache.size >= 4) this.fitCache.delete(this.fitCache.keys().next().value!);
    }
    this.fitCache.set(key, bounds);
    return bounds;
  }

  /**
   * 図形の範囲 b（既定は見えている図形の範囲）がちょうど収まる表示（いまの画面の大きさとパネルで）。
   * withSheets なら開いているシートも避ける（記録へ動かすとき。全体表示では一時的なシートは数えない）
   */
  private fitView(b: Bounds = this.visibleFit(), withSheets = false): View {
    // 見えている図形（色・レイヤ）だけで範囲を決める。隠したレイヤに残った図形で図面が小さくならないように
    // 上のバーと下（横向きでは右）のパネルに隠れない範囲に収める。狭すぎるときは画面全体に
    const ins = this.measureInsets(withSheets);
    const bw = Math.max(b.maxX - b.minX, 1e-6);
    const bh = Math.max(b.maxY - b.minY, 1e-6);
    // 収める枠の候補（CSS ピクセル）。横向きで縦に並べたツールバーの列は、どの枠でもいつも避ける
    const top0 = ins.top;
    const bottom0 = this.cssH - ins.bottom;
    const railRight = this.cssW - ins.rail;
    const boxes = [{ l: ins.left, t: top0, r: this.cssW - ins.right, b: bottom0 }];
    // 横向きで右に寄せたパネルがあれば、その上（ツールバーの手前まで幅いっぱい）にも収めてみて、大きく見える方を使う。
    // 横長の図面は右下の小さなパネルの上に、縦長の図面はパネルの左に収まる
    if (ins.right > ins.rail) boxes.push({ l: ins.left, t: top0, r: railRight, b: Math.min(bottom0, ins.rightTop - 8) });
    let box: { l: number; t: number; r: number; b: number } | null = null;
    let best = 0;
    // 記録を見せるときは、小さい画面（幅 320）で帯の下に記録が隠れないよう、低い枠でも使う
    const least = withSheets && this.viewBar ? 0.25 : 0.4;
    for (const x of boxes) {
      // 狭すぎる枠は使わない
      if (x.r - x.l < this.cssW * 0.25 || x.b - x.t < this.cssH * least) continue;
      const z = Math.min((x.r - x.l) / bw, (x.b - x.t) / bh);
      if (z > best) {
        best = z;
        box = x;
      }
    }
    // どの枠も狭すぎれば、ツールバーの列だけを避ける（高さも足りなければ画面の上から下まで）
    if (!box) box = { l: ins.left, t: bottom0 - top0 < this.cssH * least ? 0 : top0, r: railRight, b: bottom0 - top0 < this.cssH * least ? this.cssH : bottom0 };
    const availW = box.r - box.l;
    const availH = box.b - box.t;
    const w = availW * this.dpr;
    const h = availH * this.dpr;
    const zoom = Math.min(w / bw, h / bh) * 0.94;
    // 収める枠の中央に図面の中央が来るように、画面の中央からずらす
    const midX = (box.l + availW / 2) * this.dpr;
    const midY = (box.t + availH / 2) * this.dpr;
    const cx = (b.minX + b.maxX) / 2 - (midX - (this.cssW * this.dpr) / 2) / zoom;
    const cy = (b.minY + b.maxY) / 2 + (midY - (this.cssH * this.dpr) / 2) / zoom;
    return Number.isFinite(zoom) && zoom > 0 && Number.isFinite(cx) && Number.isFinite(cy)
      ? { cx, cy, zoom }
      : { cx: 0, cy: 0, zoom: 1 };
  }

  private fit(): void {
    if (!this.scene) return;
    this.view = this.fitView();
    this.textLayer.setTexts(this.scene.texts);
    this.requestDraw(true);
  }

  /**
   * 2 つの表示がほとんど同じか（倍率の差が 3% 以内で、中心のずれが画面で 32px 以内）。
   * 全体を見ているときに指が少し触れて動いた程度なら、同じとみなす
   */
  private nearView(a: View, b: View): boolean {
    const zoomSame = Math.abs(Math.log(a.zoom / b.zoom)) < 0.03;
    const shift = (Math.hypot(a.cx - b.cx, a.cy - b.cy) * b.zoom) / this.dpr;
    return zoomSame && shift < 32;
  }

  /** 全体に合わせた表示（読み込んだときや「全体」を押したとき）から、ほとんど動かしていないか */
  private stillFitted(): boolean {
    return this.fittedView !== null && this.nearView(this.view, this.fittedView);
  }

  /**
   * 「前の範囲」に戻せるか。「全体」を押してからほとんど動かしておらず、
   * そのあと見えるもの（色・レイヤ）や画面の大きさ（向き）が変わって全体の範囲が変わってもいないとき
   */
  private canGoBack(): boolean {
    return this.viewBeforeFit !== null && this.stillFitted() && !this.fitStale;
  }

  /** 全体に合わせた表示と、そのときの図形の範囲・画面の大きさを覚える */
  private recordFit(): void {
    if (!this.scene) return;
    this.fittedView = { ...this.view };
    this.fitBasis = { bounds: this.visibleFit(), w: this.cssW, h: this.cssH, dpr: this.dpr, rail: this.railShown() };
    this.fitStale = false;
    clearTimeout(this.fitCheckTimer);
  }

  /**
   * 全体の範囲が変わったか（見える色・レイヤで図形の範囲が変わったか、画面の大きさ・向きが変わったか）を確かめる。
   * 変わっていなければ（範囲の内側のレイヤを隠しただけ、背景を変えただけなど）「前の範囲」のまま。
   * 変わっていればボタンを「全体」に戻して、押すと合わせ直せるようにする。
   * 戻る先があって全体を見ているときだけ確かめる（それ以外では使わないので、図形の範囲を求める手間を省く）
   */
  private checkFitStale(): void {
    clearTimeout(this.fitCheckTimer);
    const basis = this.fitBasis;
    if (!this.scene || !basis || this.viewBeforeFit === null || !this.stillFitted()) return;
    // 横向きのまま端末の向きを逆にすると、大きさは同じでもツールバーが反対側へ移って見える所が変わる
    if (basis.w !== this.cssW || basis.h !== this.cssH || basis.dpr !== this.dpr || basis.rail !== this.railShown()) {
      this.fitStale = true;
    } else {
      // パネルの高さは合わせたときと違うことがあるので、どちらもいまのパネルで合わせた表示どうしを比べる
      this.fitStale = !this.nearView(this.fitView(basis.bounds), this.fitView());
    }
    this.requestDraw();
  }

  /** 見えるものを変えた直後は描き直しを先にして、全体の範囲が変わったかは少し待ってから確かめる */
  private scheduleFitCheck(): void {
    clearTimeout(this.fitCheckTimer);
    if (!this.fitBasis || this.viewBeforeFit === null) return;
    this.fitCheckTimer = window.setTimeout(() => this.checkFitStale(), 150);
  }

  /**
   * 右下のボタン。ふだんは「全体」で、押す前の範囲を覚えてから全体を表示する。
   * 全体を表示したまま（ほとんど動かさずに）もう一度押すと「前の範囲」として、覚えておいた範囲に戻る
   */
  private fitOrBack(): void {
    if (!this.scene) return;
    if (this.seenFrom) {
      this.leaveRecords();
      return;
    }
    // 見えるものを変えた直後で、まだ確かめていなければここで確かめる
    this.checkFitStale();
    if (this.canGoBack()) {
      this.view = { ...this.viewBeforeFit! };
      this.viewBeforeFit = null;
      this.backRect = null;
      this.fittedView = null;
      this.fitBasis = null;
      this.fitStale = false;
      // 文字はその場で描き直す（待つと、全体表示のときの小さな文字が一瞬ずれて見える）
      this.textLayer.render(this.view);
      this.requestDraw(true);
      this.updateFitButton();
      return;
    }
    const before = { ...this.view };
    // 押す前にパネルやバーに隠れずに見えていた範囲。全体を見ているあいだ囲って見せる
    const beforeRect = this.visibleRect(before);
    // 全体を見ていたまま（見えるものや画面の向きが変わって合わせ直すだけ）なら、戻る先は前のまま。
    // 読み込んだときの全体表示からなら、戻る先はない
    const wasFitted = this.stillFitted();
    const keep = this.viewBeforeFit;
    this.fit();
    this.textLayer.render(this.view);
    if (wasFitted) {
      // 画面を回したあとなどは、「前の範囲」で戻ったときに映る所がいまの画面の形で変わるので、囲いも合わせ直す
      this.viewBeforeFit = keep;
      this.backRect = keep ? this.visibleRect(keep) : null;
    } else if (this.nearView(before, this.view)) {
      // 動かしたあとでも、ほとんど全体を見ていたなら戻る先はない
      this.viewBeforeFit = null;
      this.backRect = null;
    } else {
      this.viewBeforeFit = before;
      this.backRect = beforeRect;
    }
    this.recordFit();
    this.updateFitButton();
  }

  /**
   * 上のバーと下（横向きでは右）のパネル、横向きで縦に並べたツールバーに隠れずに見えている範囲（CSS ピクセル）
   */
  private visibleArea(): { top: number; bottom: number; left: number; right: number } {
    const ins = this.measureInsets();
    let top = ins.top;
    let bottom = this.cssH - ins.bottom;
    let left = ins.left;
    let right = this.cssW - ins.right;
    // 横向きで右に寄せたパネルが見えている高さの半分に届かない（右下の小さなパネル）なら、
    // その上は（右に並べたツールバーの手前まで）幅いっぱいに見えているので、パネルの分は幅を削らない
    if (ins.right > ins.rail && ins.rightTop > top + (bottom - top) / 2) right = this.cssW - ins.rail;
    // パネルで見える所がほとんど残らないときは、画面全体を見ているものとする
    if (bottom - top < 40) {
      top = 0;
      bottom = this.cssH;
    }
    if (right - left < 40) {
      left = 0;
      right = this.cssW;
    }
    return { top, bottom, left, right };
  }

  /** 表示 v のとき、バーやパネル、ツールバーに隠れずに見えている範囲（図面座標） */
  private visibleRect(v: View): Bounds {
    const { top, bottom, left, right } = this.visibleArea();
    const k = this.dpr / v.zoom;
    return {
      minX: (left - this.cssW / 2) * k + v.cx,
      maxX: (right - this.cssW / 2) * k + v.cx,
      minY: (this.cssH / 2 - bottom) * k + v.cy,
      maxY: (this.cssH / 2 - top) * k + v.cy,
    };
  }

  /**
   * 選んだ図形や置いた点をパネルの上に出すための、自動の移動。
   * 全体を見ていたなら、動かしたあとも全体を見ているものとする（「前の範囲」に戻れるまま）。
   * 指で動かした分は数えたままにするため、覚えている表示も同じだけずらす
   */
  private autoPan(move: () => void): void {
    const keep = this.stillFitted();
    const b = { ...this.view };
    move();
    if (keep && this.fittedView) {
      this.fittedView = {
        ...this.fittedView,
        cx: this.fittedView.cx + (this.view.cx - b.cx),
        cy: this.fittedView.cy + (this.view.cy - b.cy),
      };
    }
  }

  /** 「全体」のボタンの表示を、いま戻れるかどうかに合わせる（変わったときだけ書き換える） */
  private updateFitButton(): void {
    // 全体の表示から大きく動かしたら、戻る先は忘れる（あとで全体の近くへ戻ってきたときに、古い範囲へ飛ばないように）
    if (this.fittedView && !this.stillFitted()) {
      this.viewBeforeFit = null;
      this.backRect = null;
      this.fittedView = null;
      this.fitBasis = null;
    }
    // 記録を見ているあいだは、見始める前の範囲に戻すボタンにする
    const back = this.seenFrom !== null || this.canGoBack();
    if (back === this.fitBackShown) return;
    this.fitBackShown = back;
    const btn = el('btn-fit');
    // 「前の範囲」に戻せるあいだは、図面の上の囲いと同じ橙にする
    btn.classList.toggle('back', back);
    btn.querySelector('use')?.setAttribute('href', back ? '#i-back' : '#i-fit');
    const label = btn.querySelector('span');
    if (label) label.textContent = back ? '前の範囲' : '全体';
    btn.setAttribute('aria-label', back ? '前の範囲に戻す' : '全体を表示');
  }

  /**
   * 横向きのとき、ツールバーを縦に並べる側。縦向きで下だった側で、
   * 端末を左に回す（上が左へ行く）と右、右に回すと左になる。向きが分からなければ右
   */
  private railSide(): 'left' | 'right' {
    // iOS の Safari では window.orientation が確か（左に回すと 90、右に回すと -90）。無ければ Screen Orientation API
    const o = (window as unknown as { orientation?: unknown }).orientation;
    const angle = typeof o === 'number' ? o : screen.orientation?.angle;
    return angle === -90 || angle === 270 ? 'left' : 'right';
  }

  /** いま縦に並べて見せているツールバーの側（横に並べているときは空） */
  private railShown(): string {
    const r = el('toolbar').getBoundingClientRect();
    if (!(r.height > r.width)) return '';
    return r.left + r.width / 2 > this.cssW / 2 ? 'right' : 'left';
  }

  /** ツールバーを並べる側を <html data-rail> に書く（index.html でも最初に書いている）。変わったら true */
  private updateRail(): boolean {
    const side = this.railSide();
    const root = document.documentElement;
    if (root.dataset.rail === side) return false;
    root.dataset.rail = side;
    return true;
  }

  /**
   * 距離・面積・体積・角度の 4 つが、操作の段（縮尺・直交・色の右）で 1 つ 44px 以上の幅を取れないときは、
   * 操作の段の下の別の段に並べる（狭い画面）。幅に余裕があるときは 1 段のまま。
   * パネルの幅は画面の大きさと向きだけで決まるので、パネルを出したときと画面の大きさが変わったときに決め直す
   * （点を置いたり消したりしても段は変わらず、ボタンも動かない）
   */
  private fitModeRow(): void {
    const box = el('readout');
    const bar = box.querySelector<HTMLElement>('.readout-bar');
    if (!bar || box.classList.contains('hidden')) return;
    // 並べ方で直交の幅が変わる（別の段にすると「直交」の文字を出す）ので、いったん 1 段に戻してから測る。
    // こうすると、前の並べ方（画面を回す前など）によらず、同じ幅なら同じ並べ方になる
    box.classList.remove('modes-row');
    const w = bar.clientWidth;
    if (w === 0) return;
    // 1 段に並べるのに要る幅：縮尺・直交・色とその間（8px × 3）、4 つのボタン（44px）とその間（2px × 3）、枠の内側の余白（2px × 2）
    const others = ['btn-scale', 'btn-ortho', 'btn-color'].reduce((sum, id) => sum + el(id).offsetWidth, 0);
    const need = others + 8 * 3 + 44 * 4 + 2 * 3 + 2 * 2;
    box.classList.toggle('modes-row', w < need);
  }

  private resize(): void {
    // 横向きのまま端末の向きを逆にしたときは、大きさが同じでもツールバーが反対側へ移るので測り直す
    const railMoved = this.updateRail();
    this.dpr = Math.min(window.devicePixelRatio || 1, 3);
    // 画面の数値（innerHeight）ではなく、図面の要素の実際の大きさで描く。
    // ホーム画面から開いたとき（iOS 26）は innerHeight が本当の高さより短く報告されることがあるため
    // 計測パネルの幅が変わるので、距離・面積…を 1 段に並べるか決め直す
    this.fitModeRow();
    const box = el('stage').getBoundingClientRect();
    const w = Math.round(box.width) || window.innerWidth;
    const h = Math.round(box.height) || window.innerHeight;
    // 同じ大きさなら何もしない（見張りから何度呼ばれても描き直しを繰り返さない）
    if (!railMoved && w === this.cssW && h === this.cssH && this.dpr === this.lastDpr) return;
    this.lastDpr = this.dpr;
    if (this.scene && this.cssW > 0 && (w !== this.cssW || h !== this.cssH)) {
      this.opLog.rotate.changes++;
      this.rotatePending = performance.now();
    }
    this.cssW = w;
    this.cssH = h;
    this.renderer.resize(this.cssW, this.cssH, this.dpr);
    this.textLayer.resize(this.cssW, this.cssH, this.dpr);
    this.overlay.resize(this.cssW, this.cssH, this.dpr);
    // 左右の安全領域は env() を JavaScript から直接読めないので、それを左右の余白にした見えない要素から読む
    const probe = getComputedStyle(el('safe-probe'));
    this.safeTop = Math.max(0, parseFloat(probe.paddingTop) || 0);
    this.safeLeft = Math.max(0, parseFloat(probe.paddingLeft) || 0);
    this.safeRight = Math.max(0, parseFloat(probe.paddingRight) || 0);
    // パネルの幅が変わるので、計測の内訳の詰め方を決め直す
    if (this.scene) this.updateReadout();
    // 開いているレイヤ・表示のパネルを、新しい画面（向き）に収まる大きさにする（覚えた大きさは変えない）
    for (const id of ['layer-panel', 'display-panel'] as const) {
      if (!el(id).classList.contains('hidden')) this.fitSizedPanel(id);
    }
    this.placeRecordsPanel();
    // 見ている記録は、指で動かしていなければ、新しい画面（向き）に合わせ直す
    if (this.viewBar && this.focusNo !== null) {
      this.updateViewBar();
      const r = this.records.find((x) => x.no === this.focusNo);
      if (r && this.scene && this.focusView && this.nearView(this.view, this.focusView)) {
        this.view = this.recordView(r, this.scene);
        this.focusView = { ...this.view };
      }
    }
    // 画面の大きさ（向き）が変わると全体の範囲も変わる（大きさを比べるだけなので、その場で確かめる）
    this.checkFitStale();
    this.requestDraw(true);
  }

  requestDraw(redrawText = false): void {
    if (redrawText) {
      clearTimeout(this.textTimer);
      this.textTimer = window.setTimeout(() => {
        if (this.scene && this.textLayer.needsRedraw(this.view)) {
          this.textLayer.render(this.view);
        }
      }, 110);
    }
    if (this.frameHandle) return;
    this.drawAskedAt = performance.now();
    this.frameHandle = requestAnimationFrame(() => {
      this.frameHandle = 0;
      this.draw();
    });
  }

  private draw(): void {
    if (!this.scene) return;
    // 色選択モードに入った・出た・ボタンを隠した、などで強調の色が変わったら、描く前に色の表を合わせる
    this.syncEmphasis();
    const t0 = performance.now();
    this.renderer.draw(this.view, this.dpr);
    this.logFrame(t0);
    if (this.logFirstDraw) {
      this.logFirstDraw = false;
      stage('draw1');
    }
    this.updateFitButton();
    // 拡大・縮小で「列を選べるか」が変わったら、累進のパネルの案内を合わせる
    if (this.tool === 'ruishin' && this.ruishinOpKey() !== this.panelOpKey) this.updateRuishinPanel();

    // ルーペの中心は指が触れている場所。吸着先を中心にすると、
    // 吸着先が別の図形に移った瞬間に景色ごと大きく飛んでしまう。
    const magView = this.magnifier && this.cursor
      ? { ...this.toWorld(this.cursor.x, this.cursor.y), zoom: this.view.zoom * MAGNIFY }
      : null;

    if (this.magnifier && magView) {
      const m = this.magnifier;
      const k = this.dpr;
      const size = m.size * k;
      const glY = this.cssH * k - (m.y + m.size) * k;
      this.renderer.drawInset(
        { cx: magView.x, cy: magView.y, zoom: magView.zoom },
        Math.round(m.x * k), Math.round(glY), Math.round(size), Math.round(size),
        this.dpr,
      );
      this.logMagFrame();
    } else { this.magFrameAt = 0; this.renderer.dropMagTile(); }

    this.textLayer.syncTransform(this.view);
    this.clipTextForMagnifier();
    // T-1（D-187）：拡大鏡の絵を 1 画素に丸めて写したときは、拡大鏡の中の印・文字もその場所に合わせて描く（計測・吸着の座標は丸めない）
    const shown = magView ? this.renderer.insetShown : null;
    this.drawOverlay(magView && shown ? { x: shown.cx, y: shown.cy, zoom: shown.zoom } : magView);
  }

  /** 確かめ用（D-182）：ふだんの操作の記録を足す（draw の中で、図面を描いた直後） */
  private logFrame(t0: number): void {
    const log = this.opLog;
    const cap = (a: number[], v: number): void => { if (a.length < 4000) a.push(Math.round(v * 10) / 10); };
    const exact = this.renderer.lastFrame.how === 'exact';
    const nextFrame = (into: number[], from: number): void => {
      requestAnimationFrame(() => cap(into, performance.now() - from));
    };
    if (this.rotatePending && exact) {
      log.rotate.redraws++;
      nextFrame(log.rotate.ms, this.rotatePending);
      this.rotatePending = 0;
    }
    // I-120：指が元の位置に戻って、取ってある正確な絵をそのまま出したこま（same）も正確に描き始めたと数える
    // （数えないと次に描き直すまで延びて長く記録される。確かめ用の記録だけで、表示は変わらない）
    const settled = exact || this.renderer.lastFrame.how === 'same';
    if (this.settlePending && settled) {
      this.settlePending = false;
      cap(log.settle.waits, t0 - this.lastRealMoveAt);
      nextFrame(log.settle.draws, t0);
    }
  }

  /** 確かめ用（D-195）：指の動きが起きた時刻を控える（拡大鏡のこまの記録だけに使う） */
  private noteInput(e: Event): void {
    if (e.timeStamp > 0 && e.timeStamp <= performance.now()) this.inputAt = e.timeStamp;
  }

  /** 確かめ用（D-182）：拡大鏡を描いたこまを記録する（draw の中で、拡大鏡を描いた直後） */
  private logMagFrame(): void {
    const log = this.opLog.mag;
    const now = performance.now();
    const how = this.renderer.lastInset.how;
    const tile = this.renderer.lastInset.tile;
    log.how[how]++;
    if (this.magFrameAt) {
      // 前のこまを描いたあと、しばらく描く頼みが無かった（指を止めていた）：その間は除き、指が動いてから描くまでを間隔とする。
      // 指の動きが起きた時刻はイベントの時刻で見る（ほかの処理で詰まって頼みが遅れた分は、除かずに間隔に入れる。D-195）
      let askedAt = this.drawAskedAt;
      if (this.inputAt > this.magFrameAt && this.inputAt < askedAt) askedAt = this.inputAt;
      const idle = askedAt - this.magFrameAt > MAG_IDLE_MS;
      if (idle && log.idle.length < 4000) log.idle.push(Math.round((askedAt - this.magFrameAt) * 10) / 10);
      const dt = Math.round((now - (idle ? askedAt : this.magFrameAt)) * 10) / 10;
      if (log.frames.length < 4000) {
        log.frames.push(dt);
        (how === 'full' ? log.pre : log.post).push(dt);
        // T-1（D-187）：取っておいた絵を最初に描いた・描き直した・写しただけ、で分ける
        if (tile) log.tile[tile].push(dt);
      }
    } else log.holds++;
    this.magFrameAt = now;
  }

  /**
   * 確かめ用（段階 B-0、D-170）：view で 1 こまを描く。'frame'＝ふだんの 1 こま全体（図面・拡大鏡・文字の位置合わせ・計測の札など）、
   * 'text'＝文字の描き直し（止めて 110ms 後に走る分）、'overlay'＝計測の札などの重ね描きだけ。表示の位置は元に戻す
   */
  checkFrame(view: View, part: 'frame' | 'text' | 'overlay'): void {
    if (!this.scene) return;
    const keep = this.view;
    this.view = { ...view };
    try {
      if (part === 'frame') this.draw();
      else if (part === 'text') this.textLayer.render(this.view);
      else this.drawOverlay(null);
    } finally {
      this.view = keep;
    }
  }

  /** 計測の札・吸着の印・囲いなどの重ね描き（図面と文字の上の別の画面） */
  private drawOverlay(magView: { x: number; y: number; zoom: number } | null): void {
    // 全体を見ていて「前の範囲」に戻れるあいだは、その範囲を囲って見せる（札は上のバーに隠れない所へ）
    const back = this.canGoBack() ? this.backRect : null;
    // 囲いを描くかどうかは、囲う範囲を決めたときと同じ「見えている範囲」で決める。
    // 札は左右の安全領域（横向きのノッチ・ダイナミックアイランド）にも掛からないようにする
    const area = back ? this.visibleArea() : null;
    const state: OverlayState = {
      backRect: back,
      backArea: area
        ? { ...area, labelLeft: Math.max(area.left, this.safeLeft), labelRight: Math.min(area.right, this.cssW - this.safeRight) }
        : null,
      points: this.points,
      highlight: this.currentHighlight(),
      layerPick: this.layerPickHighlight(),
      constraint: this.holding ? this.constraint : null,
      activeIndex: this.dragIndex,
      preview: this.preview,
      cursor: this.cursor,
      magnifier: this.magnifier,
      magnifierView: magView ? { ...magView, dpr: this.dpr } : null,
      scale: this.measureScale,
      fixedScale: this.manualScale,
      mode: this.measurePrefs.mode,
      height: this.measurePrefs.height,
      ink: measureInk(this.measurePrefs.color, this.display.background),
      badges: this.recordBadges(),
      focus: this.focusedShape(),
      ordinate: this.ordinateLayer(),
    };
    this.overlay.render(this.view, state);
  }

  /**
   * 属性で見ている図形（長押し中は指の下の図形）の形。
   * レイヤ選択モードのあいだは描かない（選択は残す）。モードで選んだ黄色の線と、緑の線が二つ並ばないように
   */
  private currentHighlight(): Highlight | null {
    if (!this.scene || this.tool !== 'inspect' || this.pickMode()) return null;
    const i = this.holding ? this.previewEntity : this.selected;
    if (i < 0) return null;
    if (this.shapeCache?.index !== i) {
      const shape = entityShape(this.scene, i);
      // 寸法線・補助線では寸法値の枠も示すが、その文字が隠れているなら何もない所を囲むことになる
      const e = this.scene.entities;
      const t = this.scene.texts[entText(e, i)];
      if ((e.kind[i] === KIND.dim || e.kind[i] === KIND.dimAux) && t
        && !(this.colorVisible[t.color] === 1 && this.layerMask[t.layer] === 1)) {
        shape.box = null;
      }
      this.shapeCache = { index: i, shape };
    }
    return this.shapeCache.shape;
  }

  /**
   * レイヤ選択モードで選んだ図形の形（黄色で描く）。モードを休んでいるあいだ（一覧を縮めているなど）と、
   * その図形のレイヤ・色を隠しているあいだは描かない（一覧の行の黄色は残す。表示に戻せばまた描く）
   */
  private layerPickHighlight(): Highlight | null {
    // 長押しのあいだは、指の下の線（離すと選ぶ線）を黄色で示す
    const mode = this.pickMode();
    const i = this.holding && mode ? this.previewEntity : mode === 'color' ? this.colorPick : this.layerPick;
    const scene = this.scene;
    if (!scene || i < 0 || !mode || !this.entityVisible(i)) return null;
    if (this.layerPickShape?.index !== i) {
      const shape = entityShape(scene, i);
      // 文字の枠は、その文字が見えているときだけ囲む（寸法線なら寸法値の枠。隠れていれば何もない所を囲むことになる）
      const ti = entText(scene.entities, i);
      const t = scene.texts[ti];
      if (shape.box && t && !(this.colorVisible[t.color] === 1 && this.layerMask[t.layer] === 1 && !this.ruishinHiddenTexts.has(ti))) {
        shape.box = null;
      }
      this.layerPickShape = { index: i, shape };
    }
    return this.layerPickShape.shape;
  }

  /**
   * ルーペの中は WebGL が拡大して描き直しているのに、
   * 文字レイヤは等倍のまま重なってしまう。その部分だけ切り抜く。
   */
  private clipTextForMagnifier(): void {
    const style = this.textLayer.canvas.style;
    const m = this.magnifier;
    if (!m) {
      if (style.clipPath) style.clipPath = '';
      return;
    }
    const x1 = `${m.x}px`;
    const y1 = `${m.y}px`;
    const x2 = `${m.x + m.size}px`;
    const y2 = `${m.y + m.size}px`;
    // 外周を時計回り、穴を反時計回りに描いて中央を抜く
    style.clipPath =
      `polygon(0 0, 100% 0, 100% 100%, 0 100%, 0 0, ` +
      `${x1} ${y1}, ${x1} ${y2}, ${x2} ${y2}, ${x2} ${y1}, ${x1} ${y1})`;
  }

  // ---------- ジェスチャ ----------

  private bindGestures(): void {
    const stage = el('stage');
    // W-2（D-187）：指が触れたら、止まっている間に作っていた小さな絵はやめる（操作を待たせない）
    stage.addEventListener('pointerdown', (e) => { this.renderer.cancelAround(); this.onDown(e as PointerEvent); });
    stage.addEventListener('pointermove', (e) => { this.noteInput(e); this.onMove(e as PointerEvent); });
    stage.addEventListener('pointerup', (e) => this.onUp(e as PointerEvent));
    stage.addEventListener('pointercancel', (e) => this.onCancel(e as PointerEvent));
    stage.addEventListener('wheel', (e) => { this.renderer.cancelAround(); this.onWheel(e as WheelEvent); }, { passive: false });
    // アプリを離れたとき（切り替え・通知など）は、指の終わりが届かないことがあるので、途中の操作を捨てる
    const leave = (): void => {
      this.resetGesture();
      this.swallowTap = false;
    };
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') leave(); });
    window.addEventListener('pagehide', leave);
    // iOS Safari のダブルタップズーム・ピンチによるページ拡大を抑止
    stage.addEventListener('dblclick', (e) => e.preventDefault());
    stage.addEventListener('contextmenu', (e) => e.preventDefault());
    // 図面へのタップのあとに互換の click が出ると、その間に大きさの変わったパネルのボタンに当たることがある。
    // 図面は pointer イベントだけで扱っているので、図面で始まったタッチの click は出さない
    stage.addEventListener('touchend', (e) => { if (e.cancelable) e.preventDefault(); }, { passive: false });
    for (const type of ['gesturestart', 'gesturechange', 'gestureend']) {
      document.addEventListener(type, (e) => e.preventDefault(), { passive: false });
    }
  }

  private onDown(e: PointerEvent): void {
    try {
      // 捕捉できないポインタもある。ここで例外が出ると以降の処理が丸ごと止まる
      (e.target as Element).setPointerCapture?.(e.pointerId);
    } catch {
      // 捕捉なしでも操作は続けられる
    }
    // 最初の指（isPrimary）は、ほかに触れている指がないときにだけ来る。そのときに指の記録が残っていれば、
    // 前の指の終わり（pointerup・pointercancel）を取りこぼしたものなので捨てる（残すと、以後のタップがピンチとして扱われる）
    if (e.isPrimary && this.pointers.size > 0) this.resetGesture();
    this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

    this.maxPointers = Math.max(this.maxPointers, this.pointers.size);

    // S-1b：指の数が変わったら、揺れを測る基準を取り直す
    this.motionAnchor = null;
    if (this.pointers.size === 1) {
      this.quickSettle = stage5().quickSettle;
      this.downAt = performance.now();
      this.moved = 0;
      clearTimeout(this.holdTimer);
      // 段階 B-2（D-173）：動かす間の絵（近似）が出ているときに触れたら、何かを選ぶ・置く前に、その場で正確な図面を描く。
      // 計測・吸着・属性・レイヤ選択は、近似の絵が出ている間には行わない（動かした直後にすぐタップしたときも）
      this.settleMotionNow();

      // 色の一覧を閉じるためのタッチは、図面を動かすだけにする（点をつまんだり、長押しで置いたりしない）
      if (this.swallowTap) return;
      // ボタンを隠しているあいだは見るだけ（値や戻す・消去が見えないので、点をつまんだり、長押しで置いたりしない）
      if (this.uiHidden()) return;
      // レイヤ選択モードのあいだは、タップか長押しで線を選ぶだけにする（点・起点をつまんだり、置いたりしない）。
      // 長押しは計測と同じ間合いで拡大鏡を出し、指の下の線を黄色で示す
      if (this.pickMode()) {
        this.holdTimer = window.setTimeout(() => this.startHold(e.clientX, e.clientY), 260);
        return;
      }
      if (this.tool === 'ruishin') {
        // 起点の丸をつまんだなら、その場で動かし始める
        const id = this.hitOrigin(e.clientX, e.clientY);
        if (id >= 0) {
          this.originDrag = id;
          this.startHold(e.clientX, e.clientY);
          return;
        }
        // 列を選んでいれば、長押しでその列の起点を指の所に置く
        const active = this.activeChain;
        const ac = active >= 0 ? this.chainById(active) : undefined;
        if (ac && this.operable(ac)) {
          this.holdTimer = window.setTimeout(() => {
            this.originDrag = active;
            this.startHold(e.clientX, e.clientY);
          }, 260);
        }
        return;
      }
      // 置いた点をつまんだなら、その場で動かし始める
      const grabbed = this.tool === 'measure' ? this.hitPoint(e.clientX, e.clientY) : null;
      if (grabbed !== null) {
        this.dragIndex = grabbed;
        this.startHold(e.clientX, e.clientY);
        return;
      }
      this.holdTimer = window.setTimeout(() => this.startHold(e.clientX, e.clientY), 260);
    } else {
      this.cancelHold();
      // 3 本目が触れても基準の 2 点が入れ替わることがあるので必ず取り直す
      this.pinch = this.pinchState();
    }
  }

  private onMove(e: PointerEvent): void {
    const prev = this.pointers.get(e.pointerId);
    if (!prev) return;
    const dx = e.clientX - prev.x;
    const dy = e.clientY - prev.y;
    this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

    if (this.pointers.size === 1) {
      this.moved += Math.hypot(dx, dy);
      if (this.holding) {
        this.updateHold(e.clientX, e.clientY);
        this.requestDraw();
        return;
      }
      if (this.moved > 8) this.cancelHold();
      // パン
      this.view.cx -= (dx * this.dpr) / this.view.zoom;
      this.view.cy += (dy * this.dpr) / this.view.zoom;
      this.markMotion({ x: e.clientX, y: e.clientY, d: 0 });
      this.requestDraw(true);
      return;
    }

    if (this.pointers.size >= 2) {
      const now = this.pinchState();
      if (!now) return;
      const prevPinch = this.pinch;
      if (prevPinch && now.dist > 0 && prevPinch.dist > 0) {
        const world = this.toWorld(prevPinch.midX, prevPinch.midY);
        const factor = now.dist / prevPinch.dist;
        this.setZoom(this.view.zoom * factor);
        // 指の中点が同じ図面位置を掴み続けるように中心をずらす
        const w = this.cssW * this.dpr;
        const h = this.cssH * this.dpr;
        this.view.cx = world.x - (now.midX * this.dpr - w / 2) / this.view.zoom;
        this.view.cy = world.y - (h / 2 - now.midY * this.dpr) / this.view.zoom;
      }
      this.pinch = now;
      this.markMotion({ x: now.midX, y: now.midY, d: now.dist });
      this.requestDraw(true);
    }
  }

  private onUp(e: PointerEvent): void {
    this.pointers.delete(e.pointerId);
    this.motionAnchor = null;
    // 段階 B-2：指を全部離したら、すぐ正確な図面を描く。
    // タップや長押しで何かを選ぶ・置くかもしれないとき（D-173）は、次のこまを待たずにこの場で描いてから行う
    if (this.pointers.size === 0) {
      if (this.holding || this.moved < 9) this.settleMotionNow();
      else this.settleMotion();
    }
    // 残った指で基準の 2 点が入れ替わると倍率が飛ぶので、その場で張り直す
    this.pinch = this.pointers.size >= 2 ? this.pinchState() : null;

    // レイヤ選択の長押し：離した所の線を選ぶ（点は置かない）。離した所を「同じ所」の起点にするので、続けてタップすると次の重なりへ
    if (this.holding && this.pickMode()) {
      this.cancelHold();
      this.overlap = null;
      this.pickInMode(e.clientX, e.clientY);
      this.finishStroke();
      this.requestDraw(true);
      return;
    }

    if (this.holding && this.tool === 'ruishin') {
      const hit = this.preview;
      const id = this.originDrag;
      // 起点の丸を動かさずにすぐ離したときは、その列を選ぶだけにする
      const tap = this.moved < 9 && performance.now() - this.downAt < 400;
      this.cancelHold();
      if (tap) {
        this.activeChain = id;
      } else if (hit && id >= 0) {
        this.activeChain = id;
        this.setOrigin(id, hit);
        tapFeedback();
      }
      this.updateRuishinPanel();
      this.finishStroke();
      this.requestDraw(true);
      return;
    }

    if (this.holding) {
      const hit = this.preview;
      const index = this.dragIndex;
      const entity = this.previewEntity;
      const inspecting = this.tool === 'inspect';
      // 置いた点の近くを動かさずにすぐ離したときは、点のつまみ直しではなく、ふつうのタップとして扱う。
      // 点を置き直すのは、指でずらしたときと、長押ししてから離したときだけ
      const tap = index !== null && this.moved < 9 && performance.now() - this.downAt < 400;
      // 置いた点の近くでも、記録の札を押したのならその記録を見せる
      const badge = tap ? this.badgeAt(e.clientX, e.clientY) : null;
      this.cancelHold();
      if (badge !== null) {
        this.focusRecord(badge, false);
        tapFeedback();
      } else if (inspecting) {
        this.select(entity);
        if (entity >= 0) tapFeedback();
      } else if (tap) {
        // 近くの吸着先に新しい点を足す。吸着先がつまんだ点そのものなら、何もしない
        const next = this.snapFor(e.clientX, e.clientY, null);
        const p = this.points[index];
        if (next && p && Math.hypot(next.x - p.x, next.y - p.y) > 1e-9 * Math.max(1, Math.abs(p.x), Math.abs(p.y))) {
          this.addPoint(next);
          tapFeedback();
        }
      } else if (hit) {
        if (index !== null) this.movePoint(index, hit);
        else this.addPoint(hit);
        tapFeedback();
      }
      this.finishStroke();
      this.requestDraw(true);
      return;
    }

    clearTimeout(this.holdTimer);
    const quick = performance.now() - this.downAt < 400;
    // 2 本以上触れていた操作はピンチなので、点を打たない。色の一覧を閉じるためのタップでも打たない
    const tap = this.pointers.size === 0 && this.maxPointers === 1 && quick && this.moved < 9 && !this.swallowTap;
    // レイヤ選択モードのあいだは、タップした所の線を選んで、そのレイヤを一覧で示すだけにする。
    // 計測の点・累進の列や起点・属性の選択・記録の札は、どれも変えない（図面を動かす・拡大縮小は今までどおり）
    if (this.pickMode()) {
      if (tap) this.pickInMode(e.clientX, e.clientY);
      this.finishStroke();
      this.requestDraw(true);
      return;
    }
    // 記録の札を押したら、その記録へ図面を動かして見せる（点は置かず、図形も選ばない）。見るだけなので、ボタンを隠していても働く
    const badge = tap ? this.badgeAt(e.clientX, e.clientY) : null;
    if (badge !== null) {
      this.focusRecord(badge, false);
      tapFeedback();
      this.finishStroke();
      this.requestDraw(true);
      return;
    }
    // 札のない所を押したら、見せていた記録はしまう
    if (tap) this.clearFocus();
    // ボタンを隠しているあいだに図面を押したときは、点を置かずに戻し方を知らせる
    if (this.uiHidden() && this.pointers.size === 0 && this.maxPointers === 1 && this.moved < 9 && !this.swallowTap) {
      this.hint(`ボタンを隠しているあいだは見るだけです。右上のボタンで戻すと${this.tool === 'inspect' ? '図形を選べます' : '点を置けます'}`);
    }
    if (tap && !this.uiHidden()) {
      if (this.tool === 'ruishin') {
        this.activeChain = this.pickChain(e.clientX, e.clientY);
        if (this.activeChain >= 0) tapFeedback();
        else if (this.pickChain(e.clientX, e.clientY, true) >= 0) this.hint(RUISHIN_ZOOM_HINT);
        this.updateRuishinPanel();
      } else if (this.tool === 'inspect') {
        this.select(this.pickAt(e.clientX, e.clientY));
        if (this.selected >= 0) tapFeedback();
      } else {
        const hit = this.snapFor(e.clientX, e.clientY, null);
        if (hit) {
          this.addPoint(hit);
          tapFeedback();
        }
      }
    }
    this.finishStroke();
    this.requestDraw(true);
  }

  /** システムにジェスチャを奪われたとき。タップとしては確定させない */
  private onCancel(e: PointerEvent): void {
    this.pointers.delete(e.pointerId);
    this.pinch = this.pointers.size >= 2 ? this.pinchState() : null;
    this.cancelHold();
    this.finishStroke();
    this.requestDraw(true);
  }

  private finishStroke(): void {
    if (this.pointers.size === 0) {
      this.maxPointers = 0;
      this.moved = 0;
      this.swallowTap = false;
    }
  }

  /**
   * 指の記録と、長押し・ピンチの途中の状態を捨てる（指の終わりを取りこぼしたとき）。
   * 色の一覧を閉じたタッチの印（swallowTap）は、いま触れた指のものなので残す
   */
  private resetGesture(): void {
    this.pointers.clear();
    this.pinch = null;
    this.maxPointers = 0;
    this.moved = 0;
    this.cancelHold();
    this.requestDraw(true);
  }

  /** ボタンやパネルを隠して、図面を画面いっぱいに見ているか */
  private uiHidden(): boolean {
    return document.body.classList.contains('ui-hidden');
  }

  private onWheel(e: WheelEvent): void {
    e.preventDefault();
    const world = this.toWorld(e.clientX, e.clientY);
    const factor = Math.exp(-e.deltaY * 0.0015);
    this.setZoom(this.view.zoom * factor);
    const w = this.cssW * this.dpr;
    const h = this.cssH * this.dpr;
    this.view.cx = world.x - (e.clientX * this.dpr - w / 2) / this.view.zoom;
    this.view.cy = world.y - (h / 2 - e.clientY * this.dpr) / this.view.zoom;
    this.markMotion();
    this.requestDraw(true);
  }

  /**
   * 段階 B-2（D-170）：指（やホイール）で表示を動かしている。止まって MOTION_SETTLE_MS たつか、指を全部離したら、正確な図面を描き直す。
   * 切り替えが切ってあれば描画の側が絵を使わないので、何も変わらない
   */
  private markMotion(at?: { x: number; y: number; d: number }): void {
    if (this.quickSettle && at) {
      const a = this.motionAnchor;
      if (a) {
        const j = Math.max(Math.hypot(at.x - a.x, at.y - a.y), Math.abs(at.d - a.d));
        if (j <= MOTION_JITTER_PX) {
          // S-1b：小さな揺れ。止めたかの判定（時間）は掛け直さずに進める。図面は指に合わせて動かしてあるので、
          // 止まって正確に描いたあとの揺れは、その正確な絵をずらして見せる（指を離したら正確に描き直す）
          this.motionStats.jitters++;
          if (j > this.motionStats.maxJitterPx) this.motionStats.maxJitterPx = j;
          // 止まったと見なして正確な絵を頼んだが、まだ描いていない間は、揺れで絵に戻さない（正確な絵を先に描く）
          if (!this.settlePending) this.renderer.motion = true;
          return;
        }
      }
      this.motionAnchor = { ...at };
    }
    this.motionStats.moves++;
    this.lastRealMoveAt = performance.now();
    this.settlePending = false;
    this.renderer.motion = true;
    clearTimeout(this.motionTimer);
    this.motionTimer = window.setTimeout(() => this.settleMotion(), this.quickSettle ? MOTION_SETTLE_QUICK_MS : MOTION_SETTLE_MS);
  }

  /** 段階 B-2（D-173）：近似の絵が出ていれば、次のこまを待たずにその場で正確な図面を描く */
  private settleMotionNow(): void {
    clearTimeout(this.motionTimer);
    this.motionTimer = 0;
    this.renderer.motion = false;
    if (!this.renderer.showingMotion) return;
    if (this.frameHandle) {
      cancelAnimationFrame(this.frameHandle);
      this.frameHandle = 0;
    }
    this.draw();
  }

  private settleMotion(): void {
    const byTimer = this.motionTimer !== 0;
    clearTimeout(this.motionTimer);
    this.motionTimer = 0;
    if (!this.renderer.motion) return;
    if (byTimer && this.pointers.size > 0) {
      this.motionStats.settles++;
      this.settlePending = true;
    }
    this.renderer.motion = false;
    this.requestDraw();
  }

  private setZoom(z: number): void {
    if (!this.scene) return;
    const { min, max } = this.zoomLimits(this.scene);
    this.view.zoom = Math.max(min, Math.min(max, z));
  }

  /** 倍率の範囲。図面全体の 40 倍の広さまで引け、画面の幅が図面上の 0.02 mm になるまで寄れる */
  private zoomLimits(scene: Scene): { min: number; max: number } {
    const b = scene.bounds;
    const span = Math.max(b.maxX - b.minX, b.maxY - b.minY, 1e-6);
    return { min: (this.cssW * this.dpr) / (span * 40), max: (this.cssW * this.dpr) / 0.02 };
  }

  private pinchState(): { dist: number; midX: number; midY: number } | null {
    const list = [...this.pointers.values()];
    if (list.length < 2) return null;
    const a = list[0];
    const b = list[1];
    return {
      dist: Math.hypot(b.x - a.x, b.y - a.y),
      midX: (a.x + b.x) / 2,
      midY: (a.y + b.y) / 2,
    };
  }

  // ---------- 長押し（拡大鏡） ----------

  private startHold(cssX: number, cssY: number): void {
    if (!this.scene) return;
    // 段階 B-2（D-173）：吸着先や拡大鏡を出す前に、動かす間の絵（近似）をやめて正確な図面にする
    this.settleMotionNow();
    this.holding = true;
    this.magNear = false;
    // 開いているシートも避ける（シートの上に見えている図面でも長押しできるので）。シートで隠している計測などのパネルは避けない
    this.insets = this.measureInsets(true, true);
    if (navigator.vibrate) navigator.vibrate(8);
    // 切り抜き位置と文字の位置を合わせるため、ここで transform を畳んでおく
    this.textLayer.render(this.view);
    this.updateHold(cssX, cssY);
    this.requestDraw();
  }

  private updateHold(cssX: number, cssY: number): void {
    this.cursor = { x: cssX, y: cssY };
    if (this.pickMode()) {
      // レイヤ選択・色選択：指の下の線（タップしたときと同じ 1 番目の候補）。帯もその線にする（一覧は離したときに合わせる）
      this.preview = null;
      this.previewEntity = this.modeCandidates(cssX, cssY)[0] ?? -1;
      if (this.previewEntity !== this.holdBarPick) {
        this.holdBarPick = this.previewEntity;
        this.updatePickBar(this.previewEntity);
      }
    } else if (this.tool === 'inspect') {
      this.preview = null;
      this.previewEntity = this.pickAt(cssX, cssY);
    } else if (this.tool === 'ruishin') {
      this.preview = this.originDrag >= 0 ? this.snapOrigin(cssX, cssY, this.originDrag) : null;
    } else {
      this.preview = this.snapFor(cssX, cssY, this.dragIndex);
    }
    this.magnifier = this.placeMagnifier(cssX, cssY);
  }

  /**
   * 図面の見えている範囲を狭めているもの（上のバー、下のパネルとツールバー、横向きで右に寄せたパネル、
   * 横向きで左右どちらかに縦に並べたツールバー）。
   * withSheets なら開いているシートも数える。全体表示では一時的なシートは数えない。
   * forHold（長押しの拡大鏡の置き場所）なら、シートを開いて見せていない計測・属性のパネルは数えない。
   */
  private measureInsets(withSheets = false, forHold = false): Insets {
    const bar = document.getElementById('topbar')?.getBoundingClientRect();
    let bottomEdge = this.cssH;
    let leftEdge = 0;
    let rightEdge = this.cssW;
    let railEdge = this.cssW;
    let rightTop = this.cssH;
    const ids: string[] = ['toolbar', 'readout', 'inspect-panel', 'ruishin-panel', 'record-view'];
    if (withSheets) ids.push(...SHEETS);
    for (const id of ids) {
      const node = document.getElementById(id);
      if (!node || node.classList.contains('hidden')) continue;
      // 長押しの拡大鏡は、シートを開いて見せていない計測・属性のパネル（style.css で visibility: hidden）は避けない
      // （ほかでは、シートを閉じるとまた出るので避ける）
      if (forHold && id !== 'toolbar' && getComputedStyle(node).visibility === 'hidden') continue;
      const r = node.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) continue;
      // 右の安全領域が広い機種（横向きの iPhone 14 Pro など）では、右に寄せたパネルの左端が画面の中央より左に来るので、
      // 左端ではなくパネルの真ん中が右半分にあるかで見分ける
      const onRight = r.left + r.width / 2 > this.cssW / 2;
      if (this.atBottom(r)) {
        // 下に置いたもの（下のツールバー、縦向きのパネルとシート、iPad で中央に寄せたもの）は下だけを塞ぐ
        bottomEdge = Math.min(bottomEdge, r.top);
      } else if (id === 'toolbar') {
        // 横向きで縦に並べたツールバーは、左右どちらかの端を上から下まで塞ぐ
        if (onRight) railEdge = Math.min(railEdge, r.left);
        else leftEdge = Math.max(leftEdge, r.right);
      } else if (onRight) {
        // 右に寄せた細いもの（横向きのパネルとシート）は右を塞ぐ
        rightEdge = Math.min(rightEdge, r.left);
        rightTop = Math.min(rightTop, r.top);
      }
    }
    const rail = railEdge < this.cssW ? this.cssW - railEdge + 8 : 0;
    const panel = rightEdge < this.cssW ? this.cssW - rightEdge + 8 : 0;
    return {
      // 上のバーを隠しているとき（ボタンを隠して図面を広く見ているとき）は、ステータスバーの下から
      top: bar && bar.height > 0 ? bar.bottom + 4 : this.safeTop + 8,
      bottom: this.cssH - bottomEdge + 8,
      left: leftEdge > 0 ? leftEdge + 8 : 0,
      right: Math.max(rail, panel),
      rail,
      rightTop: panel > rail ? rightTop : this.cssH,
    };
  }

  /**
   * 下に置いたパネル・シート・ツールバーか（横向きの iPhone で右に寄せたものや、縦に並べたツールバーではない）。
   * 幅いっぱいのものに加え、iPad など広い画面で幅を抑えて中央に寄せたもの（style.css の min-width: 700px の段）も下に置いたもの。
   * 幅の割合だけで見ると、中央に寄せたツールバーを左の列と取り違え、図面が右の端へ寄って小さくなる
   */
  private atBottom(r: DOMRectReadOnly): boolean {
    return r.width >= this.cssW * 0.6 || Math.abs(r.left + r.width / 2 - this.cssW / 2) < 8;
  }

  /**
   * 拡大鏡の置き場所（I-066、D-167）。指の位置に応じて、見えている範囲（上のバー・下のパネルとツールバー・
   * 横向きで横に寄せたパネルとツールバー・開いているシート・画面の端の安全領域の内側）の 4 隅のどれかに置く。
   * 大きさと倍率は今までと同じ。指に逐一ついて行かず、指が今の隅の拡大鏡に近づいたときだけ隅を変える。
   * 変えるときは指から十分に離れた隅を選び、すぐまた戻ること（ちらつき）を防ぐ。
   * 4 隅のどこも指にかかるとき（横向きでシートを開いた狭い画面など）は、今までどおり指の近くに置く。
   * 計測・累進・属性・レイヤ選択の長押しで共通。吸着・計測は変えない（置き場所だけ）
   */
  private placeMagnifier(cssX: number, cssY: number): MagnifierBox {
    const margin = 12;
    const topLimit = this.insets.top;
    const bottomLimit = this.insets.bottom;
    const rightLimit = Math.max(this.insets.right, this.safeRight);
    const leftEdge = Math.max(this.insets.left, this.safeLeft) + margin;
    const roomH = this.cssH - topLimit - bottomLimit;
    const roomW = this.cssW - rightLimit - leftEdge - margin;
    // 大きさは今までと同じ式（縦向きの iPhone で幅の 6 割弱、最大 234px、見えている範囲に収まるまで小さく）
    const size = Math.round(Math.max(64, Math.min(234, Math.min(this.cssW, this.cssH) * 0.572, roomH, roomW)));
    const minX = leftEdge;
    const maxX = this.cssW - rightLimit - size - margin;
    const minY = topLimit;
    const maxY = this.cssH - bottomLimit - size;
    if (maxX < minX || maxY < minY) {
      this.magNear = true;
      return this.placeNearFinger(cssX, cssY);
    }
    const box = (c: MagCorner): MagnifierBox => ({
      x: c === 'tl' || c === 'bl' ? minX : maxX,
      y: c === 'tl' || c === 'tr' ? minY : maxY,
      size,
    });
    // 指（の位置）から拡大鏡の枠までの距離。中に入っていれば 0
    const clearance = (b: MagnifierBox): number => {
      const dx = Math.max(b.x - cssX, 0, cssX - (b.x + b.size));
      const dy = Math.max(b.y - cssY, 0, cssY - (b.y + b.size));
      return Math.hypot(dx, dy);
    };
    // 今の隅は、指が枠から MAG_FINGER_GAP より離れているあいだはそのまま
    // （指の近くに置いているあいだは、隅へ戻るのにも十分な余裕を求める。隅と指の近くを行ったり来たりしないため）
    const stay = this.magNear ? MAG_FINGER_GAP + MAG_SWITCH_ROOM : MAG_FINGER_GAP;
    if (this.magCorner && clearance(box(this.magCorner)) >= stay) {
      this.magNear = false;
      return box(this.magCorner);
    }
    // 変える（または初めて置く）ときは、上の隅を先に、指と反対の側を先に選ぶ（手で隠れにくく、目を動かす向きが決まる）
    const awayLeft = cssX > (minX + maxX + size) / 2;
    const order: MagCorner[] = awayLeft ? ['tl', 'tr', 'bl', 'br'] : ['tr', 'tl', 'br', 'bl'];
    // 十分な余裕のある隅を選ぶ。無ければ（隅に置いているときだけ）指にかからない隅
    const pick = order.find((c) => clearance(box(c)) >= MAG_FINGER_GAP + MAG_SWITCH_ROOM)
      ?? (this.magNear ? undefined : order.find((c) => clearance(box(c)) >= MAG_FINGER_GAP));
    if (!pick) {
      // どの隅も指にかかる（横向きなど見えている範囲が狭いとき）：隅は覚えたまま、今までどおり指の近くに置く
      this.magNear = true;
      return this.placeNearFinger(cssX, cssY);
    }
    this.magCorner = pick;
    this.magNear = false;
    return box(pick);
  }

  /**
   * 今までの置き方（1.5.0 まで）。4 隅のどこも指にかかるときだけ使う。
   * 拡大鏡は「指で隠れている場所」を見せるためのものなので、
   * 指と重ならない位置に必ず置く。横向きなど画面が低いときは指の左右に逃がす。
   */
  private placeNearFinger(cssX: number, cssY: number): MagnifierBox {
    const margin = 12;
    const topLimit = this.insets.top;       // 上部のバー
    const bottomLimit = this.insets.bottom; // 下部のパネルとツールバー（開いているシートも）
    // 横向きで右に寄せたパネル（と右に並べたツールバー）。左右の安全領域（ダイナミックアイランドやノッチの側）にも入れない
    const rightLimit = Math.max(this.insets.right, this.safeRight);
    const leftEdge = Math.max(this.insets.left, this.safeLeft) + margin; // 横向きで左に並べたツールバー
    const gap = 28;                         // 指との間隔
    // 横向きやシートを開いているときは、見えている範囲に収まるまで小さくする
    const roomH = this.cssH - topLimit - bottomLimit;
    const roomW = this.cssW - rightLimit - leftEdge - margin;
    // 起点を置く所を見やすいよう、大きめ（縦向きの iPhone で幅の 6 割弱）にする
    const size = Math.round(Math.max(64, Math.min(234, Math.min(this.cssW, this.cssH) * 0.572, roomH, roomW)));
    const maxX = this.cssW - rightLimit - size - margin;

    const clampX = (v: number): number => Math.max(leftEdge, Math.min(maxX, v));

    const roomAbove = cssY - gap - topLimit;
    const roomBelow = this.cssH - bottomLimit - (cssY + gap);

    if (roomAbove >= size) {
      // パネルの横（パネルと同じ高さ）で押したときも、拡大鏡はパネルの上端より上に収める
      return { x: clampX(cssX - size / 2), y: Math.min(cssY - gap - size, this.cssH - bottomLimit - size), size };
    }
    if (roomBelow >= size) {
      return { x: clampX(cssX - size / 2), y: cssY + gap, size };
    }

    // 縦に逃がせないので左右へ。指から遠い側に置き、そこに入りきらなければ入る大きさまで小さくする
    // （指の上に重ねると、指で隠れた所を見せるという役目を果たせないため）
    const mid = (leftEdge - margin + this.cssW - rightLimit) / 2;
    const leftRoom = cssX - gap - leftEdge;
    const rightRoom = this.cssW - rightLimit - margin - (cssX + gap);
    const useLeft = cssX > mid ? leftRoom >= 64 || leftRoom >= rightRoom : !(rightRoom >= 64 || rightRoom >= leftRoom);
    // 切り捨てる（四捨五入だと 1px 未満だけ指の側へはみ出す）
    const s2 = Math.floor(Math.max(48, Math.min(size, useLeft ? leftRoom : rightRoom)));
    const y = Math.max(topLimit, Math.min(this.cssH - bottomLimit - s2, cssY - s2 / 2));
    const x = useLeft ? Math.max(leftEdge, cssX - gap - s2) : Math.min(this.cssW - rightLimit - margin - s2, cssX + gap);
    return { x, y, size: s2 };
  }

  private cancelHold(): void {
    clearTimeout(this.holdTimer);
    this.holding = false;
    // レイヤ選択の長押しをやめたら、帯を選んでいる線に戻す
    if (this.holdBarPick !== null) {
      this.holdBarPick = null;
      this.updatePickBar();
    }
    this.preview = null;
    this.previewEntity = -1;
    this.cursor = null;
    this.magnifier = null;
    this.constraint = null;
    this.dragIndex = null;
    this.originDrag = -1;
    this.circleHold = null;
  }

  // ---------- 累進寸法 ----------

  /** 図面の寸法を拾って列にまとめ、起点を列の最初の端に置く */
  /** 新しい図面では列を作り直させる（見えているレイヤ・色が決まってから applyDisplay で作る） */
  private loadChains(_scene: Scene): void {
    this.chains = [];
    this.origins = new Map();
    // 戻す・進むの履歴は図面ごと。別の図面の起点を取り違えないよう、開くたびに空にする
    this.originPast = [];
    this.originFuture = [];
    this.originMems = [];
    this.chainSigCache = new Map();
    this.chainKey = null;
    // 図面を開いた直後は元の寸法のまま（「累進」の「累進表示」を入れたときだけ累進に直す）
    this.setRuishinOn(false);
    this.activeChain = -1;
    this.originDrag = -1;
  }

  /**
   * 見えている寸法から列を作り直す。隠したレイヤ・色の寸法は使わない。
   * レイヤや色の表示を切り替えたときも呼ぶ。起点は覚え（ruishin/memory.ts）から当て直し、
   * 選んでいる列は同じ寸法を含む列に引き継ぐ（I-123：同じ寸法線の別の列の起点・選択を取り違えない）
   */
  private rebuildChains(scene: Scene): void {
    const old = this.activeChain >= 0 ? this.chainById(this.activeChain) : undefined;
    const activeMem = old ? memoryOf(old, this.sigsOf(old), null, 0) : null;
    try {
      this.chains = extractChains(scene, {
        entity: (i) => this.entityVisible(i),
        text: (ti) => {
          const t = scene.texts[ti];
          return !!t && this.colorVisible[t.color] === 1 && this.layerMask[t.layer] === 1;
        },
      });
    } catch (err) {
      // 累進寸法に直せなくても、図面を見る・測るのは続けられる
      console.error(err);
      this.chains = [];
    }
    this.chainSigCache = new Map();
    this.origins = this.resolvedOrigins();
    this.activeChain = activeMem ? bestChain(activeMem, this.chains, (c) => this.sigsOf(c))?.id ?? -1 : -1;
    this.originDrag = -1;
    this.applyRuishinTexts();
    this.updateRuishinPanel();
  }

  private chainById(id: number): Chain | undefined {
    return this.chains.find((c) => c.id === id);
  }

  /** 累進で表示しているあいだは、列にした寸法の元の寸法値を隠す */
  private applyRuishinTexts(): void {
    const hidden = new Set<number>();
    if (this.ruishinShown()) {
      for (const c of this.chains) for (const s of c.spans) if (s.text >= 0) hidden.add(s.text);
    }
    this.textLayer.setHidden(hidden);
    this.ruishinHiddenTexts = hidden;
    this.layerPickShape = null;
    this.requestDraw(true);
  }

  /** 指の下にある起点の丸（または起点を吸着させた点）の列。無ければ -1 */
  /** 列を選んだり起点を動かしたりできる大きさで見えているか（全体を見ているときなど、小さすぎれば拡大してから） */
  private operable(c: Chain): boolean {
    return textHeightCss(c, this.view.zoom, this.dpr) >= MIN_OPERABLE_TEXT;
  }

  /** いまの倍率で選べる列が 1 つでもあるか */
  private anyOperable(): boolean {
    return this.chains.some((c) => this.operable(c));
  }

  /** パネルの案内を決める「選べるか・動かせるか」の組み合わせ（変わったときだけパネルを書き直す） */
  private ruishinOpKey(): string {
    const c = this.activeChain >= 0 ? this.chainById(this.activeChain) : undefined;
    return `${this.anyOperable()}|${c ? this.operable(c) : '-'}`;
  }

  private hitOrigin(cssX: number, cssY: number): number {
    if (!this.ruishinOn) return -1;
    let best = -1;
    let bestD = 26;
    for (const c of this.chains) {
      if (!this.operable(c)) continue;
      const o = this.origins.get(c.id);
      if (!o) continue;
      const [x1, y1] = this.toCss(...onChain(c, along(c, o.x, o.y)));
      const [x2, y2] = this.toCss(o.x, o.y);
      // 選んでいる列を少し優先する（列が重なって描かれているところで、選んだ列の起点をつまめるように）
      const bias = c.id === this.activeChain ? 6 : 0;
      const d = Math.min(Math.hypot(x1 - cssX, y1 - cssY), Math.hypot(x2 - cssX, y2 - cssY)) - bias;
      if (d < bestD) {
        bestD = d;
        best = c.id;
      }
    }
    return best;
  }

  /**
   * タップした所の列。寸法線の近くか、値を書いている側の帯の中。無ければ -1。
   * 小さく見えている列は選ばない（anySize のときは大きさを問わない）
   */
  private pickChain(cssX: number, cssY: number, anySize = false): number {
    if (!this.ruishinOn) return -1;
    const w = this.toWorld(cssX, cssY);
    const px = this.worldPerCssPx();
    let best = -1;
    let bestD = Infinity;
    for (const c of this.chains) {
      if (!anySize && !this.operable(c)) continue;
      const o = this.origins.get(c.id);
      const t0 = o ? along(c, o.x, o.y) : c.stops[0];
      const lo = Math.min(c.stops[0], t0) - 12 * px;
      const hi = Math.max(c.stops[c.stops.length - 1], t0) + 12 * px;
      const t = along(c, w.x, w.y);
      if (t < lo || t > hi) continue;
      const d = (w.x * c.nx + w.y * c.ny - c.offset) / px;
      const reach = Math.sign(d) === c.side ? 70 : 22;
      if (Math.abs(d) > reach) continue;
      if (Math.abs(d) < bestD) {
        bestD = Math.abs(d);
        best = c.id;
      }
    }
    return best;
  }

  /**
   * 起点の吸着先。ふつうは端点・交点・線上のどこにでも吸着し、列の向きに投影して使う
   * （上のほうの通り芯の交点から、真下・真横の寸法線の位置を起点にできる）。
   * 「寸法線上のみ」のときは寸法線を延ばした線の上だけを動き、その線が図形と交わる所に吸着する
   */
  private snapOrigin(cssX: number, cssY: number, id: number): SnapResult | null {
    const c = this.chainById(id);
    if (!c || !this.snapIndex) return null;
    const w = this.toWorld(cssX, cssY);
    const radius = SNAP_RADIUS * this.worldPerCssPx();
    if (this.alongChain && (c.ux === 0 || c.uy === 0)) {
      const [ax, ay] = onChain(c, along(c, w.x, w.y));
      const axis: Axis = c.uy === 0 ? 'horizontal' : 'vertical';
      this.constraint = { x: ax, y: ay, axis };
      return this.snapIndex.queryOnAxis(ax, ay, axis, w.x, w.y, radius);
    }
    this.constraint = null;
    return this.snapIndex.query(w.x, w.y, radius);
  }

  /** 起点を置く（その列だけ） */
  private setOrigin(id: number, hit: { x: number; y: number }): void {
    const c = this.chainById(id);
    if (!c) return;
    const before = this.origins.get(id);
    if (before && before.x === hit.x && before.y === hit.y) return;
    this.pushOriginPast([memoryOf(c, this.sigsOf(c), hit, ++this.originSeq)]);
    if (navigator.vibrate) navigator.vibrate(4);
  }

  /** 計測の層に渡す累進寸法。起点を動かしている途中なら、指の下の吸着先を起点にして見せる */
  /**
   * 図面に累進寸法を描いているか。「累進表示」が入っていて、いまの道具が「属性」でないとき。
   * 「計測」と「累進」のあいだは描いたまま、「属性」のあいだだけ隠して元の寸法で見せる（入・切と起点は覚えておく）
   */
  private ruishinShown(): boolean {
    return this.ruishinOn && this.tool !== 'inspect';
  }

  private ordinateLayer(): OrdinateLayer | null {
    if (!this.ruishinShown() || this.chains.length === 0) return null;
    let origins = this.origins;
    const id = this.originDrag;
    const c = this.holding && id >= 0 && this.preview ? this.chainById(id) : undefined;
    if (c && this.preview) {
      origins = new Map(origins);
      const p = { x: this.preview.x, y: this.preview.y };
      origins.set(id, p);
    }
    return {
      chains: this.chains,
      origins,
      active: this.tool === 'ruishin' ? this.activeChain : -1,
      dragging: this.holding ? id : -1,
      signed: false,
      lineColorOf: (c) => {
        const scene = this.scene;
        const e = c.spans[0]?.entity ?? -1;
        return scene && e >= 0 ? this.textLayer.paletteColor(scene.entities.color[e]) : null;
      },
      colorOf: (c) => {
        for (const sp of c.spans) {
          const col = sp.text >= 0 ? this.textLayer.colorOf(sp.text) : null;
          if (col) return col;
        }
        return null;
      },
    };
  }

  private bindRuishinUI(): void {
    const toggle = (btnId: string, on: boolean): void => {
      el(btnId).classList.toggle('on', on);
      el(btnId).setAttribute('aria-pressed', String(on));
    };
    el('btn-ruishin-on').addEventListener('click', () => {
      this.setRuishinOn(!this.ruishinOn);
      const base = this.ruishinOn ? '累進寸法で表示します' : '元の寸法で表示します';
      // 一部未表示の図面で初めて累進を使うときは、寸法が欠けている可能性を添えて長めに出す
      const text = this.ruishinOn ? this.withRuishinNote(base) : base;
      this.hint(text, text !== base ? 6000 : undefined);
    });
    el('btn-ruishin-along').addEventListener('click', () => {
      this.alongChain = !this.alongChain;
      toggle('btn-ruishin-along', this.alongChain);
      this.hint(this.alongChain
        ? '寸法線上のみ：起点は寸法線の上だけを動き、図形と交わる所に吸着します'
        : '寸法線上のみを切りました。起点は端点・交点・線上に吸着し、真横・真下の位置を使います');
    });
    el('btn-ruishin-undo').addEventListener('click', () => this.undoOrigin());
    el('btn-ruishin-redo').addEventListener('click', () => this.redoOrigin());
    el('btn-ruishin-reset').addEventListener('click', () => {
      const targets = this.resetTargets();
      const changed: OriginStep = [];
      for (const c of targets) {
        const before = this.origins.get(c.id);
        const next = defaultOrigin(c);
        // 最初の端に戻す覚え（起点 null）。全列のときも 1 回の操作として履歴に入れる
        if (before && (before.x !== next.x || before.y !== next.y)) changed.push(memoryOf(c, this.sigsOf(c), null, ++this.originSeq));
      }
      if (changed.length) this.pushOriginPast(changed);
      this.updateRuishinPanel();
      if (!changed.length) return;
      this.hint(this.activeChain >= 0 ? 'この列の起点を最初の端に戻しました' : 'すべての列の起点を最初の端に戻しました');
      this.requestDraw();
    });
    el('btn-ruishin-flip').addEventListener('click', () => this.flipOrigins());
  }

  /**
   * 「この列を反転」「全列を反転」（D-189 B 案・D-206 1-3〜1-5）。対象は「戻す」と同じ（選んだ列、または見えている全列）。
   * 列ごとにそれぞれの反対の端へ置き、全列でも履歴は 1 回。最初の端へ行くときは「戻す」と同じ覚え（起点 null）にする。
   * 戻ると、反転する前の起点（手で寸法線から離れた点に置いていたならその点）がそのまま戻る
   */
  private flipOrigins(): void {
    if (!this.ruishinOn) return;
    const single = this.activeChain >= 0;
    const changed: OriginStep = [];
    for (const c of this.resetTargets()) {
      const before = this.origins.get(c.id) ?? defaultOrigin(c);
      const f = flippedOrigin(c, before);
      if (!f || Math.hypot(f.origin.x - before.x, f.origin.y - before.y) <= SAME_POINT) continue;
      changed.push(memoryOf(c, this.sigsOf(c), f.end === 'lo' ? null : f.origin, ++this.originSeq));
    }
    if (changed.length) this.pushOriginPast(changed);
    this.updateRuishinPanel();
    if (!changed.length) return;
    this.hint(single ? 'この列の起点を反対の端にしました' : `すべての列の起点を反対の端にしました（${changed.length}列）`);
    this.requestDraw();
  }

  /** 「累進表示」の入・切。切ると元の寸法に戻し、起点の丸・矢印・寸法線の延長も描かない */
  private setRuishinOn(on: boolean): void {
    this.ruishinOn = on;
    const b = document.getElementById('btn-ruishin-on');
    if (b) {
      b.classList.toggle('on', on);
      b.setAttribute('aria-pressed', String(on));
    }
    if (!on) this.activeChain = -1;
    this.applyRuishinTexts();
    this.updateRuishinPanel();
    this.updateRuishinMark();
  }

  /**
   * 下の「累進」ボタンの角の小さな点（I-119、1.6.0）。累進表示が入っていれば、計測・累進・属性のどのモードでも出す
   * （属性のあいだは元の寸法で見せるが、属性を抜けると累進寸法に戻ることを示す）
   */
  private updateRuishinMark(): void {
    const live = this.ruishinOn;
    const b = el('btn-tool-ruishin');
    b.classList.toggle('live', live);
    b.setAttribute('aria-label', live ? '累進（累進寸法を表示中）' : '累進');
  }

  /** 下の「計測」ボタンの角の小さな点。直交が入っているあいだ（角度のときは直交を掛けないので出さない） */
  private updateMeasureMark(): void {
    const live = this.ortho && this.measurePrefs.mode !== 'angle';
    const b = el('btn-tool-measure');
    b.classList.toggle('live', live);
    b.setAttribute('aria-label', live ? '計測（直交：入）' : '計測');
  }

  /** 新しく起点を動かした（戻した後なら、進む履歴は捨てる） */
  private pushOriginPast(step: OriginStep): void {
    this.originMems.push(...step);
    this.originPast.push(step);
    // 覚えておくのは直近の 200 回まで
    if (this.originPast.length > 200) this.originPast.shift();
    this.originFuture = [];
    this.pruneOriginMems();
    this.origins = this.resolvedOrigins();
    this.updateRuishinPanel();
    this.recStore?.touched();
  }

  /** 列の寸法 1 本ずつの見分け（両端・レイヤ・線色・寸法値の文字。同じ位置に別のレイヤの寸法が重なっていても取り違えない） */
  private sigsOf(c: Chain): SpanSig[] {
    let sigs = this.chainSigCache.get(c.id);
    if (!sigs) {
      const scene = this.scene;
      const tag = (s: DimSpan): string => {
        if (!scene) return '';
        const e = scene.entities;
        const t = s.text >= 0 ? scene.texts[s.text] : undefined;
        return `${e.layer[s.entity]}|${e.color[s.entity]}|${s.value ?? ''}|${t ? `${t.layer}|${t.color}|${t.text}` : '-'}`;
      };
      sigs = chainSigs(c, tag);
      this.chainSigCache.set(c.id, sigs);
    }
    return sigs;
  }

  /** 今の列ごとの起点（覚えを当て直したもの） */
  private resolvedOrigins(): Map<number, Origin> {
    return resolveOrigins(this.chains, this.originMems, (c) => this.sigsOf(c));
  }

  /** 履歴から外れた覚えのうち、結果の変わらないものを捨てる */
  private pruneOriginMems(): void {
    const inHistory = new Set<OriginMemory>();
    for (const step of this.originPast) for (const m of step) inHistory.add(m);
    for (const step of this.originFuture) for (const m of step) inHistory.add(m);
    this.originMems = pruneMemories(this.originMems, inHistory);
  }

  /**
   * 戻す・進むで覚えを外した・足したあと、起点を当て直す。当て直して起点が変わった列の数と、
   * 1 列だけ変わったときはその列の id を返す（隠れている列だけが変わったときは 0 列）
   */
  private reapplyOrigins(): { changed: number; id: number } {
    this.recStore?.touched();
    const before = this.origins;
    this.origins = this.resolvedOrigins();
    let changed = 0, id = -1;
    for (const c of this.chains) {
      const p = before.get(c.id), q = this.origins.get(c.id);
      if (!p || !q || p.x !== q.x || p.y !== q.y) { changed++; id = c.id; }
    }
    return { changed, id: changed === 1 ? id : -1 };
  }

  /** 戻した起点の操作をやり直す（最後に動かした列を選び直して見せる） */
  private redoOrigin(): void {
    const step = this.originFuture.pop();
    if (!step) return;
    this.originMems.push(...step);
    this.originPast.push(step);
    const r = this.reapplyOrigins();
    if (r.id >= 0) this.activeChain = r.id;
    this.hint(r.changed === 0 ? '隠れている列の起点の操作をやり直しました（表示すると反映されます）'
      : step.length > 1 ? '起点の操作をまとめてやり直しました' : '起点の操作をやり直しました');
    tapFeedback();
    this.updateRuishinPanel();
    this.requestDraw(true);
  }

  /** 起点を 1 つ前に戻す（最後に動かした列を選び直して見せる） */
  private undoOrigin(): void {
    const step = this.originPast.pop();
    if (!step) return;
    const drop = new Set(step);
    this.originMems = this.originMems.filter((m) => !drop.has(m));
    this.originFuture.push(step);
    const r = this.reapplyOrigins();
    if (r.id >= 0) this.activeChain = r.id;
    this.hint(r.changed === 0 ? '隠れている列の起点を戻しました（表示すると反映されます）'
      : step.length > 1 ? '起点をまとめて戻しました' : '起点を 1 つ前に戻しました');
    tapFeedback();
    this.updateRuishinPanel();
    this.requestDraw(true);
  }

  /** 「この列を戻す」「全列を戻す」の対象。列を選んでいればその列、選んでいなければ全列 */
  private resetTargets(): Chain[] {
    return this.activeChain >= 0 ? this.chains.filter((c) => c.id === this.activeChain) : this.chains;
  }

  /**
   * 対象の列のどれかで、起点が最初の端から動いているか（戻すものがあるときだけ「戻す」を押せる）。
   * 指で端へ戻して吸着したときの、計算のごくわずかなずれ（累進の値で起点を端と同じとみなす 0.001 mm 以内）は動いていないとみなす
   */
  private canResetOrigins(): boolean {
    return this.resetTargets().some((c) => {
      const o = this.origins.get(c.id);
      const d = defaultOrigin(c);
      return !!o && Math.hypot(o.x - d.x, o.y - d.y) > SAME_POINT;
    });
  }

  /** 累進寸法のパネルの文言とボタン */
  private updateRuishinPanel(): void {
    el<HTMLButtonElement>('btn-ruishin-undo').disabled = !this.ruishinOn || this.originPast.length === 0;
    el<HTMLButtonElement>('btn-ruishin-redo').disabled = !this.ruishinOn || this.originFuture.length === 0;
    const body = el('ruishin-body');
    const title = el('ruishin-title');
    const tag = el('ruishin-tag');
    const c = this.activeChain >= 0 ? this.chainById(this.activeChain) : undefined;
    this.panelOpKey = this.ruishinOpKey();
    // 押す前に対象が分かるよう、ボタンの名前そのものを「この列」「全列」で変える
    const reset = el('btn-ruishin-reset');
    reset.textContent = c ? 'この列を戻す' : '全列を戻す';
    reset.setAttribute('aria-label', c ? 'この列の起点を最初の端に戻す' : 'すべての列の起点を最初の端に戻す');
    el<HTMLButtonElement>('btn-ruishin-reset').disabled = !this.ruishinOn || !this.canResetOrigins();
    const flip = el<HTMLButtonElement>('btn-ruishin-flip');
    flip.textContent = c ? 'この列を反転' : '全列を反転';
    flip.setAttribute('aria-label', c ? 'この列の起点を反対の端にする' : 'すべての列の起点をそれぞれ反対の端にする');
    flip.disabled = !this.ruishinOn || this.resetTargets().length === 0;
    tag.classList.toggle('hidden', !(c && c.mismatch));
    tag.textContent = '寸法値を優先';
    el('ruishin-broken').classList.toggle('hidden', !(c && c.broken));
    // 一部未表示の図面では、累進のパネルにいつも注意を出す（中身を書き換えたあとで先頭に足す）
    const lead = this.scene?.missing ? `<p class="note warn missing-ruishin">${MISSING_RUISHIN_NOTE}</p>` : '';
    this.ruishinPanelBody(body, title, c);
    if (lead) body.insertAdjacentHTML('afterbegin', lead);
    // 一部欠けた列（上限で出なかった寸法とつながっている列）は、完全な列と取り違えないよう、何がどう欠けたかを書く
    if (!this.ruishinOn) return;
    if (c?.broken) {
      body.insertAdjacentHTML('beforeend', `<p class="note warn">${RUISHIN_BROKEN_NOTE}</p>`);
    } else if (!c) {
      const n = this.chains.filter((x) => x.broken).length;
      if (n > 0) body.insertAdjacentHTML('beforeend', `<p class="note warn">⚠ 一部欠けの列が ${n} 列あります。値が黄色で、欠けた所に ⚠ が付いています</p>`);
    }
  }

  /** 累進のパネルの中身（updateRuishinPanel から） */
  private ruishinPanelBody(body: HTMLElement, title: HTMLElement, c: Chain | undefined): void {
    if (this.chains.length === 0) {
      title.textContent = '累進寸法';
      body.innerHTML = '<p class="note">累進に直せる寸法が見つかりませんでした。一直線に 2 つ以上つながって並んだ寸法が対象です。</p>';
      return;
    }
    if (!this.ruishinOn) {
      title.textContent = '累進寸法（切）';
      body.innerHTML = `<p class="note">${RUISHIN_OFF_NOTE}</p>`;
      return;
    }
    if (!c) {
      title.textContent = `累進寸法 ${this.chains.length} 列`;
      body.innerHTML = this.anyOperable()
        ? `<p class="note">${RUISHIN_PICK_HINT}</p>`
        : `<p class="note">${RUISHIN_ZOOM_HINT}</p>`;
      return;
    }
    const dir = c.uy === 0 ? '横の列' : c.ux === 0 ? '縦の列' : '斜めの列';
    title.textContent = dir;
    const warn = c.mismatch
      ? '<p class="note warn">図形の長さと合わない寸法値があり、書いてある値で累計しています</p>'
      : '';
    const how = this.operable(c) ? '起点の丸をドラッグか、長押しした所へ' : '拡大すると起点を動かせます';
    body.innerHTML = `<p class="note">寸法 ${c.spans.length} 本・1/${formatScale(c.scale)}・${how}</p>` + warn;
  }

  // ---------- 計測 ----------

  /**
   * 拘束の基準になる点。
   * 新しく置くときは直前の点、既にある点を動かすときはその手前（無ければ次）の点。
   */
  private anchorFor(index: number | null): MeasurePoint | null {
    if (index === null) return this.points[this.points.length - 1] ?? null;
    return this.points[index - 1] ?? this.points[index + 1] ?? null;
  }

  /**
   * 指の位置から吸着先を決める。
   * 直交が入っているときは基準点から水平／垂直に伸ばした線の上だけを探し、
   * その線が図形と交わるところに吸着する。
   */
  private snapFor(cssX: number, cssY: number, index: number | null, radiusCssPx = SNAP_RADIUS): SnapResult | null {
    if (!this.snapIndex) return null;
    const w = this.toWorld(cssX, cssY);
    const radius = radiusCssPx * this.worldPerCssPx();

    // 円の 9 点（計測の点だけ。累進の起点は今までどおり）。長押し中は対象の円を保持する
    const hold = this.holding ? this.circleHold : null;
    const circle: CircleSnapOptions = { minRadius: CIRCLE_MIN_PX * this.worldPerCssPx(), hold };

    // 角度は好きな向きの 2 辺でなす角を測るので、水平・垂直の拘束は掛けない
    const anchor = this.ortho && this.measurePrefs.mode !== 'angle' ? this.anchorFor(index) : null;
    let res: SnapResult;
    if (!anchor) {
      this.constraint = null;
      res = this.snapIndex.query(w.x, w.y, radius, circle);
    } else {
      // 指の向きが横寄りか縦寄りかで、どちらに拘束するかを決める
      const axis: Axis = Math.abs(w.x - anchor.x) >= Math.abs(w.y - anchor.y) ? 'horizontal' : 'vertical';
      this.constraint = { x: anchor.x, y: anchor.y, axis };
      res = this.snapIndex.queryOnAxis(anchor.x, anchor.y, axis, w.x, w.y, radius, circle);
    }
    if (this.holding) {
      // 新しい対象の円があればそれに。無ければ、指が保持している円の内側（と吸着半径）にあるうちは保持したまま
      this.circleHold = res.circle
        ?? (hold && Math.hypot(w.x - hold.cx, w.y - hold.cy) <= hold.r + radius ? hold : null);
    }
    return res;
  }

  /** 指を置いた場所に既にある計測点があればその番号 */
  private hitPoint(cssX: number, cssY: number): number | null {
    if (this.points.length === 0) return null;
    const w = this.toWorld(cssX, cssY);
    const r = 24 * this.worldPerCssPx();
    let best: number | null = null;
    let bestD = Infinity;
    for (let i = 0; i < this.points.length; i++) {
      const d = Math.hypot(this.points[i].x - w.x, this.points[i].y - w.y);
      if (d <= r && d < bestD) {
        bestD = d;
        best = i;
      }
    }
    return best;
  }

  /** 既にある計測点を動かす */
  private movePoint(index: number, hit: SnapResult): void {
    if (index < 0 || index >= this.points.length || this.refused(hit)) return;
    this.points[index] = this.toMeasurePoint(hit);
    if (index === 0) this.syncAutoScale();
    this.updateReadout();
    if (navigator.vibrate) navigator.vibrate(4);
  }

  /**
   * 「自動」のときの既定の縮尺（両端とも決め手のない区間などに使う）を、1 点目が乗った図形の縮尺にそろえる。
   * 点がない、または 1 点目の縮尺が分からないときは、図面を開いたときの既定に戻す（前の計測の縮尺を引き継がない）
   */
  private syncAutoScale(): void {
    if (this.manualScale) return;
    const scale = this.points[0]?.scale ?? this.defaultScale;
    if (scale === this.measureScale) return;
    this.measureScale = scale;
    this.buildInfoPanel();
  }

  private toMeasurePoint(hit: SnapResult): MeasurePoint {
    // 縮尺が決め手を欠く点（何もない場所、縮尺の違う 2 本の交点）は null にして、
    // 区間ごとの計算で取り違えないようにする
    const known = hit.kind !== 'free' && !hit.ambiguousGroup && this.scene;
    const scale = known ? (this.scene!.scales[hit.glayer] || null) : null;
    return { x: hit.x, y: hit.y, glayer: hit.glayer, kind: hit.kind, scale };
  }

  /**
   * 作業4（D-218）：「読めた所だけ」の図面で、縮尺と位置を確かめられない所を測ろうとしたら、断って理由を知らせる。
   * 位置を確かめられない図形には、はじめから吸着しない（builder.ts の muted）ので、ここでは何もない所と同じになる
   */
  private refused(hit: SnapResult): boolean {
    const trust = this.scene?.trust;
    if (!trust) return false;
    // 縮尺の違う 2 本の交点は、どちらのグループの縮尺で測るか決まらないので、使っているグループをどれも確かめられたときだけ
    const scaleOk = hit.ambiguousGroup ? this.info!.groups.every((g) => !g.used || trust.groups[g.no]) : !!trust.groups[hit.glayer];
    if (hit.kind !== 'free' && scaleOk) return false;
    this.hint(hit.kind === 'free' ? PARTIAL_FREE_NOTE : PARTIAL_SCALE_NOTE, 6000);
    return true;
  }

  private addPoint(hit: SnapResult): void {
    if (this.refused(hit)) return;
    const p = this.toMeasurePoint(hit);
    // 面積・体積は最後の点から最初の点へ自動でつなぐので、最初の点に戻ってきた点は足さない
    const first = this.points[0];
    const encloses = this.measurePrefs.mode === 'area' || this.measurePrefs.mode === 'volume';
    if (encloses && this.points.length >= 3 && first
      && Math.hypot(p.x - first.x, p.y - first.y) <= 1e-9 * Math.max(1, Math.abs(first.x), Math.abs(first.y))) {
      this.hint('最初の点に戻ったので、ここで囲みます');
      return;
    }

    this.points.push(p);
    this.recPanel?.endOffer();
    // 次の点を置いたら、「すべて消去」で消した点はもう戻さない（いまの計測と混ざらないように）
    this.cleared = null;
    // 新しく測り始めたら、見せていた記録はしまう（色の違う 2 つの計測が重なって紛れないように）
    this.clearFocus();
    // 最初の点が乗ったレイヤグループの縮尺を既定にする
    if (this.points.length === 1) this.syncAutoScale();
    this.updateReadout();
    // 1 点目を置くと計測パネルが 2 段に伸びる。置いた点がその下に隠れたら、図面をずらす
    if (this.points.length === 1) this.keepClearOfPanel(p.x, p.y);
    // 一部未表示の図面では、最初に測り始めたときに一度だけ注意を出す
    if (this.scene?.missing && !this.missingNoted.measure) {
      this.missingNoted.measure = true;
      this.hint(this.scene.trust ? PARTIAL_MEASURE_NOTE : MISSING_MEASURE_NOTE, 6000);
    }
    if (navigator.vibrate) navigator.vibrate(4);
  }

  /**
   * 図面座標の点が計測パネルに隠れていたら、見える所まで図面をずらす。
   * 下に広がるパネルなら上へ、横向きで右に寄せたパネルなら左へ。隠れていなければ動かさない。
   */
  private keepClearOfPanel(x: number, y: number): void {
    const r = el('readout').getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return;
    const k = this.dpr / this.view.zoom;
    const sx = (x - this.view.cx) / k + this.cssW / 2;
    const sy = this.cssH / 2 - (y - this.view.cy) / k;
    const m = 16;
    // 計測パネルかツールバーに隠れた（またはその縁にかかった）ら、その上端より上へずらす。
    // 横向きで右に寄せたパネルでも上へずらすのは、直交で続けて測る行がパネルの下に入らないようにするため
    const bar = el('toolbar').getBoundingClientRect();
    // 横向きで縦に並べたツールバーは左右の端を上から下まで塞ぐので、上ではなく横へずらす（図面を右へずらす量。負なら左へ）
    const rail = bar.width > 0 && bar.height > bar.width;
    let shift = 0;
    if (rail) {
      if (bar.left + bar.width / 2 < this.cssW / 2) {
        if (sx < bar.right + m) shift = bar.right + m - sx;
      } else if (sx > bar.left - m) {
        shift = bar.left - m - sx;
      }
    }
    // 横へずらした先で、計測パネル（縦向きではツールバーも）に隠れるなら上へ
    const tx = sx + shift;
    let target = Infinity;
    for (const box of rail ? [r] : [r, bar]) {
      if (box.width <= 0 || box.height <= 0) continue;
      if (tx < box.left - m || tx > box.right + m || sy < box.top - m || sy > box.bottom + m) continue;
      target = Math.min(target, box.top - m);
    }
    const up = Number.isFinite(target) && sy > target;
    if (!up && shift === 0) return;
    const topLimit = this.measureInsets().top + m;
    this.autoPan(() => {
      this.view.cx -= shift * k;
      if (!up) return;
      if (target >= topLimit) {
        this.view.cy -= (sy - target) * k;
      } else {
        // 上へずらすと上のバーに入ってしまう（とても低い横画面）ときだけ、左へ
        this.view.cx += (tx - (r.left - m)) * k;
      }
    });
    this.requestDraw(true);
  }

  /**
   * 計測パネルの表示を点に合わせる。
   * fromButton は戻す・消去で点を減らしたとき（点がなくなっても値の段を少しのあいだ残す）
   */
  private updateReadout(fromButton = false): void {
    const value = el('readout-value');
    value.style.fontSize = '';
    const top = value.parentElement!;
    top.classList.remove('stacked');
    this.fillReadout(fromButton);
    // 記録は値が出ているときだけ押せる
    const v = value.textContent;
    el<HTMLButtonElement>('btn-record').disabled = !v || v === '—';
    // 体積の内訳を詰めても収まらないとき（狭い画面の大きな体積）は、値の字を小さくして内訳の幅を空ける。
    // 値の段には記録・戻す・消去が並ぶので、内訳に残る幅が狭い
    const detail = el('readout-detail');
    if (!detail.classList.contains('compact')) return;
    let size = parseFloat(getComputedStyle(value).fontSize);
    while (detail.scrollHeight > detail.clientHeight + 1 && size > 14) {
      size -= 1;
      value.style.fontSize = `${size}px`;
    }
    // それでも収まらない幅（320 の画面で 1,000 m³ を超える体積）では、値の下に内訳を 1 行で置く（I-133。底面が「514.3…」と切れないように）
    if (detail.scrollHeight > detail.clientHeight + 1) {
      value.style.fontSize = '';
      top.classList.add('stacked');
    }
  }

  /** 計測パネルの値と内訳を、点といまの種類（距離・面積・体積・角度）に合わせて書く */
  private fillReadout(fromButton: boolean): void {
    const value = el('readout-value');
    const detail = el('readout-detail');
    const n = this.points.length;
    el<HTMLButtonElement>('btn-undo').disabled = n === 0;
    el<HTMLButtonElement>('btn-clear').disabled = n === 0;
    // 「すべて消去」のあとは、値の段の代わりに「元に戻す」の段を出す（次の点を置くまで）
    const restorable = n === 0 && this.canRestore();
    el('readout').classList.toggle('undoing', restorable);
    if (restorable) el('undo-main').textContent = `${this.cleared!.points.length}\u00a0点を消しました`;
    this.setIdle(n === 0 && !restorable, fromButton);
    detail.classList.remove('compact');

    if (this.measurePrefs.mode === 'angle') {
      this.updateAngleReadout();
      return;
    }
    if (this.measurePrefs.mode !== 'length') {
      this.updateAreaReadout();
      return;
    }

    if (n < 2) {
      value.textContent = '—';
      this.setScaleText(`1/${formatScale(this.measureScale)}`);
      detail.textContent = n === 0 ? '' : `1 点目は${SNAP_LABEL[this.points[0].kind]}。2 点目をタップしてください`;
      return;
    }

    const m = measureLengths(this.points, this.measureScale, this.manualScale);
    const segs = m.segments;
    const total = m.total;
    // 縮尺違いの注意は、2 行に切り詰めても消えないように先頭に置く
    const warn = m.mixed ? '※縮尺の違う図をまたいでいます　' : '';

    value.textContent = formatLength(segs[segs.length - 1]);
    // 表示している長さ（最後の区間）に使った縮尺
    this.setScaleText(`1/${formatScale(m.scales[m.scales.length - 1])}`);

    let text: string;
    if (segs.length > 1) {
      text = `合計 ${formatLength(total)} ／ ${segs.map((s) => formatLength(s)).join(' + ')}`;
    } else {
      const a = this.points[0];
      const b = this.points[1];
      const scale = m.scales[0];
      const dx = Math.abs(b.x - a.x) * scale;
      const dy = Math.abs(b.y - a.y) * scale;
      // 斜めに測ったときだけ、水平と垂直の内訳を添える
      text = dx > 1e-6 && dy > 1e-6
        ? `水平 ${formatLength(dx)} ／ 垂直 ${formatLength(dy)}`
        : `${SNAP_LABEL[a.kind]} → ${SNAP_LABEL[b.kind]}`;
    }
    detail.textContent = warn + text;
  }

  /**
   * 角度のときの計測パネル。1 点目（一方の辺の上）→ 2 点目（頂点）→ 3 点目（もう一方の辺の上）の順に置き、
   * 頂点の角を出す。4 点以上つないだときは、最後の頂点の角を大きく出し、途中の頂点の角も添える
   */
  private updateAngleReadout(): void {
    const value = el('readout-value');
    const detail = el('readout-detail');
    const n = this.points.length;
    // 角度は縮尺によらないが、縮尺のボタンはいつもの表示のままにする
    this.setScaleText(`1/${formatScale(this.measureScale)}`);
    if (n < 3) {
      value.textContent = '—';
      if (n === 0) {
        detail.textContent = '';
      } else if (n === 1) {
        detail.textContent = `1 点目は${SNAP_LABEL[this.points[0].kind]}。次に角の頂点をタップしてください`;
      } else {
        const t = inclination(this.points[0], this.points[1]);
        detail.textContent = `あと 1 点で角度を出します${t === null ? '' : `（この線の傾き ${formatAngle(t)}）`}`;
      }
      return;
    }
    const angles = measureAngles(this.points);
    const last = angles[angles.length - 1];
    const vertex = this.points[n - 2];
    if (last === null) {
      value.textContent = '—';
      detail.textContent = '頂点と同じ所に点があるので、角度を出せません';
      return;
    }
    value.textContent = formatAngle(last);
    const others = angles.slice(0, -1).map((a) => (a === null ? '—' : formatAngle(a)));
    detail.textContent = others.length === 0
      ? `外側 ${formatAngle(360 - last)} ／ 頂点は${SNAP_LABEL[vertex.kind]}`
      : `外側 ${formatAngle(360 - last)} ／ 前の頂点 ${others.join('・')}`;
  }

  /** 面積・体積のときの計測パネル */
  private updateAreaReadout(): void {
    const value = el('readout-value');
    const detail = el('readout-detail');
    const n = this.points.length;
    const volume = this.measurePrefs.mode === 'volume';
    const height = this.measurePrefs.height;
    const m = measureArea(this.points, this.measureScale, this.manualScale);
    // 囲んだ範囲全体に使った縮尺
    this.setScaleText(`1/${formatScale(m.scale)}`);

    if (n < 3) {
      value.textContent = '—';
      if (n === 0) {
        detail.textContent = '';
      } else if (n === 1) {
        detail.textContent = `1 点目は${SNAP_LABEL[this.points[0].kind]}。${volume ? '底面' : '囲む範囲'}の角を順にタップしてください`;
      } else {
        detail.textContent = volume
          ? `あと 1 点で体積を出します（高さ ${formatLength(height)}）`
          : `あと 1 点で面積を出します（辺 ${formatLength(m.edges[0])}）`;
      }
      return;
    }

    // 注意は、2 行に切り詰めても消えないように先頭に置く
    const warn = (m.mixed ? '※縮尺の違う図をまたいでいます　' : '') + (m.crossing ? '※辺が交差しています　' : '');
    if (volume) {
      value.textContent = formatVolume(m.area * height);
      // 底面と高さは行を分ける。2 行に収まらなければ「底面」「高さ」の文字を省いて（m² × m で分かる）、値を切らさない
      detail.innerHTML = `${escapeHtml(warn)}<span class="lbl">底面 </span>${formatArea(m.area)}\n× <span class="lbl">高さ </span>${formatLength(height)}`;
      if (detail.scrollHeight > detail.clientHeight + 1) detail.classList.add('compact');
    } else {
      value.textContent = formatArea(m.area);
      // 数と「点」が別の行に分かれないようにつなぐ
      detail.textContent = `${warn}外周 ${formatLength(m.perimeter)} ／ ${n}\u00a0点`;
    }
  }

  /** 縮尺のボタンの文字（切り詰めるのは内側の span。押せる所をボタンの外へ広げるため） */
  private setScaleText(text: string): void {
    const span = el('btn-scale').querySelector('.scale-text');
    if (span) span.textContent = text;
  }

  /** 「すべて消去」で消した点を、いま元に戻せるか（同じ図面・同じ種類で、まだ次の点を置いていない） */
  private canRestore(): boolean {
    const c = this.cleared;
    return c !== null && this.scene !== null && this.points.length === 0
      && c.drawing === this.drawingNo && c.mode === this.measurePrefs.mode;
  }

  /** 計測点をすべて消す。消した点は、次の点を置くまで「元に戻す」で戻せる */
  private clearPoints(): void {
    if (this.points.length === 0) return;
    this.cleared = { points: this.points.map((p) => ({ ...p })), drawing: this.drawingNo, mode: this.measurePrefs.mode };
    this.points = [];
    this.syncAutoScale();
    this.updateReadout();
    // 消去のあった所に「元に戻す」が出るので、続けて押したタップですぐ戻さない
    this.topShownAt = performance.now();
    this.requestDraw();
  }

  /** 「すべて消去」で消した点を戻す。戻したら覚えていた点は捨てる（二度押しても、もう一度は戻さない） */
  private restoreCleared(): void {
    const c = this.cleared;
    const ok = this.canRestore();
    this.cleared = null;
    if (!c || !ok) {
      this.updateReadout();
      this.hint('元に戻せる点はありません');
      return;
    }
    this.points = c.points.map((p) => ({ ...p }));
    this.syncAutoScale();
    this.clearFocus();
    this.updateReadout();
    // 「元に戻す」のあった所に記録・戻す・消去が戻ってくるので、続けて押したタップで消去などを押さない
    this.topShownAt = performance.now();
    this.hint(`消した ${c.points.length} 点を元に戻しました`);
    this.requestDraw();
  }

  /**
   * 点がないときは値の段をしまって、操作の段だけにする（図面を広く見せる）。操作の段は動かない。
   * 戻す・消去で点がなくなったときは少し待ってからしまう。続けて押したタップが、
   * 縮んだパネルの外（図面）に当たって点を置いてしまわないように
   */
  private setIdle(idle: boolean, delayed: boolean): void {
    const box = el('readout');
    clearTimeout(this.idleTimer);
    if (!idle) {
      if (box.classList.contains('idle')) {
        box.classList.remove('idle');
        this.topShownAt = performance.now();
      }
      return;
    }
    if (delayed && !box.classList.contains('idle')) {
      this.idleTimer = window.setTimeout(() => {
        if (this.points.length === 0) box.classList.add('idle');
      }, 1000);
    } else {
      box.classList.add('idle');
    }
  }

  /** 値の段が出た直後か。図面へのタップに続けて同じ所を押しても、出てきた戻す・消去は押さない */
  private topJustShown(): boolean {
    return performance.now() - this.topShownAt < 450;
  }

  /** 計測の色・種類のボタンを、いまの好みに合わせる */
  private buildMeasureControls(): void {
    const p = this.measurePrefs;
    const c = measureColor(p.color);
    // 白黒のときパネル（いつも暗い）の数字は白にする
    el('readout').style.setProperty('--measure', c.hex ?? '#f2f4f8');
    el('btn-color').querySelector('.color-dot')?.classList.toggle('mono', !c.hex);
    el('btn-color').setAttribute('aria-label', `計測の色（${c.name}）`);
    for (const b of el('color-pop').querySelectorAll<HTMLButtonElement>('button')) {
      const on = b.dataset.color === c.id;
      b.classList.toggle('on', on);
      b.setAttribute('aria-pressed', String(on));
    }
    for (const b of el('seg-mode').querySelectorAll<HTMLButtonElement>('button')) {
      const on = b.dataset.mode === p.mode;
      b.classList.toggle('on', on);
      b.setAttribute('aria-pressed', String(on));
    }
    // 角度では水平・垂直の拘束を掛けないので、直交は押せなくする（入り切りの状態は残し、ほかの種類に戻れば効く）
    el<HTMLButtonElement>('btn-ortho').disabled = p.mode === 'angle';
    this.updateMeasureMark();
  }

  private setMeasurePrefs(next: MeasurePrefs): void {
    // 計測の種類を変えたら、「すべて消去」で消した点はもう戻さない（別の種類の計測として戻ると紛らわしい）
    if (next.mode !== this.measurePrefs.mode) this.cleared = null;
    this.measurePrefs = next;
    saveMeasurePrefs(next);
    this.buildMeasureControls();
    this.updateReadout();
    this.requestDraw();
  }

  private toggleColors(open = el('color-pop').classList.contains('hidden')): void {
    // 値の段をしまう待ち時間の途中なら、先にしまう（開いた一覧があとから下へずれないように）
    if (open && this.points.length === 0) {
      clearTimeout(this.idleTimer);
      el('readout').classList.add('idle');
    }
    el('color-pop').classList.toggle('hidden', !open);
    // 開いているあいだは計測パネルをシートより前に出す（縮めたレイヤ一覧が、上に浮かべた色の一覧と同じ所に来るため）
    el('readout').classList.toggle('colors-open', open);
    el('btn-color').setAttribute('aria-expanded', String(open));
  }

  /**
   * 距離・面積・体積を切り替える。置いた点はそのまま使う（結んだ線を囲んだ範囲として測り直す）。
   * 体積は高さが要るので、選んだとき（選んであるときにもう一度押したときも）高さを聞く。
   * 体積へは高さを決めたときに切り替え、窓で「やめる」を選んだら元の種類のままにする
   */
  private setMode(mode: MeasureMode): void {
    const changed = mode !== this.measurePrefs.mode;
    if (mode === 'volume') {
      this.openHeightDialog(changed);
      return;
    }
    if (changed) {
      this.setMeasurePrefs({ ...this.measurePrefs, mode });
      this.hint(
        mode === 'area' ? '囲む範囲の角を順にタップすると面積を出します'
          : mode === 'angle' ? '一方の辺の点、角の頂点、もう一方の辺の点の順にタップすると角度を出します'
            : 'タップした点を結んだ長さを出します',
      );
    }
  }

  /** switching なら、ほかの種類から体積に切り替えるために高さを聞く（決めたときに体積にする） */
  private openHeightDialog(switching = false): void {
    this.heightSwitch = switching;
    const input = el<HTMLInputElement>('height-input');
    input.value = String(this.measurePrefs.height);
    el('height-error').textContent = '';
    el('height-dialog').classList.remove('hidden');
    this.toggleColors(false);
    // 窓は画面の上の方にあってキーボードに隠れないので、画面を動かさずに入力を始める
    input.focus({ preventScroll: true });
    input.select();
  }

  private closeHeightDialog(accept: boolean): void {
    const input = el<HTMLInputElement>('height-input');
    if (accept) {
      const height = parseLength(input.value);
      if (height === null) {
        el('height-error').textContent = '0 より大きい数（mm）を入れてください';
        input.focus();
        return;
      }
      const mode = this.heightSwitch ? 'volume' : this.measurePrefs.mode;
      this.setMeasurePrefs({ ...this.measurePrefs, height, mode });
      this.hint(`高さ ${formatLength(height)} で体積を出します`);
    }
    // やめたときは、体積に切り替える前の種類のまま（体積で高さを変えようとしたときは体積のまま）
    this.heightSwitch = false;
    input.blur();
    el('height-dialog').classList.add('hidden');
    // iOS はキーボードを出したときに画面をずらしたまま戻さないことがあるので、閉じ終わった頃に戻す
    window.setTimeout(() => {
      if (window.scrollX !== 0 || window.scrollY !== 0) window.scrollTo(0, 0);
    }, 350);
  }

  // ---------- 計測の記録 ----------

  /** いまの計測の値と内訳（記録に残す文）。値が出ていなければ null */
  private resultTexts(): { value: string; detail: string } | null {
    const value = el('readout-value').textContent ?? '';
    if (!this.scene || value === '' || value === '—') return null;
    // 距離を続けて測ったときは、パネルには最後の区間を大きく出しているが、記録には合計を残し、内訳に区間を並べる
    if (this.measurePrefs.mode === 'length' && this.points.length > 2) {
      const m = measureLengths(this.points, this.measureScale, this.manualScale);
      return {
        value: formatLength(m.total),
        detail: (m.mixed ? '※縮尺の違う図をまたいでいます ' : '') + m.segments.map((s) => formatLength(s)).join(' ＋ '),
      };
    }
    // 内訳の改行（体積の底面と高さ）や全角の空きは、一覧とコピーでは 1 つの空きにする
    return { value, detail: (el('readout-detail').textContent ?? '').replace(/\s+/g, ' ').trim() };
  }

  /** いまの計測を記録し、消去と同じく点を消して次を測れるようにする */
  private recordMeasure(): void {
    const texts = this.resultTexts();
    if (!texts) return;
    if (this.records.length >= MAX_RECORDS) {
      this.hint(`記録は ${MAX_RECORDS} 件までです。「記録」の一覧から要らないものを消してください`);
      return;
    }
    const no = this.nextRecordNo++;
    const p = this.measurePrefs;
    this.records.push({
      no,
      mode: p.mode,
      ...texts,
      points: this.points.map((q) => ({ ...q })),
      scale: this.measureScale,
      fixedScale: this.manualScale,
      scaleText: el('btn-scale').textContent ?? '',
      color: p.color,
      height: p.height,
      time: Date.now(),
      ...(this.scene?.trust ? { partial: true } : {}),
    });
    const added = this.records[this.records.length - 1];
    this.recStore?.added(added);
    this.points = [];
    this.syncAutoScale();
    this.updateReadout(true);
    this.recPanel?.added(added);
    this.updateRecordsUi();
    this.hint(`${circled(no)} を記録しました`);
  }

  /** 上のバーの「記録 N」と、開いていれば記録の一覧を、いまの記録に合わせる */
  private updateRecordsUi(): void {
    const n = this.records.length;
    const chip = el('btn-records');
    chip.classList.toggle('hidden', n === 0);
    chip.textContent = `記録 ${n}`;
    // 「札を表示」を切っているあいだは、図面に札が出ない訳が分かるよう、札を隠している印（目に斜線）を添える。
    // 文字にすると狭い iPhone で図面名が見えなくなるので、小さな絵にする（自分で入れ直すまで切ったまま）
    if (!this.showBadges) {
      const ns = 'http://www.w3.org/2000/svg';
      const off = document.createElementNS(ns, 'svg');
      off.setAttribute('class', 'ico badges-off');
      off.setAttribute('aria-hidden', 'true');
      const use = document.createElementNS(ns, 'use');
      use.setAttribute('href', '#i-badges-off');
      off.append(use);
      chip.append(off);
    }
    chip.classList.toggle('no-badges', !this.showBadges);
    chip.setAttribute('aria-label', `計測の記録（${n} 件${this.showBadges ? '' : '・図面の札は表示していません'}）`);
    this.renderRecords();
    this.requestDraw();
  }

  /** 記録の一覧（開いているときだけ書き直す） */
  private renderRecords(): void {
    if (this.recPanel) {
      this.recPanel.render();
      return;
    }
    if (el('records-panel').classList.contains('hidden')) return;
    const n = this.records.length;
    el('records-summary').textContent = n === 0 ? '' : `${n} 件・${{ safe: KEPT_AT, held: 'まだ端末に残せていません', lost: '別の図面を開くと消えます' }[this.recStore?.fate() ?? 'lost']}`;
    const badges = el('btn-records-badges');
    badges.setAttribute('aria-pressed', String(this.showBadges));
    badges.classList.toggle('on', this.showBadges);
    el<HTMLButtonElement>('btn-records-copy').disabled = n === 0;
    el<HTMLButtonElement>('btn-records-clear').disabled = n === 0;
    const pad = (v: number): string => String(v).padStart(2, '0');
    const rows = this.records.map((r) => {
      const no = circled(r.no);
      const d = new Date(r.time);
      const meta = [r.partial ? `⚠ ${PARTIAL_NOTE}` : '', r.outside ? OUTSIDE_NOTE : '', r.detail, r.mode === 'angle' ? '' : r.scaleText, `${d.getHours()}:${pad(d.getMinutes())}`].filter((t) => t !== '');
      return `<div class="recent-row record-row${r.no === this.focusNo ? ' current' : ''}">`
        + `<button class="recent-open" data-focus="${r.no}">`
        + `<span class="recent-name"><span class="record-no">${no}</span>${MODE_NAME[r.mode]} ${escapeHtml(r.value)}</span>`
        + `<span class="recent-meta">${escapeHtml(meta.join('・'))}</span>`
        + '</button>'
        + `<button class="icon-btn recent-remove" data-delete="${r.no}" aria-label="${no} を消す">×</button>`
        + '</div>';
    });
    el('records-list').innerHTML = n === 0
      ? '<p class="sub">記録はありません。計測の値の横の「記録」を押すと、ここに残ります</p>'
      : rows.join('');
  }

  /** 図面に記録の札を出すかを切り替える */
  private toggleBadges(): void {
    this.showBadges = !this.showBadges;
    this.updateRecordsUi();
    this.hint(this.showBadges ? '図面に記録の札を出します' : '記録の札を隠しました（一覧で押した記録は出します）');
  }

  /**
   * iPad の横では、記録の一覧を右に置いて開いたままにする（style.css）。下の計測のパネルに重ならないよう、下の端をその上にそろえる。
   * 帯を出しても高さが変わらないよう、帯の分も空けておく
   */
  private placeRecordsPanel(): void {
    if (!this.recPanel) return;
    let top = this.cssH;
    for (const id of ['toolbar', 'readout', 'inspect-panel', 'ruishin-panel', 'record-view']) {
      const r = el(id).getBoundingClientRect();
      if (r.height > 0) top = Math.min(top, r.top);
    }
    const bar = el('toolbar').getBoundingClientRect();
    // 計測のパネル（操作の段だけで約 58px）に帯（60px）を足した高さは、いつも空けておく
    const reserve = bar.height > 0 ? this.cssH - bar.top + 132 : 0;
    el('records-panel').style.setProperty('--rec-bottom', `${Math.round(Math.max(this.cssH - top + 8, reserve))}px`);
  }

  /** 記録を 1 つ消す */
  private deleteRecord(no: number): void {
    const gone = this.records.filter((r) => r.no === no);
    this.records = this.records.filter((r) => r.no !== no);
    if (this.focusNo === no) this.forgetFocus();
    // すべて消えたら、次の記録は ① から
    if (this.records.length === 0) this.nextRecordNo = 1;
    this.recStore?.removed(gone);
    this.updateRecordsUi();
  }

  /** 記録をすべて消す（先にアプリの中の窓で確かめる） */
  private clearRecords(): void {
    const n = this.records.length;
    if (n === 0) return;
    this.askConfirm({
      title: `計測の記録（${n} 件）をすべて消しますか？`,
      text: '消した記録は元に戻せません。',
      ok: '消す',
    }, () => {
      const gone = this.records;
      if (gone.length === 0) return;
      this.records = [];
      this.nextRecordNo = 1;
      this.forgetFocus();
      this.recStore?.removed(gone);
      this.updateRecordsUi();
      this.hint('計測の記録をすべて消しました');
    });
  }

  /** 記録をすべて文にして写す（図面の名前を 1 行目に）。クリップボードが使えなければ古い仕組みで写す */
  private copyRecords(): void {
    const n = this.records.length;
    if (n === 0) return;
    const text = recordLines(this.info?.name ?? '', this.records).join('\n');
    void this.copyText(text, `${n} 件の記録をコピーしました`);
  }

  /** 文をコピーし、できたら message を知らせる。できたかを返す */
  copyText(text: string, message: string): Promise<boolean> {
    const told = (ok: boolean): boolean => {
      this.hint(ok ? message : 'コピーできませんでした');
      return ok;
    };
    const clip = navigator.clipboard;
    if (clip?.writeText) return clip.writeText(text).then(() => told(true), () => told(copyByCommand(text)));
    return Promise.resolve(told(copyByCommand(text)));
  }

  /**
   * 確かめ用の版だけ：図面情報のいちばん下に「確かめ用」の欄を出す。
   * 中身は checkui.ts にあり、確かめ用の版のときだけ読み込む（ふだんの版の配布用の束には入らない。D-142）
   */
  private addCheckTools(): void {
    if (!CHECK_SCREEN) return;
    if (checkUi) {
      checkUi.addCheckTools(this);
      return;
    }
    void import('./checkui.ts').then((m) => {
      checkUi = m;
      // 読み込むあいだに図面情報を書き直していても、欄は 1 つだけ出す
      const body = document.getElementById('info-body');
      if (body && !body.querySelector('.check-tools')) m.addCheckTools(this);
    });
  }

  /**
   * 別の図面を開くと記録が消えるので、記録があれば開いてよいかを聞き、よければ then をする。記録がなければすぐにする。
   * then は「消して開く」を押したその場で呼ぶので、その中でファイルの選択を出せる（iOS は押した直後でないと出せない）。
   * 共有やドラッグで渡された図面では聞けないので、開いたあとで消えたことを知らせる（onLoaded）
   */
  whenDiscardOk(then: () => void): void {
    const n = this.records.length;
    const fate = this.recStore?.fate() ?? 'lost';
    // 端末に残っていれば、別の図面を開いても消えないので聞かない
    if (n === 0 || fate === 'safe') {
      then();
      return;
    }
    if (fate === 'held') {
      this.askConfirm({
        title: `計測の記録（${n} 件）を、まだ端末に残せていません`,
        text: '空き容量をご確認ください。別の図面を開いても、アプリを閉じるまでは覚えていて、残せるようになったら残します。',
        ok: '図面を開く',
      }, then);
      return;
    }
    this.askConfirm({
      title: `計測の記録（${n} 件）が消えます`,
      text: '別の図面を開くと、いまの図面の計測の記録は消えます。消して開きますか？',
      ok: '消して開く',
    }, then);
  }

  /**
   * アプリの中の確かめる窓を出す（iOS の確認は英語の「Cancel」「OK」になるため）。ok は赤い危険なボタンの文字。
   * 最初は「やめる」を選んだ状態にして、うっかり Enter などで消さないようにする
   */
  private askConfirm(text: { title: string; text: string; ok: string }, action: () => void, cancel: (() => void) | null = null): void {
    // 前の窓に答えないまま次の窓を出すときは、前の窓は「やめる」にする
    const before = this.confirmCancel;
    this.confirmAction = action;
    this.confirmCancel = cancel;
    before?.();
    this.confirmShownAt = performance.now();
    el('confirm-title').textContent = text.title;
    el('confirm-text').textContent = text.text;
    el('btn-confirm-ok').textContent = text.ok;
    this.toggleColors(false);
    el('confirm-dialog').classList.remove('hidden');
    el('btn-confirm-cancel').focus({ preventScroll: true });
  }

  /**
   * 確かめる窓を閉じる。accept なら覚えておいたことをする（ボタンを押したその場で呼ぶので、ファイルの選択も出せる）。
   * 窓を出していなければ何もしない
   */
  private closeConfirm(accept: boolean): void {
    const action = this.confirmAction;
    const cancel = this.confirmCancel;
    this.confirmAction = null;
    this.confirmCancel = null;
    const box = el('confirm-dialog');
    if (box.classList.contains('hidden') && !action) return;
    box.classList.add('hidden');
    (document.activeElement as HTMLElement | null)?.blur?.();
    if (accept && action) action();
    else if (!accept) cancel?.();
  }

  /** 記録の札を置く所（図面座標）。面積・体積は囲んだ範囲の真ん中、距離はいちばん長い区間の中点、角度は頂点 */
  private recordAnchor(r: MeasureRecord): { x: number; y: number } {
    const p = r.points;
    if (r.mode === 'area' || r.mode === 'volume') return polygonCenter(p);
    if (r.mode === 'angle') return p[p.length - 2];
    let best = 0;
    let len = -1;
    for (let i = 0; i + 1 < p.length; i++) {
      const d = Math.hypot(p[i + 1].x - p[i].x, p[i + 1].y - p[i].y);
      if (d > len) {
        len = d;
        best = i;
      }
    }
    return { x: (p[best].x + p[best + 1].x) / 2, y: (p[best].y + p[best + 1].y) / 2 };
  }

  /** 図面座標 → CSS ピクセル */
  private toCss(x: number, y: number): [number, number] {
    const k = this.view.zoom / this.dpr;
    return [(x - this.view.cx) * k + this.cssW / 2, this.cssH / 2 - (y - this.view.cy) * k];
  }

  /**
   * 図面に出す記録の札（CSS ピクセル）。札を隠していても、押して見せている記録の札は出す。
   * 見せている記録は線や値の札も描くので、その札は値の札（角度は弧）に重ならない所へずらす
   */
  private recordBadges(): Array<RecordBadge & { no: number }> {
    const out: Array<RecordBadge & { no: number }> = [];
    for (const r of this.records) {
      // 表示できなくなった図形の計測（I-108）は図面の上に出さない
      if (r.outside) continue;
      const focused = r.no === this.focusNo;
      if (!this.showBadges && !focused) continue;
      const a = this.recordAnchor(r);
      let [x, y] = this.toCss(a.x, a.y);
      // 札そのものが丸いので、番号だけの札には丸数字でなくそのままの数字を書く（丸が二重に見えないように）
      const m = this.marks().get(r.uid ?? '');
      let label = m ? m.mark : String(r.no);
      if (focused) {
        const o = this.badgeShift(r);
        x += o.x;
        y += o.y;
        // 続けて測った距離は、区間の長さしか描かないので、合計を札に添える
        if (r.mode === 'length' && r.points.length > 2) label = `${m ? m.mark : circled(r.no)} 合計 ${r.value}`;
      }
      out.push({ no: r.no, x, y, label, focused, got: m !== undefined });
    }
    return out;
  }

  /** 見せている記録の札をずらす向きと量（CSS ピクセル）。面積・体積と距離は値の札の上、角度は角の外側 */
  private badgeShift(r: MeasureRecord): { x: number; y: number } {
    if (r.mode !== 'angle') {
      // 白い背景では値の札が大きい（overlay の PILL）。1 区間だけの距離は、面積と同じ大きさになる
      if (this.display.background === 'light') return { x: 0, y: r.mode === 'length' && r.points.length > 2 ? -27 : -31 };
      return { x: 0, y: r.mode === 'length' ? -25 : -28 };
    }
    const p = r.points;
    const v = p[p.length - 2];
    const unit = (q: MeasurePoint): { x: number; y: number } => {
      const d = Math.hypot(q.x - v.x, q.y - v.y) || 1;
      return { x: (q.x - v.x) / d, y: (q.y - v.y) / d };
    };
    const a = unit(p[p.length - 3]);
    const b = unit(p[p.length - 1]);
    // 2 辺の真ん中の向き（画面では上下が逆）の反対へ。一直線（180°）なら上へ
    const bx = a.x + b.x;
    const by = -(a.y + b.y);
    const len = Math.hypot(bx, by);
    return len < 1e-6 ? { x: 0, y: -26 } : { x: (-bx / len) * 26, y: (-by / len) * 26 };
  }

  /** 指の位置にある記録の札の番号。無ければ null */
  private badgeAt(cssX: number, cssY: number): number | null {
    let best: number | null = null;
    let bestD = RECORD_HIT;
    for (const b of this.recordBadges()) {
      const d = Math.hypot(b.x - cssX, b.y - cssY);
      if (d <= bestD) {
        bestD = d;
        best = b.no;
      }
    }
    return best;
  }

  /** 見せている記録の形（記録の色で描く）。無ければ null */
  private focusedShape(): OverlayState['focus'] {
    const r = this.records.find((x) => x.no === this.focusNo);
    return r && !r.outside ? { points: r.points, mode: r.mode, scale: r.scale, fixedScale: r.fixedScale, height: r.height } : null;
  }

  /**
   * 記録を見せる。線・点・辺の長さ・値を記録の色で描き、図面をその記録がちょうどよい大きさで見える所へ動かす。
   * 見始める前の表示を覚えておき、見ているあいだは「全体」を「前の範囲」にする（何件続けて見ても、1 回で元の場所・倍率に戻る）。
   * 縦向きで下から出す一覧は画面の半分を覆い、その上の狭い所に収めると小さくしか見えないので閉じる（続きは帯の「次へ」で見られる）。
   * 横向きで右に出す一覧は左に図面が広く見えるので開いたままにし、続けてほかの記録を押して見比べられるようにする
   */
  private focusRecord(no: number, fromList: boolean): void {
    const r = this.records.find((x) => x.no === no);
    if (!r || !this.scene) return;
    if (r.outside) {
      this.hint(r.unsure ? `${callNo(r, this.marks())} は、いまの図面の上で位置を確かめられないので、図面の上には出せません（値は記録の一覧とコピーに残っています）`
        : `${callNo(r, this.marks())} は表示できなくなった図形の計測なので、図面の上には出せません（値は記録の一覧とコピーに残っています）`);
      return;
    }
    if (this.viewBar && !this.seenFrom) {
      this.seenFrom = {
        view: { ...this.view }, viewBeforeFit: this.viewBeforeFit, backRect: this.backRect,
        fittedView: this.fittedView, fitBasis: this.fitBasis, fitStale: this.fitStale,
      };
    }
    this.focusNo = no;
    this.endGone();
    const sheet = el('records-panel');
    if (!sheet.classList.contains('hidden') && this.atBottom(sheet.getBoundingClientRect())) this.openSheet(null);
    // 帯を出してから、それに隠れない所へ合わせる
    this.updateViewBar();
    this.view = this.recordView(r, this.scene);
    this.focusView = { ...this.view };
    this.textLayer.render(this.view);
    this.requestDraw(true);
    this.updateFitButton();
    this.renderRecords();
    // 帯が見えていれば、同じことを知らせで重ねて出さない
    if (!fromList && (!this.viewBar || this.uiHidden())) this.hint(`${callNo(r, this.marks())} ${MODE_NAME[r.mode]} ${r.value}`);
  }

  /** 帯の「前へ」「次へ」。一覧の並びで、図面の上に出せる記録だけをたどる */
  private stepRecord(by: -1 | 1): void {
    const list = this.records.filter((r) => !r.outside);
    const g = this.gone;
    const r = !g ? list[list.findIndex((x) => x.no === this.focusNo) + by]
      : by < 0 ? list.filter((x) => x.no < g.no).at(-1) : list.find((x) => x.no > g.no);
    if (r) this.focusRecord(r.no, true);
  }

  /** 記録を見ているあいだの帯を、いまの記録と操作（計測・累進・属性）に合わせる */
  private updateViewBar(): void {
    if (!this.viewBar) return;
    const list = this.records.filter((r) => !r.outside);
    const at = list.findIndex((r) => r.no === this.focusNo);
    const gone = this.gone;
    const on = (at >= 0 || gone !== null) && this.scene !== null;
    // 計測のときは値の段の代わりに、ほかの操作のときはそのパネルの代わりに出す
    const inReadout = this.tool === 'measure';
    el('readout').classList.toggle('viewing', on && inReadout);
    el('shell').classList.toggle('rec-viewing', on && !inReadout);
    el('record-view').classList.toggle('hidden', !on || inReadout);
    if (on) this.recPanel?.endOffer();
    const host = el(inReadout ? 'readout' : 'record-view');
    if (on && gone) this.viewBar.showGone(gone.text, host, list.some((r) => r.no < gone.no), list.some((r) => r.no > gone.no));
    else this.viewBar.show(on ? list[at] : null, host, at, list.length, this.marks(), this.dxfUnitNow());
  }

  /** 記録を見終わり、見始める前の範囲・倍率に戻る（「前の範囲」） */
  private leaveRecords(): void {
    const s = this.seenFrom;
    if (!s) return;
    this.forgetFocus();
    this.view = { ...s.view };
    this.viewBeforeFit = s.viewBeforeFit;
    this.backRect = s.backRect;
    this.fittedView = s.fittedView;
    this.fitBasis = s.fitBasis;
    this.fitStale = s.fitStale;
    const b = s.fitBasis;
    if (b && this.stillFitted() && (b.w !== this.cssW || b.h !== this.cssH || b.dpr !== this.dpr || b.rail !== this.railShown())) {
      // 全体を見ていて、見ているあいだに画面の向きが変わったときは、いまの向きの全体に合わせ直す
      this.view = this.fitView();
      this.recordFit();
      if (this.viewBeforeFit) this.backRect = this.visibleRect(this.viewBeforeFit);
    }
    this.checkFitStale();
    this.textLayer.render(this.view);
    this.requestDraw(true);
    this.updateFitButton();
    this.renderRecords();
  }

  /** 見せている記録と、見始める前の範囲を忘れる（図面は動かさない） */
  private forgetFocus(): void {
    this.focusNo = null;
    this.seenFrom = null;
    this.focusView = null;
    this.endGone();
    this.updateViewBar();
  }

  /** 帯の「消しました・元に戻す」を終える（消したままで次へ進む） */
  private endGone(): void {
    if (!this.gone) return;
    this.gone = null;
    this.recPanel?.goneClosed();
  }

  /**
   * 記録がちょうどよい大きさで見える表示。記録の範囲の RECORD_ROOM 倍を、上のバー・パネル・開いているシート・
   * 横向きのツールバーに隠れない所へ収める。小さな記録は最低限の大きさの枠で見せ、倍率は寄れる・引ける範囲に収める
   */
  private recordView(r: MeasureRecord, scene: Scene): View {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const p of r.points) {
      minX = Math.min(minX, p.x);
      maxX = Math.max(maxX, p.x);
      minY = Math.min(minY, p.y);
      maxY = Math.max(maxY, p.y);
    }
    const cx = (minX + maxX) / 2;
    const cy = (minY + maxY) / 2;
    const w0 = maxX - minX;
    const h0 = maxY - minY;
    let room = this.viewBar ? RECORD_ROOM : 1.5;
    let least = this.viewBar ? RECORD_MIN_SIZE : 30;
    if (this.viewBar && this.info?.format === 'dxf') {
      const b = this.visibleFit();
      // 遠くに離れた図形があって図面が極端に広いときも、記録が点にしか見えないほどは引かない
      least = Math.min(Math.max(b.maxX - b.minX, b.maxY - b.minY) * RECORD_MIN_DXF, Math.max(w0, h0) * 12);
      if (!(least > 0)) [room, least] = [RECORD_ROOM, RECORD_MIN_SIZE];
    }
    const w = Math.max(w0 * room, least);
    const h = Math.max(h0 * room, least);
    const box = (f: number): Bounds => ({ minX: cx - (w * f) / 2, maxX: cx + (w * f) / 2, minY: cy - (h * f) / 2, maxY: cy + (h * f) / 2 });
    let v = this.fitView(box(1), true);
    const { min, max } = this.zoomLimits(scene);
    const z = Math.max(min, Math.min(max, v.zoom));
    // 倍率が範囲を外れたら、枠をその分だけ広げて（狭めて）収め直す（記録は見える所の真ん中のまま）
    if (z !== v.zoom) v = this.fitView(box(v.zoom / z), true);
    return v;
  }

  /** 見せていた記録をしまう（図面は動かさない。元の範囲に戻すのは「前の範囲」） */
  private clearFocus(): void {
    if (this.focusNo === null && this.seenFrom === null) return;
    this.forgetFocus();
    this.updateFitButton();
    this.renderRecords();
    this.requestDraw();
  }

  // ---------- 属性 ----------

  /** 指の位置にある図形。見えていない色・レイヤの図形は拾わない */
  private pickAt(cssX: number, cssY: number): number {
    if (!this.scene || !this.snapIndex) return -1;
    const w = this.toWorld(cssX, cssY);
    const r = SNAP_RADIUS * this.worldPerCssPx();
    return pickEntity(this.scene, this.snapIndex, w.x, w.y, r,
      (color, layer) => this.colorVisible[color] === 1 && this.layerMask[layer] === 1,
      (ti) => !this.ruishinHiddenTexts.has(ti));
  }

  // ---------- レイヤ選択モード ----------

  /**
   * レイヤ選択モードか。下の「レイヤ」でレイヤ一覧を開いているあいだがモード（一覧をどこまで小さくしても続く）。
   * ボタンを隠しているあいだは休む（ボタンを隠すと一覧も閉じる）
   */
  /**
   * 図面の線を選ぶだけのモード。レイヤ一覧を開いているあいだはレイヤ選択、「色・背景」を開いているあいだは色選択
   * （どちらもパネルをどこまで小さくしても続き、ボタンを隠すと休む）。モードのあいだ、計測点・起点・属性の選択は変えない
   */
  private pickMode(): 'layer' | 'color' | null {
    if (this.scene === null || this.uiHidden()) return null;
    if (!el('layer-panel').classList.contains('hidden')) return 'layer';
    if (!el('display-panel').classList.contains('hidden')) return 'color';
    return null;
  }

  /** いまのモードで、指の位置で選べる図形の候補（レイヤ選択は同じレイヤを、色選択は同じ色を 1 つにまとめる） */
  private modeCandidates(cssX: number, cssY: number): number[] {
    return this.pickMode() === 'color' ? this.colorCandidates(cssX, cssY) : this.layerCandidates(cssX, cssY);
  }

  /** 色選択で、指の位置で選べる図形の候補（重なりの選び分けの順。同じ色は 1 つ）。見えていない図形は入れない */
  private colorCandidates(cssX: number, cssY: number): number[] {
    const scene = this.scene;
    if (!scene || !this.snapIndex) return [];
    const w = this.toWorld(cssX, cssY);
    const r = SNAP_RADIUS * this.worldPerCssPx();
    return pickCandidates(scene, this.snapIndex, w.x, w.y, r,
      (color, layer) => this.colorVisible[color] === 1 && this.layerMask[layer] === 1,
      (ti) => !this.ruishinHiddenTexts.has(ti),
      (e) => scene.colorGroup[scene.entities.color[e]]);
  }

  /** モードに合わせて、タップした所の線を選ぶ */
  private pickInMode(cssX: number, cssY: number): void {
    if (this.pickMode() === 'color') this.pickColorAt(cssX, cssY);
    else this.pickLayerAt(cssX, cssY);
  }

  /** モードに合わせた帯を出し直す（i を渡すと、長押しで指の下にある線） */
  private updatePickBar(i?: number): void {
    if (this.pickMode() === 'color') this.updateColorPickBar(i);
    else this.updateLayerPickBar(i);
  }

  /**
   * 色選択モードで、タップした所の線を選ぶ。何もない所なら選択を消す。
   * 同じ所をもう一度タップしたら、重なった次の色の線にする（レイヤ選択と同じ決まり）
   */
  private pickColorAt(cssX: number, cssY: number): void {
    const o = this.overlap;
    const v = this.view;
    if (o && o.list.length > 1 && Math.hypot(cssX - o.x, cssY - o.y) <= 12 && o.cx === v.cx && o.cy === v.cy && o.zoom === v.zoom) {
      o.at = (o.at + 1) % o.list.length;
      this.setColorPick(o.list[o.at], true);
      tapFeedback();
      return;
    }
    const list = this.colorCandidates(cssX, cssY);
    this.setColorPick(list[0] ?? -1);
    this.overlap = list.length > 0 ? { x: cssX, y: cssY, cx: v.cx, cy: v.cy, zoom: v.zoom, list, at: 0 } : null;
    this.updateColorPickBar();
    if (list.length > 0) tapFeedback();
  }

  /**
   * 色選択で選ぶ図形を i にする（-1 で消す）。一覧の行を黄色にし、帯を合わせ、図面ではほかの色を薄くする。
   * 色の表示も、色の戻る・進むの履歴も変えない
   */
  private setColorPick(i: number, keepOverlap = false): void {
    const scene = this.scene;
    this.colorPick = scene && i >= 0 && i < scene.entities.count ? i : -1;
    this.layerPickShape = null;
    if (!keepOverlap) this.overlap = null;
    if (!el('display-panel').classList.contains('hidden')) {
      this.buildDisplayPanel();
      this.revealColorRow();
    }
    this.updateColorPickBar();
    this.requestDraw(true);
  }

  /** 色選択で選んだ図形の色のグループ（無ければ -1） */
  private colorPickGroup(): number {
    const scene = this.scene;
    const i = this.colorPick;
    if (!scene || i < 0 || i >= scene.entities.count) return -1;
    return scene.colorGroup[scene.entities.color[i]];
  }

  /**
   * 図面で強調する色のグループ。色選択モードのあいだに選んだ色が見えているときだけ（隠すと強調は消え、一覧の行の黄色だけ残る）
   */
  private emphasisGroup(): number | null {
    if (this.pickMode() !== 'color') return null;
    const g = this.colorPickGroup();
    if (g < 0 || this.hiddenGroups.has(g)) return null;
    return g;
  }

  /** 強調の色が描画の色の表と違っていたら、表だけを差し替える（線のデータ・見える色・列は変えない） */
  private syncEmphasis(): void {
    const want = this.emphasisGroup();
    if (want === this.emphasisApplied) return;
    const scene = this.scene;
    if (!scene) return;
    const palette = buildPalette(scene.colors, scene.colorGroup, this.hiddenGroups, this.display, want);
    this.emphasisApplied = want;
    this.renderer.setPalette(palette);
    this.textLayer.setPalette(palette);
    this.textLayer.render(this.view);
  }

  /** 選んだ色の行を一覧の中で見える所へ送る（見えていれば動かさない） */
  private revealColorRow(): void {
    const row = el('color-list').querySelector<HTMLElement>('.color-row.mark');
    if (!row || !row.offsetParent) return;
    const body = row.closest<HTMLElement>('.sheet-body');
    if (!body) return;
    const r = row.getBoundingClientRect();
    const b = body.getBoundingClientRect();
    const top = b.top + body.clientTop;
    const bottom = top + body.clientHeight;
    if (body.clientHeight > 0 && r.top >= top && r.bottom <= bottom) return;
    body.scrollTop += r.top + r.height / 2 - (top + body.clientHeight / 2);
  }

  /**
   * 「色・背景」の見出しの下の帯に、選んだ線の色（同じ色の図形の数）と「この色だけ」「隠す」を出す。
   * モードのあいだはいつも出す（選ぶ前は案内）。帯は 2 行分の決まった高さ（レイヤの帯と同じ）
   */
  private updateColorPickBar(i = this.colorPick): void {
    const bar = el('color-pick');
    const scene = this.scene;
    this.updateEntInfo('color-ent', scene ? i : -1);
    if (!scene) {
      bar.hidden = true;
      bar.textContent = '';
      return;
    }
    bar.hidden = false;
    if (i < 0 || i >= scene.entities.count) {
      bar.innerHTML = '<div class="lp-main lp-empty">線をタップすると、その色を示します</div>'
        + '<div class="lp-sub"><span class="lp-note">長押しで拡大鏡を出して選べます</span></div>';
      return;
    }
    const g = scene.colorGroup[scene.entities.color[i]];
    const group = scene.groups[g];
    const hidden = this.hiddenGroups.has(g);
    const notes: string[] = [];
    if (hidden) notes.push('この色は隠しています');
    const o = this.overlap;
    const many = !this.holding && o !== null && o.list.length > 1 && o.list[o.at] === i;
    if (many) notes.push(`もう一度タップで次の色（${o.at + 1}/${o.list.length}）`);
    const count = group ? group.count.toLocaleString() : '0';
    const main = `<b class="lp-layer">${escapeHtml(group?.label ?? '')}</b>`
      + `<span class="lp-group">（同じ色 ${count} 個${hidden ? '' : 'を強調'}）</span>`;
    // 長押しの途中（指の下の線を見せているだけ）は、ボタンを出さない
    const acts = this.holding ? ''
      : '<button type="button" class="chip small lp-act" data-act="only">この色だけ</button>'
        + `<button type="button" class="chip small lp-act" data-act="hide"${hidden ? ' disabled' : ''}>隠す</button>`;
    bar.innerHTML = `<div class="lp-main"><span class="lp-label">選んだ線：</span>${main}</div>`
      + `<div class="lp-sub"><span class="lp-note">${escapeHtml(notes.join('・'))}</span>${acts}</div>`;
  }

  /** レイヤ選択で、指の位置で選べる図形の候補（重なりの選び分けの順。同じレイヤは 1 つ）。見えていない図形は入れない */
  private layerCandidates(cssX: number, cssY: number): number[] {
    if (!this.scene || !this.snapIndex) return [];
    const w = this.toWorld(cssX, cssY);
    const r = SNAP_RADIUS * this.worldPerCssPx();
    return pickCandidates(this.scene, this.snapIndex, w.x, w.y, r,
      (color, layer) => this.colorVisible[color] === 1 && this.layerMask[layer] === 1,
      (ti) => !this.ruishinHiddenTexts.has(ti));
  }

  /**
   * レイヤ選択モードで、タップした所の線を選ぶ。何もない所なら選択を消す。
   * 同じ所（前のタップから約 12px 以内で、図面を動かしていない）をもう一度タップしたら、重なった次のレイヤの線にする
   */
  private pickLayerAt(cssX: number, cssY: number): void {
    const o = this.overlap;
    const v = this.view;
    if (o && o.list.length > 1 && Math.hypot(cssX - o.x, cssY - o.y) <= 12 && o.cx === v.cx && o.cy === v.cy && o.zoom === v.zoom) {
      this.cycleOverlap();
      return;
    }
    const list = this.layerCandidates(cssX, cssY);
    this.setLayerPick(list[0] ?? -1);
    this.overlap = list.length > 0 ? { x: cssX, y: cssY, cx: v.cx, cy: v.cy, zoom: v.zoom, list, at: 0 } : null;
    this.updateLayerPickBar();
    if (list.length > 0) {
      tapFeedback();
      this.revealLayerRow(false);
    }
  }

  /** 重なりの候補を次へ（最後の次は最初）。帯の「重なり ▸」と、同じ所のタップで使う */
  private cycleOverlap(): void {
    const o = this.overlap;
    if (!o || o.list.length < 2) return;
    o.at = (o.at + 1) % o.list.length;
    this.setLayerPick(o.list[o.at], true);
    tapFeedback();
    this.revealLayerRow(false);
  }

  /**
   * レイヤ選択で選ぶ図形を i にする（-1 で消す）。その行のグループを開いて、一覧の行と上の帯を合わせる。
   * 表示・非表示も、表示の戻る・進むの履歴も変えない。図面も、パネルの大きさも変えない。
   * keepOverlap でなければ、重なりの候補は捨てる（次のタップで決め直す）
   */
  private setLayerPick(i: number, keepOverlap = false): void {
    const scene = this.scene;
    this.layerPick = scene && i >= 0 && i < scene.entities.count ? i : -1;
    this.layerPickShape = null;
    if (!keepOverlap) this.overlap = null;
    if (scene && this.layerPick >= 0) this.expandedGroups.add(scene.entities.layer[this.layerPick] >> 4);
    if (!el('layer-panel').classList.contains('hidden')) this.buildLayerPanel();
    this.updateLayerPickBar();
    this.requestDraw(true);
  }

  /**
   * 選んだレイヤの行を、一覧の真ん中へ送る（前後の行も見えるように）。always でなければ、行が見えていないときだけ送る
   * （タップで選ぶたびに一覧が動くと、見ていた所を見失う）。一覧を開いたときは always（今までどおり）。
   * 送るのは一覧の中だけ（パネルの大きさや位置は変えない）
   */
  private revealLayerRow(always: boolean): void {
    const row = el('layer-list').querySelector<HTMLElement>('.l-row.mark');
    if (!row || row.hidden || !row.offsetParent) return;
    const body = row.closest<HTMLElement>('.sheet-body');
    if (!body) return;
    const r = row.getBoundingClientRect();
    const b = body.getBoundingClientRect();
    // 見えている所は、一覧の枠から上下の余白を除いた所（パネルを小さくして一覧が見えていなければ、送っておく）
    const top = b.top + body.clientTop;
    const bottom = top + body.clientHeight;
    if (!always && body.clientHeight > 0 && r.top >= top && r.bottom <= bottom) return;
    body.scrollTop += r.top + r.height / 2 - (top + body.clientHeight / 2);
  }

  /**
   * レイヤ一覧の上の帯に、選んだ線のレイヤ（とグループ・部品・絞り込み・重なりのこと）を出す。
   * モードのあいだはいつも出す（選ぶ前は案内）。帯は 2 行分の決まった高さで、選んでもパネルの大きさは変わらない。
   * i を渡すと、その図形を出す（長押しで指の下にある線）
   */
  private updateLayerPickBar(i = this.layerPick): void {
    const bar = el('layer-pick');
    const scene = this.scene;
    const info = this.info;
    if (!scene || !info) {
      bar.hidden = true;
      bar.textContent = '';
      this.updateEntInfo('layer-ent', -1);
      return;
    }
    bar.hidden = false;
    if (i < 0 || i >= scene.entities.count) {
      bar.innerHTML = '<div class="lp-main lp-empty">線をタップすると、レイヤを示します</div>'
        + '<div class="lp-sub"><span class="lp-note">長押しで拡大鏡を出して選べます</span></div>';
      this.updateEntInfo('layer-ent', -1);
      return;
    }
    const k = scene.entities.layer[i];
    const g = k >> 4;
    const l = k & 15;
    const group = info.groups[g];
    const lInfo = group?.layers[l];
    const notes: string[] = [];
    let main: string;
    // 名前の決め方は一覧の行と同じにする（帯と行で呼び名が食い違わないように）
    if (info.layerMode === 'flat') {
      main = `<b class="lp-layer">${escapeHtml(lInfo?.name || '（名前なし）')}</b>`;
      const row = el('layer-list').querySelector<HTMLElement>(`.l-row[data-k="${k}"]`);
      if (row?.hidden) notes.push('絞り込みで隠れています');
    } else {
      const lName = lInfo?.name?.trim() || `レイヤ ${hex1(l)}`;
      const gName = group?.name?.trim() || `グループ ${hex1(g)}`;
      main = `<b class="lp-layer">${escapeHtml(lName)}</b><span class="lp-group">（${escapeHtml(gName)}）</span>`;
    }
    const block = entBlock(scene.entities, i);
    if (block >= 0) notes.unshift(`部品『${scene.blockNames[block] ?? ''}』の一部`);
    // 重なりの候補が 2 つ以上あるときだけ、切り替えのボタンと短い案内を出す（長押しの途中は出さない）
    const o = this.overlap;
    const many = !this.holding && o !== null && o.list.length > 1 && o.list[o.at] === i;
    if (many) notes.push('もう一度タップで次の線');
    const next = many
      ? `<button type="button" class="chip small lp-next" aria-label="重なった次の線にする（${o.at + 1}/${o.list.length}）">重なり ${o.at + 1}/${o.list.length} ▸</button>`
      : '';
    // 2 行目は 1 行に収め、入りきらなければ「…」で省く（帯の高さを変えない）。「重なり ▸」は 2 行目の右端
    // （1 行目はレイヤ名を優先する）
    // 「このレイヤだけ」「隠す」（1.6.0、属性の第 1 段階）。長押しの途中は出さない
    const acts = this.holding ? ''
      : '<button type="button" class="chip small lp-act" data-act="only">このレイヤだけ</button>'
        + '<button type="button" class="chip small lp-act" data-act="hide">隠す</button>';
    bar.innerHTML = `<div class="lp-main"><span class="lp-label">選んだ線：</span>${main}</div>`
      + `<div class="lp-sub"><span class="lp-note">${escapeHtml(notes.join('・'))}</span>${next}${acts}</div>`;
    this.updateEntInfo('layer-ent', i);
  }

  /**
   * 選択モードの帯の下に、選んだ線の「図形の情報」を出す（属性と同じ行。describeEntity をそのまま使う、1.6.0）。
   * i が無ければ出さない。たたんでいれば見出しの 1 行だけ
   */
  private updateEntInfo(id: 'layer-ent' | 'color-ent', i: number): void {
    const box = el(id);
    const scene = this.scene;
    const info = this.info;
    if (!scene || !info || i < 0 || i >= scene.entities.count) {
      box.hidden = true;
      box.innerHTML = '';
      return;
    }
    const d = describeEntity(scene, info, i, (c) => this.swatchColor(c));
    const folded = this.entFolded;
    box.hidden = false;
    box.innerHTML = `<div class="ent-head"><span class="ent-title">図形の情報（${escapeHtml(d.kind)}）</span>`
      + `<button type="button" class="chip small ent-toggle" aria-expanded="${!folded}">${folded ? '開く ▼' : 'たたむ ▲'}</button></div>`
      + (folded ? '' : `<div class="inspect-body">${d.rows.map((r) => `<span class="k">${escapeHtml(r.label)}</span><span class="v">${r.html}</span>`).join('')}</div>`);
  }

  entityVisible(i: number): boolean {
    const e = this.scene?.entities;
    if (!e || i < 0 || i >= e.count) return false;
    return this.colorVisible[e.color[i]] === 1 && this.layerMask[e.layer[i]] === 1;
  }

  private select(i: number): void {
    // 別の図形を選んだら、属性パネルは先頭（種類とレイヤ）から見せる
    if (i !== this.selected) el('inspect-panel').scrollTop = 0;
    this.selected = i;
    this.updateInspect();
    // レイヤ選択モード（レイヤ一覧を開いているあいだ）は、図面のタップで属性の選択は変わらない（pickLayerAt）
    if (i >= 0) this.reveal(i);
    this.requestDraw(true);
    if (i >= 0 && navigator.vibrate) navigator.vibrate(4);
  }

  /**
   * 属性パネルが伸びて、選んだ図形がその下に隠れたときは、図面をずらして見えるようにする。
   * 図形が見えている範囲より大きいときは、上端（左端）を合わせる。
   */
  private reveal(i: number): void {
    const shape = this.currentHighlight() ?? (this.scene ? entityShape(this.scene, i) : null);
    if (!shape) return;
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    const add = (arr: ArrayLike<number>): void => {
      for (let k = 0; k + 1 < arr.length; k += 2) {
        const x = arr[k], y = arr[k + 1];
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    };
    add(shape.lines);
    add(shape.tris);
    if (shape.box) add(shape.box);
    if (shape.point) add(shape.point);
    if (!Number.isFinite(minX)) return;

    const k = this.dpr / this.view.zoom; // 1 CSS ピクセルあたりの図面座標
    const left = (minX - this.view.cx) / k + this.cssW / 2;
    const right = (maxX - this.view.cx) / k + this.cssW / 2;
    const top = this.cssH / 2 - (maxY - this.view.cy) / k;
    const bottom = this.cssH / 2 - (minY - this.view.cy) / k;
    const ins = this.measureInsets();
    const pad = 16;

    let dy = 0;
    const limitBottom = this.cssH - ins.bottom - pad;
    if (bottom > limitBottom) dy = Math.min(bottom - limitBottom, top - (ins.top + pad));
    let dx = 0;
    const limitRight = this.cssW - ins.right - pad;
    const limitLeft = ins.left + pad;
    if (ins.right > 0 && right > limitRight) dx = Math.max(0, Math.min(right - limitRight, left - limitLeft));
    // 横向きで左に並べたツールバーに隠れていれば右へ
    else if (ins.left > 0 && left < limitLeft) dx = -Math.max(0, Math.min(limitLeft - left, limitRight - right));
    if (dy <= 0 && dx === 0) return;
    // 図形を上（左右）へ動かす
    this.autoPan(() => {
      if (dy > 0) this.view.cy -= dy * k;
      this.view.cx += dx * k;
    });
  }

  /**
   * 色番号の見本（style 属性の中身）。いまの背景の上で、色分けしたときの線の色。
   * パネルは背景に関係なく暗いので、見本は図面の地色の輪の中に描く。
   */
  private swatchColor(color: number): string {
    const c = this.scene?.colors;
    if (!c) return '';
    const [r, g, b] = displayColor(c[color * 3], c[color * 3 + 1], c[color * 3 + 2],
      this.display);
    const paper = BACKGROUND_RGB[this.display.background];
    return `--ink:rgb(${r},${g},${b});--paper:rgb(${paper.join(',')})`;
  }

  private updateInspect(): void {
    const kind = el('inspect-kind');
    const tag = el('inspect-tag');
    const body = el('inspect-body');
    const scene = this.scene;
    const info = this.info;
    const i = this.selected;
    // 「表示を反転」は図形を選んでいなくても使える。「レイヤだけ表示」「隠す」は選んだ図形のレイヤに対して
    this.updateLayerSteps();

    if (!scene || !info || i < 0) {
      kind.textContent = '属性';
      tag.classList.add('hidden');
      body.innerHTML = '<div class="inspect-empty">図形をタップすると、レイヤ・線色・線種・長さを表示します。長押しすると拡大鏡で選べます</div>';
      el<HTMLButtonElement>('btn-layer-only').disabled = true;
      el<HTMLButtonElement>('btn-layer-hide').disabled = true;
      return;
    }

    const d = describeEntity(scene, info, i, (c) => this.swatchColor(c));
    kind.textContent = d.kind;
    tag.textContent = this.layerLabel(d.layer);
    tag.classList.remove('hidden');
    body.innerHTML = d.rows
      .map((r) => `<span class="k">${escapeHtml(r.label)}</span><span class="v">${r.html}</span>`)
      .join('');
    el<HTMLButtonElement>('btn-layer-only').disabled = false;
    el<HTMLButtonElement>('btn-layer-hide').disabled = false;
  }

  /** 反転したあと、いくつのレイヤが見えるようになったかを知らせる */
  private hintInverted(): void {
    const counts = this.scene?.layerCounts;
    if (!counts) return;
    let used = 0;
    for (let k = 0; k < 256; k++) if (counts[k] > 0) used++;
    const shown = used - this.layers.hiddenCount(counts);
    this.hint(`表示と非表示を入れ替えました（${used} レイヤ中 ${shown} を表示）`);
  }

  private setTool(tool: Tool): void {
    if (this.tool === tool) return;
    this.cancelHold();
    this.toggleColors(false);
    const wasShown = this.ruishinShown();
    this.tool = tool;
    // 「累進表示」の入・切、起点、選んだ列は道具を替えても覚えておく。「計測」と「累進」のあいだは累進寸法を描いたまま、
    // 「属性」のあいだだけ元の寸法に戻して見せる（「計測」か「累進」に戻ると、入っていればまた累進で見せる）
    if (this.ruishinShown() !== wasShown) this.applyRuishinTexts();
    this.updateRuishinMark();
    // 属性に切り替えたときは、属性のパネルを縮めずに出す（縮めたままだと長さや線色の行が見えない）
    if (tool === 'inspect') el('inspect-panel').classList.remove('collapsed');
    this.updatePanels();
    this.requestDraw();
    if (tool === 'ruishin') this.updateRuishinPanel();
    const text = tool === 'inspect' ? (this.ruishinOn ? RUISHIN_INSPECT_HINT : '図形をタップすると属性を表示します')
      : tool === 'ruishin' ? (this.ruishinOn ? (this.anyOperable() ? RUISHIN_PICK_HINT : RUISHIN_ZOOM_HINT) : RUISHIN_OFF_HINT)
      : this.ruishinOn ? RUISHIN_MEASURE_HINT : 'タップで計測点を置きます';
    // 一部未表示の図面で初めて「累進」を開いたときは、寸法が欠けている可能性を添える
    const noted = tool === 'ruishin' ? this.withRuishinNote(text) : text;
    this.hint(noted, noted !== text ? 6000 : undefined);
  }

  /** 下のパネル（計測・属性）とツールボタンの状態を、いまのツールに合わせる */
  private updatePanels(): void {
    const loaded = this.scene !== null;
    el('readout').classList.toggle('hidden', !loaded || this.tool !== 'measure');
    this.fitModeRow();
    el('inspect-panel').classList.toggle('hidden', !loaded || this.tool !== 'inspect');
    el('ruishin-panel').classList.toggle('hidden', !loaded || this.tool !== 'ruishin');
    this.updateViewBar();
    if (this.tool !== 'measure') this.recPanel?.endOffer();
    if (!el('records-panel').classList.contains('hidden')) this.placeRecordsPanel();
    for (const [id, t] of [['btn-tool-ruishin', 'ruishin'], ['btn-tool-measure', 'measure'], ['btn-tool-inspect', 'inspect']] as const) {
      const on = this.tool === t;
      el(id).classList.toggle('on', on);
      el(id).setAttribute('aria-pressed', String(on));
    }
  }

  /**
   * パネルの見出しを下へずらすと、見出しだけに縮める。縮めたものは、見出しを上へずらすか押すと戻る。
   * 見出しの中のボタン（戻る・進む・閉じる）は、そのボタンとして押せる
   */
  private makeCollapsible(panel: HTMLElement, head: HTMLElement): void {
    let drag: { id: number; x: number; y: number; moved: boolean } | null = null;
    const release = (): void => {
      panel.style.transform = '';
      panel.style.transition = '';
    };
    head.addEventListener('pointerdown', (e) => {
      if ((e.target as HTMLElement).closest('button')) return;
      drag = { id: e.pointerId, x: e.clientX, y: e.clientY, moved: false };
      try {
        head.setPointerCapture(e.pointerId);
      } catch {
        // 指を取り込めなくても、見出しの上で動かしているあいだは同じように働く
      }
      // 指について動かすあいだは、遅れずに付いてくるように
      panel.style.transition = 'none';
    });
    head.addEventListener('pointermove', (e) => {
      if (!drag || e.pointerId !== drag.id) return;
      const dy = e.clientY - drag.y;
      // 横にずらしただけでも、押したことにはしない（押したときだけ縮める・戻す）
      if (Math.hypot(e.clientX - drag.x, dy) > 6) drag.moved = true;
      // 開いているときは、下へずらす指についてパネルを下げる（縮める手応え）
      if (!panel.classList.contains('collapsed')) panel.style.transform = `translateY(${Math.max(0, dy)}px)`;
    });
    head.addEventListener('pointerup', (e) => {
      if (!drag || e.pointerId !== drag.id) return;
      const dy = e.clientY - drag.y;
      const moved = drag.moved;
      drag = null;
      release();
      const collapsed = panel.classList.contains('collapsed');
      if (!moved) this.setCollapsed(panel, !collapsed);
      else if (!collapsed && dy > 40) this.setCollapsed(panel, true);
      else if (collapsed && dy < -24) this.setCollapsed(panel, false);
    });
    head.addEventListener('pointercancel', (e) => {
      if (!drag || e.pointerId !== drag.id) return;
      drag = null;
      release();
    });
    // アプリを離れて指の終わりが届かなかったときも、ずらしかけたパネルを元の位置へ戻す
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState !== 'hidden' || !drag) return;
      drag = null;
      release();
    });
  }

  /** パネルを縮める（見出しだけにする）か、元に戻す */
  private setCollapsed(panel: HTMLElement, collapsed: boolean): void {
    if (panel.classList.contains('collapsed') === collapsed) return;
    panel.classList.toggle('collapsed', collapsed);
    // 属性のパネルを戻して伸びたら、選んでいる図形がその下に隠れないよう図面をずらす
    if (!collapsed && panel.id === 'inspect-panel' && this.selected >= 0) this.reveal(this.selected);
    // 見えている所が変わるので描き直す（前の範囲の囲いや、拡大鏡の置き場所にも効く）
    this.requestDraw(true);
  }

  /**
   * 下から出る一覧（記録・ファイル・図面情報）を、見出しを下へずらして閉じる。
   * 指を受けるのは見出しだけで、中身をずらしたときは中身を送るだけ（送りとぶつからない）。
   * 少しだけずらして離したとき、途中で指を取られたときは元の位置へ戻す。見出しの中のボタンはボタンとして押せ、ボタンの上から下へずらしても閉じられる
   */
  private makeDismissible(id: 'records-panel' | 'files-panel' | 'info-panel' | 'share-panel'): void {
    const panel = el(id);
    const head = panel.querySelector<HTMLElement>('.sheet-head');
    if (!head) return;
    const docked = (): boolean => panel.classList.contains('rec-plus')
      && window.matchMedia('(orientation: landscape) and (min-width: 900px) and (min-height: 600px)').matches;
    let drag: { id: number; x: number; y: number; axis: 'none' | 'down' | 'other'; held: boolean } | null = null;
    /** 下へずらした指を離したときの、ボタンの「押した」を 1 回だけ無しにする */
    let hush = false;
    const release = (): void => {
      drag = null;
      panel.style.transform = '';
      panel.style.transition = '';
    };
    const hold = (id: number): void => {
      try {
        head.setPointerCapture(id);
      } catch {
        // 指を取り込めなくても、見出しの上で動かしているあいだは同じように働く
      }
    };
    head.addEventListener('pointerdown', (e) => {
      // iPad の横で右に開いたままにする一覧は、下から出ていないので動かさない
      if (drag?.held || docked()) return;
      hush = false;
      // ボタンの上から始めた指は、下へずらすと分かるまでボタンに任せる（ボタンが増えて、見出しの空いた所がせまいため）
      const held = !(e.target as HTMLElement).closest('button');
      drag = { id: e.pointerId, x: e.clientX, y: e.clientY, axis: 'none', held };
      if (held) hold(e.pointerId);
      panel.style.transition = 'none';
    });
    head.addEventListener('pointermove', (e) => {
      if (!drag || e.pointerId !== drag.id) return;
      const dx = e.clientX - drag.x;
      const dy = e.clientY - drag.y;
      // 動き始めの向きで決める。横や上へ動かし始めた指では閉じない
      if (drag.axis === 'none' && Math.hypot(dx, dy) > 6) {
        drag.axis = dy > Math.abs(dx) ? 'down' : 'other';
        if (drag.axis === 'down' && !drag.held) {
          drag.held = true;
          hold(e.pointerId);
        }
      }
      if (drag.axis === 'down') panel.style.transform = `translateY(${Math.max(0, dy)}px)`;
    });
    head.addEventListener('pointerup', (e) => {
      if (!drag || e.pointerId !== drag.id) return;
      const close = drag.axis === 'down' && e.clientY - drag.y > SHEET_CLOSE_DRAG;
      hush = drag.axis === 'down';
      release();
      if (!close) return;
      if (id === 'files-panel') this.closeFiles();
      else this.openSheet(null);
      if (id === 'share-panel' && !this.scene && !this.active) el('welcome').classList.remove('hidden');
    });
    head.addEventListener('click', (e) => {
      if (!hush || e.detail === 0) return;
      hush = false;
      e.preventDefault();
      e.stopPropagation();
    }, true);
    head.addEventListener('pointercancel', (e) => {
      if (drag && e.pointerId === drag.id) release();
    });
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden' && drag) release();
    });
  }

  /** 覚えておく大きさの、パネルの呼び名 */
  private sizedKey(id: SizedSheet): SizedPanel {
    return id === 'layer-panel' ? 'layer' : 'display';
  }

  /** 横の iPhone で、レイヤ・表示のパネルを右に縦長に出すか（縦の iPhone と iPad は下のツールバーの上に出す）。高さを変える操作はどちらも同じ */
  private sideSheets(): boolean {
    return window.matchMedia('(orientation: landscape) and (max-height: 500px)').matches;
  }

  /**
   * レイヤ・表示のパネルの、いちばん低い高さ・いちばん高い高さ・初めの高さ（CSS ピクセル）。
   * どの画面でも、パネルの下の縁はそのままで、上の縁を上下に動かして高さを変える
   * （縦の iPhone・iPad は下のツールバーの上、横の iPhone は右側で、下の縁は画面の下の近く）。
   * パネルの style の高さを外して（中身の高さで）置いた状態で測る
   */
  private panelLimits(panel: HTMLElement, side: boolean): { min: number; max: number; base: number } {
    const r = panel.getBoundingClientRect();
    const bar = document.getElementById('topbar')?.getBoundingClientRect();
    const topLimit = bar && bar.height > 0 ? bar.bottom + 8 : this.safeTop + 8;
    const room = r.bottom - topLimit;
    const natural = panel.offsetHeight;
    // いちばん低くても、見出しと帯（レイヤは選んだレイヤ名、色・背景は選んだ線の色）を出す
    const pick = panel.querySelector<HTMLElement>('.layer-pick');
    const head = panel.querySelector<HTMLElement>('.sheet-head');
    const min = pick && !pick.hidden ? pick.offsetTop + pick.offsetHeight + 8 : (head ? head.offsetTop + head.offsetHeight : 48);
    if (side) {
      // 横の iPhone：図面は左に見えているので、上のバーの下まで伸ばせる（今までの高さ）。初めもその高さ。中身より高くはしない
      const max = Math.max(min, Math.min(Math.round(room), natural));
      return { min, max, base: max };
    }
    // 縦の画面：上に図面が少なくとも 100〜140px 見えるまで伸ばせる。中身より高くはしない（下に空きができないように）
    const keep = Math.max(96, Math.min(140, room * 0.25));
    const max = Math.max(min, Math.min(Math.round(room - keep), natural));
    // 初めは今までとほぼ同じ所まで（レイヤは画面の半分、表示はそれより少し上）。
    // 背の低い画面（iPhone SE）でも、一覧（中身）が少なくとも 140px 見える高さにする
    const base = Math.max(r.bottom - this.cssH * (panel.id === 'layer-panel' ? 0.5 : 0.38), min + 140);
    return { min, max, base };
  }

  /**
   * 開いたレイヤ・表示のパネルを、前に指で変えた高さ（なければ初めの高さ）にして、画面に収める。
   * 端末を回したときも呼ぶ。収めるために縮めても、覚えた高さは変えない（元の向きに戻すと元の高さ）
   */
  private fitSizedPanel(id: SizedSheet): void {
    const panel = el(id);
    if (panel.classList.contains('hidden')) return;
    const side = this.sideSheets();
    panel.style.height = '';
    const lim = this.panelLimits(panel, side);
    const saved = this.panelSizes[this.sizedKey(id)][side ? 'sh' : 'h'];
    const size = Math.round(Math.max(lim.min, Math.min(lim.max, saved ?? lim.base)));
    panel.style.height = `${size}px`;
  }

  /**
   * レイヤ・表示のパネルの高さを、つまみと見出しを指で上下にずらして変える（縦の iPhone・横の iPhone・iPad で同じ操作）。
   * 指を離した所で止める（吸い付けない）。左右にずらしても大きさは変わらない。
   * 一覧の中をずらしたときは一覧を送るだけ（大きさは変えない）。見出しを押しただけでは何もしない。
   * 見出しの中のボタン（戻る・進む・閉じる）は、そのボタンとして押せる
   */
  private makeResizable(id: SizedSheet): void {
    const panel = el(id);
    const grip = panel.querySelector<HTMLElement>('.sheet-head');
    if (!grip) return;
    let drag: { id: number; y: number; side: boolean; start: number; min: number; max: number; size: number } | null = null;
    const finish = (): void => {
      if (!drag) return;
      const d = drag;
      drag = null;
      panel.classList.remove('resizing');
      if (Math.abs(d.size - d.start) >= 1) {
        // 指を離した高さを覚える（パネルごと、縦の画面と横の iPhone で別々に）
        this.panelSizes[this.sizedKey(id)][d.side ? 'sh' : 'h'] = d.size;
        savePanelSizes(this.panelSizes);
        // 小さくしていた一覧を広げたら、選んでいるレイヤの行が見えていなければ見える所へ送る
        if (id === 'layer-panel' && d.size > d.start) this.revealLayerRow(false);
      }
      this.requestDraw(true);
    };
    grip.addEventListener('pointerdown', (e) => {
      if (drag || (e.target as HTMLElement).closest('button')) return;
      const side = this.sideSheets();
      const start = Math.round(panel.getBoundingClientRect().height);
      // 中身の高さを測るため、いったん高さを外して測り、すぐ戻す（画面には出ない）
      const keep = panel.style.height;
      panel.style.height = '';
      const lim = this.panelLimits(panel, side);
      panel.style.height = keep;
      // 今の高さが決まりの外（開いたあとに中身が減ったときなど）でも、触れただけで高さが飛ばないようにする
      drag = { id: e.pointerId, y: e.clientY, side, start, min: Math.min(lim.min, start), max: Math.max(lim.max, start), size: start };
      try {
        grip.setPointerCapture(e.pointerId);
      } catch {
        // 指を取り込めなくても、見出しの上で動かしているあいだは同じように働く
      }
      panel.classList.add('resizing');
    });
    grip.addEventListener('pointermove', (e) => {
      if (!drag || e.pointerId !== drag.id) return;
      // 上へずらすほど高くする（左右の動きは使わない）
      const size = Math.round(Math.max(drag.min, Math.min(drag.max, drag.start + drag.y - e.clientY)));
      if (size === drag.size) return;
      drag.size = size;
      panel.style.height = `${size}px`;
      this.requestDraw();
    });
    grip.addEventListener('pointerup', (e) => {
      if (drag && e.pointerId === drag.id) finish();
    });
    // システムに指を取られたときも、その時の高さで止める
    grip.addEventListener('pointercancel', (e) => {
      if (drag && e.pointerId === drag.id) finish();
    });
    // アプリを離れて指の終わりが届かなかったときも、その時の高さで止める
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') finish();
    });
  }

  /**
   * ボタンやパネルを隠して、図面を画面いっぱいに見る（hidden）／元に戻す。
   * 全体を見ていたときは、広さが変わった画面に合わせ直す（「前の範囲」にはそのまま戻れる）
   */
  private setUiHidden(hidden: boolean): void {
    if (document.body.classList.contains('ui-hidden') === hidden) return;
    const recorded = this.stillFitted();
    const fitted = this.scene !== null && (recorded || this.nearView(this.view, this.fitView()));
    if (hidden) {
      this.openSheet(null);
      this.toggleColors(false);
    }
    document.body.classList.toggle('ui-hidden', hidden);
    if (fitted) {
      this.view = this.fitView();
      if (recorded) {
        this.recordFit();
        // 隠しているあいだに画面を回していると、「前の範囲」で戻ったときに映る所の形が変わるので、囲いも合わせ直す
        // （回していなければ、元に戻したときの囲いは前と同じ）
        if (this.viewBeforeFit) this.backRect = this.visibleRect(this.viewBeforeFit);
      }
      this.textLayer.render(this.view);
    }
    this.requestDraw(true);
    this.updateFitButton();
  }

  /** 下から出るシートは同時に一つだけ。null ならすべて閉じる */
  private openSheet(id: Sheet | null): void {
    const layerWasOpen = !el('layer-panel').classList.contains('hidden');
    const colorWasOpen = !el('display-panel').classList.contains('hidden');
    const recordsWereOpen = !el('records-panel').classList.contains('hidden');
    const shareWasOpen = !el('share-panel').classList.contains('hidden');
    for (const s of SHEETS) el(s).classList.toggle('hidden', s !== id);
    if (recordsWereOpen && id !== 'records-panel') this.recPanel?.closed();
    if (shareWasOpen && id !== 'share-panel') this.shareUi?.closed();
    if (id === 'records-panel') this.placeRecordsPanel();
    if (id === 'files-panel') void this.recPanel?.renderEntry();
    if (id === 'files-panel' || id === 'records-panel') void this.shareUi?.refresh();
    const layerOpen = id === 'layer-panel';
    const colorOpen = id === 'display-panel';
    if (colorOpen !== colorWasOpen) {
      // 「色・背景」を開くと色選択モードに入る（選ぶ前は何も強調しない）。閉じると強調を消して直前の操作に戻る
      this.cancelHold();
      this.setColorPick(-1);
    }
    if (layerOpen !== layerWasOpen) {
      // レイヤ一覧を開くとレイヤ選択モードに入る。途中の長押しは捨て、属性で選んでいた図形があれば最初からそれを選んでおく
      // （属性の選択はそのまま）。閉じると選んだ線の強調を消して、直前の操作（計測・累進・属性）に戻る
      this.cancelHold();
      this.setLayerPick(layerOpen ? this.selected : -1);
    }
    for (const [btn, sheet] of [['btn-layers', 'layer-panel'], ['btn-display', 'display-panel']] as const) {
      el(btn).setAttribute('aria-expanded', String(id === sheet));
      // 横向きではシートを開いてもボタンが見えているので、開いているシートのボタンを緑の枠にする（操作モードの緑とは分ける）
      el(btn).classList.toggle('open', id === sheet);
    }
    el('btn-open').setAttribute('aria-expanded', String(id === 'files-panel'));
    el('btn-records').setAttribute('aria-expanded', String(id === 'records-panel'));
    el('btn-missing').setAttribute('aria-expanded', String(id === 'missing-panel'));
    // レイヤ・表示のパネルは、前に指で変えた大きさ（なければ既定の大きさ）で出す
    if (id === 'layer-panel' || id === 'display-panel') this.fitSizedPanel(id);
    // 見えている所が変わるので描き直す（拡大鏡の置き場所にも効く）
    this.requestDraw(true);
  }

  private toggleSheet(id: Sheet): boolean {
    const open = el(id).classList.contains('hidden');
    this.openSheet(open ? id : null);
    return open;
  }

  /**
   * 「ファイル」：最近開いた図面があれば一覧を出し、なければそのままファイルを選ぶ。
   * ファイルの選択は押したその場で出す（iOS は待ったあとでは出せない）ので、一覧は先に読んでおいたものを使う
   */
  private openFiles(): void {
    // 前に外した図面の「元に戻す」と、前に開いた ZIP の中の図面は、一覧を出し直したら出さない
    this.undoRemove = null;
    this.clearZipChoices();
    if (this.recent.length === 0 && !this.recPanel?.hasSaved() && !this.shareUi?.hasBox() && !this.shareUi?.canReceiveNear()) {
      // 記録が消えることは、選択を出す前に聞く。iOS は押したその場でないと選択を出せないので、
      // 記録がなければこのタップで、あれば窓の「消して開く」を押したそのタップで選択を出す
      this.whenDiscardOk(() => this.pickFile());
      return;
    }
    this.renderRecent();
    // 最初の画面（読み込めなかったときの知らせも）は、一覧を出しているあいだしまう（一覧が下に隠れないように）
    el('welcome').classList.add('hidden');
    this.openSheet('files-panel');
  }

  /** ファイルの選択を出す（押したその場で呼ぶこと。記録が消えることは確かめてある） */
  private pickFile(): void {
    // 選ばずにやめたときに、図面がなければ最初の画面が見えているように
    this.closeFiles();
    this.pickAgreed = true;
    el<HTMLInputElement>('file').click();
  }

  /** 図面を開くシートを閉じる。図面をまだ開いていなければ、最初の画面に戻す */
  private closeFiles(): void {
    this.undoRemove = null;
    this.clearZipChoices();
    this.openSheet(null);
    if (!this.scene) el('welcome').classList.remove('hidden');
  }

  private renderRecent(): void {
    const list = el('recent-list');
    const current = this.info?.name ?? null;
    const pad = (n: number): string => String(n).padStart(2, '0');
    const when = (t: number): string => {
      const d = new Date(t);
      return `${d.getMonth() + 1}/${d.getDate()} ${d.getHours()}:${pad(d.getMinutes())}`;
    };
    const size = (b: number): string => (b >= 1024 * 1024 ? `${(b / 1024 / 1024).toFixed(1)}MB` : `${Math.max(1, Math.round(b / 1024))}KB`);
    // 残した計測の記録の数。どの図面を測ったかが、開かなくても分かるように
    const records = (key: string): string => {
      const n = this.shareUi?.countOf(key) ?? 0;
      return n > 0 ? `・<span class="recent-records">記録 ${n}</span>` : '';
    };
    const rows = this.recent.map((r) => {
      const name = escapeHtml(r.name);
      const key = escapeHtml(r.key);
      // 名前だけを鍵にしていたころのものは、名前で比べる
      const now = r.key === this.shownKey || (r.key === r.name && r.name === current);
      return `<div class="recent-row${now ? ' current' : ''}">`
        + `<button class="recent-open" data-open="${key}">`
        + `<span class="recent-name">${name}</span>`
        + `<span class="recent-meta">${when(r.openedAt)}・${size(r.size)}${now ? '・表示中' : ''}${records(r.key)}</span>`
        + '</button>'
        + (this.shareUi ? `<button class="chip small recent-share" data-share="${key}" aria-label="${name} を共有">共有</button>` : '')
        + `<button class="icon-btn recent-remove" data-remove="${key}" aria-label="${name} を一覧から外す">×</button>`
        + '</div>';
    });
    // 外した直後は、その行の場所に「元に戻す」を出す
    const undo = this.undoRemove;
    if (undo) {
      const name = escapeHtml(undo.removed.meta.name);
      rows.splice(Math.min(undo.index, rows.length), 0, '<div class="recent-row recent-undo">'
        + `<div class="recent-open"><span class="recent-name">${name}</span>`
        + '<span class="recent-meta">一覧から外し、端末からも消しました</span></div>'
        + `<button class="chip small" data-undo aria-label="${name} を一覧に戻す">元に戻す</button>`
        + '</div>');
    }
    list.innerHTML = rows.join('') + (this.recent.length === 0 ? '<p class="sub">最近開いた図面はありません</p>' : '');
  }

  /** 最近開いた図面を開き直す */
  private openRecent(key: string): void {
    if (!this.recent.some((r) => r.key === key)) return;
    this.whenDiscardOk(() => void this.loadRecentNow(key));
  }

  /** 最近開いた図面を読み出して開く（記録が消えることは確かめてある） */
  private async loadRecentNow(key: string): Promise<void> {
    const entry = this.recent.find((r) => r.key === key);
    if (!entry) return;
    // 別の図面を読み出している途中なら、読み出しが終わってから開く（二重に読み出さない。最後の選択を優先、I-105）
    if (this.earlyReading) {
      this.queueOpen(() => void this.loadRecentNow(key), `recent:${key}`);
      return;
    }
    // 押したらすぐ読み込み中を出す（D-151）。一覧はここで閉じる
    const seq = await this.beginEarlyLoading(entry.name, true, `recent:${key}`);
    let buffer: ArrayBuffer | null;
    try {
      buffer = await loadRecent(key);
    } catch {
      if (this.endEarlyReading(seq)) return;
      // 読み出しが一時的に失敗しただけかもしれないので、一覧からは外さない
      if (this.cancelEarlyLoading(seq, true)) this.hint('図面を読み出せませんでした。もう一度お試しください');
      return;
    }
    const superseded = this.endEarlyReading(seq);
    if (!buffer) {
      if (!superseded && this.cancelEarlyLoading(seq, true)) this.hint('図面が見つからなかったので、一覧から外しました');
      await this.forgetRecent(key);
      return;
    }
    // 読み出しているあいだに別の図面が選ばれた・別の読み込みが始まっていたら、こちらは開かない
    if (superseded || this.loadSeq !== seq) return;
    void this.load(buffer, entry.name);
  }

  /** 最近開いた図面の一覧から外し、端末に取っておいた中身も消す。一覧を閉じるまでは元に戻せる */
  private async forgetRecent(key: string): Promise<void> {
    const index = this.recent.findIndex((r) => r.key === key);
    try {
      const removed = await removeRecent(key);
      this.undoRemove = removed ? { removed, index } : null;
    } catch {
      this.hint('一覧から外せませんでした。もう一度お試しください');
    }
    await this.refreshRecent();
    this.renderRecent();
  }

  /** 外した図面を一覧に戻す */
  private async undoForget(): Promise<void> {
    const undo = this.undoRemove;
    if (!undo) return;
    this.undoRemove = null;
    try {
      await restoreRecent(undo.removed);
    } catch {
      this.hint('元に戻せませんでした');
    }
    await this.refreshRecent();
    this.renderRecent();
  }

  /** 図面を開いたときの大事な知らせ。出ているあいだに記録を戻しても、消えずに残す */
  private openHint(text: string, ms: number): void {
    this.hint(text, ms);
    this.openNote = { text, until: performance.now() + ms };
  }

  /** 図面を開いたときの大事な知らせ（一部だけの表示・隠れているレイヤなど）が出ているあいだは、それを消さずに下に足す */
  private moreHint(text: string, ms = 2600): void {
    if (performance.now() < this.openNote.until) this.openHint(`${this.openNote.text}\n${text}`, 8000);
    else this.hint(text, ms);
  }

  /** 知らせを出す。長い知らせ（読み込めなかった理由など）は ms を長めにする */
  private hint(text: string, ms = 2600): void {
    const node = el('hint');
    node.textContent = text;
    node.classList.remove('hidden');
    node.style.opacity = '1';
    // 前のヒントが消えかけている途中でも、新しいヒントを巻き込んで消さないように両方止める
    clearTimeout(this.hintTimer);
    clearTimeout(this.hintHideTimer);
    this.hintTimer = window.setTimeout(() => {
      node.style.opacity = '0';
      this.hintHideTimer = window.setTimeout(() => node.classList.add('hidden'), 260);
    }, ms);
  }

  /** 出ている知らせを消す（前の図面の知らせを、新しい図面の上に残さない） */
  private clearHint(): void {
    clearTimeout(this.hintTimer);
    clearTimeout(this.hintHideTimer);
    el('hint').classList.add('hidden');
  }

  // ---------- UI ----------

  private bindUI(): void {
    const file = el<HTMLInputElement>('file');
    // iOS アプリでは、写真の選び方を挟まずに「ファイル」の選択を出す（図面と ZIP と、念のためどのファイルも選べるように）
    if (isNative) file.accept = [...OPEN_EXTS, '.zip', 'application/octet-stream'].join(',');
    el('btn-open').addEventListener('click', () => this.openFiles());
    el('btn-open-2').addEventListener('click', () => this.openFiles());
    el('btn-sample').addEventListener('click', () => this.openSample());
    el('btn-retry-open').addEventListener('click', () => this.retryHeld());
    // 最初の画面の「使い方を見る」の中身（図面情報の「使い方を見る」と同じ）
    el('welcome-howto').querySelector('.tips')!.innerHTML = HOWTO_ITEMS;
    el('btn-files-close').addEventListener('click', () => this.closeFiles());
    el('btn-pick-file').addEventListener('click', () => this.whenDiscardOk(() => this.pickFile()));

    // ---- 確かめる窓 ----
    el('btn-confirm-ok').addEventListener('click', () => {
      // 窓が出た直後に続けて押したタップでは、危険なボタンを押さない
      if (performance.now() - this.confirmShownAt < 350) return;
      this.closeConfirm(true);
    });
    el('btn-confirm-cancel').addEventListener('click', () => this.closeConfirm(false));
    el('confirm-dialog').addEventListener('click', (e) => {
      // 窓の外（暗くした所）に触れたらやめる
      if (e.target === e.currentTarget) this.closeConfirm(false);
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && this.confirmAction) this.closeConfirm(false);
    });
    el('zip-list').addEventListener('click', (e) => {
      const open = (e.target as HTMLElement).closest<HTMLElement>('[data-zip]');
      if (open) this.openZipChoice(Number(open.dataset.zip));
    });
    el('recent-list').addEventListener('click', (e) => {
      const target = e.target as HTMLElement;
      const remove = target.closest<HTMLElement>('[data-remove]');
      const open = target.closest<HTMLElement>('[data-open]');
      const share = target.closest<HTMLElement>('[data-share]');
      if (remove?.dataset.remove !== undefined) void this.forgetRecent(remove.dataset.remove);
      else if (share?.dataset.share !== undefined) this.shareUi?.sendRecent(share.dataset.share);
      else if (open?.dataset.open !== undefined) this.openRecent(open.dataset.open);
      else if (target.closest('[data-undo]')) void this.undoForget();
    });

    file.addEventListener('change', () => {
      const f = file.files?.[0];
      const agreed = this.pickAgreed;
      this.pickAgreed = false;
      if (!f) return;
      void this.openPicked(f, agreed);
      file.value = '';
    });

    // レイヤ・表示のパネルを開いたまま（ツールバーはパネルの下・横に見えている）道具を押したら、パネルを閉じてその道具にする
    // （レイヤ一覧ならレイヤ選択モードを終える）
    const toolButton = (tool: Tool): void => {
      if (!el('layer-panel').classList.contains('hidden') || !el('display-panel').classList.contains('hidden')) this.openSheet(null);
      this.setTool(tool);
    };
    el('btn-tool-ruishin').addEventListener('click', () => toolButton('ruishin'));
    el('btn-tool-measure').addEventListener('click', () => toolButton('measure'));
    this.bindRuishinUI();
    el('btn-tool-inspect').addEventListener('click', () => toolButton('inspect'));

    el('btn-ortho').addEventListener('click', () => {
      // 入・切を切り替えたことは、スイッチの絵とボタンの色で分かる
      this.ortho = !this.ortho;
      el('btn-ortho').classList.toggle('on', this.ortho);
      el('btn-ortho').setAttribute('aria-pressed', String(this.ortho));
      this.updateMeasureMark();
      this.hint(this.ortho ? '水平・垂直に測ります' : '自由な向きで測ります');
      this.requestDraw();
    });

    el('btn-undo').addEventListener('click', () => {
      if (this.topJustShown()) return;
      this.points.pop();
      this.syncAutoScale();
      this.updateReadout(true);
      this.requestDraw();
    });

    el('btn-clear').addEventListener('click', () => {
      if (this.topJustShown()) return;
      this.clearPoints();
    });
    el('btn-restore').addEventListener('click', () => {
      // 消去を続けて 2 回押したときの 2 回目で、すぐに戻さない
      if (this.topJustShown()) return;
      this.restoreCleared();
    });

    // ---- 計測の記録 ----
    el('btn-record').addEventListener('click', () => {
      if (this.topJustShown()) return;
      this.recordMeasure();
    });
    el('btn-records').addEventListener('click', () => {
      if (this.toggleSheet('records-panel')) this.renderRecords();
    });
    // 記録を端末に残すときは、一覧の操作は records/panel.ts が受け持つ
    if (!this.recPanel) {
      el('btn-records-close').addEventListener('click', () => this.openSheet(null));
      el('btn-records-copy').addEventListener('click', () => this.copyRecords());
      el('btn-records-badges').addEventListener('click', () => this.toggleBadges());
      el('btn-records-clear').addEventListener('click', () => this.clearRecords());
      el('records-list').addEventListener('click', (e) => {
        const target = e.target as HTMLElement;
        const remove = target.closest<HTMLElement>('[data-delete]');
        const focus = target.closest<HTMLElement>('[data-focus]');
        if (remove) this.deleteRecord(Number(remove.dataset.delete));
        else if (focus) this.focusRecord(Number(focus.dataset.focus), true);
      });
    }

    // ---- 計測の色・種類 ----
    el('color-pop').innerHTML = MEASURE_COLORS.map((c) =>
      `<button data-color="${c.id}"${c.hex ? ` style="--c:${c.hex}"` : ' class="mono"'} aria-label="${c.name}" aria-pressed="false"></button>`,
    ).join('');
    el('btn-color').addEventListener('click', () => this.toggleColors());
    el('color-pop').addEventListener('click', (e) => {
      const b = (e.target as HTMLElement).closest<HTMLButtonElement>('button');
      if (!b?.dataset.color) return;
      this.setMeasurePrefs({ ...this.measurePrefs, color: b.dataset.color });
      this.toggleColors(false);
    });
    // 色の一覧は、ほかの所に触れたら閉じる。図面に触れたときは、そのタップで点を置かない
    document.addEventListener('pointerdown', (e) => {
      if (el('color-pop').classList.contains('hidden')) return;
      const target = e.target as HTMLElement;
      if (target.closest('#color-pop, #btn-color')) return;
      this.toggleColors(false);
      if (target.closest('#stage')) this.swallowTap = true;
    }, true);
    el('seg-mode').addEventListener('click', (e) => {
      const b = (e.target as HTMLElement).closest<HTMLButtonElement>('button');
      const mode = b?.dataset.mode as MeasureMode | undefined;
      if (mode && MEASURE_MODES.includes(mode)) this.setMode(mode);
    });

    // ---- 体積の高さ ----
    el('btn-height-ok').addEventListener('click', () => this.closeHeightDialog(true));
    el('btn-height-cancel').addEventListener('click', () => this.closeHeightDialog(false));
    el('height-dialog').addEventListener('click', (e) => {
      // 窓の外（暗くした所）に触れたらやめる
      if (e.target === e.currentTarget) this.closeHeightDialog(false);
    });
    el('height-input').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        this.closeHeightDialog(true);
      } else if (e.key === 'Escape') {
        this.closeHeightDialog(false);
      }
    });

    el('btn-fit').addEventListener('click', () => this.fitOrBack());

    el('btn-scale').addEventListener('click', () => {
      this.openSheet('info-panel');
      this.buildInfoPanel();
      // いつも縮尺が見える所（いちばん上）から
      el('info-body').scrollTop = 0;
    });

    // ボタンやパネルを隠して図面を画面いっぱいに見る／戻す
    el('btn-ui-hide').addEventListener('click', () => this.setUiHidden(true));
    el('btn-ui-show').addEventListener('click', () => this.setUiHidden(false));
    // 属性・累進のパネルは、見出しを下へずらすと見出しだけに縮める
    this.makeCollapsible(el('inspect-panel'), el('inspect-panel').querySelector<HTMLElement>('.panel-top')!);
    this.makeCollapsible(el('ruishin-panel'), el('ruishin-panel').querySelector<HTMLElement>('.panel-top')!);
    // レイヤ・表示のパネルは、つまみと見出しを指で上下にずらして、好きな高さにする（縦・横・iPad で同じ）
    this.makeResizable('layer-panel');
    this.makeResizable('display-panel');
    // 記録・ファイル・図面情報は、見出しを下へずらすと閉じる（「閉じる」を押したときと同じ扱い）
    for (const id of ['records-panel', 'files-panel', 'info-panel', 'share-panel'] as const) this.makeDismissible(id);
    // 帯の「重なり ▸」で、重なった次の線にする（帯は選ぶたびに作り直すので、帯で受ける）
    el('layer-pick').addEventListener('click', (e) => {
      if ((e.target as HTMLElement).closest('.lp-next')) this.cycleOverlap();
      const act = (e.target as HTMLElement).closest<HTMLButtonElement>('.lp-act')?.dataset.act;
      const scene = this.scene;
      const i = this.layerPick;
      if (!act || !scene || i < 0) return;
      // レイヤ一覧からの操作と同じ扱い（そのときの表示がそのまま図面ごとの記録になる。戻る・進むはレイヤの履歴）
      const k = scene.entities.layer[i];
      if (act === 'only') {
        if (!this.changeLayers(false, () => this.layers.only(k))) this.hint(`レイヤ ${this.layerLabel(k)} だけが表示されています`);
        else this.hint(`レイヤ ${this.layerLabel(k)} だけを表示しています`);
      } else if (act === 'hide') {
        this.changeLayers(false, () => {
          this.layers.forget(k >> 4);
          this.layers.layer[k] = false;
        });
        this.hint(`レイヤ ${this.layerLabel(k)} を隠しました`);
      }
    });

    el('btn-info').addEventListener('click', () => {
      if (!this.toggleSheet('info-panel')) return;
      this.buildInfoPanel();
      el('info-body').scrollTop = 0;
    });
    el('btn-info-close').addEventListener('click', () => this.openSheet(null));
    // 一部未表示：上のバーの印と、ボタンを隠しているあいだの丸から内訳を出す（もう一度押すと閉じる）
    el('btn-missing').addEventListener('click', () => {
      if (el('missing-panel').classList.contains('hidden')) this.showMissing();
      else this.openSheet(null);
    });
    el('btn-missing-full').addEventListener('click', () => this.showMissing());
    el('readout-missing').addEventListener('click', () => this.showMissing());
    el('btn-missing-close').addEventListener('click', () => this.openSheet(null));

    // ---- 属性 ----
    el('btn-layer-only').addEventListener('click', () => {
      if (!this.scene || this.selected < 0) return;
      const k = this.scene.entities.layer[this.selected];
      // もうそのレイヤだけの状態なら何も変わらないので、戻るの履歴に積まない
      if (!this.changeLayers(true, () => this.layers.only(k))) {
        this.hint(`レイヤ ${this.layerLabel(k)} だけが表示されています`);
        return;
      }
      this.hint(`レイヤ ${this.layerLabel(k)} だけを表示しています`);
    });
    el('btn-layer-hide').addEventListener('click', () => {
      if (!this.scene || this.selected < 0) return;
      const k = this.scene.entities.layer[this.selected];
      this.changeLayers(true, () => {
        this.layers.forget(k >> 4);
        this.layers.layer[k] = false;
      });
      this.hint(`レイヤ ${this.layerLabel(k)} を隠しました`);
    });
    el('btn-layer-invert').addEventListener('click', () => this.invertLayers(true));
    // 戻る・進むは属性の見出しとレイヤ一覧の見出しの両方にあり、同じ履歴を行き来する
    for (const id of ['btn-layer-undo', 'btn-layer-list-undo']) el(id).addEventListener('click', () => this.stepLayers(true));
    for (const id of ['btn-layer-redo', 'btn-layer-list-redo']) el(id).addEventListener('click', () => this.stepLayers(false));

    // ---- レイヤ ----
    el('btn-layers').addEventListener('click', () => {
      // 開くと、属性で見ていた図形のレイヤのグループを開いて一覧を作り（openSheet）、その行を真ん中に出す
      if (!this.toggleSheet('layer-panel')) return;
      this.revealLayerRow(true);
    });
    // 平らな一覧の絞り込みで、選んだ行が隠れたかどうかを帯に出し直す
    el('layer-list').addEventListener('input', () => this.updateLayerPickBar());
    el('btn-layer-close').addEventListener('click', () => this.openSheet(null));
    el('btn-layer-jw').addEventListener('click', () => {
      const info = this.info;
      if (!info) return;
      this.changeLayers(false, () => this.layers.resetToJw(info.groups, info.writeGroup));
      this.hint(info.format === 'jww' ? 'Jw_cad で保存したときの表示に戻しました' : '元の図面の表示に戻しました');
    });
    el('btn-layer-all').addEventListener('click', () => {
      this.changeLayers(false, () => this.layers.showAll());
    });
    el('btn-layer-invert-all').addEventListener('click', () => this.invertLayers(false));
    el('layer-list').addEventListener('click', (e) => {
      const target = e.target as HTMLElement;
      const sw = target.closest<HTMLElement>('.sw');
      const head = target.closest<HTMLElement>('.lg-head');
      const row = target.closest<HTMLElement>('.l-row');
      if (sw?.dataset.group !== undefined) {
        const g = Number(sw.dataset.group);
        this.changeLayers(false, () => {
          this.layers.forget(g);
          this.layers.group[g] = !this.layers.group[g];
        });
      } else if (head) {
        const g = Number(head.dataset.toggle);
        if (this.expandedGroups.has(g)) this.expandedGroups.delete(g);
        else this.expandedGroups.add(g);
        this.buildLayerPanel();
      } else if (row) {
        // 行のどこを触っても、そのレイヤの表示を切り替える
        this.toggleLayer(Number(row.dataset.k));
      }
    });

    // ---- 表示 ----
    el('btn-display').addEventListener('click', () => {
      if (!this.toggleSheet('display-panel')) return;
      this.buildDisplayPanel();
      // 中身を作り直したので、その高さで大きさを決め直す（いちばん高い大きさは中身まで）
      this.fitSizedPanel('display-panel');
    });
    el('btn-display-close').addEventListener('click', () => this.openSheet(null));

    el('seg-bg').addEventListener('click', (e) => {
      const b = (e.target as HTMLElement).closest<HTMLButtonElement>('button');
      if (!b) return;
      this.setDisplay({ ...this.display, background: b.dataset.value === 'light' ? 'light' : 'dark' });
    });

    el('color-list').addEventListener('click', (e) => {
      const row = (e.target as HTMLElement).closest<HTMLElement>('.color-row');
      if (!row) return;
      const g = Number(row.dataset.group);
      this.changeColors(() => {
        if (this.hiddenGroups.has(g)) this.hiddenGroups.delete(g);
        else this.hiddenGroups.add(g);
      });
    });
    el('btn-color-all').addEventListener('click', () => {
      this.changeColors(() => this.hiddenGroups.clear());
    });
    // 「すべて隠す」の場所に「反転」（D-192）。表示中の色を隠し、隠している色を出す。2 回で必ず元どおり
    el('btn-color-invert').addEventListener('click', () => {
      const scene = this.scene;
      if (!scene) return;
      if (this.changeColors(() => {
        const next = new Set<number>();
        scene.groups.forEach((_, i) => { if (!this.hiddenGroups.has(i)) next.add(i); });
        this.hiddenGroups = next;
      })) this.hint('色の表示を反転しました');
    });
    el('color-pick').addEventListener('click', (e) => {
      const b = (e.target as HTMLElement).closest<HTMLButtonElement>('.lp-act');
      const scene = this.scene;
      const g = this.colorPickGroup();
      if (!b || !scene || g < 0) return;
      if (b.dataset.act === 'only') {
        // 選んだ色だけを見せ、ほかの色を隠す（レイヤは変えない）
        if (this.changeColors(() => {
          const next = new Set<number>();
          scene.groups.forEach((_, i) => { if (i !== g) next.add(i); });
          this.hiddenGroups = next;
        })) this.hint(`${scene.groups[g].label} だけを表示しています`);
      } else if (b.dataset.act === 'hide') {
        if (this.changeColors(() => this.hiddenGroups.add(g))) this.hint(`${scene.groups[g].label} を隠しました`);
      }
    });
    for (const id of ['layer-ent', 'color-ent'] as const) {
      el(id).addEventListener('click', (e) => {
        if (!(e.target as HTMLElement).closest('.ent-toggle')) return;
        this.entFolded = !this.entFolded;
        saveEntInfoFolded(this.entFolded);
        this.updateEntInfo('layer-ent', this.pickMode() === 'layer' ? this.layerPick : -1);
        this.updateEntInfo('color-ent', this.pickMode() === 'color' ? this.colorPick : -1);
        // 一覧の見える所が変わるので、選んだ行が見えていなければ送る
        if (this.pickMode() === 'layer') this.revealLayerRow(false);
        else if (this.pickMode() === 'color') this.revealColorRow();
      });
    }
    el('btn-color-undo').addEventListener('click', () => this.stepColors(true));
    el('btn-color-redo').addEventListener('click', () => this.stepColors(false));

    // デスクトップでの動作確認用
    document.addEventListener('dragover', (e) => e.preventDefault());
    document.addEventListener('drop', (e) => {
      e.preventDefault();
      const f = e.dataTransfer?.files?.[0];
      if (f) void this.openPicked(f);
    });
  }

  // ---------- 表示 ----------

  private setDisplay(next: DisplaySettings): void {
    this.display = next;
    saveDisplay(next);
    this.applyDisplay();
    this.buildDisplayPanel();
    // 属性の色見本も背景に合わせる
    this.updateInspect();
  }

  /**
   * 図面ごとの表示状態（隠した色・レイヤ）を覚えておく。
   * 属性からの「このレイヤだけ表示」「隠す」「反転」は一時的なものなので、その前の状態を覚える。
   * レイヤが Jw_cad の状態のままなら記録しない（図面の側の状態にいつも従うように）。
   */
  private saveViewState(): void {
    const info = this.info;
    const scene = this.scene;
    if (!info || !scene) return;
    const layers = this.layerSaved ? this.layersFrom(this.layerSaved) : this.layers;
    const jw = new LayerVisibility().useCounts(scene.layerCounts);
    jw.resetToJw(info.groups, info.writeGroup);
    const hidden = layers.hidden();
    // 図形のあるグループのスイッチとレイヤの設定が Jw_cad の状態と同じで、反転の覚え書きもなければ記録しない。
    // グループごと隠れていて見え方が同じでも、中の設定を変えていれば残す
    const same = layers.stash.size === 0 && layers.sameSettings(jw);
    saveViewState(info.name, {
      pens: [...this.hiddenGroups].map((i) => scene.groups[i].penColor),
      groups: same ? null : hidden.groups,
      layers: same ? null : hidden.layers,
      stash: same || hidden.stash.length === 0 ? null : hidden.stash,
      jw: drawingFingerprint(info),
      ...(info.format === 'dxf' ? { dxfUnit: this.dxfUnit, dxfScale: this.dxfScale } : {}),
    });
  }

  /**
   * 色の表示を変える（一覧の行・すべて表示・反転）。変わったら色の履歴に 1 回積む（レイヤの履歴とは別、D-206 2-6）。
   * 変わったかどうかを返す
   */
  private changeColors(change: () => void): boolean {
    const before = [...this.hiddenGroups].sort((a, b) => a - b);
    change();
    const after = [...this.hiddenGroups].sort((a, b) => a - b);
    if (before.join() === after.join()) return false;
    this.colorPast.push(before);
    if (this.colorPast.length > COLOR_HISTORY) this.colorPast.shift();
    this.colorFuture = [];
    this.afterVisibilityChange();
    return true;
  }

  /** 色の表示を 1 つ戻す（back）か、戻したものをやり直す */
  private stepColors(back: boolean): void {
    const from = back ? this.colorPast : this.colorFuture;
    const to = back ? this.colorFuture : this.colorPast;
    const step = from.pop();
    if (!step) return;
    to.push([...this.hiddenGroups].sort((a, b) => a - b));
    this.hiddenGroups = new Set(step);
    this.afterVisibilityChange();
    this.hint(back ? '色の表示を 1 つ前に戻しました' : '戻した色の表示をやり直しました');
  }

  private afterVisibilityChange(): void {
    this.saveViewState();
    this.applyDisplay();
    this.buildDisplayPanel();
    this.updateColorPickBar();
  }

  /** レイヤの表示を変えたあと */
  private afterLayerChange(): void {
    // 反転以外で表示を変えたら、反転を続けて押す前の状態は忘れる（反転からは invertLayers が覚え直す）
    this.invertOrigin = null;
    this.saveViewState();
    this.applyDisplay();
    this.buildLayerPanel();
    this.updateInspect();
  }

  /**
   * レイヤの表示を change で変える。見え方か設定が変わったときだけ、変える前の状態を戻るの履歴に積む（進む側は捨てる）。
   * temporary は属性からの一時的な変更で、図面ごとの記録には変える前の状態を残す。
   * レイヤ一覧からの変更は、そのときの表示がそのまま記録になる。履歴に積んだかどうかを返す
   */
  private changeLayers(temporary: boolean, change: () => void): boolean {
    const before = this.layers.snapshot();
    const selected = this.selected;
    change();
    const same = JSON.stringify(this.layers.snapshot()) === JSON.stringify(before);
    // 一覧からの変更は、見え方が変わらなくても、属性からの一時的な変更の前の記録をいまの表示で置き換える
    // （戻れば前の記録に戻せるよう、履歴にも積む）
    if (same && (temporary || this.layerSaved === null)) return false;
    this.layerPast.push({ layers: before, selected, saved: this.layerSaved });
    // 古いものから捨てる。どの段も、そのとき記録していた状態を持っているので、どこで切っても戻り先の記録は正しい
    if (this.layerPast.length > LAYER_HISTORY) this.layerPast.shift();
    this.layerFuture = [];
    if (temporary) this.layerSaved ??= before;
    else this.layerSaved = null;
    this.afterLayerChange();
    return true;
  }

  /** 戻る・進むのボタン（属性の見出しとレイヤ一覧の見出し）を、履歴に合わせて押せるようにする */
  private updateLayerSteps(): void {
    for (const id of ['btn-layer-undo', 'btn-layer-list-undo']) {
      el<HTMLButtonElement>(id).disabled = this.layerPast.length === 0;
    }
    for (const id of ['btn-layer-redo', 'btn-layer-list-redo']) {
      el<HTMLButtonElement>(id).disabled = this.layerFuture.length === 0;
    }
  }

  /** 図形の数を覚えさせた LayerVisibility を、覚えておいた状態から作る */
  private layersFrom(s: LayerSnapshot): LayerVisibility {
    const v = new LayerVisibility().useCounts(this.scene?.layerCounts ?? null);
    v.restore(s);
    return v;
  }

  /**
   * レイヤの表示の変更を 1 つ戻す（back）か、戻したものをやり直す。図面ごとの記録も、その時点のものに戻す。
   * 図形を選んでいなければ（隠して選択が外れたときなど）、そのとき見ていた図形を選び直す
   */
  private stepLayers(back: boolean): void {
    const from = back ? this.layerPast : this.layerFuture;
    const to = back ? this.layerFuture : this.layerPast;
    const step = from.pop();
    if (!step) return;
    to.push({ layers: this.layers.snapshot(), selected: this.selected, saved: this.layerSaved });
    this.layers.restore(step.layers);
    this.layerSaved = step.saved;
    if (this.selected < 0 && step.selected >= 0) {
      el('inspect-panel').scrollTop = 0;
      this.selected = step.selected;
    }
    // 見えなくなった図形の選択は applyDisplay が外す
    this.afterLayerChange();
    this.requestDraw(true);
    this.hint(back ? '表示を 1 つ前に戻しました' : '戻した表示をやり直しました');
  }

  /**
   * 表示を反転する。temporary は属性パネルからの一時的な操作（図面ごとの記録には反転する前の状態を残す）。
   * 反転を続けて押して同じ見え方に戻ったら、グループの持ち方まで元どおりにする
   * （反転だけでは、グループごと隠していたときの中の設定までは戻せないため）。
   */
  private invertLayers(temporary: boolean): void {
    if (!this.scene) return;
    const origin = this.invertOrigin ?? this.layers.snapshot();
    let keep: LayerSnapshot | null = origin;
    this.changeLayers(temporary, () => {
      this.layers.invert();
      if (this.layers.sameAs(this.layersFrom(origin))) {
        this.layers.restore(origin);
        keep = null;
      }
    });
    // 変えたあとに忘れた「反転を続けて押す前の状態」を覚え直す
    this.invertOrigin = keep;
    this.hintInverted();
  }

  /**
   * レイヤ一つの表示を切り替える。
   * グループごと隠れているレイヤを表示にしたときは、グループを表示にして、そのレイヤだけを見せる
   * （グループ内のほかのレイヤまで一度に現れると、何を出したのか分からなくなる）。
   */
  private toggleLayer(k: number): void {
    const g = k >> 4;
    this.changeLayers(false, () => {
      this.layers.forget(g);
      if (!this.layers.group[g]) {
        this.layers.group[g] = true;
        for (let l = 0; l < 16; l++) this.layers.layer[(g << 4) | l] = false;
        this.layers.layer[k] = true;
      } else {
        this.layers.layer[k] = !this.layers.layer[k];
      }
    });
  }

  /** レイヤの呼び名。JWW は「グループ-レイヤ」の番号、平らな形式は名前 */
  private layerLabel(k: number): string {
    const info = this.info;
    if (info?.layerMode === 'flat') return `「${info.groups[k >> 4]?.layers[k & 15]?.name ?? ''}」`;
    return layerTag(k);
  }

  /**
   * DXF の計測の縮尺（単位を mm に直す倍率 × 選んだ縮尺の分母）を Scene に入れる。
   * 置いてある点の縮尺も入れ直す（縮尺の枠は 1 つなので、点の乗った図形の縮尺はどれも同じ）
   */
  private applyDxfScale(scene: Scene, info: LoadedInfo): void {
    const unit = DXF_UNITS.find((u) => u.code === this.dxfUnit);
    const toMm = unit ? unit.toMm : info.units?.toMm ?? 1;
    const scale = toMm * this.dxfScale;
    scene.scales.fill(scale);
    for (const slot of info.scaleSlots) slot.scale = scale;
    for (const g of info.groups) g.scale = scale;
    for (const p of this.points) if (p.scale !== null) p.scale = scale;
    // 単位や縮尺を変えたら、「すべて消去」で消した点は前の縮尺のものなので戻さない
    this.cleared = null;
    this.manualScale = false;
    this.measureScale = scale;
    this.defaultScale = scale;
  }

  private buildLayerPanel(): void {
    const list = el('layer-list');
    const summary = el('layer-summary');
    const scene = this.scene;
    const info = this.info;
    if (!scene || !info) {
      list.innerHTML = '<p class="sub">図面が読み込まれていません。</p>';
      summary.textContent = '';
      return;
    }
    // 印（黄色の行）は、レイヤ選択で選んだ図形のレイヤ（一覧を開いたときは属性で見ていた図形から始まる）
    const mark = this.layerPick >= 0 && this.layerPick < scene.entities.count ? scene.entities.layer[this.layerPick] : null;
    renderLayerList(list, info.groups, scene.layerCounts, this.layers, this.expandedGroups, mark, info.layerMode, scene.trust?.groups);

    let used = 0;
    for (let k = 0; k < 256; k++) if (scene.layerCounts[k] > 0) used++;
    const hidden = this.layers.hiddenCount(scene.layerCounts);
    summary.textContent = hidden === 0
      ? `${used} レイヤ・すべて表示`
      : `${used} レイヤ中 ${hidden} を非表示`;
  }

  /**
   * いまの表示設定を描画に反映する。
   * 線のバッファは作り直さず、色番号ごとの表示色（パレット）だけを差し替える。
   * textNow が true なら文字もその場で描き直す（読み込み直後はこのあと全体表示で描くので不要）。
   */
  private applyDisplay(textNow = true): void {
    const s = this.display;
    this.renderer.setBackground(BACKGROUND_RGB[s.background]);
    this.overlay.background = s.background;
    document.body.dataset.bg = s.background;
    statusBarFor(s.background);
    // 寸法線が出なかった寸法の数字は、背景に合わせた警告の色で描く
    this.textLayer.warnStyle = s.background === 'light' ? '#b45309' : '#fbbf24';

    const scene = this.scene;
    if (scene) {
      const emphasis = this.emphasisGroup();
      const palette = buildPalette(scene.colors, scene.colorGroup, this.hiddenGroups, s, emphasis);
      this.emphasisApplied = emphasis;
      this.renderer.setPalette(palette);
      this.textLayer.setPalette(palette);
      // 隠した色・レイヤの図形には吸着させない
      const n = scene.colorGroup.length;
      const visible = new Uint8Array(n);
      for (let i = 0; i < n; i++) visible[i] = palette[i * 4 + 3] > 127 ? 1 : 0;
      this.colorVisible = visible;
      this.snapIndex?.setVisibleColors(visible);

      const mask = this.layers.mask();
      this.layerMask = mask;
      const key = `${mask.join('')}|${visible.join('')}`;
      // 見える色・レイヤが変わると全体の範囲も変わることがある（背景を変えただけなら確かめない）
      if (key !== this.visibleKey) {
        this.visibleKey = key;
        this.scheduleFitCheck();
      }
      this.shapeCache = null;
      this.layerPickShape = null;
      // 見えている線が変わったら、重なりの候補は次のタップで決め直す
      this.overlap = null;
      this.renderer.setLayerVisibility(mask);
      this.textLayer.setLayerVisibility(mask);
      this.snapIndex?.setVisibleLayers(mask);
      // 見えている寸法だけで累進の列を作る（見える色・レイヤが変わったら作り直す）
      if (key !== this.chainKey) {
        this.chainKey = key;
        this.rebuildChains(scene);
      }

      // 属性を見ていた図形が隠れたら、選択を外す
      if (this.selected >= 0 && !this.entityVisible(this.selected)) {
        this.selected = -1;
        this.updateInspect();
      }
      if (textNow) this.textLayer.render(this.view);
    }
    this.requestDraw();
  }

  private buildDisplayPanel(): void {
    for (const b of el('seg-bg').querySelectorAll<HTMLButtonElement>('button')) {
      const on = b.dataset.value === this.display.background;
      b.classList.toggle('on', on);
      b.setAttribute('aria-pressed', String(on));
    }
    el<HTMLButtonElement>('btn-color-undo').disabled = this.colorPast.length === 0;
    el<HTMLButtonElement>('btn-color-redo').disabled = this.colorFuture.length === 0;

    const list = el('color-list');
    const scene = this.scene;
    if (!scene) {
      list.innerHTML = '<p class="sub">図面が読み込まれていません。</p>';
      return;
    }

    // 見本はいまの背景の上に、その背景で描く線色で描く
    const paper = BACKGROUND_RGB[this.display.background];
    const sample: DisplaySettings = this.display;
    const picked = this.colorPickGroup();
    const order = scene.groups
      .map((_, i) => i)
      .sort((a, b) => scene.groups[a].penColor - scene.groups[b].penColor);

    list.innerHTML = order.map((i) => {
      const g = scene.groups[i];
      const [r, gg, b] = displayColor(g.rgb[0], g.rgb[1], g.rgb[2], sample);
      const shown = !this.hiddenGroups.has(i);
      const mark = i === picked ? ' mark' : '';
      return `<button class="color-row${shown ? '' : ' off'}${mark}" data-group="${i}" aria-pressed="${shown}">` +
        `<span class="swatch" style="--paper: rgb(${paper.join(',')}); --ink: rgb(${r},${gg},${b})"></span>` +
        `<span class="color-name">${escapeHtml(g.label)}</span>` +
        `<span class="color-count">${g.count.toLocaleString()}</span>` +
        `<span class="switch" aria-hidden="true"></span>` +
        `</button>`;
    }).join('');

    const hidden = this.hiddenGroups.size;
    el('color-summary').textContent = hidden === 0
      ? `${scene.groups.length} 色`
      : `${scene.groups.length} 色中 ${hidden} 色を隠しています`;
  }

  /**
   * DXF の情報パネル。計測の単位と縮尺は図面からは決めきれない（単位の指定がない図面、用紙の大きさで描いた図面）ので、
   * ここで選べるようにする。選んだものは図面ごとに覚える
   */
  private buildDxfInfoPanel(body: HTMLElement, info: LoadedInfo): void {
    const counts = Object.entries(info.extraCounts ?? {})
      .filter(([k, n]) => n > 0 && DXF_KIND_NAMES[k])
      .map(([k, n]) => `${DXF_KIND_NAMES[k]} ${n.toLocaleString()}`);
    const units = info.units;
    const unitNow = this.dxfUnit ?? units?.code ?? 0;
    const unitOptions = DXF_UNITS.map((u) => {
      const selected = u.code === unitNow || (unitNow === 0 && u.code === 4) ? ' selected' : '';
      const note = this.dxfUnit === null && units?.guessed && u.code === 4 ? '（図面に指定なし）' : u.code === units?.code ? '（図面の指定）' : '';
      return `<option value="${u.code}"${selected}>${escapeHtml(u.name + note)}</option>`;
    }).join('');
    const scaleOptions = DXF_SCALES.map((n) => `<option value="${n}"${n === this.dxfScale ? ' selected' : ''}>1/${n}</option>`).join('');
    const scale = this.scene?.scales[0] ?? 1;
    const summary: string[] = [
      `<dt>ファイル</dt><dd>${escapeHtml(info.name)}</dd>`,
      `<dt>形式</dt><dd>${escapeHtml(info.formatLabel)}</dd>`,
      `<dt>図形</dt><dd>${escapeHtml(counts.join(' ／ ') || 'なし')}</dd>`,
    ];
    const rows: string[] = [
      '<div class="group-list"><div class="sub">計測の単位と縮尺</div>',
      '<label class="group-row">図面の単位<select id="dxf-unit" class="dxf-select">' + unitOptions + '</select></label>',
      '<label class="group-row">縮尺<select id="dxf-scale" class="dxf-select">' + scaleOptions + '</select></label>',
      `<p class="sub">図面の 1 単位を ${escapeHtml(formatScale(scale))} mm として測ります。`
        + '用紙の大きさで描いた図面は、図面の縮尺を選んでください</p>',
      '</div>',
    ];
    body.innerHTML = this.infoSheet(rows, summary, info);
    const change = (): void => {
      const scene = this.scene;
      const current = this.info;
      if (!scene || !current) return;
      this.dxfChosen = true;
      this.dxfUnit = Number(el<HTMLSelectElement>('dxf-unit').value);
      this.dxfScale = Number(el<HTMLSelectElement>('dxf-scale').value) || 1;
      this.applyDxfScale(scene, current);
      this.saveViewState();
      this.recStore?.touched();
      this.updateReadout();
      this.buildInfoPanel();
      this.requestDraw();
    };
    el('dxf-unit').addEventListener('change', change);
    el('dxf-scale').addEventListener('change', change);
  }

  /**
   * SXF の情報パネル。縮尺は図形の載った部分図で自動に決まる（枠 0 は用紙で 1/1）。
   * JWW のレイヤグループと同じく、枠を選べばすべての区間をその縮尺で測る
   */
  private buildSxfInfoPanel(body: HTMLElement, info: LoadedInfo): void {
    const counts = Object.entries(info.extraCounts ?? {})
      .filter(([k, n]) => n > 0 && SXF_KIND_NAMES[k])
      .map(([k, n]) => `${SXF_KIND_NAMES[k]} ${n.toLocaleString()}`);
    const summary: string[] = [
      `<dt>ファイル</dt><dd>${escapeHtml(info.name)}</dd>`,
      `<dt>形式</dt><dd>${escapeHtml(info.formatLabel)}</dd>`,
      info.memo.trim() ? `<dt>図面名</dt><dd>${escapeHtml(info.memo.trim())}</dd>` : '',
      info.paperLabel ? `<dt>用紙</dt><dd>${escapeHtml(info.paperLabel)}</dd>` : '',
      `<dt>図形</dt><dd>${escapeHtml(counts.join(' ／ ') || 'なし')}</dd>`,
    ];
    const rows = ['<div class="group-list"><div class="sub">計測に使う縮尺</div>'];
    rows.push(
      `<div class="group-row pick${this.manualScale ? '' : ' active'}" data-auto="1">`
      + '<span>自動（点が乗った部分図の縮尺）</span><span></span></div>',
    );
    for (const slot of info.scaleSlots) {
      if (!slot.used) continue;
      const active = this.manualScale && Math.abs(slot.scale - this.measureScale) < 1e-9 ? ' active' : '';
      rows.push(
        `<div class="group-row pick${active}" data-scale="${slot.scale}">`
        + `<span>${escapeHtml(slot.label)}</span><span>1/${formatScale(slot.scale)}</span></div>`,
      );
    }
    rows.push('</div>');
    body.innerHTML = this.infoSheet(rows, summary, info);
    this.bindScalePicks(body);
  }

  /** 情報パネルの「計測に使う縮尺」の行を押したとき */
  private bindScalePicks(body: HTMLElement): void {
    for (const row of body.querySelectorAll<HTMLElement>('.group-row.pick')) {
      row.addEventListener('click', () => {
        if (row.dataset.auto) {
          this.manualScale = false;
          this.measureScale = this.points[0]?.scale ?? this.defaultScale;
        } else {
          this.measureScale = Number(row.dataset.scale);
          this.manualScale = true;
        }
        this.updateReadout();
        this.buildInfoPanel();
        this.requestDraw();
      });
    }
  }

  /**
   * 図面情報の並び：計測に使う縮尺 → 図面のあらまし → 注意 → 読み込みのくわしい情報（たたむ）→ 使い方 → 案内。
   * くわしい情報は、開いていれば書き直しても開いたまま。表示していない図形があるときは、数が隠れないよう初めから開く
   */
  private infoSheet(scale: string[], summary: string[], info: LoadedInfo): string {
    const kept = document.getElementById('info-more');
    const open = kept ? kept.hasAttribute('open') : !!this.scene?.missing;
    return [
      ...scale,
      '<dl class="kv">', ...summary, '</dl>',
      info.warnings.length ? `<p class="sub">${escapeHtml(info.warnings.join(' / '))}</p>` : '',
      `<details id="info-more" class="howto info-howto"${open ? ' open' : ''}><summary>読み込みのくわしい情報</summary>`,
      this.loadResultRows(),
      '</details>',
      this.infoHowto(),
      ABOUT_LINKS,
    ].join('');
  }

  /** 図面情報の「使い方を見る」。図面情報を書き直しても、開いていれば開いたままにする */
  private infoHowto(): string {
    const open = document.getElementById('info-howto')?.hasAttribute('open');
    return open ? INFO_HOWTO.replace('<details ', '<details open ') : INFO_HOWTO;
  }

  private buildInfoPanel(): void {
    this.buildInfoPanelBody();
    this.addCheckTools();
    for (const b of el('info-body').querySelectorAll('.info-missing-open')) b.addEventListener('click', () => this.showMissing());
    // 一部未表示の図面では、図面情報の先頭にも知らせ、内訳を出せるようにする
    const m = this.scene?.missing;
    if (!m || !this.info) return;
    const note = document.createElement('p');
    note.className = 'missing-note';
    note.innerHTML = '⚠ 一部の図形を表示していません。<button class="chip missing-open">内訳を見る</button>';
    note.querySelector('button')!.addEventListener('click', () => this.showMissing());
    el('info-body').prepend(note);
  }

  /**
   * 図面情報の「読み込んだ結果」：ファイル容量・部品の配置数・展開後の図形数・描画用線分数・未表示図形数。
   * どれも読み込んだときに分かっている数で、読み直しはしない。上限で打ち切った図面では、部品の配置数と展開後の図形数は
   * 打ち切るまでに数えた数なので、総数が確定していないことを添える
   */
  private loadResultRows(): string {
    const scene = this.scene;
    if (!scene) return '';
    const m = scene.missing;
    const limited = !!m && m.causes.some((c) => !isDamageCause(c));
    const open = limited ? '<span class="sub">（上限で打ち切ったため、総数は確定していません）</span>'
      : m ? '<span class="sub">（こわれていて読めない分は数えていません）</span>' : '';
    const placed = scene.placements ?? 0;
    const segs = segsOf(scene).count;
    const atCap = segs * 4 >= MAX_LINE_FLOATS;
    let missing = 'なし';
    if (m) {
      const sum = (r: Partial<Record<MissingKind, number>>): number => Object.values(r).reduce((x, n) => x + (n ?? 0), 0);
      const none = sum(m.none);
      const part = sum(m.part);
      const parts = [
        none + part > 0 ? `${(none + part).toLocaleString()} 個` : '',
        part > 0 ? `（一部だけ表示 ${part.toLocaleString()} 個を含む）` : '',
        m.uncounted ? (none + part > 0 ? '・ほかに数えられない欠けあり' : '数えられない欠けあり') : '',
      ].join('');
      missing = `<button type="button" class="chip small info-missing-open">⚠ ${parts} ・内訳</button>`;
    }
    return [
      '<div class="sub load-result-head">読み込んだ結果</div>',
      '<dl class="kv">',
      `<dt>読み込みの時間</dt><dd>${Math.round(this.info?.parseMs ?? 0)} ms</dd>`,
      `<dt>ファイル容量</dt><dd>${formatBytes(this.info?.fileBytes ?? this.shownSize)}</dd>`,
      `<dt>部品の配置数</dt><dd>${placed.toLocaleString()} 個${m ? 'まで' : ''}（部品の中の配置も含む）${open}</dd>`,
      `<dt>展開後の図形数</dt><dd>${scene.entities.count.toLocaleString()} 個${m ? 'まで' : ''}${open}</dd>`,
      `<dt>描画用線分数</dt><dd>${segs.toLocaleString()} 本（上限 ${(MAX_LINE_FLOATS / 4).toLocaleString()} 本${atCap ? 'に達しました' : ''}）</dd>`,
      `<dt>未表示図形数</dt><dd>${missing}</dd>`,
      '</dl>',
    ].join('');
  }

  private buildInfoPanelBody(): void {
    const body = el('info-body');
    const info = this.info;
    if (!info) {
      body.innerHTML = `${this.infoHowto()}<p class="sub">図面が読み込まれていません。</p>${ABOUT_LINKS}`;
      return;
    }
    if (info.format === 'dxf') {
      this.buildDxfInfoPanel(body, info);
      return;
    }
    if (info.format === 'sfc' || info.format === 'p21') {
      this.buildSxfInfoPanel(body, info);
      return;
    }
    const c = info.counts;
    const paper = PAPER_NAMES[info.paperSize] || `#${info.paperSize}`;
    const summary: string[] = [
      `<dt>ファイル</dt><dd>${escapeHtml(info.name)}</dd>`,
      `<dt>バージョン</dt><dd>Jw_cad ${(info.version / 100).toFixed(2)}</dd>`,
      `<dt>用紙</dt><dd>${paper}</dd>`,
      info.memo.trim() ? `<dt>メモ</dt><dd>${escapeHtml(info.memo.trim())}</dd>` : '',
      `<dt>図形</dt><dd>線 ${c.lines.toLocaleString()} ／ 円弧 ${c.arcs.toLocaleString()} ／ 文字 ${c.texts.toLocaleString()}</dd>`,
      `<dt></dt><dd>寸法 ${c.dims.toLocaleString()} ／ ソリッド ${c.solids.toLocaleString()} ／ 点 ${c.points.toLocaleString()}</dd>`,
    ];
    // 「自動」は区間ごとに点が乗った図形の縮尺で測る。グループを選ぶとすべての区間をその縮尺で測る
    const rows = ['<div class="group-list"><div class="sub">計測に使う縮尺</div>'];
    rows.push(
      `<div class="group-row pick${this.manualScale ? '' : ' active'}" data-auto="1">` +
      '<span>自動（点が乗った図形の縮尺）</span><span></span></div>',
    );
    for (const g of info.groups) {
      if (!g.used) continue;
      // 作業4：「読めた所だけ」の図面で縮尺を確かめられないグループは、計測に使う縮尺として選べない
      if (this.scene?.trust && !this.scene.trust.groups[g.no]) {
        rows.push(`<div class="group-row"><span>グループ ${hex1(g.no)}${g.name ? ` ${escapeHtml(g.name)}` : ''}</span><span>⚠ 縮尺を確かめられません</span></div>`);
        continue;
      }
      const active = this.manualScale && Math.abs(g.scale - this.measureScale) < 1e-9 ? ' active' : '';
      rows.push(
        `<div class="group-row pick${active}" data-scale="${g.scale}">` +
        `<span>グループ ${hex1(g.no)}${g.name ? ` ${escapeHtml(g.name)}` : ''}</span>` +
        `<span>1/${formatScale(g.scale)}</span></div>`,
      );
    }
    rows.push('</div>');
    body.innerHTML = this.infoSheet(rows, summary, info);
    this.bindScalePicks(body);
  }
}

/** 情報パネルに出す、DXF の図形の種類の呼び名 */
const DXF_KIND_NAMES: Record<string, string> = {
  LINE: '線', POLYLINE: '折れ線', ARC: '円弧', CIRCLE: '円', ELLIPSE: '楕円', TEXT: '文字', SOLID: 'ソリッド',
  POINT: '点', INSERT: '部品の配置',
};

/** 情報パネルに出す、SXF の図形の種類の呼び名 */
const SXF_KIND_NAMES: Record<string, string> = {
  line: '線', polyline: '折れ線', arc: '円弧', circle: '円', ellipse: '楕円', ellipseArc: '楕円弧', spline: 'スプライン',
  clothoid: 'クロソイド', text: '文字', point: '点', dim: '寸法', label: '引出し線', balloon: 'バルーン',
  'hatch:fill': '塗り', 'hatch:pattern': 'ハッチング', locate: '複合図形の配置',
};

/**
 * 図面に保存されているレイヤの状態と、図形の数の要約。
 * 同じ名前でも中身の違う図面（別の物件の同じ名前の図面、描き足して保存し直した図面）には、
 * 前に覚えた色やレイヤの表示を当てないために使う。同じひな形から描いた図面はレイヤの状態が同じでも、図形の数で分かれる
 */
function drawingFingerprint(info: LoadedInfo): string {
  // JWW は前の版と同じ形のまま（覚えてある表示の状態をそのまま使えるように）。ほかの形式は形式の名前を前に付ける
  if (info.format !== 'jww') {
    return JSON.stringify([
      info.format,
      info.groups.map((g) => g.layers.map((l) => [l.name, l.state])),
      info.counts,
    ]);
  }
  return JSON.stringify([
    info.writeGroup,
    info.groups.map((g) => [g.state, g.writeLayer, g.layers.map((l) => l.state)]),
    info.counts,
  ]);
}


/** 起点の戻す・進むの 1 回ぶん。その操作で足した起点の覚え（全列を戻すときは列の数だけ） */
type OriginStep = OriginMemory[];

/** 累進の案内（列を選べる倍率のとき・まだ小さすぎるとき） */
const RUISHIN_PICK_HINT = '列をタップして選び、起点の丸をドラッグして動かします';
const RUISHIN_ZOOM_HINT = '拡大すると、寸法列を選べます';
/** 「累進」を選んだとき（「累進表示」が切のとき） */
const RUISHIN_OFF_HINT = '「累進表示」を押すと、寸法を累進寸法に直して表示します';
/** 累進寸法を表示したまま道具を替えたときの、数秒で消える案内（ずっと出しておく案内は置かない） */
const RUISHIN_MEASURE_HINT = 'タップで計測点を置きます（累進寸法は表示したまま）';
const RUISHIN_INSPECT_HINT = '図形をタップすると属性を表示します（属性のあいだは元の寸法で表示）';
const RUISHIN_OFF_NOTE = '元の寸法で表示しています。「累進表示」をオンにすると累進寸法になります。';

function formatScale(scale: number): string {
  if (!Number.isFinite(scale) || scale <= 0) return '1';
  return Number.isInteger(scale) ? String(scale) : scale.toFixed(3).replace(/0+$/, '');
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c] as string));
}

/** クリップボードの仕組みが使えないときに、選んだ文を写す古いやり方。写せたら true */
function copyByCommand(text: string): boolean {
  const area = document.createElement('textarea');
  area.value = text;
  area.setAttribute('readonly', '');
  area.style.position = 'fixed';
  area.style.top = '0';
  area.style.left = '0';
  area.style.opacity = '0';
  document.body.appendChild(area);
  try {
    area.select();
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    area.remove();
  }
}

/**
 * 起動できなかったことを最初の画面で知らせる。
 * WebGL2 が使えない端末・設定（ロックダウンモードなど）では図面を描けないので、ボタンが反応しないだけの画面にしない
 */
function showStartupError(err: unknown): void {
  el('title').textContent = '図面を表示できません';
  const w = el('welcome');
  w.classList.remove('hidden');
  const body = w.querySelector('.welcome-body p');
  if (body) {
    body.textContent = err instanceof NoWebGL2Error
      ? 'この端末・設定では図面を描けません（WebGL2 が使えません）。' +
        'ロックダウンモードを入れている場合は、設定でこのサイトまたはアプリを除外すると使えるようになります。'
      : `起動できませんでした: ${err instanceof Error ? err.message : String(err)}`;
    body.classList.add('error');
  }
  // 開くボタンは動かないので出さない
  document.getElementById('btn-open-2')?.classList.add('hidden');
  document.getElementById('btn-sample')?.classList.add('hidden');
}

let app: App | null = null;
try {
  app = new App();
} catch (err) {
  console.error(err);
  showStartupError(err);
}

// 開発サーバーでのみ、検証スクリプトから内部状態を触れるようにする
if (import.meta.env.DEV) {
  (window as unknown as Record<string, unknown>).__jww = app;
  // 図形ごとの属性の表は形（詰めた形・従来の形）によって欄が違うので、検証スクリプトも読む関数を通す
  (window as unknown as Record<string, unknown>).__jwwEnt = entityApi;
}

// 開発中はキャッシュが邪魔になるだけなので、本番ビルドでのみ登録する。
// iOS アプリでは本体をアプリに同梱していて、はじめから電波なしで動くので登録しない
if (import.meta.env.PROD && 'serviceWorker' in navigator && !isNative) {
  window.addEventListener('load', () => {
    void navigator.serviceWorker.register('./sw.js', { scope: './' });
  });
}
