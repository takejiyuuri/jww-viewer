// 形式によらない Scene の組み立て（線分・三角形・文字・図形ごとの属性の配列を積み、最後に Scene にまとめる）
import type { JwwCut, JwwTrust } from '../jww/types.ts';
import { fitScene } from './fit.ts';
import {
  CPU_LINE_BUDGET, GPU_LINE_BUDGET, K_MAX_SEGMENTS, MAX_ENTITIES_HARD, MIN_TEX_ROWS, anchorsOf, cpuLineBytes, kAllocBytes, kMaxRows,
} from './budget.ts';

/**
 * 描画・計測用に平坦化したシーン。
 * 線分は「1 線分 = 4 float + 色番号 + レイヤ」のインスタンス配列として持ち、
 * GPU 側では単位クアッドのインスタンス描画で一括して描く。
 *
 * 色は RGB を直接持たず、パレットの添字（色番号）で持つ。
 * レイヤは「上位 4 ビットがレイヤグループ、下位 4 ビットがレイヤ」の 0〜255 で持つ。
 * 背景の白黒・色ごとやレイヤごとの表示非表示は、どれも線のデータを作り直さずに切り替えられる。
 */
export interface Scene {
  /** 全図形を含む範囲 */
  bounds: Bounds;
  /** すべての図形を見せたときの「全体」の範囲（表示しているレイヤ・色だけで求め直すには fitScene を使う） */
  fitBounds: Bounds;
  /** fitBounds を、どの図形も見えているとき（fitScene(scene, () => true)）の答えとして求めた印。無ければ求めていない（D-142 2） */
  fitAll?: boolean;
  /** 用紙の枠（用紙の大きさが分からなければ null） */
  paper: Bounds | null;
  /** 線分 [x1,y1,x2,y2, ...] */
  linePos: Float32Array;
  /** 線分ごとの色番号（colors の添字） */
  lineColor: Uint16Array;
  /** 線分ごとのレイヤ（0〜255）。縮尺の判定には上位 4 ビットのレイヤグループを使う */
  lineLayer: Uint8Array;
  /** 線分ごとのスナップの扱い（SNAP_FLAG のビット。0 なら寸法の補助線などの対象外） */
  lineSnap: Uint8Array;
  /** 線分ごとの、元になった図形の番号（entities の添字） */
  lineEntity: Uint32Array;
  /** 線分ごとの線種番号（破線の描き分けに使う。0〜DASH_STYLES-1。模様のない番号とソリッドの線は実線） */
  lineStyle: Uint8Array;
  /**
   * 線分ごとの、図形の始まりからその線分の始点までの長さ（図面座標）。
   * 円弧を折った線分でも、破線の模様が継ぎ目ごとに始まり直さず続くようにするため
   */
  lineDist: Float32Array;
  /**
   * 線種番号（0〜DASH_STYLES-1）ごとの画面表示の模様。
   * [ビット列, 1 周期のビット数 | 1 ビットのドット数 << 8] の並びで、1 周期のビット数が 0 なら実線
   */
  dashes: Uint32Array;
  /** 実点 [x, y, 半径（用紙上の mm。指定がなければ 0）, ...]。画面では小さな丸で描く */
  dotPos: Float32Array;
  /** 実点ごとの色番号 */
  dotColor: Uint16Array;
  /** 実点ごとのレイヤ */
  dotLayer: Uint8Array;
  /** 塗り三角形の頂点 */
  triPos: Float32Array;
  /** 三角形の頂点ごとの色番号 */
  triColor: Uint16Array;
  /** 三角形の頂点ごとのレイヤ */
  triLayer: Uint8Array;
  /** 三角形ごと（頂点ごとではない）の元の図形の番号 */
  triEntity: Uint32Array;
  /** 文字（Canvas2D で描画） */
  texts: SceneText[];
  /** 円・円弧の中心、実点などの単独スナップ点 [x,y,...] */
  snapPoint: Float32Array;
  snapPointLayer: Uint8Array;
  /** 単独スナップ点の色番号。隠した色の点には吸着させない */
  snapPointColor: Uint16Array;
  snapPointEntity: Uint32Array;
  /** レイヤグループごとの縮尺分母 */
  scales: Float64Array;
  /** 色番号ごとの元の色（図面に保存されている画面色）RGB */
  colors: Uint8Array;
  /** 色番号ごとの所属する色グループ（groups の添字） */
  colorGroup: Uint16Array;
  /** 表示・非表示を切り替える単位。Jw_cad の線色ごとにひとつ */
  groups: ColorGroup[];
  /** レイヤ（0〜255）ごとの図形の数 */
  layerCounts: Uint32Array;
  /** 元の図形ごとの属性。属性の取得（タップした図形の情報）に使う */
  entities: SceneEntities;
  /** 部品（ブロック）の名前。entities.block の添字 */
  blockNames: string[];
  /**
   * 円・円弧・楕円（弧）の元の式。CURVE_STRIDE 個ずつ [図形の番号, cx, cy, ux, uy, vx, vy, 開始角, 円弧角] と並ぶ。
   * 曲線上の点は (cx, cy) + (ux, uy)·cosθ + (vx, vy)·sinθ（θ は開始角から円弧角ぶん）。
   * 吸着で折れ線ではなく曲線そのものの上の点（線上・交点・円弧の中点）を求めるのに使う
   */
  curves: Float64Array;
  /**
   * curves の 1 件ごとの、その式で描いた線分の範囲 [最初の線分, 本数, ...]。
   * 1 つの図形が複数の式を持つ（折れ線の中のふくらみの弧など）ので、吸着では「線分 → 式」で引く。
   * 無ければ図形の線分すべてがその式のもの（古い形）
   */
  curveLines?: Uint32Array;
  /**
   * 書き出す前に座標から引いた量（図面の元の座標 = 座標 + origin）。大きな座標の図面を
   * Float32 で持つと桁が落ちるので、図面の中ほどを原点に寄せる。ずらしていなければ無い
   */
  origin?: [number, number];
  /**
   * 原点から遠いか（1km を超えたら K を使わない決まり、D-120）を、寄せる前の元の座標で見る（作業5 の試作で寄せた JWW）。
   * 無ければ今までどおり、持っている座標で見る（DXF・SXF もそう）
   */
  farByOrigin?: boolean;
  /** 上限に当たって実際に表示しなかった図形の数え（欠けていなければ無い） */
  missing?: MissingReport;
  /**
   * 展開した部品の配置の数（入れ子の中の配置も 1 つずつ。寸法の部品・SXF の部分図は入れない）。
   * 上限で打ち切った図面（missing がある）では、打ち切るまでに展開した数
   */
  placements?: number;
  /**
   * 上限で出なかった寸法線の線分 [x1,y1,x2,y2,グループ, ...]。累進寸法の列が欠けた寸法とつながっているかを見分ける。
   * 欠けた寸法が無ければ無い（欠けた寸法 1 つあたり 20 バイト）
   */
  lostDims?: Float32Array;
  /** 作業4：「読めた所だけ」で開いた図面で、計測に使ってよい所（ふつうに開いた図面には無い） */
  trust?: JwwTrust;

  // ---- 段階5-6 第2段階：円・円弧の線分を持たない形（無ければ、線分は全部 linePos などに持つ今の形） ----
  /**
   * 区切りの表。[仮の番号の始まり, 中身] の並び。仮の番号は今の線分の番号と同じ（描く順番そのもの）。
   * 中身は「実の番号 << 1」（linePos などに持つ線分のひと続き）か「曲線の番号 << 1 | 1」（curves の何件目か。
   * 線分は持たず、元の式から作る）。読むときは segs.ts の窓口（segsOf）を通す
   */
  segRuns?: Uint32Array;
  /** 64 本ごとの目次：segIndex[j] は仮の番号 j × 64 が入る区切り（segRuns の何件目か） */
  segIndex?: Uint32Array;
  /** 仮の番号の数（＝今の線分の数） */
  segCount?: number;
  /** 曲線ごとの色番号・レイヤ・線種（線分を持たない曲線の線分は、どれも同じ値） */
  curveColor?: Uint16Array;
  curveLayer?: Uint8Array;
  curveStyle?: Uint8Array;
  /** 曲線ごとの吸着の印 [最初の線分, 間の線分, 最後の線分] */
  curveSnap?: Uint8Array;
  /** 曲線ごとの、図形の始まりからその曲線の最初の線分の始点までの長さ（破線の位置を作る。倍精度） */
  curveDist?: Float64Array;
  /** 曲線ごとの、作った線分の端の範囲 [minX, minY, maxX, maxY]（単精度に丸めた端の最小・最大） */
  curveBox?: Float32Array;
  /** 線分を持たなかった曲線と、確かめて線分のまま持った曲線の数（図面情報・記録用） */
  curveKeep?: { lazy: number; kept: number; keptLines: number };
  /**
   * 段階 A-3（M）：K の予定で読んだ（線分の数の代わりに量の予算で止めた）。無ければ今までどおり線分 500 万本で止めた。
   * kPlanDropped は、K の予定で読んだが K を使えないと分かったので、K の予定なしで読み直した理由
   */
  kPlan?: boolean;
  kPlanDropped?: 'far';
}

/**
 * 表示しなかった図形の種類。いちばん外側の図形ごとに数える（部品の配置は中身ごと 1 つ、寸法は寸法線・補助線・値で 1 つ）
 */
export type MissingKind = 'line' | 'arc' | 'polyline' | 'solid' | 'hatch' | 'text' | 'point' | 'dim' | 'block' | 'other';
/**
 * 当たった上限。depth は部品の入れ子の深さ。
 * broken・nodef は上限ではなく図面のデータの側の理由（年末開発強化 作業4、damageReport.on のときだけ数える）：
 * broken は位置や大きさが使えない値の図形、nodef は中身の見つからない部品・自分自身を呼び出す部品の配置、
 * cutoff はファイルの途中までしか読めなかったので「読めた所だけ」にした図面
 */
