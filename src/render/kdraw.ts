/**
 * K：円・円弧（楕円・楕円弧も）の線分を GPU に送らず、GPU で元の式から点を作って描く描き方（段階 A-2、D-159）。
 *
 * - 試作（proto/kpull2.ts の「順番の表＋目印の点」、ビルド22〜23 で実機確認）と同じシェーダ・同じ表の中身を、
 *   円の線分を持たない形（CPU 本命の Scene.segRuns）から直接作る。円の線分を一度も並べないので、作る間の一時の量も小さい
 * - 描く順番・線の太さ・色・レイヤ・線種・破線は今の描き方と同じ。線分の番号（gl_InstanceID）は今の線分の番号そのもの
 * - 使うのは、開発用の切り替え kDraw（既定 OFF、D-159）が入っていて、円の線分を持たない形の図面で、原点から 1km 以内のときだけ。
 *   それ以外や、作るのに失敗したとき（シェーダ・テクスチャの大きさ・GPU のメモリ）は、今の描き方へ戻す（renderer.ts）
 *
 * GPU に置く表（1 行 4096 件のテクスチャ）：
 * - 線の表：線分を持つ線分（実の線分）1 本 28 バイト（位置 16・色/レイヤ/線種 4・つながり 4・破線の位置 4）
 * - 区切りの表：Scene.segRuns そのもの（1 件 8 バイト）。中身は「実の番号 << 1」か「曲線の番号 << 1 | 1」
 * - 目次：64 本ごとの区切りの番号（4 バイト）
 * - 曲線の表：曲線 1 件 64 バイト（Scene.curves の番号のまま。線分のまま持った曲線の分は空き）
 * - 目印の点：大きな曲線の弧長 anchorL ごとの点（倍精度を hi/lo の 2 つの単精度で、1 点 16 バイト）
 */
import { CURVE_STRIDE, type Scene } from './builder.ts';
import { segsOf } from './segs.ts';
import { K_ANCHOR_L as ANCHOR_L, K_BLOCK_SHIFT, K_TEX_W as TEX_W, anchorStepOf, kFarCheck, kRows } from './budget.ts';
import {
  DASH_DOT, DOT_STYLE, JOIN_MAX_TURN, LINE_FS, LINE_VS, NOT_JOINED, POINT_MIN, joinAt, lineWidthAt, link, type View,
} from './renderer.ts';

/**
 * 暫定の安全対策（2026-12-07 承認。恒久の仕様ではない、D-159 で維持）：原点から遠い図面では K を使わず、今の描き方（線分）で描く。
 * - 判定に使う値：図面のデータ上の座標（Scene の座標。JWW・SXF は用紙の上の mm＝縮尺をかける前、DXF は図面の単位のまま）。
 *   部品（ブロック）は展開したあとの座標。文字・点・塗りも含めた全部の図形の範囲（Scene.bounds）で調べる。
 * - 横（x）か縦（y）の座標の大きさ（プラスでもマイナスでも）が 1,000,000（1km）を「超える」図面は今の描き方。ちょうど 1km は K を使う。
 * - 理由：単精度（GPU の計算）の刻みは座標の大きさに比例し、1km で約 0.06mm、10km で約 1mm。10km の試しで K のほうが少し悪い見え方があった。
 * - 今の描き方に戻しても、その図面の描画・計測の精度が保証されたわけではない（今の描き方も同じ単精度の刻みを持つ）。
 * - 将来の課題：図形を近くの基準点からの差（相対座標）で持てば、遠い図面でも精度を上げられる見込み（今回は作らない）。
 */
export { K_FAR_LIMIT, kFarCheck } from './budget.ts';

/** 目印の点の間隔（図面座標、mm）。2026-12-07 承認の候補 100mm（ビルド22・23 の実機確認と同じ） */
export const K_ANCHOR_L = ANCHOR_L;

/** テクスチャ 1 行の件数（式は budget.ts と共通） */
export const K_TEX_W = TEX_W;
const BLOCK_SHIFT = K_BLOCK_SHIFT;
const TEX_NAMES = ['uLinePos', 'uLineAttr', 'uLineDist', 'uRuns', 'uBlock', 'uArcA', 'uArcB', 'uArcC', 'uArcD', 'uArcE'];
/** 一度に GPU へ渡す行の数（作る一時の配列を小さくするため） */
const ROWS_PER_SEND = 64;

const hilo = (x: number): [number, number] => {
  const h = Math.fround(x);
  return [h, Math.fround(x - h)];
};

/**
 * 角 δ を上の桁（12 ビット）と残りに分ける。i·δ上 は単精度でも丸めなしで計算でき（i ≤ 720）、
 * 範囲を π/2 で割る計算を、大きな角を作らずに行える
 */
export function splitAngle(d: number): [number, number] {
  if (d === 0 || !Number.isFinite(d)) return [0, 0];
  const e = Math.floor(Math.log2(Math.abs(d)));
  const unit = 2 ** (e - 11);
  const hi = Math.round(d / unit) * unit;
  return [hi, Math.fround(d - hi)];
}

/**
 * GPU の cos・sin を使わない。π/2 での範囲の割り算を 3 段に分け（Cody–Waite）、残りの小さな角で多項式を計算する
 * （係数は cephes の単精度の sinf・cosf と同じ）。点 = c + U·cos(iδ) + V·sin(iδ)
 */
