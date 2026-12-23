import { Reader } from './reader.ts';
import { parseHeader } from './header.ts';
import type {
  JwwArc, JwwBlockDef, JwwBlockRef, JwwCommon, JwwCut, JwwDim, JwwDocument,
  JwwEntities, JwwIndexedDocument, JwwLine, JwwPoint, JwwSolid, JwwText,
} from './types.ts';
import { Buf } from '../render/builder.ts';
import { markDoubt, type Located } from './doubt.ts';
import { emptyEntities } from './types.ts';
import { Box, boxSink, farShift, shiftOf } from './far.ts';

/**
 * CArchive のオブジェクトマップ。
 * MFC は新規クラスと新規オブジェクトの双方でマップ番号を消費するため、
 * クラス参照タグの番号は「そのクラスが最初に現れた時点の番号」で固定される。
 */
interface Ctx {
  version: number;
  classes: Map<number, string>;
  mapCount: number;
  warnings: string[];
  /** 読み飛ばした画像の配置の数 */
  images: number;
}

const NULL_CLASS = '';

/**
 * 画像の配置。Jw_cad は画像を「^@BM」で始まる文字（画像のファイル名と大きさなどを並べたもの）として持つ。
 * 画像は表示しないので、文字としても描かない（意味のない文字列が図面に出ないように）
 */
const IMAGE_TEXT = '^@BM';

/** オブジェクトの先頭タグを読み、クラス名を返す */
function readClassTag(r: Reader, ctx: Ctx): string {
  const wTag = r.u16();
  if (wTag === 0x0000) return NULL_CLASS;

  if (wTag === 0xffff) {
    // 新クラス: スキーマ番号 + 名前長 + 名前
    r.u16(); // schema
    const len = r.u16();
    const name = r.ascii(len);
    ctx.classes.set(ctx.mapCount, name);
    ctx.mapCount += 2; // クラス登録 + 直後のオブジェクト登録
    return name;
  }

  let index: number;
  if (wTag === 0x7fff) {
    // ビッグタグ: 続く DWORD が本体
    const dw = r.u32();
    if (!(dw & 0x80000000)) {
      throw new Error(`未対応: オブジェクト参照タグ 0x${dw.toString(16)} @${r.pos}`);
    }
    index = dw & 0x7fffffff;
  } else if (wTag & 0x8000) {
    index = wTag & 0x7fff;
  } else {
    throw new Error(`未対応: オブジェクト参照タグ 0x${wTag.toString(16)} @${r.pos}`);
  }

  const name = ctx.classes.get(index);
  if (name === undefined) {
    throw new Error(`未知のクラス番号 ${index} @${r.pos}`);
  }
  ctx.mapCount += 1; // オブジェクト登録
  return name;
}

/** CData（全図形共通部） */
function readCommon(r: Reader, ctx: Ctx): JwwCommon {
  const group = r.u32();
  const penStyle = r.u8();
  const penColor = r.u16();
  const penWidth = ctx.version >= 351 ? r.u16() : 1;
  const layer = r.u16();
  const glayer = r.u16();
  const flag = r.u16();
  return { group, penStyle, penColor, penWidth, layer, glayer, flag };
}

function readLine(r: Reader, ctx: Ctx): JwwLine {
  const c = readCommon(r, ctx);
  return { ...c, x1: r.f64(), y1: r.f64(), x2: r.f64(), y2: r.f64() };
}

function readArc(r: Reader, ctx: Ctx): JwwArc {
  const c = readCommon(r, ctx);
  return {
    ...c,
    cx: r.f64(), cy: r.f64(),
    radius: r.f64(),
    startAngle: r.f64(),
    arcAngle: r.f64(),
    tilt: r.f64(),
    flatness: r.f64(),
    isCircle: r.u32() !== 0,
  };
}

function readPoint(r: Reader, ctx: Ctx): JwwPoint {
  const c = readCommon(r, ctx);
  const p: JwwPoint = { ...c, x: r.f64(), y: r.f64(), temporary: r.u32() !== 0 };
  if (c.penStyle === 100) {
    p.code = r.u32();
    p.angle = r.f64();
    p.scale = r.f64();
  }
  return p;
}