export type MissingCause = 'lines' | 'tris' | 'entities' | 'texts' | 'expansions' | 'depth' | 'budget' | 'entitiesHard' | 'broken' | 'nodef' | 'cutoff';
/** 図面のデータの側の理由か（アプリで扱える量の上限ではない） */
export function isDamageCause(c: MissingCause): boolean {
  return c === 'broken' || c === 'nodef' || c === 'cutoff';
}

/**
 * 上限に当たって実際に表示しなかった図形。推測は入れず、出さなかった・削った所で数えたものだけ。
 * none は線・塗り・文字のどれも出なかったもの、part は一部だけ出たもの（寸法線が消えて値だけ残った寸法、
 * 中身の一部が出なかった部品など）
 */
export interface MissingReport {
  none: Partial<Record<MissingKind, number>>;
  part: Partial<Record<MissingKind, number>>;
  /** 部品の入れ子が深すぎて出さなかった配置の数（部品の中にある配置も 1 つずつ数える） */
  deep: number;
  /** 欠けた原因になった上限（当たった順） */
  causes: MissingCause[];
  /** 種類と数を数えられなかった欠けがある（数は出さず、あることだけを知らせる） */
  uncounted: boolean;
  /** 「読めた所だけ」にした図面の、読めた所（作業4） */
  cut?: JwwCut;
}

/** curves の 1 件あたりの数 */
export const CURVE_STRIDE = 9;

/**
 * lineSnap のビット。
 * 円・円弧を折った線分の継ぎ目や真ん中は図面上の点ではないので、端点・中点にはしない
 */
export const SNAP_FLAG = {
  /** 吸着先にする（線上・交点） */
  on: 1,
  /** 始点が図形の本当の端 */
  start: 2,
  /** 終点が図形の本当の端 */
  end: 4,
  /** 線分の真ん中が図形の中点 */
  mid: 8,
} as const;

/** 直線（寸法線を含む）の線分。両端と真ん中に吸着する */
const SNAP_LINE = SNAP_FLAG.on | SNAP_FLAG.start | SNAP_FLAG.end | SNAP_FLAG.mid;

export interface ColorGroup {
  /** Jw_cad の線色番号。任意色は 10、SXF 拡張色は 100 以上、補助線種は AUX_STYLE_PEN */
  penColor: number;
  label: string;
  /** 見本に使う元の色 */
  rgb: [number, number, number];
  /** この色で描かれている図形の数 */
  count: number;
}

export interface Bounds {
  minX: number; minY: number; maxX: number; maxY: number;
}

export interface SceneText {
  x: number; y: number;
  /** 文字列の進行方向の長さ（図面座標） */
  width: number;
  height: number;
  /** 度 */
  angle: number;
  text: string;
  /** 色番号 */
  color: number;
  /** レイヤ（0〜255） */
  layer: number;
  /** 元の図形の番号 */
  entity: number;
  /** 寸法線が上限で出なかった寸法の値（数字だけが残っている）。警告の色と印を付けて描く */
  lost?: true;
}

/** 図形の種類 */
export const KIND = {
  line: 0,
  arc: 1,
  circle: 2,
  text: 3,
  solid: 4,
  point: 5,
  /** 寸法線 */
  dim: 6,
  /** 寸法値 */
  dimText: 7,
  /** 寸法の補助線（引出線） */
  dimAux: 8,
  /** 折れ線（DXF の LWPOLYLINE・POLYLINE） */
  polyline: 9,
  /** スプライン（DXF の SPLINE） */
  spline: 10,
  /** ハッチング（DXF の HATCH。模様の線は吸着しない） */
  hatch: 11,
} as const;

/**
 * 元の図形ごとの属性を、図形の数だけ並べた配列の束で持つ。
 * 図面によっては数万個あるので、オブジェクトの配列にせず Worker から丸ごと受け渡せる形にしている。
 *
 * 大きい図面の対策 段階 5 ウ：ふだんは「詰めた形」で持つ（どの欄も、図形の数だけの配列は 1 図形 13 バイトぶん）。
 * 線分・塗りの範囲、文字の番号、任意色、短い半径、円弧の長さ、部品名は、従来の形（切り替えで戻せる）でだけ
 * 図形の数だけの配列を持ち、詰めた形では下の「まばらな表」で持つ。
 * 値はどちらの形でも同じなので、読むときは entities.ts の関数（entText・entLines など）を通す
 */
export interface SceneEntities {
  count: number;
  kind: Uint8Array;
  /** レイヤ（0〜255） */
  layer: Uint8Array;
  /** Jw_cad の線色番号 */
  pen: Uint16Array;
  /** Jw_cad の線種番号。文字では基点位置を兼ねるので属性表示には使わない */
  style: Uint16Array;
  /** 色番号（パレットの添字） */
  color: Uint16Array;
  /**
   * 実寸に直すときに使うレイヤグループ。ふつうは layer の上位 4 ビットと同じだが、
   * 寸法は寸法線・補助線・寸法値が別のグループに載っていることがあるので、寸法そのもののグループにそろえる
   */
  group: Uint8Array;
  /** 線・寸法の長さ、円・円弧の半径（楕円なら長いほう）、文字の高さ（図面座標） */
  size: Float32Array;

  // ---- 従来の形でだけ持つ欄（図形の数だけ） ----
  /** 部品名（blockNames の添字）。部品の外なら -1 */
  block?: Int32Array;
  lineStart?: Uint32Array;
  lineCount?: Uint32Array;
  /** 三角形単位の範囲 */
  triStart?: Uint32Array;
  triCount?: Uint32Array;
  /** 対応する文字（texts の添字）。寸法線では寸法値の文字。なければ -1 */
  text?: Int32Array;
  /** 円・円弧の短いほうの半径。真円なら size と同じ。ほかの図形では 0 */
  size2?: Float32Array;
  /** 円弧の長さ（図面座標） */
  length?: Float32Array;
  /** 任意色の COLORREF。任意色でなければ -1 */
  rgb?: Int32Array;

  // ---- 詰めた形で持つ欄（既定と違う図形だけ。Key は小さい順の図形の番号、Val はその値） ----
  /** 部品名の区切り：blockAt[k] 番の図形から次の区切りの手前までの部品名が blockVal[k] */
  blockAt?: Uint32Array;
  blockVal?: Int32Array;
  /** 文字のある図形だけ */
  textKey?: Uint32Array;
  textVal?: Int32Array;
  /** 任意色の図形だけ */
  rgbKey?: Uint32Array;
  rgbVal?: Int32Array;
  /** 短い半径が既定（円・円弧は size、ほかは 0）と違う図形だけ（楕円など） */
  size2Key?: Uint32Array;
  size2Val?: Float32Array;
  /** 円弧の長さが 0 でない図形だけ */
  lengthKey?: Uint32Array;
  lengthVal?: Float32Array;
}

/**
 * 図形ごとの属性の表の形の切り替え（段階 5 ウ）。true なら詰めた形、false なら従来の形。
 * Builder を作るときに読む。画面からは Worker への依頼で渡す（Worker では localStorage を読めないので）
 */
export const entityTable = { compact: true };

/**
 * 段階5-6 第2段階：円・円弧の線分を持たない形で作るか。Builder を作るときに読む（画面からは Worker への依頼で渡す）。
 * 最初は「今の持ち方」（false）を既定にし、確かめてから入れる
 */
export const lineTable = { lazy: false };

/** 短い半径の既定：円・円弧は大きさ（真円）と同じ、ほかは 0。詰めた形ではこれと違う図形だけを表に持つ */
export function size2Default(kind: number, size: number): number {
  return kind === KIND.arc || kind === KIND.circle ? size : 0;
}

/** 2x3 アフィン変換 */
export interface Xform {
  a: number; b: number; c: number; d: number; e: number; f: number;
}

export const IDENTITY: Xform = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };

export function apply(t: Xform, x: number, y: number): [number, number] {
  return [t.a * x + t.c * y + t.e, t.b * x + t.d * y + t.f];
}

/** p を適用した後に q を適用する合成変換 */
export function compose(p: Xform, q: Xform): Xform {
  return {
    a: p.a * q.a + p.b * q.c,
    b: p.a * q.b + p.b * q.d,
    c: p.c * q.a + p.d * q.c,
    d: p.c * q.b + p.d * q.d,
    e: p.e * q.a + p.f * q.c + q.e,
    f: p.e * q.b + p.f * q.d + q.f,
  };
}

/** 線分 500 万本 / 三角形 100 万枚を超えたら打ち切る（1.5.0 で線分を 300 万本から上げた。D-153）*/
export const MAX_LINE_FLOATS = 5_000_000 * 4;
export const MAX_TRI_FLOATS = 1_000_000 * 6;
/**
 * 図形 150 万個 / 文字 30 万個 / 部品の展開 20 万回を超えたら打ち切る（1.5.0 で図形を 100 万個から上げた。D-153）。
 * 同じ部品を何度も配置する入れ子は、数 KB のファイルでも展開すると指数的に増え、
 * 線の上限だけでは図形ごとの属性や文字が際限なく積まれて、時間とメモリを使い果たすため
 */
export const MAX_ENTITIES = 1_500_000;
export const MAX_TEXTS = 300_000;
export const MAX_EXPANSIONS = 200_000;
/**
 * 段階 A-1（D-159）：量を数える道具（tools/measure-budget.ts）だけが、上限で切らずに「全部を表示するのに要る量」を数えるために上げる。
 * アプリは変えない（既定は上の上限そのもの）。
 * 段階 A-3（D-163）：kPlan は M の「K の予定」の読み込み（worker が読み込みごとに決める）。入っていれば線分の数（lineFloats）の
 * 代わりに量の予算（budget.ts）で止める。kMaxRows はその端末のテクスチャの大きさの上限（0 なら WebGL2 で必ず使える大きさ）。
 * entitiesHard は図形の数の安全上限（ふつうの図形と展開した部品の中の図形の合計）
 */