export const CONIC_GLSL_C = `
vec2 sincosI(float i, vec2 dd) {
  float a = i * dd.x;
  float q = floor(a * 0.6366197723675814 + 0.5);
  float r = a - q * 1.5703125;
  r = r - q * 4.837512969970703125e-4;
  r = r - q * 7.54978995489188216e-8;
  r = r + i * dd.y;
  float z = r * r;
  float sn = r + r * z * (-1.6666654611e-1 + z * (8.3321608736e-3 + z * -1.9515295891e-4));
  float cs = 1.0 - 0.5 * z + z * z * (4.166664568298827e-2 + z * (-1.388731625493765e-3 + z * 2.443315711809948e-5));
  int k = int(q) & 3;
  if (k == 0) return vec2(cs, sn);
  if (k == 1) return vec2(-sn, cs);
  if (k == 2) return vec2(-cs, -sn);
  return vec2(sn, -cs);
}
vec2 conicOffC(vec4 uv, vec2 dd, float i) {
  vec2 c = sincosI(i, dd);
  return uv.xy * c.x + uv.zw * c.y;
}`;

/** K の頂点シェーダ（試作 proto/kpull2.ts と同じもの。試作はここから読む） */
export function kVertexSource(): string {
  const head = `#version 300 es
precision highp float;
precision highp int;
layout(location = 0) in vec2 aCorner;
// 段階 B-1（D-170）：詰めた番号表で描くとき、この線分の番号（uUseIdx が false なら使わない）
layout(location = 1) in uint aIdx;
uniform bool uUseIdx;
// W-2（D-187）：番号表を使わないとき、gl_InstanceID にこの数を足した番号の線分を描く（ふだんは 0＝今と同じ）
uniform uint uBase;
uniform highp sampler2D uLinePos;
uniform highp usampler2D uLineAttr;
uniform highp sampler2D uLineDist;
uniform highp usampler2D uRuns;
uniform highp usampler2D uBlock;
uniform highp sampler2D uArcA;
uniform highp sampler2D uArcB;
uniform highp sampler2D uArcC;
uniform highp usampler2D uArcD;
uniform highp sampler2D uArcE;
uniform vec2 uEyeH;
uniform vec2 uEyeL;
${CONIC_GLSL_C}
ivec2 at(uint i) { return ivec2(int(i % ${K_TEX_W}u), int(i / ${K_TEX_W}u)); }
// 目印からの点：kk>0 なら U(cos t−1) + V sin t（cos t−1 は −sin²/(1+cos) で、小さな角でも桁を落とさない）
vec2 offK(vec4 uv, vec2 dd, float t, int kk) {
  vec2 c = sincosI(t, dd);
  if (kk == 0) return uv.xy * c.x + uv.zw * c.y;
  float cm1 = -(c.y * c.y) / (1.0 + c.x);
  return uv.xy * cm1 + uv.zw * c.y;
}
`;
  let body = LINE_VS.slice(LINE_VS.indexOf('const float JOIN_TAN'));
  const prelude = `
  vec4 aSeg_;
  ivec2 aJoin_;
  float aDist_;
  uint aColorIndex_, aLayer_, aStyle_;
  uint inst = uUseIdx ? aIdx : uBase + uint(gl_InstanceID);
  uint b = inst >> ${BLOCK_SHIFT}u;
  int lo = int(texelFetch(uBlock, at(b), 0).x), hi = int(texelFetch(uBlock, at(b + 1u), 0).x);
  // lo..hi の中で start <= inst の最後の区切り
  while (lo < hi) {
    int mid = (lo + hi + 1) >> 1;
    if (texelFetch(uRuns, at(uint(mid)), 0).x <= inst) lo = mid; else hi = mid - 1;
  }
  uvec2 run = texelFetch(uRuns, at(uint(lo)), 0).xy;
  uint idx = run.y >> 1u;
  if ((run.y & 1u) == 0u) {
    idx += inst - run.x;
    vec4 p = texelFetch(uLinePos, at(idx), 0);
    uvec2 q = texelFetch(uLineAttr, at(idx), 0).xy;
    aSeg_ = vec4((p.xy - uEyeH) - uEyeL, (p.zw - uEyeH) - uEyeL);
    aColorIndex_ = q.x & 65535u; aLayer_ = (q.x >> 16u) & 255u; aStyle_ = q.x >> 24u;
    aJoin_ = ivec2(int(q.y << 16u) >> 16, int(q.y) >> 16);
    aDist_ = texelFetch(uLineDist, at(idx), 0).x;
  } else {
    vec4 A = texelFetch(uArcA, at(idx), 0);
    vec4 B = texelFetch(uArcB, at(idx), 0);
    vec4 C = texelFetch(uArcC, at(idx), 0);
    uvec4 D = texelFetch(uArcD, at(idx), 0);
    int segs = int(D.w & 65535u);
    int kk = int(D.w >> 16u);
    int segI = int(inst - run.x);
    vec4 UV = vec4(A.zw, B.xy);
    vec2 rel;
    float base;
    if (kk == 0) {
      // 小さな円：中心から
      rel = (A.xy - uEyeH) + (B.zw - uEyeL);
      base = 0.0;
    } else {
      // 大きな円：kk 本ごとの目印の点から。軸を目印の角まで回し、目印からの小さな角だけで点を出す
      int m = segI / kk;
      vec4 E = texelFetch(uArcE, at(D.z + uint(m)), 0);
      rel = (E.xy - uEyeH) + (E.zw - uEyeL);
      base = float(m * kk);
      vec2 cs = sincosI(base, C.xy);
      UV = vec4(UV.xy * cs.x + UV.zw * cs.y, UV.zw * cs.x - UV.xy * cs.y);
    }
    vec2 o0 = offK(UV, C.xy, float(segI) - base, kk);
    vec2 o1 = offK(UV, C.xy, float(segI + 1) - base, kk);
    aSeg_ = vec4(rel + o0, rel + o1);
    aColorIndex_ = D.x & 65535u; aLayer_ = (D.x >> 16u) & 255u; aStyle_ = D.x >> 24u;
    ivec2 ends = ivec2(int(D.y << 16u) >> 16, int(D.y) >> 16);
    aJoin_ = ends;
    float minCos = -0.173648178;
    if (segI > 0) {
      vec2 om = offK(UV, C.xy, float(segI - 1) - base, kk);
      vec2 u = o0 - om, v = o1 - o0;
      float lu = length(u), lv = length(v), d = dot(u, v);
      aJoin_.x = (lu > 0.0 && lv > 0.0 && d / (lu * lv) >= minCos)
        ? int(clamp(round((u.x * v.y - u.y * v.x) / (lu * lv + d) / JOIN_TAN * 32767.0), -32767.0, 32767.0)) : -32768;
    }
    if (segI < segs - 1) {
      vec2 op = offK(UV, C.xy, float(segI + 2) - base, kk);
      vec2 u = o1 - o0, v = op - o1;
      float lu = length(u), lv = length(v), d = dot(u, v);
      aJoin_.y = (lu > 0.0 && lv > 0.0 && d / (lu * lv) >= minCos)
        ? int(clamp(round((u.x * v.y - u.y * v.x) / (lu * lv + d) / JOIN_TAN * 32767.0), -32767.0, 32767.0)) : -32768;
    }
    aDist_ = C.w + float(segI) * C.z;
  }
`;
  if (!body.includes('skipped(uint(gl_InstanceID))')) throw new Error('線のシェーダに描かない範囲の判定がない');
  body = body.replace('skipped(uint(gl_InstanceID))', 'skipped(inst)');
  body = body.replace('void main() {', `void main() {${prelude}`)
    .replace(/\baSeg\b/g, 'aSeg_').replace(/\baJoin\b/g, 'aJoin_').replace(/\baDist\b/g, 'aDist_')
    .replace(/\baColorIndex\b/g, 'aColorIndex_').replace(/\baLayer\b/g, 'aLayer_').replace(/\baStyle\b/g, 'aStyle_');
  return head + body;
}