function readText(r: Reader, ctx: Ctx): JwwText {
  const c = readCommon(r, ctx);
  return {
    ...c,
    x1: r.f64(), y1: r.f64(), x2: r.f64(), y2: r.f64(),
    fontType: r.u32(),
    sizeX: r.f64(), sizeY: r.f64(),
    spacing: r.f64(),
    angle: r.f64(),
    fontName: r.str(),
    text: r.str(),
  };
}

function readSolid(r: Reader, ctx: Ctx): JwwSolid {
  const c = readCommon(r, ctx);
  // 格納順は 第1点 -> 第4点 -> 第2点 -> 第3点
  const x1 = r.f64(), y1 = r.f64();
  const x4 = r.f64(), y4 = r.f64();
  const x2 = r.f64(), y2 = r.f64();
  const x3 = r.f64(), y3 = r.f64();
  const s: JwwSolid = { ...c, x1, y1, x2, y2, x3, y3, x4, y4 };
  if (c.penColor === 10) s.rgb = r.u32();
  return s;
}

function readDim(r: Reader, ctx: Ctx): JwwDim {
  const c = readCommon(r, ctx);
  const line = readLine(r, ctx);
  const text = readText(r, ctx);
  const dim: JwwDim = { ...c, line, text, sxfMode: 0 };
  if (ctx.version >= 420) {
    dim.sxfMode = r.u16();
    dim.extras = {
      aux1: readLine(r, ctx),
      aux2: readLine(r, ctx),
      arrow1: readPoint(r, ctx),
      arrow2: readPoint(r, ctx),
      base1: readPoint(r, ctx),
      base2: readPoint(r, ctx),
    };
  }
  return dim;
}

function readBlockRef(r: Reader, ctx: Ctx): JwwBlockRef {
  const c = readCommon(r, ctx);
  return {
    ...c,
    x: r.f64(), y: r.f64(),
    scaleX: r.f64(), scaleY: r.f64(),
    angle: r.f64(),
    defNo: r.u32(),
  };
}

/**
 * ブロック定義（CDataList）のヘッダ部。
 * 実体のリストは呼び出し側が続けて読む。
 */
function readBlockDefHead(r: Reader, ctx: Ctx): Omit<JwwBlockDef, 'entities'> {
  readCommon(r, ctx);
  const no = r.u32();
  const referred = r.u32() !== 0;
  const time = r.u32(); // CTime。VC6 系の 32bit time_t
  const name = r.str();
  return { no, referred, time, name };
}

/** いちばん外側の図形を受け取る先。配列に入れる（parseJww）か、場所だけを覚える（parseJwwIndexed） */
interface TopSink {
  /** 本体を読む直前の位置 start の図形を、読んだ結果 x とともに受け取る */
  line(x: JwwLine, start: number): void;
  arc(x: JwwArc, start: number): void;
  point(x: JwwPoint, start: number): void;
  text(x: JwwText, start: number): void;
  solid(x: JwwSolid, start: number): void;
  dim(x: JwwDim, start: number): void;
  block(x: JwwBlockRef, start: number): void;
}

/** 配列に入れる受け取り先 */
function arraySink(out: JwwEntities): TopSink {
  return {
    line: (x) => out.lines.push(x),
    arc: (x) => out.arcs.push(x),
    point: (x) => out.points.push(x),
    text: (x) => out.texts.push(x),
    solid: (x) => out.solids.push(x),
    dim: (x) => out.dims.push(x),
    block: (x) => out.blocks.push(x),
  };
}

/** 1 オブジェクトを読み、受け取り先に渡す */
function readEntity(r: Reader, ctx: Ctx, out: TopSink, className: string): void {
  const start = r.pos;
  switch (className) {
    case 'CDataSen': out.line(readLine(r, ctx), start); break;
    case 'CDataEnko': out.arc(readArc(r, ctx), start); break;
    case 'CDataTen': out.point(readPoint(r, ctx), start); break;
    case 'CDataMoji': {
      const m = readText(r, ctx);
      if (m.text.startsWith(IMAGE_TEXT)) ctx.images++;
      else out.text(m, start);
      break;
    }
    case 'CDataSolid': out.solid(readSolid(r, ctx), start); break;
    case 'CDataSunpou': out.dim(readDim(r, ctx), start); break;
    case 'CDataBlock': out.block(readBlockRef(r, ctx), start); break;
    default:
      throw new Error(`未対応のクラス "${className}" @${r.pos}`);
  }
}