export const buildLimits = {
  lineFloats: MAX_LINE_FLOATS, entities: MAX_ENTITIES, kPlan: false, kMaxRows: 0, entitiesHard: MAX_ENTITIES_HARD,
  /** M の予算（budget.ts の値。検査の道具だけが小さくして、予算で切れる所を確かめる） */
  kGpuBytes: GPU_LINE_BUDGET, kCpuBytes: CPU_LINE_BUDGET, kSegments: K_MAX_SEGMENTS,
};

/** 打ち切ったときの警告（図面情報に出す。上限に当たっても実際に欠けた図形が無ければ出さない） */
export const TRUNCATED_WARNING = '図形が多すぎたため、描画データを途中で打ち切りました';
/** 部品の入れ子が深すぎて一部を出さなかったときの警告 */
export const DEEP_WARNING = '部品の入れ子が深すぎるため、一部の部品を表示していません';
/** 図形のデータがこわれていて一部を出さなかったときの警告（作業4、damageReport.on のときだけ） */
export const DAMAGED_WARNING = '図形のデータがこわれているため、一部の図形を表示していません';
/**
 * 年末開発強化 作業4（試作、既定は切）：こわれていて出せなかった JWW の図形を数えて知らせるか。worker が読み込みごとに決める。
 * 切のときは今までどおり、使えない座標の図形と中身の見つからない部品を黙って出さない
 */
export const damageReport = { on: false };
/** 部品の入れ子をたどる深さの上限（これより深い配置は出さない） */
export const MAX_DEPTH = 16;

/** 欠けた図形があれば、図面情報に出す警告 */
export function missingWarnings(m: MissingReport | null): string[] {
  if (!m) return [];
  const out: string[] = [];
  if (m.causes.some((c) => c !== 'depth' && !isDamageCause(c))) out.push(TRUNCATED_WARNING);
  if (m.causes.includes('depth')) out.push(DEEP_WARNING);
  if (m.causes.some(isDamageCause)) out.push(DAMAGED_WARNING);
  return out;
}

/**
 * 座標や大きさとして受け付ける値の上限（図面上の mm）。これを超える値は壊れたファイルのものとして捨てる。
 * 1e9 mm は 1000 km で、縮尺 1/1 で描いた測量座標でも収まる。
 * 途方もない値が範囲に入ると、「全体」や吸着の索引の格子が壊れる
 */
export const MAX_COORD = 1e9;

/**
 * 円弧を折れ線にするときの許容誤差の既定（JWW の図面上の mm）。
 * 弦と弧の最大の隔たりがこれ以内になるように分割数を決める。
 * 吸着は元の式（Scene.curves）で曲線そのものの上に求めるので、この誤差はほぼ描画にだけ出る。
 */
export const ARC_TOLERANCE = 0.02;

/** 許容誤差 tol を満たす分割数。小さな円は粗く、大きな円は細かくなる */
export function arcSegments(radius: number, sweep: number, tol = ARC_TOLERANCE): number {
  const r = Math.abs(radius);
  const abs = Math.abs(sweep);
  if (!(abs > 0)) return 1;
  if (!(r > tol)) return Math.max(3, Math.min(8, Math.ceil(abs / (Math.PI / 2))));
  const step = 2 * Math.acos(Math.max(-1, Math.min(1, 1 - tol / r)));
  if (!(step > 1e-6)) return 720;
  return Math.max(4, Math.min(720, Math.ceil(abs / step)));
}

/** 座標として使える値か（NaN・Infinity と、MAX_COORD を超える途方もない値は使えない） */
function inRange(v: number): boolean {
  return v >= -MAX_COORD && v <= MAX_COORD;
}

/** 4 つとも座標として使える値か。有限なだけでなく、MAX_COORD の内側にあること */
export function finite4(a: number, b: number, c: number, d: number): boolean {
  return inRange(a) && inRange(b) && inRange(c) && inRange(d);
}

/** COLORREF (0x00BBGGRR) を RGB に分解 */
export function colorref(v: number): [number, number, number] {
  return [v & 0xff, (v >> 8) & 0xff, (v >> 16) & 0xff];
}

/** 色番号は Uint16 で持つので、これを超える種類の色は最後の番号にまとめる */
const MAX_COLORS = 65535;

/** 補助線種の線種番号。Jw_cad では印刷されない作図用の線で、画面では補助線色の疎な点線で描く */
export const AUX_LINE_STYLE = 9;
/**
 * 補助線種の線をまとめた色グループの番号（ColorGroup.penColor）。線色によらずここに入れ、
 * 補助線色で描いて、表示・非表示も線色とは別に切り替えられるようにする。線色の並びでは最後に来る
 */
export const AUX_STYLE_PEN = 1000 + AUX_LINE_STYLE;

/** 模様を持てる線種番号の数（0〜63。SXF 線種の 30〜62 まで入る）。これより大きい番号は実線で描く */
export const DASH_STYLES = 64;

/** 形式ごとの線色の決まり。線色番号（形式ごとの番号）から元の色と呼び名を返す */
export interface ColorSource {
  /** 図面に保存されている、その線色の画面色 */
  base(pen: number): [number, number, number];
  /** 色の一覧に出す呼び名 */
  label(pen: number): string;
}

/**
 * 線色番号（と任意色の RGB）ごとに色番号を払い出す。
 * 色番号は描画色の単位、グループは表示・非表示の単位。
 * 任意色（JWW のソリッドの任意色、DXF の真の色）は RGB ごとに別の色番号を持つが、グループは線色番号ひとつにまとめる。
 */
export class Palette {
  private source: ColorSource;
  private byKey = new Map<string, number>();
  private groupByPen = new Map<number, number>();
  readonly rgb: number[] = [];
  readonly entryGroup: number[] = [];
  readonly groups: ColorGroup[] = [];

  constructor(source: ColorSource) {
    this.source = source;
  }

  private groupOf(penColor: number, rgb: [number, number, number]): number {
    const hit = this.groupByPen.get(penColor);
    if (hit !== undefined) return hit;
    const g = this.groups.length;
    this.groups.push({ penColor, label: this.source.label(penColor), rgb, count: 0 });
    this.groupByPen.set(penColor, g);
    return g;
  }

  /**
   * 色番号を返す。custom は任意色（COLORREF）。
   * 呼ぶたびにその色のグループの図形数を 1 増やすかどうかを tally で選ぶ。
   * aux は補助線種の線。線色によらず補助線色（線色 9）で描き、「補助線種」のグループに入れる
   */
  entry(penColor: number, custom?: number, tally = true, aux = false): number {
    const rgb = aux ? this.source.base(9) : custom !== undefined ? colorref(custom) : this.source.base(penColor);
    const key = aux ? 'aux' : custom !== undefined ? `${penColor}:${custom}` : String(penColor);
    let e = this.byKey.get(key);
    if (e === undefined) {
      if (this.entryGroup.length >= MAX_COLORS) {
        e = MAX_COLORS - 1;
      } else {
        e = this.entryGroup.length;
        this.rgb.push(rgb[0], rgb[1], rgb[2]);
        this.entryGroup.push(this.groupOf(aux ? AUX_STYLE_PEN : penColor, rgb));
      }
      this.byKey.set(key, e);
    }
    if (tally) this.groups[this.entryGroup[e]].count++;
    return e;
  }
}

type Typed = Float32Array | Float64Array | Uint8Array | Uint16Array | Uint32Array | Int32Array;

/** 1 つの区切りに入れる要素の数（2 の累乗） */
const CHUNK_BITS = 14;
const CHUNK = 1 << CHUNK_BITS;
const CHUNK_MASK = CHUNK - 1;

/**
 * 伸びる型付き配列。決まった大きさの区切りを継ぎ足して積む（倍々に広げ直さない）。
 * 倍々に広げると、広げるたびに古い配列と新しい配列が同時にあり、使わない余りも最大で半分残る。
 * さらに最後に切り詰めた複製を作るので、大きな図面ではそのぶんメモリの最大が膨らんでいた。
 * 区切りなら余りは最後の 1 つだけで、まとめるとき（trim）も区切りを 1 つずつ写しては手放す
 */
export class Buf<T extends Typed> {
  private chunks: T[] = [];
  /** いま積んでいる区切りと、その中の次の位置（CHUNK なら次の区切りが要る） */
  private tail: T | null = null;
  private pos = CHUNK;
  private n = 0;
  private readonly make: (n: number) => T;

  constructor(make: (n: number) => T) {
    this.make = make;
  }

  /** 積んだ要素の数 */
  get len(): number {
    return this.n;
  }

  push(...vals: number[]): void {
    for (let i = 0; i < vals.length; i++) {
      if (this.pos === CHUNK) {
        this.tail = this.make(CHUNK);
        this.chunks.push(this.tail);
        this.pos = 0;
      }
      this.tail![this.pos++] = vals[i];
    }
    this.n += vals.length;
  }

  /** 1 つ積む（よく呼ぶ所用。push と同じ結果） */
  push1(v: number): void {
    if (this.pos === CHUNK) {
      this.tail = this.make(CHUNK);
      this.chunks.push(this.tail);
      this.pos = 0;
    }
    this.tail![this.pos++] = v;
    this.n++;
  }

  /**
   * 1 つ積む。push1 と同じだが、曲線ごとの欄（持たない形の表）だけが使う別の関数。
   * 線分の欄（push1）と同じ関数を使うと、いろいろな型の配列が 1 か所を通って JS の最適化が効かなくなり、
   * 線分を積むのまで遅くなる（D-135 の調べ）
   */
  pushCol(v: number): void {
    if (this.pos === CHUNK) {
      this.tail = this.make(CHUNK);
      this.chunks.push(this.tail);
      this.pos = 0;
    }
    this.tail![this.pos++] = v;
    this.n++;
  }

  /** 4 つ積む（線分の両端用。push と同じ結果） */
  push4(a: number, b: number, c: number, d: number): void {
    if (this.pos + 4 > CHUNK) {
      this.push(a, b, c, d);
      return;
    }
    const t = this.tail!;
    let p = this.pos;
    t[p++] = a;
    t[p++] = b;
    t[p++] = c;
    t[p++] = d;
    this.pos = p;
    this.n += 4;
  }