/** K の描画のプログラム（描画面ごとに 1 つ。描画面が作り直されたら作り直す） */
export interface KProgram {
  prog: WebGLProgram;
  u: Record<string, WebGLUniformLocation | null>;
}

export function kProgram(gl: WebGL2RenderingContext): KProgram {
  const prog = link(gl, kVertexSource(), LINE_FS);
  const u: Record<string, WebGLUniformLocation | null> = {};
  for (const name of [...TEX_NAMES, 'uEyeH', 'uEyeL', 'uCenter', 'uScale', 'uPixel', 'uHalfWidth', 'uPalette', 'uLayerMask', 'uZoom', 'uWinCenter', 'uDot', 'uPointMin', 'uDash', 'uUseIdx', 'uBase', 'uSkip', 'uSkipN']) {
    u[name] = gl.getUniformLocation(prog, name);
  }
  return { prog, u };
}

/**
 * 確かめ用（B-0、D-177）：線の種類だけを描く K のプログラム（uKind：0＝全部、1＝円・円弧、2＝直線の実線、3＝直線の破線・点線、
 * 4＝そのほか〈実点〉）。ふだんの描画では使わない（ふだんのプログラムは kProgram のまま）
 */
export function kProgramKind(gl: WebGL2RenderingContext): KProgram {
  let src = kVertexSource();
  const swap = (a: string, b: string): void => {
    if (!src.includes(a)) throw new Error(`線の種類のプログラムを作れない（${a.slice(0, 30)}）`);
    src = src.replace(a, b);
  };
  swap('uniform vec2 uEyeL;', 'uniform vec2 uEyeL;\nuniform int uKind;');
  swap('uvec2 run = texelFetch(uRuns, at(uint(lo)), 0).xy;', 'uvec2 run = texelFetch(uRuns, at(uint(lo)), 0).xy;\n  bool isArc_ = (run.y & 1u) != 0u;');
  swap('gl_Position = vec4(clip + side + cap, 0.0, 1.0);', `gl_Position = vec4(clip + side + cap, 0.0, 1.0);
  int kind_ = isArc_ ? 1 : vDashUnit == 0u ? 2 : vDashUnit == ${DOT_STYLE}u ? 4 : 3;
  if (uKind != 0 && uKind != kind_) gl_Position = vec4(2.0, 2.0, 2.0, 1.0);`);
  const prog = link(gl, src, LINE_FS);
  const u: Record<string, WebGLUniformLocation | null> = {};
  for (const name of [...TEX_NAMES, 'uEyeH', 'uEyeL', 'uCenter', 'uScale', 'uPixel', 'uHalfWidth', 'uPalette', 'uLayerMask', 'uZoom', 'uWinCenter', 'uDot', 'uPointMin', 'uDash', 'uUseIdx', 'uBase', 'uKind', 'uSkip', 'uSkipN']) {
    u[name] = gl.getUniformLocation(prog, name);
  }
  return { prog, u };
}

/** K を使わなかった・使えなかった理由（図面情報・記録・検査に出す） */
export type KFallback =
  | 'off' // 切り替えが入っていない
  | 'paused' // 確かめ用の「ふだんの開き方で比べる」の間（本体の形どうしを同じ描き方で比べるため、今の描き方にそろえる）
  | 'not-lazy' // 円の線分を持たない形でない（CPU 本命が切ってある、など）
  | 'no-curves' // 線分を持たない曲線が 1 つもない（K にしても減らない）
  | 'far' // 原点から 1km を超える（暫定の決まり）
  | 'tex-size' // 表がテクスチャの大きさの上限を超える
  | 'shader' // シェーダが作れなかった
  | 'gl-memory' // GPU のメモリが足りなかった
  | 'error'; // そのほかの失敗

