/** JWW 図形データの型定義 */

/** 全図形が持つ共通属性（CData） */
export interface JwwCommon {
  /** 曲線属性番号（連続線のグループ） */
  group: number;
  /** 線種番号。点では 100 のとき点コード付き、ソリッドでは 101 以上で円系 */
  penStyle: number;
  /** 線色番号 1-9、10 は任意色、100+ は SXF 拡張色 */
  penColor: number;
  /** 線幅。文字では寸法値フラグを兼ねる */
  penWidth: number;
  layer: number;
  glayer: number;
  /** 属性フラグ */
  flag: number;
}

export interface JwwLine extends JwwCommon {
  x1: number; y1: number;
  x2: number; y2: number;
}

export interface JwwArc extends JwwCommon {
  cx: number; cy: number;
  /** 長軸半径 */
  radius: number;
  /** 開始角(rad) */
  startAngle: number;
  /** 円弧角(rad) */
  arcAngle: number;
  /** 傾き角(rad) */
  tilt: number;
  /** 扁平率（短軸/長軸）。1 で真円 */
  flatness: number;
  /** 全円フラグ */
  isCircle: boolean;
}

export interface JwwPoint extends JwwCommon {
  x: number; y: number;
  temporary: boolean;
  /** 点コード（矢印・ポイントマーカー）。penStyle===100 のときのみ */
  code?: number;
  angle?: number;
  scale?: number;
}

export interface JwwText extends JwwCommon {
  x1: number; y1: number;
  x2: number; y2: number;
  /** 文字種。斜体 +10000、ボールド +20000 */
  fontType: number;
  sizeX: number;
  sizeY: number;
  spacing: number;
  /** 角度(度) */
  angle: number;
  fontName: string;
  text: string;
}

export interface JwwSolid extends JwwCommon {
  /** 四角形の頂点は p1 → p2 → p3 → p4 の順に並べ替え済み */
  x1: number; y1: number;
  x2: number; y2: number;
  x3: number; y3: number;
  x4: number; y4: number;
  /** penColor===10 のときの RGB（0xBBGGRR） */
  rgb?: number;
}

export interface JwwDim extends JwwCommon {
  line: JwwLine;
  text: JwwText;
  sxfMode: number;
  /** 補助線・矢印・基準点（Ver.4.20 以降） */
  extras?: {
    aux1: JwwLine; aux2: JwwLine;
    arrow1: JwwPoint; arrow2: JwwPoint;
    base1: JwwPoint; base2: JwwPoint;
  };
}

export interface JwwBlockRef extends JwwCommon {
  x: number; y: number;
  scaleX: number; scaleY: number;
  /** 回転角(rad) */
  angle: number;
  /** 参照するブロック定義の通し番号 */
  defNo: number;
}

/** ブロック定義（CDataList） */
export interface JwwBlockDef {
  no: number;
  referred: boolean;
  time: number;
  name: string;
  entities: JwwEntities;
  /** 作業4：こわれた所の近くにあり、中身を確かめられない（「読めた所だけ」のときだけ付く） */
  doubtful?: boolean;
}

export interface JwwEntities {
  lines: JwwLine[];
  arcs: JwwArc[];
  points: JwwPoint[];
  texts: JwwText[];
  solids: JwwSolid[];
  dims: JwwDim[];
  blocks: JwwBlockRef[];
}

/** 順に取り出せる図形の並び（配列のほか、ファイルから 1 つずつ読み直すものもある） */
export interface EntityList<T> {
  readonly length: number;
  at(index: number): T | undefined;
  /** 作業4：その図形の座標を確かめられないか（「読めた所だけ」のときだけある） */
  doubtful?: (index: number) => boolean;
}

/** 種類ごとの図形の並び。配列で持つ JwwEntities のほか、2 回読み（parseJwwIndexed）の場所の一覧もこの形 */
export interface JwwEntitySource {
  lines: EntityList<JwwLine>;
  arcs: EntityList<JwwArc>;
  points: EntityList<JwwPoint>;
  texts: EntityList<JwwText>;
  solids: EntityList<JwwSolid>;
  dims: EntityList<JwwDim>;
  blocks: EntityList<JwwBlockRef>;
}

export function emptyEntities(): JwwEntities {
  return { lines: [], arcs: [], points: [], texts: [], solids: [], dims: [], blocks: [] };
}