  /** i 番目の要素が入っている区切りそのもの（中の位置は i & CHUNK_MASK）。速く読みたい所だけで使う。書き換えない */
  chunkAt(i: number): T {
    return this.chunks[i >>> CHUNK_BITS];
  }

  /** i 番目の要素 */
  get(i: number): number {
    return this.chunks[i >>> CHUNK_BITS][i & CHUNK_MASK];
  }

  /** i 番目の要素を書き換える（積んだ範囲の中だけ） */
  set(i: number, v: number): void {
    this.chunks[i >>> CHUNK_BITS][i & CHUNK_MASK] = v;
  }

  /**
   * 先頭から n 個だけ残す（後ろを取り消す）。
   * 次に積む所の区切りは残しておく。n が区切りのちょうど境目のとき、その先の区切りを捨ててしまうと、
   * 「積んでは取り消す」をくり返す図形（上限のあとの円など）のたびに新しい区切りを作り直すことになり、
   * 読み込みがとても遅くなる（区切りを 200 万回作った図面があった）
   */
  truncate(n: number): void {
    if (n >= this.n) return;
    this.n = n;
    // n < 前の長さなので、n 番目の要素が入っていた区切りは必ずある
    const k = n >>> CHUNK_BITS;
    this.chunks.length = k + 1;
    this.tail = this.chunks[k];
    this.pos = n & CHUNK_MASK;
  }

  /** ちょうどの長さの配列にまとめる。区切りは写すそばから手放す（以後この Buf は空になる） */
  trim(): T {
    const out = this.make(this.n);
    for (let k = 0, at = 0; k < this.chunks.length; k++, at += CHUNK) {
      const c = this.chunks[k];
      out.set(at + CHUNK <= this.n ? c : c.subarray(0, this.n - at), at);
      (this.chunks as (T | null)[])[k] = null;
    }
    this.chunks = [];
    this.tail = null;
    this.pos = CHUNK;
    this.n = 0;
    return out;
  }
}

/**
 * 配列を後ろから取り消して n 個にする（中身は「length = n」と同じ）。
 * iPhone と同じ JavaScriptCore では、大きな配列に「length = n」で縮めると、そのたびに配列の作り直しに近い重い処理が走り、
 * 上限のあとで「積んでは取り消す」をくり返す図面で読み込みがとても遅くなることがあった（D-139 2。PC の jsc で 1 回約 1ms）。
 * 取り消すのは 1 回に数個なので、後ろから 1 つずつ外す
 */
function shrinkTo(a: number[], n: number): void {
  while (a.length > n) a.pop();
}

const f32 = (n: number) => new Float32Array(n);
const u8 = (n: number) => new Uint8Array(n);
const u16 = (n: number) => new Uint16Array(n);
const u32 = (n: number) => new Uint32Array(n);
const i32 = (n: number) => new Int32Array(n);
const f64 = (n: number) => new Float64Array(n);

/** Builder の形式ごとの設定 */
export interface BuilderOptions {
  /** 円弧を折れ線にするときの許容誤差（図面座標） */
  arcTolerance: number;
  /** 線色ごとの実点の半径（用紙上の mm。0 なら画面で決めた大きさ） */
  pointRadius(pen: number): number;
  /** 使えない座標で出さなかった図形を数える（作業4。省けば黙って出さない） */
  countBroken?: boolean;
}

export class Builder {
  linePos = new Buf(f32);
  lineColor = new Buf(u16);
  lineLayer = new Buf(u8);
  lineSnap = new Buf(u8);
  lineEntity = new Buf(u32);
  lineStyle = new Buf(u8);
  lineDist = new Buf(f32);
  dotPos = new Buf(f32);
  dotColor = new Buf(u16);
  dotLayer = new Buf(u8);
  triPos = new Buf(f32);
  triColor = new Buf(u16);
  triLayer = new Buf(u8);
  triEntity = new Buf(u32);
  texts: SceneText[] = [];
  snapPoint = new Buf(f32);
  snapPointLayer = new Buf(u8);
  snapPointColor = new Buf(u16);
  snapPointEntity = new Buf(u32);
  /** 円・円弧・楕円の元の式（Scene.curves と同じ並び） */
  curves: number[] = [];
  /** curves の 1 件ごとの線分の範囲 [最初の線分, 本数, ...]（仮の番号） */
  curveLines: number[] = [];

  // ---- 段階5-6 第2段階：円・円弧の線分を持たない形 ----
  /** 円・円弧の線分を持たない形で作るか（作り始めに lineTable から決める） */
  readonly lazy = lineTable.lazy;
  /** 線分の仮の番号の数（持たなかった円の線分も数える。今の形の線分の数と同じ） */
  private vLen = 0;
  /** 区切りの表 [仮の番号の始まり, 中身]（Scene.segRuns） */
  private segRuns: Buf<Uint32Array> | null = this.lazy ? new Buf(u32) : null;
  /** いま linePos などに積んでいる線分のひと続きが、区切りの表に入っているか */
  private physOpen = false;
  /** 線分を持たなかった曲線の、いちばん後ろの線分の次（仮の番号）。これより前から始まる式は持たない形にしない */
  private lazyEnd = 0;
  /** curveStart で覚えた、曲線を書き始めた所（仮の番号）と、そこまでの図形の長さ（破線の位置） */
  private markAt = -1;
  private markDist = 0;
  /** 曲線ごとの欄（Scene.curveColor など。curves と同じ並び） */
  private cColor: Buf<Uint16Array> | null = this.lazy ? new Buf(u16) : null;
  private cLayer: Buf<Uint8Array> | null = this.lazy ? new Buf(u8) : null;
  private cStyle: Buf<Uint8Array> | null = this.lazy ? new Buf(u8) : null;
  private cSnap: Buf<Uint8Array> | null = this.lazy ? new Buf(u8) : null;
  private cDist: Buf<Float64Array> | null = this.lazy ? new Buf(f64) : null;
  private cBox: Buf<Float32Array> | null = this.lazy ? new Buf(f32) : null;
  /** 線分を持たなかった曲線・確かめて線分のまま持った曲線とその線分の数 */
  lazyCurves = 0;
  /** verifyCurve が求めた、曲線ごとの欄の値（色・レイヤ・線種・吸着の印 3 つ・範囲 4 つ） */
  private readonly vc = new Float64Array(10);
  keptCurves = 0;
  keptLines = 0;
  layerCounts = new Uint32Array(256);
  /** 段階 A-3（M）：K の予定で読むか（作り始めに buildLimits から決める）と、線分を持たない曲線の目印の点の数 */
  readonly kPlan = buildLimits.kPlan && this.lazy;
  private anchors = 0;
  /** 予算を次に調べる仮の番号（それまでは、どの線分を足しても予算に届かないと分かっている） */
  private budgetNext = 0;

  // 図形ごとの属性
  entKind = new Buf(u8);
  entLayer = new Buf(u8);
  entGroup = new Buf(u8);
  entPen = new Buf(u16);
  entStyle = new Buf(u16);
  entColor = new Buf(u16);
  entSize = new Buf(f32);
  /** 表を詰めた形で作るか（作り始めに entityTable から決める） */
  readonly compact = entityTable.compact;
  // 従来の形でだけ使う欄（詰めた形では null）
  entBlock: Buf<Int32Array> | null = this.compact ? null : new Buf(i32);
  entText: Buf<Int32Array> | null = this.compact ? null : new Buf(i32);
  entSize2: Buf<Float32Array> | null = this.compact ? null : new Buf(f32);
  entLength: Buf<Float32Array> | null = this.compact ? null : new Buf(f32);
  entRgb: Buf<Int32Array> | null = this.compact ? null : new Buf(i32);
  /** 線分・塗りの範囲。詰めた形では持たない（図形の順に並んでいないことが分かったときだけ、その場で作って以後は積む） */
  entLineStart: Buf<Uint32Array> | null = this.compact ? null : new Buf(u32);
  entLineCount: Buf<Uint32Array> | null = this.compact ? null : new Buf(u32);
  entTriStart: Buf<Uint32Array> | null = this.compact ? null : new Buf(u32);
  entTriCount: Buf<Uint32Array> | null = this.compact ? null : new Buf(u32);
  // 詰めた形の、既定と違う図形だけの表
  private blockAt = new Buf(u32);
  private blockVal = new Buf(i32);
  private lastBlock = NaN;
  private textMap = new Map<number, number>();
  private rgbKey = new Buf(u32);
  private rgbVal = new Buf(i32);
  private size2Key = new Buf(u32);
  private size2Val = new Buf(f32);
  private lengthKey = new Buf(u32);
  private lengthVal = new Buf(f32);
  /** いま書き出している図形の、最初の線分・三角形 */
  private curLineStart = 0;
  private curTriStart = 0;
  /** 図形を書き始めて、まだ閉じていない */
  private open = false;
  /** 上限で寸法線が 1 本も出なかった寸法（詰めた形で、寸法値に印を付けるため） */
  private lostDimNone: number[] = [];
  blockNames: string[] = [];
  private blockIndex = new Map<number | string, number>();
  /** いま書き出している図形の番号 */
  private cur = 0;
  /** いま書き出している図形の線種と、その図形の始まりから数えた線分の長さの合計（破線の模様をつなげるため） */
  private curStyle = 0;
  private curDist = 0;