export const K_FALLBACK_TEXT: Record<KFallback, string> = {
  off: '切り替えが入っていない',
  paused: '確かめ用の比べの間は今の描き方にそろえた',
  'not-lazy': '円の線分を持たない形でない',
  'no-curves': '線分を持たない円・円弧がない',
  far: '原点から 1km を超える（暫定の決まり）',
  'tex-size': '表が大きすぎる（テクスチャの上限）',
  shader: 'シェーダが作れなかった',
  'gl-memory': 'GPU のメモリが足りなかった',
  error: '途中で失敗した',
};

/** 作る前に分かる、使えない理由（null なら作ってみる） */
export function kPrecheck(scene: Scene): KFallback | null {
  if (!scene.segRuns || scene.segCount === undefined || !scene.curveLines) return 'not-lazy';
  if (!scene.curveKeep || scene.curveKeep.lazy === 0) return 'no-curves';
  if (kFarCheck(scene).far) return 'far';
  return null;
}

/** 作れなかったとき投げる（理由つき） */
export class KBuildError extends Error {
  constructor(readonly reason: KFallback, detail = '') {
    super(`K を作れなかった：${K_FALLBACK_TEXT[reason]}${detail ? `（${detail}）` : ''}`);
    this.name = 'KBuildError';
  }
}

/** GPU に置いた量（バイト、テクスチャの行の余白を除く）と件数 */
export interface KStats {
  /** 描く線分の数（仮の番号の数＝今の線分の数） */
  segments: number;
  /** 実の線分（線の表に入れた線分）の数 */
  lines: number;
  /** K で描く曲線の数 */
  curves: number;
  /** 区切りの数 */
  runs: number;
  /** 目印の点の数 */
  anchors: number;
  /** GPU に置く量：区切りと目次・線の表・曲線の表と目印 */
  gpuBytes: { order: number; lines: number; curves: number };
  /** 今の描き方なら GPU に置く量（線分 1 本 28 バイト） */
  nowBytes: number;
  /** テクスチャの行の余白も含めて GPU に確保した量 */
  allocBytes: number;
  /** 作るあいだに一時に使った本体側の配列の大きさ（最大） */
  tempBytes: number;
  /** 作った時間（ms）：表を作って GPU へ渡すまで（GPU の完了は含まない） */
  buildMs: number;
}

/** 曲線 k の表の 1 件と、その目印の点の数（kk：何本ごとに目印を置くか。0 なら中心から） */
function anchorStep(cv: Float64Array, k: number, segs: number): number {
  const o = k * CURVE_STRIDE;
  const rmax = Math.max(Math.hypot(cv[o + 3], cv[o + 4]), Math.hypot(cv[o + 5], cv[o + 6]));
  // 試作の設定 {anchorL: 100, smallR: 0}：半径が 0 を超える曲線は、弦の長さの合計が anchorL 以下になる kk 本ごとに目印（budget.ts と同じ式）
  return anchorStepOf(rmax, Math.abs(cv[o + 8]), segs);
}

/** 表の中身（GPU へ渡す前。検査で試作の表と比べるためにも使う） */
/** K の量（GPU に置く量・確保する量・作る一時の量）。KLines と、量を数える道具（tools/measure-budget.ts）で同じ式を使う */
export interface KSize {
  gpuBytes: { order: number; lines: number; curves: number };
  nowBytes: number;
  allocBytes: number;
  tempBytes: number;
}

/**
 * n：描く線分の数、lines：実の線分、nRuns：区切り、curves・anchors：曲線と目印の点の数、
 * curveRows・anchorRows：曲線の表と目印の点のテクスチャの行の数
 */
export function kSize(n: number, lines: number, nRuns: number, curves: number, anchors: number, curveRows: number, anchorRows: number): KSize {
  // 行の数は budget.ts の式（読み込みで予算を見るときと同じ）。曲線・目印は渡された行の数を使う
  const r = kRows(n, lines, nRuns, 1, 1);
  const blockRows = r.blockRows;
  const allocRows = r.lineRows * 7 + r.runRows * 2 + blockRows + curveRows * 16 + anchorRows * 4;
  // 作る一時：行ごとに送る配列 2 つ＋（目次 か 曲線の表 4 つと目印の点）
  const chunk = ROWS_PER_SEND * K_TEX_W * (4 + 2) * 4;
  const tables = Math.max(blockRows * K_TEX_W * 4, curveRows * K_TEX_W * 16 * 4 + anchorRows * K_TEX_W * 16);
  return {
    gpuBytes: { order: nRuns * 8 + (Math.ceil(n / (1 << BLOCK_SHIFT)) + 1) * 4, lines: lines * 28, curves: curves * 64 + anchors * 16 },
    nowBytes: n * 28,
    allocBytes: allocRows * K_TEX_W * 4,
    tempBytes: chunk + tables,
  };
}

export interface KTables {
  segments: number;
  /** 実の線分の数 */
  lines: number;
  /** 線の表の 2 つ目（色/レイヤ/線種・つながり）。位置と破線の位置は Scene の配列をそのまま使う */
  lineAttr: Uint32Array;
  runs: Uint32Array;
  block: Uint32Array;
  /** 曲線の表（曲線の番号のまま、4 つずつ） */
  A: Float32Array; B: Float32Array; C: Float32Array; D: Uint32Array;
  /** 目印の点（4 つずつ） */
  E: Float32Array;
  curves: number;
  anchors: number;
}