/** 読むときに見つけた、こわれた所（作業4）。at はその位置、defs は部品の定義 1 つずつの [番号, 始まり, 終わり] */
interface DamageMarks {
  empties: number;
  at: number[];
  defs: [number, number, number][];
}

/**
 * ファイル全体を読む。いちばん外側の図形は top に渡し、部品の定義は中身ごと配列で返す。
 * partial なら、図形の並びの途中で読めなくなっても例外にせず、そこまでに読めた図形を返す（cut に読めた所を入れる。作業4）。
 * 途中から読み直して続きを探すことはしない（図形の区切りの印が無く、でたらめな図形を作りかねないため）
 */
function parseBody(
  buffer: ArrayBuffer, top: TopSink, partial = false,
): { r: Reader; ctx: Ctx; doc: Omit<JwwDocument, 'entities'>; cut?: JwwCut; damage: DamageMarks } {
  const r = new Reader(buffer);
  const header = parseHeader(r);
  const ctx: Ctx = {
    version: header.version,
    classes: new Map(),
    mapCount: 1,
    warnings: [],
    images: 0,
  };

  const blockDefs = new Map<number, JwwBlockDef>();

  let read = 0;
  let count = 0;
  let defCount = -1;
  let cut: JwwCut | undefined;
  const damage: DamageMarks = { empties: 0, at: [], defs: [] };
  /** 中身の無い図形があった。位置は、近くのものをまとめて覚える */
  const empty = (): void => {
    damage.empties++;
    if (!(r.pos - damage.at[damage.at.length - 1] < 1024)) damage.at.push(r.pos);
  };
  try {
    // 図形データリスト
    count = r.count();
    for (; read < count; read++) {
      const cls = readClassTag(r, ctx);
      if (cls === NULL_CLASS) { empty(); continue; }
      readEntity(r, ctx, top, cls);
    }

    // ブロックデータ定義部のリスト
    if (r.rest > 0) {
      defCount = r.count();
      for (let i = 0; i < defCount; i++) {
        const cls = readClassTag(r, ctx);
        if (cls === NULL_CLASS) { empty(); continue; }
        const start = r.pos;
        if (cls !== 'CDataList') {
          throw new Error(`ブロック定義リストに "${cls}" が現れました @${r.pos}`);
        }
        const head = readBlockDefHead(r, ctx);
        const inner = emptyEntities();
        const sink = arraySink(inner);
        const n = r.count();
        for (let k = 0; k < n; k++) {
          const c2 = readClassTag(r, ctx);
          if (c2 === NULL_CLASS) { empty(); continue; }
          readEntity(r, ctx, sink, c2);
        }
        blockDefs.set(head.no, { ...head, entities: inner });
        damage.defs.push([head.no, start, r.pos]);
      }
    }
  } catch (e) {
    if (!partial) throw e;
    cut = { at: r.pos, bytes: r.length, read, count, defs: blockDefs.size, defCount };
    damage.at.push(r.pos);
  }

  if (!cut) readTrailer(r, ctx);
  if (ctx.images > 0) ctx.warnings.push(`画像（${ctx.images} 個）は表示していません`);

  return { r, ctx, doc: { header, blockDefs, warnings: ctx.warnings }, cut, damage };
}

export function parseJww(buffer: ArrayBuffer): JwwDocument {
  const entities = emptyEntities();
  const { doc } = parseBody(buffer, arraySink(entities));
  return { ...doc, entities };
}

/** ファイルの中の場所の一覧から、使うときに 1 つずつ読み直す図形の並び */
class OffsetList<T> implements Located<T> {
  doubtful?: (i: number) => boolean;
  private readonly offsets: Uint32Array;
  private readonly r: Reader;
  private readonly read: (r: Reader) => T;

  constructor(offsets: Uint32Array, r: Reader, read: (r: Reader) => T) {
    this.offsets = offsets;
    this.r = r;
    this.read = read;
  }

  get length(): number {
    return this.offsets.length;
  }

  start(i: number): number {
    return this.offsets[i];
  }

  at(index: number): T | undefined {
    if (!(index >= 0 && index < this.offsets.length)) return undefined;
    this.r.pos = this.offsets[index];
    return this.read(this.r);
  }
}