  minX = Infinity; minY = Infinity; maxX = -Infinity; maxY = -Infinity;
  /** 壊れたファイルで際限なく膨らむのを防ぐための打ち切り（立てるのは cut で） */
  truncated = false;
  /** 最初に打ち切りの印を立てた上限 */
  private truncCause: MissingCause | null = null;
  /** 図形を欠かした回数（線分・三角形を捨てた、部品を出さなかった） */
  private lost = 0;
  private causes: MissingCause[] = [];
  /** ファイルの途中までしか読めなかった（作業4。buildScene が入れる） */
  cutoff: JwwCut | null = null;
  /**
   * 作業4：0 より大きいあいだに書き出す図形は、描くが吸着させない（座標を確かめられない図形）。
   * 吸着点と曲線の式を積まず、線分の吸着の印を消す。部品の入れ子で重ねて呼べるよう、数で持つ
   */
  muted = 0;
  /** muted のあいだに書き出した図形の番号（小さい順） */
  readonly unsure: number[] = [];
  private none: Partial<Record<MissingKind, number>> = {};
  private part: Partial<Record<MissingKind, number>> = {};
  private deep = 0;
  /** どの図形にも数えられなかった欠けの数 */
  private orphan = 0;
  /** いま書き出している図形を書き始めたときの lost と、吸着点・曲線の式の数（何も出なかった図形の吸着点を取り消す） */
  private curLost = 0;
  private curSnap = 0;
  private curCurves = 0;
  private curCurveLines = 0;
  /** 上限で出なかった寸法線の線分と、その寸法の図形の番号 */
  private lostDims: number[] = [];
  private lostDimEnts: number[] = [];
  /** いちばん外側の図形を書き出している入れ子の深さと、書き始めたときの lost・drawn */
  private itemDepth = 0;
  private itemLost = 0;
  private itemDrawn = 0;
  /** 図形の一覧を展開した回数（いちばん外側と、部品を配置するたびのその中身） */
  expanded = 0;
  /** 展開した部品の配置の数（図面情報に出す。寸法の部品・SXF の部分図は入れない） */
  placed = 0;

  readonly palette: Palette;
  private readonly options: BuilderOptions;

  constructor(palette: Palette, options: BuilderOptions) {
    this.palette = palette;
    this.options = options;
  }

  /** 実点を描く半径（用紙上の mm）。0 なら画面で決めた大きさ */
  pointRadius(penColor: number): number {
    return this.options.pointRadius(penColor);
  }

  /** 円弧を折れ線にするときの分割数（形式ごとの許容誤差で） */
  arcSegments(radius: number, sweep: number): number {
    return arcSegments(radius, sweep, this.options.arcTolerance);
  }

  /** 部品名の番号。key は形式ごとの部品の見分け（JWW は定義番号、DXF は名前）。name は初めてのときだけ呼ぶ */
  blockOf(key: number | string, name: () => string): number {
    const hit = this.blockIndex.get(key);
    if (hit !== undefined) return hit;
    const i = this.blockNames.length;
    this.blockNames.push(name());
    this.blockIndex.set(key, i);
    return i;
  }

  /**
   * 図形をひとつ書き始める。以後の線分・三角形・文字はこの図形に属する。
   * group は実寸に直すときのレイヤグループ（寸法以外はレイヤのグループそのもの）
   */
  begin(
    kind: number, pen: number, style: number, layer: number, color: number, block: number,
    rgb = -1, group = layer >> 4,
  ): number {
    // 上限に達したら打ち切りの印だけ立てる（書き始めた図形は閉じられるよう、ここでは積む。以後の部品は展開しない）。
    // 印を立てただけでは何も欠けていない。欠けたかどうかは、出さなかった所で lose・skip を呼んで数える
    if (this.entKind.len >= buildLimits.entities) this.cut('entities');
    else if (this.texts.length >= MAX_TEXTS) this.cut('texts');
    // 閉じないまま次の図形を書き始めた（図形の順に線分が並ぶ前提が崩れる）なら、範囲の欄を持つ形に切り替える
    if (this.open && !this.entLineStart) this.keepRanges();
    this.cur = this.entKind.len;
    if (this.muted > 0) this.unsure.push(this.cur);
    this.open = true;
    this.curLineStart = this.vLen;
    this.curTriStart = this.triEntity.len;
    this.curLost = this.lost;
    this.curSnap = this.snapPoint.len;
    this.curCurves = this.curves.length;
    this.curCurveLines = this.curveLines.length;
    // ソリッドの線種番号は円ソリッドの種類なので、線（円周ソリッド）は実線で描く。
    // 模様の表にない番号（壊れたファイルの大きな値など）も実線にする（下位の桁だけで別の線種や実点の印に化けないように）
    this.curStyle = kind !== KIND.solid && style > 0 && style < DASH_STYLES ? style : 0;
    this.curDist = 0;
    this.entKind.push(kind);
    this.entLayer.push(layer);
    this.entGroup.push(group);
    this.entPen.push(pen);
    this.entStyle.push(style);
    this.entColor.push(color);
    this.entLineStart?.push(this.curLineStart);
    this.entTriStart?.push(this.curTriStart);
    if (this.compact) {
      if (!Object.is(block, this.lastBlock)) {
        this.blockAt.push(this.cur);
        this.blockVal.push(block);
        this.lastBlock = block;
      }
      if (rgb !== -1) {
        this.rgbKey.push(this.cur);
        this.rgbVal.push(rgb);
      }
    } else {
      this.entBlock!.push(block);
      this.entText!.push(-1);
      this.entRgb!.push(rgb);
    }
    this.layerCounts[layer]++;
    return this.cur;
  }

  /** 書き始めた図形を閉じる */
  end(size = 0, length = 0, size2 = 0): void {
    const i = this.cur;
    this.open = false;
    const lines = this.vLen - this.curLineStart;
    const tris = this.triEntity.len - this.curTriStart;
    if (this.lost !== this.curLost && lines === 0 && tris === 0) {
      // 上限で線も塗りも 1 つも出なかった図形（線の出ない円など）は、吸着点と曲線の式も取り消す。
      // 見えない所に吸着しないように。一部でも出た図形は今までどおり吸着する
      this.snapPoint.truncate(this.curSnap);
      this.snapPointLayer.truncate(this.curSnap / 2);
      this.snapPointColor.truncate(this.curSnap / 2);
      this.snapPointEntity.truncate(this.curSnap / 2);
      shrinkTo(this.curves, this.curCurves);
      shrinkTo(this.curveLines, this.curCurveLines);
      if (this.lazy) {
        const k = this.curCurves / CURVE_STRIDE;
        this.cColor!.truncate(k);
        this.cLayer!.truncate(k);
        this.cStyle!.truncate(k);
        this.cSnap!.truncate(k * 3);
        this.cDist!.truncate(k);
        this.cBox!.truncate(k * 4);
      }
    }
    this.entLineCount?.push(lines);
    this.entTriCount?.push(tris);
    this.entSize.push(size);
    if (this.compact) {
      // 既定と違うときだけ表に入れる（Float32 に入れたときの値で比べる。-0 と 0 も見分ける）。
      // 番号は大きさ（entSize）の何番目に積んだかで持つ（閉じずに次へ進んだ図形があっても、従来の形と同じ行に並ぶ）
      const row = this.entSize.len - 1;
      if (!Object.is(Math.fround(size2), Math.fround(size2Default(this.entKind.get(row), Math.fround(size))))) {
        this.size2Key.push(row);
        this.size2Val.push(size2);
      }
      if (!Object.is(Math.fround(length), 0)) {
        this.lengthKey.push(row);
        this.lengthVal.push(length);
      }
      if (lines === 0 && this.lostDimEnts.length > 0 && this.lostDimEnts[this.lostDimEnts.length - 1] === i) {
        this.lostDimNone.push(i);
      }
    } else {
      this.entSize2!.push(size2);
      this.entLength!.push(length);
    }
  }

  /** 図形 e に対応する文字（texts の添字）を決める */
  setText(e: number, index: number): void {
    if (this.entText) this.entText.set(e, index);
    else if (index === -1) this.textMap.delete(e);
    else this.textMap.set(e, index);
  }

  /** 図形 e に対応する文字（なければ -1） */
  textOf(e: number): number {
    return this.entText ? this.entText.get(e) : this.textMap.get(e) ?? -1;
  }

  /**
   * 詰めた形で作っている途中で、線分・塗りが図形の順に並ぶ前提が崩れそうになったとき、
   * それまでの図形の範囲を線分ごとの図形の番号から作り、以後は従来どおり範囲の欄を積む。
   * ここまでは前提どおりに積んできたので、求めた範囲は従来の形と同じになる
   */
  private keepRanges(): void {
    const begun = this.entKind.len;
    const ended = this.open ? begun - 1 : begun;
    const ls = new Buf(u32), lc = new Buf(u32), ts = new Buf(u32), tc = new Buf(u32);
    const walk = (get: (p: number) => number, n: number, start: Buf<Uint32Array>, count: Buf<Uint32Array>): void => {
      let p = 0;
      for (let e = 0; e < begun; e++) {
        while (p < n && get(p) < e) p++;
        const s0 = p;
        while (p < n && get(p) === e) p++;
        start.push(s0);
        if (e < ended) count.push(p - s0);
      }
    };
    // 線分は仮の番号で（持たない円の線分は、その円の図形の番号）
    walk(this.lazy ? this.virtualEntity() : (p) => this.lineEntity.get(p), this.vLen, ls, lc);
    walk((p) => this.triEntity.get(p), this.triEntity.len, ts, tc);
    this.entLineStart = ls;
    this.entLineCount = lc;
    this.entTriStart = ts;
    this.entTriCount = tc;
  }

  /**
   * 仮の番号 p の線分の図形の番号を返す関数（p は増える順に呼ぶ。区切りの表を前から読み進める）。
   * keepRanges でだけ使う
   */
  private virtualEntity(): (p: number) => number {
    const runs = this.segRuns!;
    const nr = runs.len >> 1;
    let r = 0;
    return (p: number): number => {
      while (r + 1 < nr && runs.get((r + 1) * 2) <= p) r++;
      const code = runs.get(r * 2 + 1);
      return code & 1 ? this.curves[(code >>> 1) * CURVE_STRIDE] : this.lineEntity.get((code >>> 1) + (p - runs.get(r * 2)));
    };
  }

  /** 閉じていない図形に線分・三角形を足す前に呼ぶ（前提が崩れるなら範囲の欄を持つ形に切り替える） */
  private checkOpen(): void {
    if (!this.open && !this.entLineStart) this.keepRanges();
  }