/**
 * 線分を持たない形の Scene から K の表を作る（GPU には渡さない）。
 * lineAttr は検査用にまとめて作る。描画のときは makeLineAttr を行ごとに呼んで小分けに作る
 */
export function kTables(scene: Scene, style: Uint8Array, dist: Float32Array, withLineAttr = true): KTables {
  void dist;
  const ctx = new KContext(scene, style);
  const lineAttr = withLineAttr ? new Uint32Array(ctx.lines * 2) : new Uint32Array(0);
  if (withLineAttr) ctx.makeLineAttr(0, ctx.lines, lineAttr);
  const t = ctx.curveTables();
  return {
    segments: ctx.n, lines: ctx.lines, lineAttr, runs: ctx.runs, block: ctx.block(),
    A: t.A, B: t.B, C: t.C, D: t.D, E: t.E, curves: t.curves, anchors: t.anchors,
  };
}

/** 表を作るための下ごしらえ（区切りごとのつながり、実の線分がどの区切りに入るか） */
class KContext {
  readonly n: number;
  readonly lines: number;
  readonly runs: Uint32Array;
  readonly nRuns: number;
  /** 区切り r の始まりの継ぎ目（線分 start-1 と start）。最後に 1 つ余分（NOT_JOINED） */
  readonly runJoin: Int16Array;
  private readonly minCos = Math.cos(JOIN_MAX_TURN);

  constructor(private readonly scene: Scene, private readonly style: Uint8Array) {
    this.n = scene.segCount!;
    this.runs = scene.segRuns!;
    this.nRuns = this.runs.length >> 1;
    this.lines = scene.linePos.length >> 2;
    // 区切りの境目のつながり：前後の 1 本ずつを窓口で作って、今の描き方と同じ joinAt で調べる
    const g = segsOf(scene);
    const pos = new Float32Array(8), col = new Uint16Array(2), lay = new Uint8Array(2);
    this.runJoin = new Int16Array(this.nRuns + 1).fill(NOT_JOINED);
    for (let r = 1; r < this.nRuns; r++) {
      const s = this.runs[r * 2];
      if (s <= 0 || s >= this.n) continue;
      g.fill(s - 1, s + 1, { pos, color: col, layer: lay });
      this.runJoin[r] = joinAt(pos, col, lay, 1, this.minCos);
    }
  }

  /** makeLineAttr が前に終えた所（区切りの番号）。前から順に呼ぶときは続きから探す */
  private cur = 0;

  /** 実の線分 [p0, p1) の線の表の 2 つ目を out（2 つずつ）の先頭から作る。前から順に呼ぶと速い */
  makeLineAttr(p0: number, p1: number, out: Uint32Array): void {
    const scene = this.scene, runs = this.runs, nRuns = this.nRuns, n = this.n;
    const col = scene.lineColor, lay = scene.lineLayer, sty = this.style, pos = scene.linePos;
    // p0 が入る線の区切りへ進む（実の番号は区切りの順に増える。戻るときは最初から）
    let r = this.cur;
    if (p0 === 0 || r >= nRuns || (!(runs[r * 2 + 1] & 1) && (runs[r * 2 + 1] >>> 1) > p0)) r = 0;
    const lineEnd = (q: number): number => (runs[q * 2 + 1] >>> 1) + ((q + 1 < nRuns ? runs[(q + 1) * 2] : n) - runs[q * 2]);
    const nextLineRun = (q: number): number => {
      while (q < nRuns && (runs[q * 2 + 1] & 1)) q++;
      return q;
    };
    r = nextLineRun(r);
    while (r < nRuns && lineEnd(r) <= p0) r = nextLineRun(r + 1);
    for (let p = p0; p < p1; p++) {
      while (r < nRuns && p >= lineEnd(r)) r = nextLineRun(r + 1);
      if (r >= nRuns) throw new KBuildError('error', '実の線分の区切りが見つからない');
      const rP = runs[r * 2 + 1] >>> 1, last = lineEnd(r) - 1;
      const js = p === rP ? this.runJoin[r] : joinAt(pos, col, lay, p, this.minCos);
      const je = p === last ? this.runJoin[r + 1] : joinAt(pos, col, lay, p + 1, this.minCos);
      const w = (p - p0) * 2;
      out[w] = col[p] | (lay[p] << 16) | ((sty.length ? sty[p] : 0) << 24);
      out[w + 1] = (js & 0xffff) | ((je & 0xffff) << 16);
    }
    this.cur = r < nRuns ? r : 0;
  }

  /** 64 本ごとの目次（試作と同じ：最後に余分を足し、行の終わりまで最後の区切りで埋める） */
  block(rows?: number): Uint32Array {
    const runs = this.runs, nRuns = this.nRuns, n = this.n;
    const nBlocks = Math.ceil(n / (1 << BLOCK_SHIFT)) + 1;
    const len = rows !== undefined ? rows * K_TEX_W : Math.ceil((nBlocks + 1) / K_TEX_W) * K_TEX_W;
    const block = new Uint32Array(len);
    let r = 0;
    for (let b = 0; b < nBlocks; b++) {
      const at = Math.min(b << BLOCK_SHIFT, n);
      while (r + 1 < nRuns && runs[(r + 1) * 2] <= at) r++;
      block[b] = r;
    }
    block.fill(Math.max(nRuns - 1, 0), nBlocks);
    return block;
  }