/** レイヤグループ（0-15）。縮尺はグループ単位 */
export interface JwwLayerGroup {
  /** 0:非表示 1:表示のみ 2:編集可 3:書込 */
  state: number;
  writeLayer: number;
  /** 縮尺の分母。図面座標(mm) × scale = 実寸(mm) */
  scale: number;
  protect: number;
  name: string;
  layers: { state: number; protect: number; name: string }[];
}

/** 線種の模様（Jw_cad の基本設定の「線種」） */
export interface JwwLineType {
  /** 32 ビットのパターン。上位のビットから並べ、1 のビットを描く */
  pattern: number;
  /** 「1 ユニットのドット数」。模様の 1 周期に使うビットの数（上位から）。ランダム線では 1 */
  unit: number;
  /** 画面表示のピッチ。1 ビットを何ドットで描くか */
  pitch: number;
  /** プリンタ出力のピッチ */
  printPitch: number;
}

export interface JwwHeader {
  version: number;
  memo: string;
  /** 0-4:A0-A4, 8:2A, 9:3A, 10:4A, 11:5A, 12:10m, 13:50m, 14:100m */
  paperSize: number;
  writeGroup: number;
  groups: JwwLayerGroup[];
  /** 線色 1-9 の画面表示色 (0xBBGGRR) と線幅 */
  penColors: { rgb: number; width: number }[];
  /** SXF 拡張色 (色番号 100-356) */
  sxfColors: { rgb: number; width: number }[];
  /** SXF 拡張色の名前（色番号 100 から順）。空文字のこともある */
  sxfColorNames: string[];
  /** SXF 拡張線種の名前（線種番号 30 から順）。空文字のこともある */
  sxfLineTypeNames: string[];
  /**
   * 線種の画面表示のパターン（線種番号を添字にする。2〜9、ランダム線 11〜15、倍長線種 16〜19、SXF 線種 30〜62）。
   * 古い図面で持っていない番号は undefined
   */
  lineTypes: (JwwLineType | undefined)[];
  /** 線色 0-9 の実点半径（用紙上の mm） */
  pointRadius: number[];
  /** 実点を画面に指定半径で描く */
  drawPointRadius: boolean;
  /** 保存時の画面倍率・原点 */
  zoom: number;
  originX: number;
  originY: number;
}

/** 途中で切れた・こわれた図面を、読めた所までにしたときの、読めた所（作業4 の試作） */
export interface JwwCut {
  /** 止まった位置と、ファイルの長さ（バイト） */
  at: number;
  bytes: number;
  /** 読めた図形の数と、ファイルに書いてある図形の数（いちばん外側だけ） */
  read: number;
  count: number;
  /** 読めた部品の定義の数と、ファイルに書いてある数。部品の一覧まで届かなければ defCount は -1（数も分からない） */
  defs: number;
  defCount: number;
}

/** 「読めた所だけ」で開いた図面で、計測に使ってよい所（作業4、D-218）。見分け方は doubt.ts */
export interface JwwTrust {
  /** グループごとに、縮尺を確かめられたか（1 なら確かめられた） */
  groups: Uint8Array;
  /** 座標を確かめられない図形の数と、読めた図形の数（いちばん外側だけ） */
  doubtful: number;
  total: number;
  /** 描画用データの図形のうち、座標を確かめられないものの番号（小さい順。部品の中の図形も含む。buildScene が入れる） */
  unsure?: Uint32Array;
}

export interface JwwDocument {
  header: JwwHeader;
  entities: JwwEntities;
  blockDefs: Map<number, JwwBlockDef>;
  /** パース時の警告 */
  warnings: string[];
}

/**
 * 2 回読みの図面（parseJwwIndexed）。いちばん外側の図形は、1 つずつの入れ物を作らず、
 * ファイルの中の場所だけを覚えておき、使うときに読み直す（部品の定義の中身は今までどおり配列）
 */
export interface JwwIndexedDocument {
  header: JwwHeader;
  entities: JwwEntitySource;
  blockDefs: Map<number, JwwBlockDef>;
  warnings: string[];
  /** 途中までしか読めなかった（parseJwwIndexed に partial を渡したときだけ付く） */
  cut?: JwwCut;
  /** 中身の無い図形（ふつうの図面には無い。ファイルの一部が 0 で埋まるとこう読める）の数 */
  empties?: number;
  /** 計測に使ってよい所（parseJwwIndexed に partial を渡したときだけ付く） */
  trust?: JwwTrust;
  /** 描画用データにする前に、図形の座標から引く量（作業5 の試作。寄せなければ無い） */
  shift?: [number, number];
}