  track(x: number, y: number): void {
    // 捨てた座標（NaN・Infinity・途方もない値）は範囲にも入れない（点は捨てたあとも呼ばれる）
    if (!finite4(x, y, 0, 0)) return;
    if (x < this.minX) this.minX = x;
    if (y < this.minY) this.minY = y;
    if (x > this.maxX) this.maxX = x;
    if (y > this.maxY) this.maxY = y;
  }

  /** snap は true なら直線（両端と真ん中に吸着）、false なら吸着しない、数なら SNAP_FLAG のビット */
  addSegment(
    x1: number, y1: number, x2: number, y2: number,
    color: number, layer: number, snap: boolean | number,
  ): void {
    // 壊れたファイルでは座標が NaN や Infinity になりうる。
    // そのまま入れると範囲計算も索引も総崩れになるので、ここで落とす。
    if (!finite4(x1, y1, x2, y2)) { this.loseBroken(); return; }
    // 上限は仮の番号の数で見る（持たない円の線分も数える。切れる所は今の形と同じ）。
    // M の K の予定なら、線分の数の代わりに量の予算で見る（段階 A-3。予算を超える線分は作る前に止める）
    const over = this.kPlan ? this.overBudget() : this.vLen * 4 >= buildLimits.lineFloats;
    if (over) {
      const cause: MissingCause = this.kPlan ? 'budget' : 'lines';
      this.cut(cause);
      this.lose(cause);
      // 寸法線は、累進寸法の列が欠けた寸法とつながっているかを見分けるために位置だけ覚えておく
      if (this.entKind.get(this.cur) === KIND.dim) {
        this.lostDims.push(x1, y1, x2, y2, this.entGroup.get(this.cur));
        this.lostDimEnts.push(this.cur);
      }
      return;
    }
    this.checkOpen();
    if (this.segRuns && !this.physOpen) {
      // 線分を持つひと続きの始まり（仮の番号・実の番号）を区切りの表に入れる
      this.segRuns.pushCol(this.vLen);
      this.segRuns.pushCol(this.lineLayer.len * 2);
      this.physOpen = true;
    }
    this.vLen++;
    this.linePos.push4(x1, y1, x2, y2);
    this.lineColor.push1(color);
    this.lineLayer.push1(layer);
    this.lineSnap.push1(this.muted > 0 ? 0 : snap === true ? SNAP_LINE : snap === false ? 0 : snap);
    this.lineEntity.push1(this.cur);
    // 線種は begin で受け取った図形のもの。長さは同じ図形の中で続けて数える
    this.lineStyle.push1(this.curStyle);
    this.lineDist.push1(this.curDist);
    this.curDist += Math.hypot(x2 - x1, y2 - y1);
    this.track(x1, y1);
    this.track(x2, y2);
  }

  addTriangle(
    x1: number, y1: number, x2: number, y2: number, x3: number, y3: number,
    color: number, layer: number,
  ): void {
    if (!finite4(x1, y1, x2, y2) || !finite4(x3, y3, 0, 0)) { this.loseBroken(); return; }
    if (this.triPos.len >= MAX_TRI_FLOATS) { this.cut('tris'); this.lose('tris'); return; }
    this.checkOpen();
    this.triPos.push(x1, y1, x2, y2, x3, y3);
    this.triColor.push(color, color, color);
    this.triLayer.push(layer, layer, layer);
    this.triEntity.push(this.cur);
    this.track(x1, y1);
    this.track(x2, y2);
    this.track(x3, y3);
  }

  addPoint(x: number, y: number, layer: number, color: number): void {
    if (!finite4(x, y, 0, 0) || this.muted > 0) return;
    this.snapPoint.push(x, y);
    this.snapPointLayer.push(layer);
    this.snapPointColor.push(color);
    this.snapPointEntity.push(this.cur);
  }

  /** いま積んである線分の数（仮の番号。曲線の式に線分の範囲を持たせるときの始まり） */
  get lineCount(): number {
    return this.vLen;
  }

  /**
   * 曲線（ふくらみの弧など、図形の途中から始まる式）を書き始める所。lineCount と同じ値を返し、
   * そこまでの図形の長さ（破線の位置）も覚えておく（線分を持たない形で、その曲線の破線の位置を作り直すため）
   */
  curveStart(): number {
    this.markAt = this.vLen;
    this.markDist = this.curDist;
    return this.vLen;
  }

  /**
   * いま書き出している図形（円・円弧）の元の式を残す。式が壊れていれば残さない（吸着は折れ線のまま）。
   * from はこの式で描いた最初の線分（省けば図形の最初の線分）。from から今までの線分がこの式のもの
   */
  addCurve(
    cx: number, cy: number, ux: number, uy: number, vx: number, vy: number, start: number, sweep: number,
    from = this.curLineStart,
  ): void {
    if (this.muted > 0) return;
    const v = [cx, cy, ux, uy, vx, vy, start, sweep];
    if (!v.every(Number.isFinite)) return;
    // M の K の予定で、予算に当たって線分が 1 本も出なかった式は残さない（描かず吸着もしない式で、曲線の表を予算の外へ増やさない）
    if (this.kPlan && this.truncated && this.vLen === from) return;
    if (!(Math.abs(ux * vy - uy * vx) > 1e-9 * (ux * ux + uy * uy + vx * vx + vy * vy))) return;
    this.curves.push(this.cur, ...v);
    this.curveLines.push(from, this.vLen - from);
    if (this.lazy) this.tryLazy(from);
  }

  /**
   * 段階5-6 第2段階：いま足した式（curves の最後の 1 件）の線分を、元の式から作り直して 1 ビットも違わなければ、
   * 線分を持たない形にする（積んだ線分を取り消し、区切りの表に「曲線」として入れる）。違えば今までどおり線分で持つ。
   * 線分のまま持つのは：作り直しが 1 ビットでも違う（位置・破線の位置）、上限などで欠けた（途中で切れた）、
   * 範囲がほかの式と重なる、図形の始まりでも curveStart の所でもない所から始まる、
   * 色・レイヤ・線種・図形の番号・吸着の印が途中で変わる
   */
  private tryLazy(from: number): void {
    const k = this.curves.length / CURVE_STRIDE - 1;
    const cnt = this.vLen - from;
    const dist0 = from === this.curLineStart ? 0 : from === this.markAt ? this.markDist : NaN;
    const pBase = this.lineLayer.len - cnt;
    // M の K の予定では、持たない形にすると目印の点が増える。それで予算を超えるなら、その曲線は線分のまま持つ（量はもう予算に入れてある）
    const kAnchors = this.kPlan ? this.curveAnchors(k, cnt) : 0;
    const ok = cnt >= 1 && this.lost === this.curLost && from >= this.lazyEnd && this.physOpen
      && pBase >= 0 && Number.isFinite(dist0) && this.verifyCurve(k, pBase, cnt, dist0)
      && (!this.kPlan || !this.budgetAfterLazy(cnt, kAnchors));
    // 欄はどの式にも積む（線分のまま持つ式は 0。持たない式は verifyCurve が求めた値）
    const v = this.vc;
    if (ok) {
      this.cColor!.pushCol(v[0]);
      this.cLayer!.pushCol(v[1]);
      this.cStyle!.pushCol(v[2]);
      this.cSnap!.pushCol(v[3]);
      this.cSnap!.pushCol(v[4]);
      this.cSnap!.pushCol(v[5]);
      this.cDist!.pushCol(dist0);
      this.cBox!.pushCol(v[6]);
      this.cBox!.pushCol(v[7]);
      this.cBox!.pushCol(v[8]);
      this.cBox!.pushCol(v[9]);
    } else {
      this.cColor!.pushCol(0);
      this.cLayer!.pushCol(0);
      this.cStyle!.pushCol(0);
      this.cSnap!.pushCol(0);
      this.cSnap!.pushCol(0);
      this.cSnap!.pushCol(0);
      this.cDist!.pushCol(0);
      this.cBox!.pushCol(0);
      this.cBox!.pushCol(0);
      this.cBox!.pushCol(0);
      this.cBox!.pushCol(0);
      if (cnt >= 1) { this.keptCurves++; this.keptLines += cnt; }
      return;
    }
    // 積んだ線分を取り消す（この式の分だけ。前の線分のひと続きは残す）
    this.linePos.truncate(pBase * 4);
    this.lineColor.truncate(pBase);
    this.lineLayer.truncate(pBase);
    this.lineSnap.truncate(pBase);
    this.lineEntity.truncate(pBase);
    this.lineStyle.truncate(pBase);
    this.lineDist.truncate(pBase);
    const runs = this.segRuns!;
    const last = runs.len - 2;
    if (runs.get(last) === from) runs.set(last + 1, k * 2 + 1);
    else { runs.pushCol(from); runs.pushCol(k * 2 + 1); }
    this.physOpen = false;
    this.lazyEnd = this.vLen;
    this.lazyCurves++;
    this.anchors += kAnchors;
  }

  /** 式 k を cnt 本の線分で描いたときの目印の点の数（K の表と同じ式） */
  private curveAnchors(k: number, cnt: number): number {
    const c = this.curves, o = k * CURVE_STRIDE;
    return anchorsOf(Math.max(Math.hypot(c[o + 3], c[o + 4]), Math.hypot(c[o + 5], c[o + 6])), Math.abs(c[o + 8]), cnt);
  }

  /** 今の曲線（線分 cnt 本）を持たない形にすると、目印の点が a 個増えて予算を超えるか（区切りも 1 つ増えるとして見る） */
  private budgetAfterLazy(cnt: number, a: number): boolean {
    const n = this.vLen;
    const lines = this.lineLayer.len - cnt;
    const runs = (this.segRuns ? this.segRuns.len >> 1 : 0) + 1;
    const curves = this.curves.length / CURVE_STRIDE;
    const anchors = this.anchors + a;
    const maxRows = buildLimits.kMaxRows > 0 ? buildLimits.kMaxRows : MIN_TEX_ROWS;
    return cpuLineBytes(n, lines, runs, curves) > buildLimits.kCpuBytes
      || kAllocBytes(n, lines, runs, curves, anchors) > buildLimits.kGpuBytes
      || kMaxRows(n, lines, runs, curves, anchors) > maxRows;
  }