  /** 曲線の表（曲線の番号のまま）と目印の点 */
  curveTables(): { A: Float32Array; B: Float32Array; C: Float32Array; D: Uint32Array; E: Float32Array; curves: number; anchors: number } {
    const scene = this.scene, runs = this.runs, nRuns = this.nRuns;
    const cv = scene.curves, cl = scene.curveLines!;
    const total = Math.floor(cv.length / CURVE_STRIDE);
    const rows = Math.ceil(Math.max(total, 1) / K_TEX_W);
    const A = new Float32Array(rows * K_TEX_W * 4), B = new Float32Array(A.length), C = new Float32Array(A.length), D = new Uint32Array(A.length);
    // 目印の点の数を先に数える
    let nAnchors = 0, curves = 0;
    for (let r = 0; r < nRuns; r++) {
      const code = runs[r * 2 + 1];
      if (!(code & 1)) continue;
      const k = code >>> 1, segs = cl[k * 2 + 1];
      const kk = anchorStep(cv, k, segs);
      if (kk > 0) nAnchors += Math.ceil(segs / kk);
      curves++;
    }
    const E = new Float32Array(Math.ceil(Math.max(nAnchors, 1) / K_TEX_W) * K_TEX_W * 4);
    const cCol = scene.curveColor!, cLay = scene.curveLayer!, cSty = scene.curveStyle!, cDst = scene.curveDist!;
    let an = 0;
    for (let r = 0; r < nRuns; r++) {
      const code = runs[r * 2 + 1];
      if (!(code & 1)) continue;
      const k = code >>> 1, o = k * CURVE_STRIDE, segs = cl[k * 2 + 1];
      const cx = cv[o + 1], cy = cv[o + 2], ux = cv[o + 3], uy = cv[o + 4], vx = cv[o + 5], vy = cv[o + 6];
      const st = cv[o + 7], sw = cv[o + 8];
      const kk = anchorStep(cv, k, segs);
      // 破線の位置に使う 1 区間の弦の長さの平均。真円は式で、楕円は今と同じく点を順に作って足す（試作と同じ）
      let chordAvg: number;
      const ru = Math.hypot(ux, uy), rv = Math.hypot(vx, vy);
      if (Math.abs(ru - rv) <= 1e-12 * ru && Math.abs(ux * vx + uy * vy) <= 1e-12 * ru * rv) {
        chordAvg = 2 * ru * Math.sin(Math.abs(sw / segs) / 2);
      } else {
        let chord = 0;
        let px = cx + ux * Math.cos(st) + vx * Math.sin(st), py = cy + uy * Math.cos(st) + vy * Math.sin(st);
        for (let s2 = 1; s2 <= segs; s2++) {
          const th = st + (sw * s2) / segs;
          const x = cx + ux * Math.cos(th) + vx * Math.sin(th), y = cy + uy * Math.cos(th) + vy * Math.sin(th);
          chord += Math.hypot(x - px, y - py);
          px = x; py = y;
        }
        chordAvg = chord / segs;
      }
      const cs0 = Math.cos(st), sn0 = Math.sin(st);
      const [cxH, cxL] = hilo(cx), [cyH, cyL] = hilo(cy);
      const [d0, d1] = splitAngle(sw / segs);
      const q = k * 4;
      A[q] = cxH; A[q + 1] = cyH; A[q + 2] = ux * cs0 + vx * sn0; A[q + 3] = uy * cs0 + vy * sn0;
      B[q] = vx * cs0 - ux * sn0; B[q + 1] = vy * cs0 - uy * sn0; B[q + 2] = cxL; B[q + 3] = cyL;
      // 破線の始まりは、今の形で最初の線分に入れる値（倍精度を単精度に丸めたもの）と同じ
      C[q] = d0; C[q + 1] = d1; C[q + 2] = chordAvg; C[q + 3] = cDst[k];
      D[q] = cCol[k] | (cLay[k] << 16) | (cSty[k] << 24);
      D[q + 1] = (this.runJoin[r] & 0xffff) | ((this.runJoin[r + 1] & 0xffff) << 16);
      D[q + 2] = an;
      D[q + 3] = segs | (kk << 16);
      if (kk > 0) {
        for (let m = 0; m * kk < segs; m++) {
          const th = st + (sw * m * kk) / segs;
          const [xH, xL] = hilo(cx + ux * Math.cos(th) + vx * Math.sin(th)), [yH, yL] = hilo(cy + uy * Math.cos(th) + vy * Math.sin(th));
          E[an * 4] = xH; E[an * 4 + 1] = yH; E[an * 4 + 2] = xL; E[an * 4 + 3] = yL; an++;
        }
      }
    }
    return { A, B, C, D, E, curves, anchors: nAnchors };
  }
}

/** GPU に置いた K の表（1 つの図面の分）。描画面が作り直されたら作り直す */
export class KLines {
  readonly stats: KStats;
  private readonly textures: WebGLTexture[] = [];
  private readonly vao: WebGLVertexArrayObject;
  private readonly corner: WebGLBuffer;
  private disposed = false;