/**
 * 2 回読み。1 回目はファイルを最後まで読んで確かめながら、いちばん外側の図形の場所だけを覚える
 * （図形 1 つずつの入れ物は読んだそばから手放す）。描画用データに変えるときに、場所から読み直す（2 回目）。
 * 読み直す内容は 1 回目と同じバイト列なので、結果は parseJww と同じ。部品の定義の中身は今までどおり配列で持つ
 */
export function parseJwwIndexed(buffer: ArrayBuffer, partial = false): JwwIndexedDocument {
  const u32 = (n: number) => new Uint32Array(n);
  const at = {
    lines: new Buf(u32), arcs: new Buf(u32), points: new Buf(u32), texts: new Buf(u32),
    solids: new Buf(u32), dims: new Buf(u32), blocks: new Buf(u32),
  };
  const places: TopSink = {
    line: (_, p) => at.lines.push(p),
    arc: (_, p) => at.arcs.push(p),
    point: (_, p) => at.points.push(p),
    text: (_, p) => at.texts.push(p),
    solid: (_, p) => at.solids.push(p),
    dim: (_, p) => at.dims.push(p),
    block: (_, p) => at.blocks.push(p),
  };
  // 作業5（試作）：寄せるかを決めるために、読みながら図形の範囲も調べる
  const top = farShift.on ? new Box() : null;
  const { ctx, doc, cut, damage } = parseBody(buffer, top ? withBox(places, top) : places, partial);
  // 読み直しは別の読み手で（位置を動かすので）
  const r = new Reader(buffer);
  const entities = {
    lines: new OffsetList(at.lines.trim(), r, (x) => readLine(x, ctx)),
    arcs: new OffsetList(at.arcs.trim(), r, (x) => readArc(x, ctx)),
    points: new OffsetList(at.points.trim(), r, (x) => readPoint(x, ctx)),
    texts: new OffsetList(at.texts.trim(), r, (x) => readText(x, ctx)),
    solids: new OffsetList(at.solids.trim(), r, (x) => readSolid(x, ctx)),
    dims: new OffsetList(at.dims.trim(), r, (x) => readDim(x, ctx)),
    blocks: new OffsetList(at.blocks.trim(), r, (x) => readBlockRef(x, ctx)),
  };
  const out: JwwIndexedDocument = { ...doc, entities };
  if (cut) out.cut = cut;
  if (damage.empties > 0) out.empties = damage.empties;
  if (partial) out.trust = markDoubt(doc.header, entities, doc.blockDefs, damage.defs, damage.at);
  const shift = top ? shiftOf(out, top) : null;
  if (shift) out.shift = shift;
  return out;
}

/** 受け取り先に渡す前に、図形の範囲を box に入れる（部品の配置は、中身を読み終えてから入れる） */
function withBox(out: TopSink, box: Box): TopSink {
  const b = boxSink(box);
  return {
    line: (x, p) => { b.line(x); out.line(x, p); },
    arc: (x, p) => { b.arc(x); out.arc(x, p); },
    point: (x, p) => { b.point(x); out.point(x, p); },
    text: (x, p) => { b.text(x); out.text(x, p); },
    solid: (x, p) => { b.solid(x); out.solid(x, p); },
    dim: (x, p) => { b.line(x.line); out.dim(x, p); },
    block: out.block,
  };
}

/**
 * 図形の後ろ。Ver.7.00 以降は同梱画像の数（DWORD）と、画像ごとの名前・大きさ（DWORD）・中身が続く。
 * 画像を同梱していなければ 4 バイトの 0 で終わる。画像は表示しないので読み飛ばす。
 * それ以外が残っていたら読み損ねているので知らせる。
 */
function readTrailer(r: Reader, ctx: Ctx): void {
  const start = r.pos;
  if (r.rest === 4 && r.u32() === 0) return; // 画像のない正常な終端
  r.pos = start;
  if (ctx.version >= 700 && r.rest >= 4) {
    try {
      const n = r.u32();
      // Jw_cad は画像のファイルを開けなかったとき、数を書いたまま中身を飛ばすので、末尾に来たらそこで終わる
      for (let i = 0; i < n && r.rest > 0; i++) {
        r.str(); // 画像のファイル名
        r.skip(r.u32());
      }
    } catch {
      // 途中で終わっていたら、読めた所までとして下で知らせる
    }
  }
  if (r.pos !== r.length) {
    ctx.warnings.push(`末尾に未読の ${r.length - r.pos} バイトが残りました`);
  }
}