  /**
   * 段階 A-3（M）：次の線分を足すと予算を超えるか（budget.ts の 4 つ）。足す線分 1 本で増えうる量（実の線分・区切り・曲線の式・
   * 目印の点）を先に入れて調べるので、出来上がった表は必ず予算の中。遠い所では 4096 本ぶんの余裕を見て、
   * 予算に近づくまで調べるのを省く
   */
  private overBudget(): boolean {
    if (this.vLen < this.budgetNext) return false;
    const STEP = 4096;
    if (!this.budgetUsed(STEP)) {
      this.budgetNext = this.vLen + STEP;
      return false;
    }
    if (this.budgetUsed(1)) return true;
    this.budgetNext = this.vLen + 1;
    return false;
  }

  /** いまの量に、線分を m 本足したときに増えうる量を足して、予算を超えるか */
  private budgetUsed(m: number): boolean {
    const n = this.vLen + m;
    const lines = this.lineLayer.len + m;
    // 曲線を閉じるとき（addCurve・tryLazy）に区切り・式が 1 つずつ増えうるので、その分も入れる。
    // 目印の点は tryLazy が持たない形にする前に自分で予算を見る（超えるならその曲線は線分のまま）
    const runs = (this.segRuns ? this.segRuns.len >> 1 : 0) + m + 1;
    const curves = this.curves.length / CURVE_STRIDE + m + 1;
    const anchors = this.anchors;
    const maxRows = buildLimits.kMaxRows > 0 ? buildLimits.kMaxRows : MIN_TEX_ROWS;
    return n > buildLimits.kSegments
      || cpuLineBytes(n, lines, runs, curves) > buildLimits.kCpuBytes
      || kAllocBytes(n, lines, runs, curves, anchors) > buildLimits.kGpuBytes
      || kMaxRows(n, lines, runs, curves, anchors) > maxRows;
  }

  /** 図形の数が安全上限（ふつうの図形と展開した部品の中の図形の合計、D-163）に達した。これより後の図形は出さない */
  get entityFull(): boolean {
    return this.entKind.len >= buildLimits.entitiesHard;
  }

  /**
   * 式 k の線分 cnt 本（実の番号 pBase から）を元の式から作り直し、積んだ値と 1 ビットも違わないかを確かめる。
   * 同じなら曲線ごとの欄（色・レイヤ・線種・吸着の印・破線の始まり・範囲）を埋めて true。
   * 点は c + u·cosθ + v·sinθ、θ = 開始角 + (円弧角 × s) ÷ 本数（読み込みで折るときと同じ式）。
   * 破線の位置は、始まりの長さ dist0（倍精度）に、作り直した点のあいだの長さを順に足したもの（addSegment と同じ足し方）
   */
  private verifyCurve(k: number, pBase: number, cnt: number, dist0: number): boolean {
    const c = this.curves, o = k * CURVE_STRIDE;
    const ent = c[o], cx = c[o + 1], cy = c[o + 2], ux = c[o + 3], uy = c[o + 4], vx = c[o + 5], vy = c[o + 6];
    const st = c[o + 7], sw = c[o + 8];
    const pos = this.linePos, col = this.lineColor, lay = this.lineLayer, snp = this.lineSnap;
    const en = this.lineEntity, sty = this.lineStyle, dst = this.lineDist;
    const c0 = col.get(pBase), l0 = lay.get(pBase), y0 = sty.get(pBase);
    const sFirst = snp.get(pBase), sLast = snp.get(pBase + cnt - 1), sMid = cnt > 2 ? snp.get(pBase + 1) : 0;
    // θ は折るときと同じ式で（s = 0 も st + (sw × 0) ÷ cnt。-0 の扱いまで同じにする）
    const th0 = st + (sw * 0) / cnt;
    let ax = cx + ux * Math.cos(th0) + vx * Math.sin(th0);
    let ay = cy + uy * Math.cos(th0) + vy * Math.sin(th0);
    let d = dist0;
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    const last = pBase + cnt - 1;
    if ((pBase >>> CHUNK_BITS) === (last >>> CHUNK_BITS) && ((pBase * 4) >>> CHUNK_BITS) === ((last * 4 + 3) >>> CHUNK_BITS)) {
      // 速い道（D-135）：この式の線分がどの欄でも 1 つの区切りに収まるときは、区切りの配列をじかに読む。
      // 比べる値・作り直す式・足す順は下の道とまったく同じ（1 ビットの確かめはそのまま）
      const o1 = pBase & CHUNK_MASK, o4 = (pBase * 4) & CHUNK_MASK;
      const PA = pos.chunkAt(pBase * 4), CA = col.chunkAt(pBase), LA = lay.chunkAt(pBase), SA = snp.chunkAt(pBase);
      const EA = en.chunkAt(pBase), YA = sty.chunkAt(pBase), DA = dst.chunkAt(pBase);
      for (let s = 0; s < cnt; s++) {
        const q = o1 + s, q4 = o4 + s * 4;
        if (EA[q] !== ent || CA[q] !== c0 || LA[q] !== l0 || YA[q] !== y0) return false;
        const want = s === 0 ? sFirst : s === cnt - 1 ? sLast : sMid;
        if (SA[q] !== want) return false;
        const th = st + (sw * (s + 1)) / cnt;
        const cs = Math.cos(th), sn = Math.sin(th);
        const bx = cx + ux * cs + vx * sn;
        const by = cy + uy * cs + vy * sn;
        const fx1 = Math.fround(ax), fy1 = Math.fround(ay), fx2 = Math.fround(bx), fy2 = Math.fround(by);
        if (!Object.is(PA[q4], fx1) || !Object.is(PA[q4 + 1], fy1) || !Object.is(PA[q4 + 2], fx2) || !Object.is(PA[q4 + 3], fy2)) return false;
        if (!Object.is(DA[q], Math.fround(d))) return false;
        d += Math.hypot(bx - ax, by - ay);
        if (fx1 < minX) minX = fx1;
        if (fx1 > maxX) maxX = fx1;
        if (fy1 < minY) minY = fy1;
        if (fy1 > maxY) maxY = fy1;
        if (fx2 < minX) minX = fx2;
        if (fx2 > maxX) maxX = fx2;
        if (fy2 < minY) minY = fy2;
        if (fy2 > maxY) maxY = fy2;
        ax = bx;
        ay = by;
      }
    } else for (let s = 0; s < cnt; s++) {
      const p = pBase + s;
      if (en.get(p) !== ent || col.get(p) !== c0 || lay.get(p) !== l0 || sty.get(p) !== y0) return false;
      const want = s === 0 ? sFirst : s === cnt - 1 ? sLast : sMid;
      if (snp.get(p) !== want) return false;
      const th = st + (sw * (s + 1)) / cnt;
      const cs = Math.cos(th), sn = Math.sin(th);
      const bx = cx + ux * cs + vx * sn;
      const by = cy + uy * cs + vy * sn;
      const fx1 = Math.fround(ax), fy1 = Math.fround(ay), fx2 = Math.fround(bx), fy2 = Math.fround(by);
      if (!Object.is(pos.get(p * 4), fx1) || !Object.is(pos.get(p * 4 + 1), fy1)
        || !Object.is(pos.get(p * 4 + 2), fx2) || !Object.is(pos.get(p * 4 + 3), fy2)) return false;
      if (!Object.is(dst.get(p), Math.fround(d))) return false;
      d += Math.hypot(bx - ax, by - ay);
      if (fx1 < minX) minX = fx1;
      if (fx1 > maxX) maxX = fx1;
      if (fy1 < minY) minY = fy1;
      if (fy1 > maxY) maxY = fy1;
      if (fx2 < minX) minX = fx2;
      if (fx2 > maxX) maxX = fx2;
      if (fy2 < minY) minY = fy2;
      if (fy2 > maxY) maxY = fy2;
      ax = bx;
      ay = by;
    }
    // 曲線ごとの欄に入れる値（tryLazy が積む。破線の始まりは dist0 のまま）
    const v = this.vc;
    v[0] = c0;
    v[1] = l0;
    v[2] = y0;
    v[3] = sFirst;
    v[4] = sMid;
    v[5] = sLast;
    v[6] = minX;
    v[7] = minY;
    v[8] = maxX;
    v[9] = maxY;
    return true;
  }

  /** 仮の番号の数（今の形の線分の数と同じ） */
  get virtualLines(): number {
    return this.vLen;
  }

  /** 段階5-6 第2段階の表（線分を持たない曲線が 1 つも無ければ null。そのときは今の形と同じ） */
  lazyColumns(): Partial<Scene> | null {
    if (!this.lazy) return null;
    const stats = { lazy: this.lazyCurves, kept: this.keptCurves, keptLines: this.keptLines };
    if (this.lazyCurves === 0) {
      return { curveKeep: stats };
    }
    const runs = this.segRuns!.trim();
    const n = this.vLen;
    // 64 本ごとの目次：仮の番号 j × 64 が入る区切り
    const index = new Uint32Array(Math.ceil(n / 64));
    const nr = runs.length >> 1;
    let r = 0;
    for (let j = 0; j < index.length; j++) {
      const at = j * 64;
      while (r + 1 < nr && runs[(r + 1) * 2] <= at) r++;
      index[j] = r;
    }
    return {
      segRuns: runs,
      segIndex: index,
      segCount: n,
      curveColor: this.cColor!.trim(),
      curveLayer: this.cLayer!.trim(),
      curveStyle: this.cStyle!.trim(),
      curveSnap: this.cSnap!.trim(),
      curveDist: this.cDist!.trim(),
      curveBox: this.cBox!.trim(),
      curveKeep: stats,
    };
  }