  /**
   * 作る。失敗したら作りかけを全部消して KBuildError を投げる（呼ぶ側は今の描き方へ戻す）。
   * style・dist は実の線分ごとの線種と破線の位置（エで詰めていれば広げたもの）
   */
  constructor(private readonly gl: WebGL2RenderingContext, scene: Scene, style: Uint8Array, dist: Float32Array) {
    const t0 = performance.now();
    const pre = kPrecheck(scene);
    if (pre) throw new KBuildError(pre);
    // 作り始める前の GPU のエラーを読み捨てる（作る間に出たものだけを見るため）
    for (let i = 0; i < 16 && gl.getError() !== gl.NO_ERROR; i++) { /* 読み捨て */ }
    // 呼ぶ側（Renderer.setScene）は線分の VAO を結んだまま呼び、K が使えなければその VAO に今の描き方の線分を結ぶ。
    // 作る途中で結んだ VAO と配列は、成功しても失敗しても元に戻す
    const prevVao = gl.getParameter(gl.VERTEX_ARRAY_BINDING) as WebGLVertexArrayObject | null;
    const prevBuf = gl.getParameter(gl.ARRAY_BUFFER_BINDING) as WebGLBuffer | null;
    let vao: WebGLVertexArrayObject | null = null, corner: WebGLBuffer | null = null;
    try {
      const ctx = new KContext(scene, style);
      const lines = ctx.lines, n = ctx.n;
      const maxRows = gl.getParameter(gl.MAX_TEXTURE_SIZE) as number;
      const rowsOf = (count: number): number => Math.ceil(Math.max(count, 1) / K_TEX_W);
      const lineRows = rowsOf(lines);
      const runRows = rowsOf(ctx.nRuns);
      const blockRows = Math.ceil((Math.ceil(n / (1 << BLOCK_SHIFT)) + 2) / K_TEX_W);
      const curveTotal = Math.floor(scene.curves.length / CURVE_STRIDE);
      if (Math.max(lineRows, runRows, blockRows, rowsOf(curveTotal)) > maxRows) throw new KBuildError('tex-size');
      // 線の表：位置（Scene の配列から行ごとに）
      const chunkF = new Float32Array(ROWS_PER_SEND * K_TEX_W * 4);
      const chunkU = new Uint32Array(ROWS_PER_SEND * K_TEX_W * 2);
      this.texRows(gl.RGBA32F, gl.RGBA, gl.FLOAT, 4, lineRows, lines, (from, to, out) => {
        (out as Float32Array).set(scene.linePos.subarray(from * 4, to * 4));
      }, chunkF);
      // 色/レイヤ/線種・つながり
      this.texRows(gl.RG32UI, gl.RG_INTEGER, gl.UNSIGNED_INT, 2, lineRows, lines, (from, to, out) => {
        ctx.makeLineAttr(from, to, out as Uint32Array);
      }, chunkU);
      // 破線の位置
      this.texRows(gl.R32F, gl.RED, gl.FLOAT, 1, lineRows, lines, (from, to, out) => {
        if (dist.length >= to) (out as Float32Array).set(dist.subarray(from, to));
        else (out as Float32Array).fill(0, 0, to - from);
      }, chunkF);
      // 区切りの表（Scene.segRuns そのもの）
      this.texRows(gl.RG32UI, gl.RG_INTEGER, gl.UNSIGNED_INT, 2, runRows, ctx.nRuns, (from, to, out) => {
        (out as Uint32Array).set(ctx.runs.subarray(from * 2, to * 2));
      }, chunkU);
      // 目次
      const block = ctx.block(blockRows);
      this.texWhole(gl.R32UI, gl.RED_INTEGER, gl.UNSIGNED_INT, blockRows, block);
      // 曲線の表と目印の点
      const t = ctx.curveTables();
      if (rowsOf(t.anchors) > maxRows) throw new KBuildError('tex-size');
      const cRows = t.A.length / 4 / K_TEX_W;
      this.texWhole(gl.RGBA32F, gl.RGBA, gl.FLOAT, cRows, t.A);
      this.texWhole(gl.RGBA32F, gl.RGBA, gl.FLOAT, cRows, t.B);
      this.texWhole(gl.RGBA32F, gl.RGBA, gl.FLOAT, cRows, t.C);
      this.texWhole(gl.RGBA32UI, gl.RGBA_INTEGER, gl.UNSIGNED_INT, cRows, t.D);
      this.texWhole(gl.RGBA32F, gl.RGBA, gl.FLOAT, t.E.length / 4 / K_TEX_W, t.E);
      vao = gl.createVertexArray()!;
      gl.bindVertexArray(vao);
      corner = gl.createBuffer()!;
      gl.bindBuffer(gl.ARRAY_BUFFER, corner);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, -1, 0, 1, 1, -1, 1, 1]), gl.STATIC_DRAW);
      gl.enableVertexAttribArray(0);
      gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
      gl.bindVertexArray(prevVao);
      gl.bindBuffer(gl.ARRAY_BUFFER, prevBuf);
      gl.bindTexture(gl.TEXTURE_2D, null);
      const err = gl.getError();
      if (err === gl.OUT_OF_MEMORY) throw new KBuildError('gl-memory');
      if (err !== gl.NO_ERROR || gl.isContextLost()) throw new KBuildError('error', `GL ${err}`);
      const size = kSize(n, lines, ctx.nRuns, t.curves, t.anchors, cRows, t.E.length / 4 / K_TEX_W);
      this.stats = { segments: n, lines, curves: t.curves, runs: ctx.nRuns, anchors: t.anchors, ...size, buildMs: performance.now() - t0 };
    } catch (e) {
      for (const tx of this.textures) gl.deleteTexture(tx);
      this.textures.length = 0;
      if (vao) gl.deleteVertexArray(vao);
      if (corner) gl.deleteBuffer(corner);
      gl.bindVertexArray(prevVao);
      gl.bindBuffer(gl.ARRAY_BUFFER, prevBuf);
      gl.bindTexture(gl.TEXTURE_2D, null);
      if (e instanceof KBuildError) throw e;
      throw new KBuildError('error', e instanceof Error ? e.message : String(e));
    }
    this.vao = vao!;
    this.corner = corner!;
  }

  private newTexture(): WebGLTexture {
    const gl = this.gl;
    const t = gl.createTexture()!;
    this.textures.push(t);
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    return t;
  }

  /** 中身を全部持っている配列をそのままテクスチャにする */
  private texWhole(ifmt: number, fmt: number, type: number, rows: number, data: ArrayBufferView): void {
    const gl = this.gl;
    this.newTexture();
    gl.texImage2D(gl.TEXTURE_2D, 0, ifmt, K_TEX_W, rows, 0, fmt, type, data);
  }

  /**
   * 1 件 per 個の値を count 件、ROWS_PER_SEND 行ずつ作りながらテクスチャへ渡す（全部を並べた写しを作らない）。
   * 余白（count 件より後ろ）は 0
   */
  private texRows(
    ifmt: number, fmt: number, type: number, per: number, rows: number, count: number,
    make: (from: number, to: number, out: Float32Array | Uint32Array) => void, chunk: Float32Array | Uint32Array,
  ): void {
    const gl = this.gl;
    this.newTexture();
    gl.texStorage2D(gl.TEXTURE_2D, 1, ifmt, K_TEX_W, rows);
    for (let row = 0; row < rows; row += ROWS_PER_SEND) {
      const from = row * K_TEX_W;
      const h = Math.min(ROWS_PER_SEND, rows - row);
      const to = Math.min(count, from + h * K_TEX_W);
      const out = chunk.subarray(0, h * K_TEX_W * per);
      if (to > from) make(from, to, out);
      const filled = Math.max(0, to - from) * per;
      if (filled < out.length) out.fill(0, filled);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, row, K_TEX_W, h, fmt, type, out);
    }
  }

  /**
   * 描く。今の描き方の線の描画と同じ値を渡す（renderer.ts の paint から呼ぶ）。
   * 左下が (x, y)、大きさ w × h のビューポート（デバイスピクセル）。パレットは TEXTURE0 に結んであること
   */
  draw(
    p: KProgram, view: View, x: number, y: number, w: number, h: number, dpr: number, widthScale: number,
    paletteTex: WebGLTexture | null, layerMask: Uint32Array, dashes: Uint32Array,
    cull: { vao: WebGLVertexArrayObject; count: number } | null = null,
    skip: { ranges: Uint32Array; n: number } | null = null,
    range: readonly [number, number] | null = null,
  ): void {
    if (this.disposed) return;
    const gl = this.gl, u = p.u;
    gl.useProgram(p.prog);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, paletteTex);
    gl.uniform1i(u.uPalette, 0);
    TEX_NAMES.forEach((name, i) => {
      gl.activeTexture(gl.TEXTURE1 + i);
      gl.bindTexture(gl.TEXTURE_2D, this.textures[i]);
      gl.uniform1i(u[name], 1 + i);
    });
    gl.uniform1uiv(u.uLayerMask, layerMask);
    gl.uniform2f(u.uCenter, 0, 0);
    const [xh, xl] = hilo(view.cx), [yh, yl] = hilo(view.cy);
    gl.uniform2f(u.uEyeH, xh, yh);
    gl.uniform2f(u.uEyeL, xl, yl);
    gl.uniform2f(u.uScale, (2 * view.zoom) / w, (2 * view.zoom) / h);
    gl.uniform2f(u.uPixel, 2 / w, 2 / h);
    gl.uniform1f(u.uHalfWidth, (lineWidthAt(view.zoom, dpr) * widthScale * dpr) / 2);
    gl.uniform1f(u.uZoom, view.zoom);
    gl.uniform2f(u.uWinCenter, x + w / 2, y + h / 2);
    gl.uniform1f(u.uDot, DASH_DOT * dpr * widthScale);
    gl.uniform1f(u.uPointMin, POINT_MIN * dpr * widthScale);
    gl.uniform4uiv(u.uDash, dashes);
    // 段階 B-1：詰めた番号表があれば、その番号の線分だけを番号の順に描く（無ければ全部を番号の順に）
    gl.uniform1i(u.uUseIdx, cull ? 1 : 0);
    // W-2（D-187）：番号の範囲 [from, to) だけを描く（番号の順は同じなので、範囲を順に描けば全部を 1 回で描いたのと同じ絵）
    const from = !cull && range ? Math.max(0, Math.min(range[0], this.stats.segments)) : 0;
    const to = !cull && range ? Math.max(from, Math.min(range[1], this.stats.segments)) : this.stats.segments;
    gl.uniform1ui(u.uBase, from);
    // I-114（D-182、案 A）：細かく描き直した曲線の弦は描かない（無ければ 0 本）
    if (skip && skip.n > 0) gl.uniform4uiv(u.uSkip, skip.ranges);
    gl.uniform1i(u.uSkipN, skip ? skip.n : 0);
    // 番号の入力を使わないときも、整数の型の既定値にしておく（WebGL2 は入力の型が合わないと描かない）
    if (!cull) gl.vertexAttribI4ui(1, 0, 0, 0, 0);
    gl.bindVertexArray(cull ? cull.vao : this.vao);
    const count = cull ? cull.count : to - from;
    if (count > 0) gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, count);
    gl.bindVertexArray(null);
    // ほかの描画のために、使ったテクスチャの組を外して TEXTURE0 に戻す
    for (let i = 0; i < TEX_NAMES.length; i++) {
      gl.activeTexture(gl.TEXTURE1 + i);
      gl.bindTexture(gl.TEXTURE_2D, null);
    }
    gl.activeTexture(gl.TEXTURE0);
  }

  /** GPU の表を消す。描画面が失われたあと（テクスチャがもう無い）でも呼んでよい */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    const gl = this.gl;
    if (gl.isContextLost()) return;
    for (const t of this.textures) gl.deleteTexture(t);
    gl.deleteVertexArray(this.vao);
    gl.deleteBuffer(this.corner);
  }
}