  /** 打ち切りの印を立てる。cause は当たった上限（最初のものを覚える） */
  cut(cause: MissingCause): void {
    this.truncated = true;
    if (!this.truncCause) this.truncCause = cause;
  }

  /** 図形の一部を出さなかった（線分・三角形を捨てた、部品の中身を展開しなかった）。cause を省けば打ち切った上限 */
  lose(cause: MissingCause = this.truncCause ?? 'entities'): void {
    this.lost++;
    if (this.itemDepth === 0) this.orphan++;
    if (!this.causes.includes(cause)) this.causes.push(cause);
  }

  /** 使えない座標の線分・三角形・点・文字を出さなかった（作業4。数えない設定なら何もしない） */
  loseBroken(): void {
    if (this.options.countBroken) this.lose('broken');
  }

  /**
   * いま書き出している寸法の寸法線が、使えない座標で出なかった（作業4）。数字だけが残る寸法に印を付け、分かっている端の位置を覚える。
   * 分からない端は NaN（両方とも分からなければ、位置は覚えない）
   */
  brokenDim(p: readonly [number, number] | null, q: readonly [number, number] | null): void {
    this.lostDimEnts.push(this.cur);
    const a = p ?? q;
    if (a) this.lostDims.push(a[0], a[1], NaN, NaN, this.entGroup.get(this.cur));
  }

  /** 座標を確かめられない寸法（作業4）。累進寸法には使わないので、つながる列に「一部欠け」と出せるよう位置を覚える */
  doubtDim(x1: number, y1: number, x2: number, y2: number): void {
    if (finite4(x1, y1, x2, y2)) this.lostDims.push(x1, y1, x2, y2, this.entGroup.get(this.cur));
  }

  /**
   * 図形を n 個まるごと出さなかった。いちばん外側なら種類ごとに数え、
   * 外側の図形（部品の配置など）を書き出している途中なら、その図形が欠けたことにする
   */
  skip(kind: MissingKind, n: number, cause: MissingCause = this.truncCause ?? 'entities'): void {
    if (n <= 0) return;
    this.lose(cause);
    if (this.itemDepth > 0) return;
    this.orphan--;
    this.none[kind] = (this.none[kind] ?? 0) + n;
  }

  /** 入れ子が深すぎて、部品の配置を n 個出さなかった */
  skipDeep(n: number): void {
    if (n <= 0) return;
    this.deep += n;
    this.skip('block', n, 'depth');
  }

  /** 画面に出したものの量（線分・三角形・文字・丸の数の和。増えたかどうかだけを見る。吸着点は見えないので入れない） */
  private get drawn(): number {
    return this.vLen * 4 + this.triPos.len + this.texts.length + this.dotPos.len;
  }

  /** いちばん外側の図形（部品の配置・寸法も 1 つ）を書き出し始める。入れ子で呼んでもよい（外側だけを数える） */
  itemStart(): void {
    if (this.itemDepth++ > 0) return;
    this.itemLost = this.lost;
    this.itemDrawn = this.drawn;
  }

  /** itemStart で始めた図形を閉じる。途中で欠けていれば、何か出たかどうかで「一部だけ」か「まったく出ない」に数える */
  itemEnd(kind: MissingKind): void {
    if (--this.itemDepth > 0 || this.lost === this.itemLost) return;
    const into = this.drawn !== this.itemDrawn ? this.part : this.none;
    into[kind] = (into[kind] ?? 0) + 1;
  }

  /** 上限で出なかった寸法線の線分（無ければ null） */
  lostDimLines(): Float32Array | null {
    return this.lostDims.length ? Float32Array.from(this.lostDims) : null;
  }

  /** 寸法線が 1 本も出なかった寸法の値に、数字だけが残っている印を付ける（finishScene から） */
  markLostDimTexts(): void {
    // 範囲の欄を持っていれば従来どおりそこから、詰めた形では閉じたときに覚えた「寸法線が 1 本も出なかった寸法」から
    const count = this.entLineCount;
    for (const e of count ? this.lostDimEnts : this.lostDimNone) {
      if (count && count.get(e) !== 0) continue;
      const ti = this.textOf(e);
      if (ti >= 0 && this.texts[ti]) this.texts[ti].lost = true;
    }
  }

  /** 実際に欠けた図形の数え。何も欠けていなければ null（上限に当たっただけなら null） */
  missingReport(): MissingReport | null {
    if (this.lost === 0 && !this.cutoff) return null;
    const m: MissingReport = {
      none: { ...this.none }, part: { ...this.part }, deep: this.deep, causes: [...this.causes], uncounted: this.orphan > 0,
    };
    if (this.cutoff) {
      m.causes.unshift('cutoff');
      m.cut = this.cutoff;
    }
    return m;
  }

  /** 表の、形によって違う欄をまとめる（以後このための Buf は空になる） */
  tableColumns(): Partial<SceneEntities> {
    const out: Partial<SceneEntities> = {};
    if (this.entLineStart && this.entLineCount && this.entTriStart && this.entTriCount) {
      out.lineStart = this.entLineStart.trim();
      out.lineCount = this.entLineCount.trim();
      out.triStart = this.entTriStart.trim();
      out.triCount = this.entTriCount.trim();
    }
    if (!this.compact) {
      out.block = this.entBlock!.trim();
      out.text = this.entText!.trim();
      out.size2 = this.entSize2!.trim();
      out.length = this.entLength!.trim();
      out.rgb = this.entRgb!.trim();
      return out;
    }
    out.blockAt = this.blockAt.trim();
    out.blockVal = this.blockVal.trim();
    const keys = [...this.textMap.keys()].sort((a, b) => a - b);
    out.textKey = Uint32Array.from(keys);
    out.textVal = Int32Array.from(keys, (k) => this.textMap.get(k)!);
    this.textMap.clear();
    out.rgbKey = this.rgbKey.trim();
    out.rgbVal = this.rgbVal.trim();
    out.size2Key = this.size2Key.trim();
    out.size2Val = this.size2Val.trim();
    out.lengthKey = this.lengthKey.trim();
    out.lengthVal = this.lengthVal.trim();
    return out;
  }

  /** 実点を描くための丸。radius は用紙上の mm（0 なら画面で決めた大きさ） */
  addDot(x: number, y: number, radius: number, color: number, layer: number): void {
    if (!finite4(x, y, radius, 0)) { this.loseBroken(); return; }
    this.dotPos.push(x, y, radius);
    this.dotColor.push(color);
    this.dotLayer.push(layer);
  }
}
/** finishScene に渡す、形式ごとの残りの項目 */
export interface SceneExtras {
  paper: Bounds | null;
  dashes: Uint32Array;
  /** 縮尺の枠ごとの縮尺 */
  scales: Float64Array;
  /** 座標をずらした量（大きな座標を原点の近くへ寄せたとき） */
  origin?: [number, number];
  farByOrigin?: boolean;
}

/** 積んだものを Scene にまとめる */
export function finishScene(b: Builder, x: SceneExtras): Scene {
  const empty = !Number.isFinite(b.minX);
  const bounds: Bounds = empty
    ? { minX: 0, minY: 0, maxX: 100, maxY: 100 }
    : { minX: b.minX, minY: b.minY, maxX: b.maxX, maxY: b.maxY };

  // 図形ごとの配列は下でまとめると空になるので、その前に寸法の値へ印を付ける
  b.markLostDimTexts();
  const scene: Scene = {
    bounds,
    fitBounds: { ...bounds },
    paper: x.paper,
    linePos: b.linePos.trim(),
    lineColor: b.lineColor.trim(),
    lineLayer: b.lineLayer.trim(),
    lineSnap: b.lineSnap.trim(),
    lineEntity: b.lineEntity.trim(),
    lineStyle: b.lineStyle.trim(),
    lineDist: b.lineDist.trim(),
    dashes: x.dashes,
    dotPos: b.dotPos.trim(),
    dotColor: b.dotColor.trim(),
    dotLayer: b.dotLayer.trim(),
    triPos: b.triPos.trim(),
    triColor: b.triColor.trim(),
    triLayer: b.triLayer.trim(),
    triEntity: b.triEntity.trim(),
    texts: b.texts,
    snapPoint: b.snapPoint.trim(),
    snapPointLayer: b.snapPointLayer.trim(),
    snapPointColor: b.snapPointColor.trim(),
    snapPointEntity: b.snapPointEntity.trim(),
    scales: x.scales,
    colors: Uint8Array.from(b.palette.rgb),
    colorGroup: Uint16Array.from(b.palette.entryGroup),
    // 並び替えると colorGroup の添字とずれるので、払い出し順のまま渡す（並べるのは表示側）
    groups: b.palette.groups,
    layerCounts: b.layerCounts,
    entities: {
      count: b.entKind.len,
      kind: b.entKind.trim(),
      layer: b.entLayer.trim(),
      group: b.entGroup.trim(),
      pen: b.entPen.trim(),
      style: b.entStyle.trim(),
      color: b.entColor.trim(),
      size: b.entSize.trim(),
      ...b.tableColumns(),
    },
    blockNames: b.blockNames,
    curves: Float64Array.from(b.curves),
    curveLines: Uint32Array.from(b.curveLines),
  };
  if (x.origin) scene.origin = x.origin;
  if (x.farByOrigin) scene.farByOrigin = true;
  const lazy = b.lazyColumns();
  if (lazy) Object.assign(scene, lazy);
  if (b.kPlan) scene.kPlan = true;
  const missing = b.missingReport();
  if (missing) scene.missing = missing;
  scene.placements = b.placed;
  const lostDims = b.lostDimLines();
  if (lostDims) scene.lostDims = lostDims;
  const tf = performance.now();
  scene.fitBounds = fitScene(scene, () => true);
  scene.fitAll = true;
  finishTimes.fitMs = performance.now() - tf;
  return scene;
}

/** いちばん最近 finishScene で「全体」の範囲を求めた時間（ms）。確かめ用の検査で解析の中の内訳を出すため（D-138） */
export const finishTimes = { fitMs: 0 };
