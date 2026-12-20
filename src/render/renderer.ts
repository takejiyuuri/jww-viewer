import { DASH_STYLES, type Scene } from './geometry.ts';
import { stage } from '../stagelog.ts';
import { stage5 } from '../stage5.ts';
import { segsOf } from './segs.ts';
import { KBuildError, KLines, kPrecheck, kProgram, kProgramKind, type KFallback, type KProgram, type KStats } from './kdraw.ts';
import { GPU_LINE_BUDGET, NOW_SEG_GPU_BYTES, nowOverBudget } from './budget.ts';
import { KCull, type CullAsk, needRect, type CullIndex, type Rect } from './kcull.ts';
import { MotionImage, aroundSize, AROUND_SCALE, AROUND_SPAN } from './motion.ts';
import { MAX_RANGES, planFine, type FinePlan } from './finecurve.ts';

/**
 * 色番号からパレットの色を引く。パレットは 256 色ずつ横に並べたテクスチャで、
 * A が 0 の色は隠している色として扱う。
 */
export const PALETTE_LOOKUP = `
uniform highp sampler2D uPalette;
vec4 paletteColor(uint index) {
  return texelFetch(uPalette, ivec2(int(index & 255u), int(index >> 8u)), 0);
}

// レイヤ（0〜255）ごとに表示するかどうかを 256 ビットで持つ
uniform uint uLayerMask[8];
bool layerVisible(uint layer) {
  return (uLayerMask[layer >> 5u] & (1u << (layer & 31u))) != 0u;
}`;

/**
 * つながった線分どうしを、継ぎ目の二等分線（マイター）で突き合わせる曲がりの上限。
 * 円弧を折った継ぎ目（最大 90°）はすべて入り、鋭く折り返す所は今までどおり端を張り出す
 */
export const JOIN_MAX_TURN = (100 * Math.PI) / 180;
/** 突き合わせる曲がりの、角度の半分の tan の上限 */
export const JOIN_TAN = Math.tan(JOIN_MAX_TURN / 2);
/** 前後の線分とつながっていない端の印 */
export const NOT_JOINED = -32768;
/** 線種の代わりに付ける、実点の丸の印 */
export const DOT_STYLE = 255;
/** K を使わなかった理由の番号（処理の段階の記録の a） */
const K_FALLBACK_CODE: Record<KFallback, number> = { off: 0, 'not-lazy': 1, 'no-curves': 2, far: 3, 'tex-size': 4, shader: 5, 'gl-memory': 6, error: 7, paused: 8 };

/**
 * 破線の 1 ドットの長さ（CSS ピクセル）。Jw_cad は線種の模様を画面のドットで描くので、拡大・縮小しても変わらない。
 * パソコンの画面のドットと、手元で見る iPhone の CSS ピクセルが目にほぼ同じ大きさに見えるくらいにしている
 */
export const DASH_DOT = 1.25;
/** 実点の丸の最小の半径（CSS ピクセル）。縮小しても線より太い点として見えるように */
export const POINT_MIN = 1.1;

/** uSkip の uvec4 の数（範囲は 2 倍） */
export const SKIP_VECS = MAX_RANGES / 2;

export const LINE_VS = `#version 300 es
layout(location = 0) in vec2 aCorner;
layout(location = 1) in vec4 aSeg;
layout(location = 2) in uint aColorIndex;
layout(location = 3) in uint aLayer;
// 前後の線分とのつながり（x = 始点の側、y = 終点の側）。${NOT_JOINED} はつながっていない。
// ほかは継ぎ目で曲がる角度の半分の tan を、JOIN_TAN を 32767 として表したもの（左へ曲がるとき正）
layout(location = 4) in ivec2 aJoin;
// 線種番号（${DASH_STYLES} 以上は実線、${DOT_STYLE} は実点の丸）と、図形の始まりから線分の始点までの長さ（図面座標）。
// 実点では長さの代わりに丸の半径（用紙上の mm）
layout(location = 5) in uint aStyle;
layout(location = 6) in float aDist;

const float JOIN_TAN = ${JOIN_TAN.toFixed(9)};

// I-114（D-182、案 A）：描かない線分の番号の範囲 [x, y)（uvec4 1 つに 2 つ、始まりの順で重ならない）。
// とても大きく拡大したとき、細かく折り直して別に描く曲線の弦（render/finecurve.ts）。ふだんは uSkipN が 0
uniform uvec4 uSkip[${SKIP_VECS}];
uniform int uSkipN;
uvec2 skipRange(int r) {
  uvec4 q = uSkip[r >> 1];
  return (r & 1) == 0 ? q.xy : q.zw;
}
bool skipped(uint id) {
  if (uSkipN <= 0 || id < uSkip[0].x) return false;
  int lo = 0, hi = uSkipN - 1;
  while (lo < hi) {
    int mid = (lo + hi + 1) >> 1;
    if (skipRange(mid).x <= id) lo = mid; else hi = mid - 1;
  }
  return id < skipRange(lo).y;
}

uniform vec2 uCenter;
uniform vec2 uScale;
uniform vec2 uPixel;
uniform float uHalfWidth;
// 図面 1mm あたりのデバイスピクセル数と、ビューの中心のウィンドウ座標（デバイスピクセル、左下原点）
uniform float uZoom;
uniform vec2 uWinCenter;
// 破線の 1 ドットと、実点の丸の最小の半径（デバイスピクセル）
uniform float uDot;
uniform float uPointMin;
// 線種ごとの模様。2 線種ずつ（ビット列, 1 周期のビット数 | 1 ビットのドット数 << 8）を並べる
uniform uvec4 uDash[${DASH_STYLES / 2}];
${PALETTE_LOOKUP}

out vec3 vColor;
out float vEdge;
out float vHalfPx;
// 模様のビット列と 1 周期のビット数（0 は実線、${DOT_STYLE} は実点の丸）
flat out uint vDashBits;
flat out uint vDashUnit;
// 1 ビットの長さ（デバイスピクセル）
flat out float vDashStep;
// 模様を測る基準の点（ウィンドウ座標）。実点では丸の中心
flat out vec2 vDashOrigin;
// xy は線の向き、z は基準の点での模様の位置（デバイスピクセル）
flat out vec3 vDashAxis;

void main() {
  vec4 pc = paletteColor(aColorIndex);
  vColor = pc.rgb;
  vHalfPx = uHalfWidth;
  vDashBits = 0u;
  vDashUnit = 0u;
  vDashStep = 1.0;
  vDashOrigin = vec2(0.0);
  vDashAxis = vec3(1.0, 0.0, 0.0);
  if (pc.a < 0.5 || !layerVisible(aLayer) || skipped(uint(gl_InstanceID))) {
    // 隠している色やレイヤの線（と、細かく描き直した曲線の弦）は、描画範囲の外へ追い出して描かない
    vEdge = 0.0;
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    return;
  }

  vec2 p1 = aSeg.xy;
  vec2 p2 = aSeg.zw;
  vec2 d = p2 - p1;
  float len = length(d);
  vec2 dir = len > 0.0 ? d / len : vec2(1.0, 0.0);
  vec2 nrm = vec2(-dir.y, dir.x);

  // 端をぼかすぶんだけ外側に広げる。線そのものの太さは変えない
  float halfW = uHalfWidth + 0.5;
  if (aStyle == ${DOT_STYLE}u) {
    // 実点は用紙上の半径の丸（小さくなりすぎないよう下限を付ける）。四角を張って、丸く切り抜くのは FS
    float r = max(aDist * uZoom, uPointMin);
    halfW = r + 0.5;
    vHalfPx = r;
    vDashUnit = ${DOT_STYLE}u;
    vDashOrigin = (p1 - uCenter) * uZoom + uWinCenter;
  } else if (aStyle < ${DASH_STYLES}u) {
    uvec4 pair = uDash[aStyle >> 1u];
    uvec2 dash = (aStyle & 1u) == 0u ? pair.xy : pair.zw;
    uint unit = dash.y & 255u;
    if (unit > 0u) {
      vDashBits = dash.x;
      vDashUnit = unit;
      vDashStep = float(dash.y >> 8u) * uDot;
      // 模様の位置は、線の上で画面の中心にいちばん近い点を基準にして、ウィンドウ座標で測る。
      // 図形の始まりから図面座標のまま数えると、大きく拡大したときに桁が足りず模様が崩れるため。
      // 基準の点での位置は 1 周期の中に丸めておく（図形の始まりから続く模様になる）
      float t0 = clamp(dot(uCenter - p1, dir), 0.0, len);
      vDashOrigin = (p1 - uCenter + dir * t0) * uZoom + uWinCenter;
      vDashAxis = vec3(dir, mod((aDist + t0) * uZoom, float(unit) * vDashStep));
    }
  }

  // 端点は補間せずにそのまま使う。mix だと GPU によっては p2 からわずかにずれ、
  // 突き合わせた継ぎ目が大きく拡大したときに割れて見える
  vec2 base = aCorner.x < 0.5 ? p1 : p2;
  vec2 clip = (base - uCenter) * uScale;
  // 線幅ぶんの押し出しと、継ぎ目を埋めるための端の張り出し
  vec2 side = nrm * aCorner.y * halfW * uPixel;
  int join = aCorner.x < 0.5 ? aJoin.x : aJoin.y;
  float ext = halfW;
  if (join != ${NOT_JOINED}) {
    // 前後の線分とつながる端（細かく折った円弧の継ぎ目など）は、継ぎ目の二等分線で突き合わせる。
    // 曲がりの外側は伸ばし、内側は縮めるので、隙間も重なりもできない。
    // 重なると縁のぼかしが塗り重なり、短い線分の続く曲線ほど太って見える
    ext = -aCorner.y * halfW * float(join) / 32767.0 * JOIN_TAN;
    // 画面の上でとても短い線分では、内側を縮めすぎて形が裏返らないようにする
    ext = max(ext, -0.5 * len * uScale.x / uPixel.x);
  }
  vec2 cap = dir * (aCorner.x * 2.0 - 1.0) * ext * uPixel;

  gl_Position = vec4(clip + side + cap, 0.0, 1.0);
  vEdge = aCorner.y * halfW;
}`;

const TRI_VS = `#version 300 es
layout(location = 0) in vec2 aPos;
layout(location = 1) in uint aColorIndex;
layout(location = 2) in uint aLayer;

uniform vec2 uCenter;
uniform vec2 uScale;
// 塗りの色がパレットのどこから並んでいるか（線と同じ色を使うなら 0）
uniform uint uFillOffset;
${PALETTE_LOOKUP}

out vec3 vColor;

void main() {
  vec4 pc = paletteColor(aColorIndex + uFillOffset);
  vColor = pc.rgb;
  gl_Position = pc.a < 0.5 || !layerVisible(aLayer)
    ? vec4(2.0, 2.0, 2.0, 1.0)
    : vec4((aPos - uCenter) * uScale, 0.0, 1.0);
}`;

/** 塗り用。そのまま出す */
const FS = `#version 300 es
precision mediump float;
in vec3 vColor;
out vec4 fragColor;
void main() {
  fragColor = vec4(vColor, 1.0);
}`;

/**
 * 線用。端の 1 ピクセルを透かして階段状のギザつきを消す。
 * 端末側の MSAA に頼らないので、拡大鏡の中でも同じように滑らかになる。
 * 破線は線に沿った位置（ウィンドウ座標で測る）が模様の 0 のビットに当たる所を描かない。
 * 実点は中心からの距離で丸く切り抜く。
 * 画面の座標とビット列を扱うので、精度は highp にする（mediump では大きな画面で位置がずれる）
 */
export const LINE_FS = `#version 300 es
precision highp float;
precision highp int;
in vec3 vColor;
in float vEdge;
in float vHalfPx;
flat in uint vDashBits;
flat in uint vDashUnit;
flat in float vDashStep;
flat in vec2 vDashOrigin;
flat in vec3 vDashAxis;
out vec4 fragColor;
void main() {
  float dist = abs(vEdge);
  if (vDashUnit == ${DOT_STYLE}u) {
    dist = length(gl_FragCoord.xy - vDashOrigin);
  } else if (vDashUnit > 0u) {
    float s = dot(gl_FragCoord.xy - vDashOrigin, vDashAxis.xy) + vDashAxis.z;
    uint bit = min(uint(mod(s, float(vDashUnit) * vDashStep) / vDashStep), vDashUnit - 1u);
    if (((vDashBits >> (31u - bit)) & 1u) == 0u) discard;
  }
  float a = clamp(vHalfPx + 0.5 - dist, 0.0, 1.0);
  if (a <= 0.003) discard;
  fragColor = vec4(vColor, a);
}`;

/** パレットのテクスチャ 1 行に並べる色数 */
const PALETTE_ROW = 256;

/** 拡大して見ているときの線の太さ（CSS ピクセル）。累進では図面の線は細めにして、寸法の数字と矢印を目立たせる */
const LINE_WIDTH_MAX = 0.8;
/** 縮小して見ているときの線の太さ（CSS ピクセル）。ただし端末の 1 ピクセルより細くはしない */
const LINE_WIDTH_MIN = 0.4;
/**
 * 線の太さを変える倍率の範囲（用紙 1mm が画面で何 CSS ピクセルになるか）。
 * これより縮小していれば最も細く、拡大していれば最も太くし、あいだは倍率の対数に比例して太らせる。
 * iPhone の縦向きで用紙全体を表示すると、A1 でおよそ 0.45、A3 でおよそ 0.9 になる
 */
const WIDTH_ZOOM_LO = 0.5;
const WIDTH_ZOOM_HI = 4;

/**
 * 表示の倍率に合わせた線の太さ（CSS ピクセル）。
 * 画面の上で同じ太さのままだと、縮小して図面が小さくなるほど線が図面に対して太り、
 * 間の狭い線どうしがつぶれて重く見えるので、縮小するほど細くする。
 */
export function lineWidthAt(zoom: number, dpr: number): number {
  // 図面の座標は用紙上の mm なので、zoom / dpr が用紙 1mm あたりの CSS ピクセル
  const perMm = zoom / dpr;
  const t = perMm > 0 && Number.isFinite(perMm)
    ? Math.min(1, Math.max(0, Math.log(perMm / WIDTH_ZOOM_LO) / Math.log(WIDTH_ZOOM_HI / WIDTH_ZOOM_LO)))
    : 1;
  return Math.max(LINE_WIDTH_MIN * Math.pow(LINE_WIDTH_MAX / LINE_WIDTH_MIN, t), 1 / dpr);
}

/**
 * 線分 i-1 と i の継ぎ目の値（つながっていなければ NOT_JOINED）。
 * 端点が一致し、色とレイヤも同じ（表示・非表示がそろう）で、曲がりが JOIN_MAX_TURN 以下のものだけをつながりとみなし、
 * 継ぎ目で曲がる角度の半分の tan（左へ曲がるとき正）を、JOIN_TAN を 32767 とした整数で返す
 */
export function joinAt(pos: Float32Array, color: Uint16Array, layer: Uint8Array, i: number, minCos: number): number {
  const a = (i - 1) * 4;
  const b = i * 4;
  if (pos[a + 2] !== pos[b] || pos[a + 3] !== pos[b + 1]) return NOT_JOINED;
  if (color[i - 1] !== color[i] || layer[i - 1] !== layer[i]) return NOT_JOINED;
  const ux = pos[a + 2] - pos[a], uy = pos[a + 3] - pos[a + 1];
  const vx = pos[b + 2] - pos[b], vy = pos[b + 3] - pos[b + 1];
  const lu = Math.hypot(ux, uy), lv = Math.hypot(vx, vy);
  const dot = ux * vx + uy * vy;
  if (!(lu > 0 && lv > 0) || dot / (lu * lv) < minCos) return NOT_JOINED;
  // tan(θ/2) = sinθ / (1 + cosθ)
  const tan = (ux * vy - uy * vx) / (lu * lv + dot);
  return Math.max(-32767, Math.min(32767, Math.round((tan / JOIN_TAN) * 32767)));
}

/**
 * 線分ごとに、直前・直後の線分とのつながりを調べる（始点の側・終点の側の 2 つずつ）。値は joinAt。
 * 全部の線分の分を一度に作る元の形。画面へ渡すときは joinTangentsRange で小分けに作る（中身は同じ）
 */
export function joinTangents(pos: Float32Array, color: Uint16Array, layer: Uint8Array): Int16Array {
  const n = Math.floor(pos.length / 4);
  const out = new Int16Array(n * 2).fill(NOT_JOINED);
  const minCos = Math.cos(JOIN_MAX_TURN);
  for (let i = 1; i < n; i++) {
    const q = joinAt(pos, color, layer, i, minCos);
    if (q === NOT_JOINED) continue;
    out[(i - 1) * 2 + 1] = q;
    out[i * 2] = q;
  }
  return out;
}

/**
 * joinTangents のうち、線分 from〜to-1 の分だけを out（長さ (to-from)*2 以上）の先頭に作る。
 * 範囲の外の線分との継ぎ目（from-1 と from、to-1 と to）も同じように調べるので、
 * どう区切っても、つなげれば joinTangents と 1 つも違わない
 */
export function joinTangentsRange(
  pos: Float32Array, color: Uint16Array, layer: Uint8Array, from: number, to: number, out: Int16Array,
): void {
  const n = Math.floor(pos.length / 4);
  out.fill(NOT_JOINED, 0, (to - from) * 2);
  const minCos = Math.cos(JOIN_MAX_TURN);
  for (let i = Math.max(1, from); i <= Math.min(n - 1, to); i++) {
    const q = joinAt(pos, color, layer, i, minCos);
    if (q === NOT_JOINED) continue;
    if (i - 1 >= from) out[(i - 1 - from) * 2 + 1] = q;
    if (i < to) out[(i - from) * 2] = q;
  }
}

/** 画面へ渡すときの小分けの大きさ（バイト）。一度に作る一時データと、まとめて送る量をこれ以下にする */
export const UPLOAD_CHUNK_BYTES = 1 << 20;

/**
 * エ：線種（1 本 1 バイト）と破線の位置（1 本 4 バイト）を GPU へ送ったあとに持っておく、詰めた形。
 * GPU が使い直すのは、コンテキストを取り上げられて作り直すときだけなので、そのとき同じ描画になる分だけを持つ。
 * 線種は同じ値が続く所をまとめ、破線の位置は模様のある線種の線分の分だけ持つ（実線では位置を使わないため）
 */
export interface CompactStyle {
  /** 線分の数 */
  n: number;
  /** 同じ線種が続く区間の始まり（線分の番号）と、その線種 */
  runStart: Uint32Array;
  runStyle: Uint8Array;
  /** 模様のある線種の線分の、破線の位置（線分の順） */
  dist: Float32Array;
}

/** 線種 s の模様の 1 目の長さ（0 なら実線で、破線の位置を使わない）。シェーダの uDash の読み方と同じ */
function dashUnit(dashes: Uint32Array, s: number): number {
  return s < DASH_STYLES ? (dashes[s * 2 + 1] ?? 0) & 255 : 0;
}

export function compactStyle(style: Uint8Array, dist: Float32Array, dashes: Uint32Array): CompactStyle {
  const n = style.length;
  let runs = 0;
  let patterned = 0;
  const uses = new Uint8Array(256);
  for (let s = 0; s < 256; s++) uses[s] = dashUnit(dashes, s) > 0 ? 1 : 0;
  for (let i = 0; i < n; i++) {
    if (i === 0 || style[i] !== style[i - 1]) runs++;
    patterned += uses[style[i]];
  }
  const runStart = new Uint32Array(runs);
  const runStyle = new Uint8Array(runs);
  const keep = new Float32Array(patterned);
  let r = 0;
  let k = 0;
  for (let i = 0; i < n; i++) {
    if (i === 0 || style[i] !== style[i - 1]) {
      runStart[r] = i;
      runStyle[r++] = style[i];
    }
    if (uses[style[i]]) keep[k++] = dist[i];
  }
  return { n, runStart, runStyle, dist: keep };
}

/** 詰めた形から、GPU へ送る線種と破線の位置を作り直す（実線の線分の位置は 0。描画には使わない） */
export function expandStyle(c: CompactStyle, dashes: Uint32Array): { style: Uint8Array; dist: Float32Array } {
  const style = new Uint8Array(c.n);
  const dist = new Float32Array(c.n);
  for (let r = 0; r < c.runStart.length; r++) {
    style.fill(c.runStyle[r], c.runStart[r], r + 1 < c.runStart.length ? c.runStart[r + 1] : c.n);
  }
  let k = 0;
  for (let i = 0; i < c.n; i++) if (dashUnit(dashes, style[i]) > 0) dist[i] = c.dist[k++];
  return { style, dist };
}

const dashedBefore = new WeakMap<CompactStyle, Uint32Array>();
/** 詰めた形（エ）から、線分 i の線種と破線の位置を引く（I-114 案 A で、細かく描き直す曲線の分だけ引く） */
function compactAt(c: CompactStyle, dashes: Uint32Array, i: number): { style: number; dist: number } {
  const rs = c.runStart;
  let lo = 0, hi = rs.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (rs[mid] <= i) lo = mid; else hi = mid - 1;
  }
  const style = c.runStyle[lo] ?? 0;
  if (dashUnit(dashes, style) === 0) return { style, dist: 0 };
  let before = dashedBefore.get(c);
  if (!before) {
    // 区間ごとに、それより前の模様のある線分の数
    before = new Uint32Array(rs.length);
    let k = 0;
    for (let r = 0; r < rs.length; r++) {
      before[r] = k;
      if (dashUnit(dashes, c.runStyle[r]) > 0) k += (r + 1 < rs.length ? rs[r + 1] : c.n) - rs[r];
    }
    dashedBefore.set(c, before);
  }
  return { style, dist: c.dist[before[lo] + (i - rs[lo])] ?? 0 };
}

/** I-114 案 A：細かく描き直す曲線の線分を描く入れ物（画面用と拡大鏡用に 1 つずつ） */
interface FineSlot {
  key: string;
  plan: FinePlan | null;
  vao: WebGLVertexArrayObject | null;
  bufs: WebGLBuffer[];
}

function compile(gl: WebGL2RenderingContext, type: number, src: string): WebGLShader {
  const sh = gl.createShader(type)!;
  gl.shaderSource(sh, src);
  gl.compileShader(sh);
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
    throw new Error(`シェーダのコンパイルに失敗: ${gl.getShaderInfoLog(sh)}`);
  }
  return sh;
}

export function link(gl: WebGL2RenderingContext, vs: string, fs: string): WebGLProgram {
  const p = gl.createProgram()!;
  gl.attachShader(p, compile(gl, gl.VERTEX_SHADER, vs));
  gl.attachShader(p, compile(gl, gl.FRAGMENT_SHADER, fs));
  gl.linkProgram(p);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
    throw new Error(`シェーダのリンクに失敗: ${gl.getProgramInfoLog(p)}`);
  }
  return p;
}

export interface View {
  /** 画面中心の図面座標 */
  cx: number;
  cy: number;
  /** 図面 1mm あたりのデバイスピクセル数 */
  zoom: number;
}

interface LineUniforms {
  center: WebGLUniformLocation;
  scale: WebGLUniformLocation;
  pixel: WebGLUniformLocation;
  hw: WebGLUniformLocation;
  palette: WebGLUniformLocation;
  layers: WebGLUniformLocation;
  zoom: WebGLUniformLocation;
  winCenter: WebGLUniformLocation;
  dot: WebGLUniformLocation;
  pointMin: WebGLUniformLocation;
  dash: WebGLUniformLocation;
  skip: WebGLUniformLocation | null;
  skipN: WebGLUniformLocation | null;
}

interface TriUniforms {
  center: WebGLUniformLocation;
  scale: WebGLUniformLocation;
  palette: WebGLUniformLocation;
  layers: WebGLUniformLocation;
  fillOffset: WebGLUniformLocation;
}

/** WebGL2 が使えない（ロックダウンモードなどで止められている）ときに投げる */
export class NoWebGL2Error extends Error {
  constructor() {
    super('WebGL2 が利用できません');
    this.name = 'NoWebGL2Error';
  }
}

/**
 * 段階 B-1・B-2（D-170）の目安の値（どれも暫定。確かめ用の検査で変えて比べられるように書き換えられる形にしてある）
 * - cullMinSegs：これより線分の少ない図面では詰めた番号表を作らない（全部を描いても速い）
 * - cullPad：表を作る範囲を、見える範囲の幅・高さのこの割合ずつ広げる（少し動かしても作り直さない）
 * - cullZoomUp：表を作ったときよりこの倍率を超えて拡大したら作り直す（広い表のまま描くと、見えない線まで描くため）
 * - cullSkipFrac：見える範囲が図面全体の範囲のこの割合以上なら作らない（全体表示に近いと減らない）
 * - cullStepMs：表の作り直しに 1 こまで使う時間（ms、D-170 の暫定目標 4ms）
 * - cullMaxSegs：表に入れる本数の上限（多すぎる範囲は全部を描くのと変わらない）。図面の線分の半分と GPU の予算でも抑える
 * - motionMinSegs：これより少ない本数で描ける表示では、動かす間も正確に描く（B-2 の絵を使わない）。
 *   motionByTime が true で、同じ状態・同じ画面の大きさで正確な 1 こまの時間を測れているときは、本数ではなく時間で決める（D-176）
 * - motionByTime：正確な 1 こまを GPU が描き終えるまでの時間で、動かす間に絵を使うかを決める（D-176）
 * - motionSlowMs：正確な 1 こまがこの時間（ms）以上かかったら、動かす間は絵を使う
 * - motionFastMs：絵を使っている状態から正確に描く状態へ戻すのは、この時間（ms）以下で描けたときだけ（あいだは前の決めのまま＝行ったり来たりしない）
 * - motionFlipN：同じ状態のまま決めを変えるのは、反対側の値（遅い側なら 16ms 以下、速い側なら 24ms 以上）がこの回数続いたときだけ
 *   （1 回だけの揺れでは変えない、D-177）。状態や画面の大きさが変わって初めて測った値は、その 1 回で決める
 *
 * 拡大鏡を速くする M-1〜M-3（D-177、どれも開発用の切り替え magWide・magFinish・magShare が入っているときだけ。既定 OFF）
 * - magPad（M-1）：拡大鏡の表を作る範囲を、拡大鏡に見える範囲の幅・高さのこの割合ずつ広げる（切ってあれば cullPad と同じ 0.25）
 * - magLead（M-1）：指の進む向きの側を広げ、反対の側を狭める割合（0〜0.9。0 なら先回りしない。広さの合計は同じ）
 * - magFinishMs（M-2）：拡大鏡の表が間に合わないこまで、表を作り終えるのに使ってよい時間の上限（ms。拡大鏡の表だけの例外）
 */
export const drawTune = {
  cullMinSegs: 300_000,
  cullPad: 0.25,
  cullZoomUp: 1.5,
  cullSkipFrac: 0.5,
  cullStepMs: 4,
  cullMaxSegs: 4_000_000,
  motionMinSegs: 1_000_000,
  motionByTime: true,
  motionSlowMs: 24,
  motionFastMs: 16,
  motionFlipN: 2,
  /** I-115（D-187）：測った 1 こまと今の表示で描く本数がこの倍以上違えば、本数の比で見積もる（costBySegs のとき） */
  costSegRatio: 1.5,
  /**
   * W-2（D-187）：止めてから小さな絵を作り始めるまで（ms）と、何回に分けて作るか（1 回分が作っている途中に触れたときの最大の遅れ）。
   * D-194：ビルド40 の実機で、止めて約 1 秒で動かすと作り終えていないことが多かった（止めて正確に描く・0.4 秒待つ・作るのに 0.15〜0.44 秒）
   * → 待ちを 0.15 秒にし、触れたときの遅れが増えないよう 16 回に分ける（1 回分は約半分）
   */
  aroundDelayMs: 150,
  aroundStrips: 16,
  /** T-1（D-187）：拡大鏡の絵を取っておく範囲（拡大鏡の縦横の何倍）。2 倍と 3 倍を比べて決める */
  magTileK: 2,
  magPad: 1.0,
  magLead: 0,
  magFinishMs: 20,
};

/** 段階 B の開発用の切り替え（stage5 の一部）。mag* は拡大鏡の M-1〜M-3（D-177）。書いていなければ切ってある */
export interface DrawSw {
  kCull: boolean; motionImage: boolean; magWide?: boolean; magFinish?: boolean; magShare?: boolean; fineCurve?: boolean;
  /** I-115・T-1・W-2（D-187） */
  costBySegs?: boolean; magTile?: boolean; aroundImage?: boolean;
}

/** T-1：予算を先に取っておく拡大鏡の大きさ（CSS ピクセル。main.ts の拡大鏡の最大 234 と同じ） */
export const MAG_TILE_RESERVE_CSS = 234;
/** T-1：拡大鏡 s × s（デバイスピクセル）のときの取っておく絵の 1 辺（拡大鏡との差を偶数にして、真ん中に置いたとき半画素ずれないように） */
export function magTileSide(s: number, k = drawTune.magTileK): number {
  return s + 2 * Math.round(((k - 1) * s) / 2);
}

/** 拡大鏡の M-1〜M-3 の記録（確かめ用の画面と検査に出す。図面の中身は持たない） */
export interface MagStats {
  /** 拡大鏡を描いたこま：自分の表で描いた・画面用の表で描いた（M-3）・そのこまで作り終えて描いた（M-2）・全部を描いた */
  own: number;
  share: number;
  finish: number;
  full: number;
  /** M-2：作り終えようとした回数・作り終えられなかった回数（全部を描いた） */
  finishTries: number;
  finishMiss: number;
  /** M-2：そのこまで表を作るのに使った時間（ms）。直近 500 回 */
  finishMs: number[];
  /** M-2：作り終えようとしなかった理由の回数（全部を描く時間が分からない・作り終える方が遅い見込み） */
  finishSkipUnknown: number;
  finishSkipSlow: number;
}

/** 確かめ用（B-0、D-177）の描き方の追加。kind：1＝円・円弧だけ、2＝直線の実線だけ、3＝直線の破線・点線だけ。thin：線の太さを 1 画素に。
 * shrink：同じ見え方を縦横半分の大きさで（画素 1/4）。target：半分の大きさの別の描画先に MSAA なし（plain）・あり（msaa）で */
export interface PartOpts { kind?: 1 | 2 | 3; thin?: boolean; shrink?: boolean; target?: 'plain' | 'msaa' }

export class Renderer {
  private gl: WebGL2RenderingContext;
  /** 確かめ用の速さの検査（mcheck.ts、D-165）が、描き終えるのを待つのに使う */
  get context(): WebGL2RenderingContext { return this.gl; }
  private lineProg!: WebGLProgram;
  private triProg!: WebGLProgram;
  private lineVao: WebGLVertexArrayObject | null = null;
  private triVao: WebGLVertexArrayObject | null = null;
  private dotVao: WebGLVertexArrayObject | null = null;
  private lineCount = 0;
  private triCount = 0;
  private dotCount = 0;
  /** 線種ごとの模様（uDash にそのまま渡す） */
  private dashes = new Uint32Array(DASH_STYLES * 2);
  private buffers: WebGLBuffer[] = [];
  /** I-114 案 A（D-182）：細かく描き直す曲線（画面用・拡大鏡用） */
  private fine: { main: FineSlot; inset: FineSlot } = {
    main: { key: '', plan: null, vao: null, bufs: [] },
    inset: { key: '', plan: null, vao: null, bufs: [] },
  };
  /** 確かめ用：直近の画面のこまで、細かく描き直した曲線の数・上限で弦のまま描いた数・線分の数・作った時間（作り直したときだけ） */
  lastFine: { curves: number; left: number; pieces: number; ms: number; built: boolean } = { curves: 0, left: 0, pieces: 0, ms: 0, built: false };
  private paletteTex: WebGLTexture | null = null;

  private uLine!: LineUniforms;
  private uTri!: TriUniforms;

  /** 背景色（0〜1） */
  private background: [number, number, number] = [0.043, 0.047, 0.063];

  readonly canvas: HTMLCanvasElement;

  /** 描画に使っているシーン。コンテキストが失われたときに積み直すために持つ */
  private scene: Scene | null = null;
  /** いま使っているパレット（RGBA）。同じく積み直し用 */
  private palette: Uint8Array = new Uint8Array([255, 255, 255, 255]);
  /** レイヤごとの表示（256 ビット）。既定はすべて表示 */
  private layerMask = new Uint32Array(8).fill(0xffffffff);
  private lost = false;
  /** エ：GPU へ送ったあとに詰めて持っている線種と破線の位置（scene の側は空にしてある） */
  private compact: { scene: Scene; style: CompactStyle } | null = null;
  /** 確かめ用（K の検査）の描画面か。そのときは線種を詰めない（検査に渡した図面の配列を書き換えない） */
  private checkMode = false;
  /** コンテキストが戻ったときに呼ばれる。再描画のきっかけに使う */
  onRestored: (() => void) | null = null;
  /** K（円を GPU で描く、段階 A-2）：いまの図面の表。使っていなければ null（線分は今の描き方で描く） */
  private kLines: KLines | null = null;
  /** K のシェーダ（初めて使うときに作る。描画面が作り直されたら作り直す） */
  private kProg: KProgram | null = null;
  /** 確かめ用（B-0、D-177）：線の種類だけを描く K のプログラム（確かめ用の検査で初めて使うときに作る） */
  private kProgKind: KProgram | null = null;
  /** 確かめ用（B-0、D-177）：0＝全部、1＝円・円弧だけ、2＝直線の実線だけ、3＝直線の破線・点線だけ */
  private kindFilter = 0;
  /** 確かめ用（B-0、D-177）：MSAA の有無を比べる別の描画先（半分の大きさ。測り終えたら releaseProbeTargets で消す） */
  private probeTargets: { w: number; h: number; plainFb: WebGLFramebuffer; plainTex: WebGLTexture; msaaFb: WebGLFramebuffer; msaaRb: WebGLRenderbuffer; samples: number } | null = null;
  /** 段階 B-1：詰めた番号表を作るのに使う吸着の索引（いまの図面のもの。図面が変わったら外す） */
  private cullIndex: CullIndex | null = null;
  /** 段階 B-1：画面用と拡大鏡用の詰めた番号表（使えるときに作る） */
  private kCull: KCull | null = null;
  private kCullInset: KCull | null = null;
  private cullPump = 0;
  /** 段階 B-1：使えない理由（確かめ用の画面に出す。使えていれば null） */
  cullOff: string | null = 'off';
  /** 段階 B-2：動かす間の絵（使えるときに作る） */
  private motionImg: MotionImage | null = null;
  /** 段階 B-2：使えない理由（使えていれば null） */
  motionOff: string | null = 'off';
  /** 段階 B-2：いま指で動かしているか（画面の側が付け外しする）。true のあいだは、遅い表示なら絵をずらして見せる */
  motion = false;
  /** 段階 B-2：絵の元になる状態の番号（図面・色・レイヤ・背景・画面の大きさが変わるたびに増やす） */
  private serial = 0;
  /** 段階 B-0・B-2：直近のこまの描き方（確かめ用の検査で使う） */
  lastFrame: { how: 'exact' | 'motion' | 'same'; segs: number; culled: boolean } = { how: 'exact', segs: 0, culled: false };
  /**
   * いまの図面の線の描き方：'k'＝K、'lines'＝今の描き方、'none'＝線を描いていない（K が使えず、今の描き方では予算を超える図面。
   * 段階 A-3）。K を使わなかった理由（切り替えが切ってあるときは 'off'）
   */
  lineMethod: { method: 'k' | 'lines' | 'none'; fallback?: KFallback; stats?: KStats } = { method: 'lines', fallback: 'off' };
  /**
   * 段階 A-3（M）：今の描き方では予算（線分 500 万本＝140,000,000 バイト）を超える図面で、K が使えなかった理由。
   * そのときは今の描き方のデータを作らず（線を描かず）、onOverBudget で知らせる（画面の側が K の予定なしで読み直す）
   */
  overBudget: KFallback | null = null;
  onOverBudget: ((reason: KFallback) => void) | null = null;
  /** K を使える描画面か（確かめ用の描画面は使わない）。M の「K の予定」で読むかを決めるのに使う */
  get kCapable(): boolean {
    return !this.checkMode;
  }

  /** この端末のテクスチャの大きさの上限（K の表の行の数の上限。描画面が無ければ 0） */
  get maxTexRows(): number {
    if (this.isLost) return 0;
    return (this.gl.getParameter(this.gl.MAX_TEXTURE_SIZE) as number) || 0;
  }

  /** 確かめ用の比べで K を止めるよう言われたが、今の描き方では予算を超える図面なので止めなかった（K のまま描いた） */
  pauseRefused = false;
  /**
   * true のあいだは K を使わない（確かめ用の「ふだんの開き方で比べる」が、本命と従来の形を同じ描き方で比べるため）。
   * 終わったら false に戻し、表示中の図面を setScene し直す（checkui.ts）
   */
  kPaused = false;

  /** この描画面が MSAA を頼んで作られたか（F-3。端末が実際に使うかは getContextAttributes で分かる） */
  readonly msaa: boolean;

  /** check が true なら確かめ用（K の検査）の描画面：処理の段階の記録に残さず、取り上げられても組み直さない */
  constructor(canvas: HTMLCanvasElement, opts: { check?: boolean } = {}) {
    this.canvas = canvas;
    this.checkMode = !!opts.check;
    // F-3（D-182）：MSAA を使わない切り替え（描画面を作るときにだけ決まる。確かめ用の描画面はいつも今のまま）
    this.msaa = this.checkMode || !stage5().noMsaa;
    const gl = canvas.getContext('webgl2', {
      antialias: this.msaa,
      alpha: false,
      depth: false,
      stencil: false,
      powerPreference: 'high-performance',
      desynchronized: true,
    });
    if (!gl) throw new NoWebGL2Error();
    this.gl = gl;
    this.setupPrograms();
    this.uploadPalette();
    // K（段階 A-2）が入っているときは、最初の図面を開く前にシェーダを作っておく（開く時間に足さない）。
    // 失敗したら何もしない（開くときに作り直してみて、だめなら理由 shader で今の描き方）
    if (!this.checkMode && stage5().kDraw) {
      setTimeout(() => {
        if (this.kProg || this.isLost) return;
        try { this.kProg = kProgram(this.gl); } catch { /* 開くときにもう一度 */ }
      }, 0);
    }

    // iOS ではタブを裏に回したり、他のアプリで GPU を使ったりすると
    // コンテキストが取り上げられる。既定では二度と戻らないので、自前で組み直す。
    canvas.addEventListener('webglcontextlost', (e) => {
      if (opts.check) { this.lost = true; return; }
      e.preventDefault();
      stage('gl-lost');
      this.lost = true;
      this.buffers = [];
      this.lineVao = null;
      this.triVao = null;
      this.dotVao = null;
      this.paletteTex = null;
      // K の表と シェーダは描画面と一緒に消えた（戻ったら setScene で作り直す）
      this.kLines = null;
      this.kProg = null;
      this.kProgKind = null;
      this.probeTargets = null;
      this.dropCull();
      this.motionImg = null;
      // T-1・W-2（D-187）：取っておいた絵・作りかけの小さな絵も描画面と一緒に消えた（戻ったら作り直す）
      this.magT = null;
      this.magTProg = null;
      this.aroundJob = null;
      // 段階 B-2（D-176）：測りかけの印は描画面と一緒に消えた。測った時間も捨てる（戻ったら測り直す）
      this.costProbe = null;
      this.exactCost = null;
      this.insetProbe = null;
      this.insetCost = null;
      this.insetMove = null;
      this.serial++;
      this.lineCount = 0;
      this.triCount = 0;
      this.dotCount = 0;
    });
    canvas.addEventListener('webglcontextrestored', () => {
      if (opts.check) return;
      stage('gl-restored');
      this.rebuild();
    });
  }

  private setupPrograms(): void {
    const gl = this.gl;
    this.lineProg = link(gl, LINE_VS, LINE_FS);
    this.triProg = link(gl, TRI_VS, FS);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);

    this.uLine = {
      center: gl.getUniformLocation(this.lineProg, 'uCenter')!,
      scale: gl.getUniformLocation(this.lineProg, 'uScale')!,
      pixel: gl.getUniformLocation(this.lineProg, 'uPixel')!,
      hw: gl.getUniformLocation(this.lineProg, 'uHalfWidth')!,
      palette: gl.getUniformLocation(this.lineProg, 'uPalette')!,
      layers: gl.getUniformLocation(this.lineProg, 'uLayerMask')!,
      zoom: gl.getUniformLocation(this.lineProg, 'uZoom')!,
      winCenter: gl.getUniformLocation(this.lineProg, 'uWinCenter')!,
      dot: gl.getUniformLocation(this.lineProg, 'uDot')!,
      pointMin: gl.getUniformLocation(this.lineProg, 'uPointMin')!,
      dash: gl.getUniformLocation(this.lineProg, 'uDash')!,
      skip: gl.getUniformLocation(this.lineProg, 'uSkip'),
      skipN: gl.getUniformLocation(this.lineProg, 'uSkipN'),
    };
    this.uTri = {
      center: gl.getUniformLocation(this.triProg, 'uCenter')!,
      scale: gl.getUniformLocation(this.triProg, 'uScale')!,
      palette: gl.getUniformLocation(this.triProg, 'uPalette')!,
      layers: gl.getUniformLocation(this.triProg, 'uLayerMask')!,
      fillOffset: gl.getUniformLocation(this.triProg, 'uFillOffset')!,
    };
  }

  /** コンテキストが戻ったあとに、プログラムとバッファを作り直す */
  private rebuild(): void {
    this.lost = false;
    this.setupPrograms();
    this.uploadPalette();
    if (this.scene) {
      stage('gl-rebuild');
      this.setScene(this.scene);
      stage('gl-rebuild-ok');
    }
    this.onRestored?.();
  }

  /** 描画できる状態か */
  get isLost(): boolean {
    return this.lost || this.gl.isContextLost();
  }

  /** 背景色（0〜255） */
  setBackground(rgb: [number, number, number]): void {
    this.background = [rgb[0] / 255, rgb[1] / 255, rgb[2] / 255];
    this.serial++;
  }

  /**
   * 色番号ごとの表示色（RGBA、1 色 4 byte）を差し替える。
   * 背景の白黒や色ごとの表示・非表示はこれだけで反映され、線のバッファは作り直さない。
   * 色番号の数の 2 倍の色があれば、後ろの半分を塗り（三角形）の色に使う（buildPalette 参照）。
   */
  setPalette(rgba: Uint8Array): void {
    this.palette = rgba;
    this.serial++;
    if (this.isLost) return;
    this.uploadPalette();
  }

  /**
   * レイヤ（0〜255）ごとの表示を差し替える。1 なら表示。
   * 毎フレーム uniform で渡すので、コンテキストが戻ったときも自然に復元される。
   */
  setLayerVisibility(visible: Uint8Array): void {
    const mask = new Uint32Array(8);
    for (let k = 0; k < 256; k++) {
      if (visible[k]) mask[k >> 5] |= 1 << (k & 31);
    }
    this.layerMask = mask;
    this.serial++;
  }

  private uploadPalette(): void {
    const gl = this.gl;
    const count = Math.max(1, Math.ceil(this.palette.length / 4));
    const rows = Math.ceil(count / PALETTE_ROW);
    const data = new Uint8Array(PALETTE_ROW * rows * 4);
    data.set(this.palette.subarray(0, Math.min(this.palette.length, data.length)));

    if (!this.paletteTex) this.paletteTex = gl.createTexture();
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.paletteTex);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, PALETTE_ROW, rows, 0, gl.RGBA, gl.UNSIGNED_BYTE, data);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  }

  /**
   * GPU のバッファを作って data を入れる。大きいデータは、先に大きさだけ確保して UPLOAD_CHUNK_BYTES ずつ送る
   * （まとめて送ると、送るための写しが一時的にデータと同じ大きさだけ要るため）。入る中身は一度に送るのと同じ
   */
  private newBuffer(target: number, data: ArrayBufferView): WebGLBuffer {
    const gl = this.gl;
    const buf = gl.createBuffer()!;
    gl.bindBuffer(target, buf);
    if (data.byteLength <= UPLOAD_CHUNK_BYTES) {
      gl.bufferData(target, data, gl.STATIC_DRAW);
    } else {
      gl.bufferData(target, data.byteLength, gl.STATIC_DRAW);
      const bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
      for (let at = 0; at < bytes.length; at += UPLOAD_CHUNK_BYTES) {
        gl.bufferSubData(target, at, bytes.subarray(at, Math.min(bytes.length, at + UPLOAD_CHUNK_BYTES)));
      }
    }
    this.buffers.push(buf);
    return buf;
  }

  /** 線分のつながり（joinTangents と同じ中身）を、小分けに作りながら GPU のバッファへ入れる */
  private joinBuffer(pos: Float32Array, color: Uint16Array, layer: Uint8Array): WebGLBuffer {
    const gl = this.gl;
    const n = Math.floor(pos.length / 4);
    const buf = gl.createBuffer()!;
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, n * 4, gl.STATIC_DRAW);
    const per = UPLOAD_CHUNK_BYTES / 4; // 線分 1 本に 2 つ（Int16 が 2 つで 4 バイト）
    const chunk = new Int16Array(Math.min(n, per) * 2);
    for (let from = 0; from < n; from += per) {
      const to = Math.min(n, from + per);
      joinTangentsRange(pos, color, layer, from, to, chunk);
      gl.bufferSubData(gl.ARRAY_BUFFER, from * 4, chunk.subarray(0, (to - from) * 2));
    }
    this.buffers.push(buf);
    return buf;
  }

  /** GPU のバッファと描画の入力を消す（何も描かなくなる） */
  private dropBuffers(): void {
    const gl = this.gl;
    for (const b of this.buffers) gl.deleteBuffer(b);
    this.buffers = [];
    if (this.lineVao) gl.deleteVertexArray(this.lineVao);
    if (this.triVao) gl.deleteVertexArray(this.triVao);
    if (this.dotVao) gl.deleteVertexArray(this.dotVao);
    this.kLines?.dispose();
    this.kLines = null;
    this.dropFine();
    this.dropCull();
    // T-1・W-2（D-187）：図面が変わるので、取っておいた絵は使わない
    this.dropMagTile();
    this.cancelAround();
    this.motionImg?.dropAround();
    this.serial++;
    this.lineVao = null;
    this.triVao = null;
    this.dotVao = null;
    this.lineCount = 0;
    this.triCount = 0;
    this.dotCount = 0;
  }

  /**
   * 図面を手放す。GPU のバッファを消し、図面のデータへの参照も持たない（次の図面を解析するあいだ、メモリを空けておくため）。
   * パレットとレイヤの表示はそのまま残す（同じ図面を出し直したとき、そのまま使えるように）
   */
  /**
   * 確かめ用（K の検査）：図面の線分ごとの線種と破線の位置。送ったあとに詰めて持っている（エ）なら、広げた写しを作って返す。
   * 図面の配列は書き換えない
   */
  styleFor(scene: Scene): { style: Uint8Array; dist: Float32Array } {
    const n = scene.lineColor.length;
    if (scene.lineStyle.length === n && scene.lineDist.length === n) return { style: scene.lineStyle, dist: scene.lineDist };
    if (this.compact && this.compact.scene === scene) return expandStyle(this.compact.style, this.dashes);
    return { style: new Uint8Array(n), dist: new Float32Array(n) };
  }

  clearScene(): void {
    this.scene = null;
    this.cullIndex = null;
    this.motionImg?.release();
    this.compact = null;
    this.overBudget = null;
    if (this.isLost) return;
    this.dropBuffers();
  }

  setScene(scene: Scene): void {
    // 吸着の索引は前の図面のもの（新しい図面の索引は画面の側が setCullIndex で渡し直す）。コンテキストの作り直しで同じ図面を積み直すときは残す
    if (this.scene !== scene) this.cullIndex = null;
    this.scene = scene;
    if (this.isLost) return;
    const gl = this.gl;
    this.dropBuffers();

    // --- 線分（単位クアッドのインスタンス描画） ---
    // 段階5-6 第2段階：円・円弧の線分を持たない形（segRuns がある）では、線分の数は仮の番号の数。
    // linePos などに持つのは、持たない円を除いた線分（実の線分）だけ
    const phys = scene.linePos.length / 4;
    const lazy = !!scene.segRuns && scene.segCount !== undefined;
    this.lineCount = lazy ? scene.segCount! : phys;
    this.lineVao = gl.createVertexArray();
    gl.bindVertexArray(this.lineVao);

    const corners = new Float32Array([0, -1, 0, 1, 1, -1, 1, 1]);
    const cornerBuf = this.newBuffer(gl.ARRAY_BUFFER, corners);
    const n = phys;
    this.dashes = new Uint32Array(DASH_STYLES * 2);
    if (scene.dashes) this.dashes.set(scene.dashes.subarray(0, this.dashes.length));
    // 線種を持たないシーン（検証で組み立てたものなど）は実線で描く。前に詰めておいたもの（エ）があれば、それを広げて使う
    let style = scene.lineStyle ?? new Uint8Array(n);
    let dist = scene.lineDist ?? new Float32Array(n);
    if (this.compact && this.compact.scene !== scene) this.compact = null;
    if (this.compact && style.length !== n) ({ style, dist } = expandStyle(this.compact.style, this.dashes));
    // K（段階 A-2、既定 OFF）：使えれば線分は K の表で描き、今の線分のバッファは作らない。
    // 使えない・作るのに失敗したら今の描き方（下）。今の描き方の量は今までの上限の中なので、予算を超えない
    const k = this.tryK(scene, style, dist);
    this.overBudget = null;
    if (k) {
      this.kLines = k;
      this.lineCount = 0;
    } else if (nowOverBudget(this.lineCount)) {
      // 段階 A-3（M）：K が使えず、今の描き方では予算を超える。今の描き方のデータは作らない（線は描かない）。
      // 画面の側が K の予定なしで読み直す（そのあいだは線の無い絵になる）。確かめ用の描画面は、検査の側で扱う
      const reason = this.lineMethod.fallback ?? 'error';
      this.lineMethod = { method: 'none', fallback: reason };
      this.overBudget = reason;
      this.lineCount = 0;
      stage('m-over', K_FALLBACK_CODE[reason]);
      const cb = this.onOverBudget;
      if (cb) queueMicrotask(() => cb(reason));
    } else if (lazy) {
      // 持たない円の線分は、窓口で小分けに作りながら送る（全部の線分を一度に並べない）
      this.lazyLineAttributes(cornerBuf, scene, style, dist);
    } else {
      this.lineAttributes(
        cornerBuf, scene.linePos, scene.lineColor, scene.lineLayer,
        // 線分のつながりは、一度に全部作らず、小分けに作りながら送る（joinBuffer）
        null,
        style, dist,
      );
    }
    // エ：送り終えたら、線種と破線の位置は詰めた形だけを持つ（コンテキストを作り直すときに広げて送り直す）
    // 線種がこまかく入れ替わる図面などで、詰めても小さくならなければ、そのまま持つ
    if (!this.checkMode && !this.compact && n > 0 && style.length === n && dist.length === n && stage5().compactStyle) {
      const c = compactStyle(style, dist, this.dashes);
      if (c.runStart.byteLength + c.runStyle.byteLength + c.dist.byteLength < style.byteLength + dist.byteLength) {
        this.compact = { scene, style: c };
        scene.lineStyle = new Uint8Array(0);
        scene.lineDist = new Float32Array(0);
      }
    }

    // --- 実点の丸（長さ 0 の線分として、線と同じシェーダで描く） ---
    const dots = scene.dotPos ?? new Float32Array(0);
    this.dotCount = Math.floor(dots.length / 3);
    if (this.dotCount > 0) {
      const m = this.dotCount;
      const pos = new Float32Array(m * 4);
      const radius = new Float32Array(m);
      for (let i = 0; i < m; i++) {
        pos[i * 4] = pos[i * 4 + 2] = dots[i * 3];
        pos[i * 4 + 1] = pos[i * 4 + 3] = dots[i * 3 + 1];
        radius[i] = dots[i * 3 + 2];
      }
      this.dotVao = gl.createVertexArray();
      gl.bindVertexArray(this.dotVao);
      this.lineAttributes(
        cornerBuf, pos, scene.dotColor, scene.dotLayer,
        new Int16Array(m * 2).fill(NOT_JOINED), new Uint8Array(m).fill(DOT_STYLE), radius,
      );
    }

    // --- 塗り三角形 ---
    this.triCount = scene.triPos.length / 2;
    this.triVao = gl.createVertexArray();
    gl.bindVertexArray(this.triVao);

    this.newBuffer(gl.ARRAY_BUFFER, scene.triPos);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

    this.newBuffer(gl.ARRAY_BUFFER, scene.triColor);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribIPointer(1, 1, gl.UNSIGNED_SHORT, 0, 0);

    this.newBuffer(gl.ARRAY_BUFFER, scene.triLayer);
    gl.enableVertexAttribArray(2);
    gl.vertexAttribIPointer(2, 1, gl.UNSIGNED_BYTE, 0, 0);

    gl.bindVertexArray(null);
  }

  /**
   * K を作ってみる（開発用の切り替え kDraw が入っているときだけ。確かめ用の描画面では使わない）。
   * 使えない・失敗したら null を返し、理由を lineMethod と処理の段階の記録に残す（作りかけは KLines が消す）
   */
  private tryK(scene: Scene, style: Uint8Array, dist: Float32Array): KLines | null {
    if (this.checkMode || !stage5().kDraw) {
      this.lineMethod = { method: 'lines', fallback: 'off' };
      return null;
    }
    this.pauseRefused = false;
    if (this.kPaused && nowOverBudget(scene.segCount ?? scene.linePos.length / 4)) {
      // 今の描き方では予算を超える図面は、比べる間も K のまま描く（今の描き方のデータを作らない）
      this.pauseRefused = true;
    } else if (this.kPaused) {
      this.lineMethod = { method: 'lines', fallback: 'paused' };
      return null;
    }
    const pre = kPrecheck(scene);
    if (pre) {
      this.lineMethod = { method: 'lines', fallback: pre };
      stage('k-skip', K_FALLBACK_CODE[pre]);
      return null;
    }
    try {
      if (!this.kProg) {
        try {
          this.kProg = kProgram(this.gl);
        } catch (e) {
          throw new KBuildError('shader', e instanceof Error ? e.message : String(e));
        }
      }
      const k = new KLines(this.gl, scene, style, dist);
      this.lineMethod = { method: 'k', stats: k.stats };
      stage('k-on', k.stats.curves / 1000, (k.stats.gpuBytes.order + k.stats.gpuBytes.lines + k.stats.gpuBytes.curves) / 1048576);
      return k;
    } catch (e) {
      const reason: KFallback = e instanceof KBuildError ? e.reason : 'error';
      this.lineMethod = { method: 'lines', fallback: reason };
      stage('k-skip', K_FALLBACK_CODE[reason]);
      return null;
    }
  }

  /**
   * 段階5-6 第2段階：円・円弧の線分を持たない形の線分を、窓口（segs.ts）で UPLOAD_CHUNK_BYTES ずつ作りながら送り、
   * いま結んでいる VAO に結ぶ。送る中身（位置・色・レイヤ・つながり・線種・破線の位置）は、今の形で送るのと 1 つも違わない。
   * style・dist は実の線分の分（エで詰めていれば広げたもの）
   */
  private lazyLineAttributes(corners: WebGLBuffer, scene: Scene, style: Uint8Array, dist: Float32Array): void {
    const gl = this.gl;
    const g = segsOf({ ...scene, lineStyle: style, lineDist: dist });
    const n = g.count;
    const make = (bytes: number): WebGLBuffer => {
      const buf = gl.createBuffer()!;
      gl.bindBuffer(gl.ARRAY_BUFFER, buf);
      gl.bufferData(gl.ARRAY_BUFFER, Math.max(4, bytes), gl.STATIC_DRAW);
      this.buffers.push(buf);
      return buf;
    };
    const bPos = make(n * 16), bColor = make(n * 2), bLayer = make(n), bJoin = make(n * 4), bStyle = make(n), bDist = make(n * 4);
    const per = Math.max(1, UPLOAD_CHUNK_BYTES / 16);
    // 前後の 1 本ずつも作る（つながりは隣の線分を見るため）
    const w = Math.min(n, per) + 2;
    const pos = new Float32Array(w * 4), color = new Uint16Array(w), layer = new Uint8Array(w);
    const sty = new Uint8Array(w), dst = new Float32Array(w), join = new Int16Array(Math.min(n, per) * 2);
    const sub = (buf: WebGLBuffer, at: number, data: ArrayBufferView): void => {
      gl.bindBuffer(gl.ARRAY_BUFFER, buf);
      gl.bufferSubData(gl.ARRAY_BUFFER, at, data);
    };
    for (let from = 0; from < n; from += per) {
      const to = Math.min(n, from + per);
      const lo = Math.max(0, from - 1), hi = Math.min(n, to + 1), m = hi - lo, a = from - lo, c = to - from;
      g.fill(lo, hi, { pos, color, layer, style: sty, dist: dst });
      sub(bPos, from * 16, pos.subarray(a * 4, (a + c) * 4));
      sub(bColor, from * 2, color.subarray(a, a + c));
      sub(bLayer, from, layer.subarray(a, a + c));
      sub(bStyle, from, sty.subarray(a, a + c));
      sub(bDist, from * 4, dst.subarray(a, a + c));
      joinTangentsRange(pos.subarray(0, m * 4), color.subarray(0, m), layer.subarray(0, m), a, a + c, join);
      sub(bJoin, from * 4, join.subarray(0, c * 2));
    }

    gl.bindBuffer(gl.ARRAY_BUFFER, corners);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, bPos);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 4, gl.FLOAT, false, 0, 0);
    gl.vertexAttribDivisor(1, 1);
    gl.bindBuffer(gl.ARRAY_BUFFER, bColor);
    gl.enableVertexAttribArray(2);
    gl.vertexAttribIPointer(2, 1, gl.UNSIGNED_SHORT, 0, 0);
    gl.vertexAttribDivisor(2, 1);
    gl.bindBuffer(gl.ARRAY_BUFFER, bLayer);
    gl.enableVertexAttribArray(3);
    gl.vertexAttribIPointer(3, 1, gl.UNSIGNED_BYTE, 0, 0);
    gl.vertexAttribDivisor(3, 1);
    gl.bindBuffer(gl.ARRAY_BUFFER, bJoin);
    gl.enableVertexAttribArray(4);
    gl.vertexAttribIPointer(4, 2, gl.SHORT, 0, 0);
    gl.vertexAttribDivisor(4, 1);
    gl.bindBuffer(gl.ARRAY_BUFFER, bStyle);
    gl.enableVertexAttribArray(5);
    gl.vertexAttribIPointer(5, 1, gl.UNSIGNED_BYTE, 0, 0);
    gl.vertexAttribDivisor(5, 1);
    gl.bindBuffer(gl.ARRAY_BUFFER, bDist);
    gl.enableVertexAttribArray(6);
    gl.vertexAttribPointer(6, 1, gl.FLOAT, false, 0, 0);
    gl.vertexAttribDivisor(6, 1);
  }

  /** いま結んでいる VAO に、線のシェーダの入力（線分ごとのインスタンス）を結ぶ */
  private lineAttributes(
    corners: WebGLBuffer, pos: Float32Array, color: Uint16Array, layer: Uint8Array,
    join: Int16Array | null, style: Uint8Array, dist: Float32Array,
  ): void {
    const gl = this.gl;
    gl.bindBuffer(gl.ARRAY_BUFFER, corners);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

    this.newBuffer(gl.ARRAY_BUFFER, pos);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 4, gl.FLOAT, false, 0, 0);
    gl.vertexAttribDivisor(1, 1);

    // 色番号は整数のままシェーダへ渡す
    this.newBuffer(gl.ARRAY_BUFFER, color);
    gl.enableVertexAttribArray(2);
    gl.vertexAttribIPointer(2, 1, gl.UNSIGNED_SHORT, 0, 0);
    gl.vertexAttribDivisor(2, 1);

    this.newBuffer(gl.ARRAY_BUFFER, layer);
    gl.enableVertexAttribArray(3);
    gl.vertexAttribIPointer(3, 1, gl.UNSIGNED_BYTE, 0, 0);
    gl.vertexAttribDivisor(3, 1);

    if (join) this.newBuffer(gl.ARRAY_BUFFER, join);
    else this.joinBuffer(pos, color, layer);
    gl.enableVertexAttribArray(4);
    gl.vertexAttribIPointer(4, 2, gl.SHORT, 0, 0);
    gl.vertexAttribDivisor(4, 1);

    this.newBuffer(gl.ARRAY_BUFFER, style);
    gl.enableVertexAttribArray(5);
    gl.vertexAttribIPointer(5, 1, gl.UNSIGNED_BYTE, 0, 0);
    gl.vertexAttribDivisor(5, 1);

    this.newBuffer(gl.ARRAY_BUFFER, dist);
    gl.enableVertexAttribArray(6);
    gl.vertexAttribPointer(6, 1, gl.FLOAT, false, 0, 0);
    gl.vertexAttribDivisor(6, 1);
  }

  private swCache: { at: number; v: DrawSw } | null = null;
  /** 段階 B-1・B-2 の切り替え（こまごとに開発用の記録を読まないよう、0.5 秒ごとに読み直す） */
  /** 検査だけで使う：切り替えを開発用の記録によらず決める（null なら記録のとおり） */
  swOverride: DrawSw | null = null;
  private sw(): DrawSw {
    if (this.swOverride) return this.swOverride;
    const now = performance.now();
    if (!this.swCache || now - this.swCache.at > 500) {
      const s5 = stage5();
      // 円の細かい描き直し（D-182）は、描き方を比べる検査用の描画（check）では使わない（比べる 2 つの描き方で同じ条件にするため）
      // I-115・T-1・W-2（D-187）も、比べる検査用の描画（check）では使わない
      this.swCache = {
        at: now,
        v: {
          kCull: s5.kCull, motionImage: s5.motionImage, magWide: s5.magWide, magFinish: s5.magFinish, magShare: s5.magShare,
          fineCurve: !this.checkMode && s5.fineCurve,
          costBySegs: !this.checkMode && s5.costBySegs, magTile: !this.checkMode && s5.magTile, aroundImage: !this.checkMode && s5.aroundImage,
        },
      };
    }
    return this.swCache.v;
  }

  private lastDpr = 0;
  /** 状態の番号（端末の画素の比が変わっても増やす） */
  private serialFor(dpr: number): number {
    if (dpr !== this.lastDpr) { this.lastDpr = dpr; this.serial++; }
    return this.serial;
  }

  /**
   * 段階 B-1：いまの図面の吸着の索引を渡す（画面の側が、図面を GPU に送ったあとに呼ぶ）。
   * scene がいまの図面でなければ使わない。null で外す
   */
  setCullIndex(index: CullIndex | null, scene: Scene | null): void {
    this.dropCull();
    this.cullIndex = index && scene && scene === this.scene ? index : null;
  }

  /**
   * 段階 B-2（D-176）：正確な 1 こまを GPU が描き終えるまでの時間。key は状態の番号と画面の大きさ（図面・レイヤ・色・背景・
   * 画素の比・描画面の作り直し・画面の大きさが変われば番号か大きさが変わるので、古い値は使わない）。slow は絵を使う決め
   */
  private exactCost: { key: string; ms: number; slow: boolean; n: number; streak: number; segs: number } | null = null;
  /** 測りかけの 1 こま（GPU の印 fenceSync を置き、描き終わりを待たずに後から見に行く。画面の処理は止めない） */
  private costProbe: { sync: WebGLSync; t0: number; key: string; segs: number } | null = null;
  /** I-115（D-187）：本数の比で見積もって決めた回数（絵にした・正確に描いた）と、少ない本数なので見積もらず正確に描いた回数 */
  readonly costEst = { slow: 0, fast: 0, light: 0 };
  /** 測れなかった回数（GPU の印を置けない・2 秒たっても描き終わりが分からない）。測れなければ値を残さず、本数の決めのまま（D-177） */
  costFails = 0;
  /** 拡大鏡の M-2（D-177）：拡大鏡の中を全部の線で描いたときの時間（key は状態の番号と拡大鏡の大きさ） */
  private insetCost: { key: string; ms: number; n: number } | null = null;
  private insetProbe: WebGLSync | null = null;
  /** 拡大鏡の M-1〜M-3 の記録 */
  readonly magStats: MagStats = { own: 0, share: 0, finish: 0, full: 0, finishTries: 0, finishMiss: 0, finishMs: [], finishSkipUnknown: 0, finishSkipSlow: 0 };
  /** 直近の拡大鏡のこまの描き方（確かめ用の検査で使う）。buildMs はそのこまで表づくりに使った時間 */
  /** tile：T-1（D-187）で取っておいた絵を最初に描いた・描き直した・写しただけ（how は描いたときの表の使い方、写しただけなら reuse） */
  lastInset: { how: 'off' | 'own' | 'share' | 'finish' | 'full' | 'reuse'; buildMs: number; tile?: 'first' | 'rebuild' | 'reuse' } = { how: 'off', buildMs: 0 };
  /** 拡大鏡の M-1：指の進む向き（拡大鏡の中心の動き、図面座標／こま。なめらかにした値）と、前のこまの中心・時刻 */
  private insetMove: { x: number; y: number; vx: number; vy: number; at: number } | null = null;

  /** 段階 B-2（D-176）：確かめ用。正確な 1 こまの時間の見積もり */
  get exactCostInfo(): { ms: number; slow: boolean; n: number } | null {
    return this.exactCost ? { ms: this.exactCost.ms, slow: this.exactCost.slow, n: this.exactCost.n } : null;
  }

  private costKey(W: number, H: number, dpr: number): string {
    return `${this.serialFor(dpr)}:${W}x${H}`;
  }

  /** 段階 B-2：動かしている間に絵を使うか。同じ状態で時間を測れていれば時間で、まだなら本数で決める */
  private motionWanted(segs: number, W: number, H: number, dpr: number): boolean {
    const c = this.exactCost;
    if (drawTune.motionByTime && c && c.key === this.costKey(W, H, dpr)) {
      // I-115（D-187）：測った 1 こま（例：拡大して表で少しだけ描いた）より今の表示で描く本数がずっと多いなら、
      // その速い時間をそのまま使わず、本数の比で見積もる。全部を描いても速い本数（motionMinSegs 未満）なら見積もらず正確に描く
      // （軽い図面で絵にしない）。本数が減る向き（遅いと測ったあと拡大した）は今までどおり（測り直すまで絵。正確な絵を早く出しすぎない）
      if (this.sw().costBySegs && !c.slow && c.segs > 0 && segs > c.segs * drawTune.costSegRatio) {
        if (segs < drawTune.motionMinSegs) { this.costEst.light++; return false; }
        const slow = (c.ms * segs) / c.segs >= drawTune.motionSlowMs;
        if (slow) this.costEst.slow++; else this.costEst.fast++;
        return slow;
      }
      return c.slow;
    }
    return segs >= drawTune.motionMinSegs;
  }

  /** 段階 B-2（D-176）：いま描いた正確な 1 こまの終わりを GPU の印で後から見て、かかった時間を残す */
  private probeExactCost(t0: number, key: string, segs: number): void {
    if (this.costProbe || this.isLost) return;
    const gl = this.gl;
    const sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
    if (!sync) { this.costFails++; return; }
    gl.flush();
    this.costProbe = { sync, t0, key, segs };
    const check = (): void => {
      const p = this.costProbe;
      if (!p || p.sync !== sync) return;
      if (this.isLost) { this.costProbe = null; return; }
      const now = performance.now();
      const done = gl.getSyncParameter(sync, gl.SYNC_STATUS) === gl.SIGNALED;
      if (!done && now - p.t0 < 2000) { window.setTimeout(check, 4); return; }
      gl.deleteSync(sync);
      this.costProbe = null;
      // 2 秒たっても分からない：測れなかったものとし、値は残さない（前に測った値も、本数の決めもそのまま）
      if (!done) { this.costFails++; return; }
      this.noteExactCost(p.key, now - p.t0, p.segs);
    };
    window.setTimeout(check, 4);
  }

  private noteExactCost(key: string, ms: number, segs: number): void {
    const c = this.exactCost;
    // I-115（D-187）：本数が大きく違う 1 こまは、前の記録の続きにしない（新しい記録として、その時間で決め直す）
    const r = drawTune.costSegRatio;
    const other = this.sw().costBySegs && !!c && c.segs > 0 && segs > 0 && (segs > c.segs * r || segs * r < c.segs);
    if (!c || c.key !== key || other) {
      this.exactCost = { key, ms, slow: ms >= drawTune.motionSlowMs, n: 1, streak: 0, segs };
      return;
    }
    // 行ったり来たりしないように、遅いと決めたら速いときだけ戻す（あいだの値は前の決めのまま）。
    // 1 回だけの揺れで変えないように、反対側の値が motionFlipN 回続いたときだけ変える（D-177）
    const toward = c.slow ? ms <= drawTune.motionFastMs : ms >= drawTune.motionSlowMs;
    let slow = c.slow, streak = toward ? c.streak + 1 : 0;
    if (streak >= Math.max(1, drawTune.motionFlipN)) { slow = !slow; streak = 0; }
    this.exactCost = { key, ms, slow, n: c.n + 1, streak, segs };
  }

  /** 拡大鏡の M-2（D-177）：拡大鏡の中を全部の線で描いた時間を、GPU の印で後から見て残す（画面の処理は止めない） */
  private probeInsetCost(t0: number, key: string): void {
    if (this.insetProbe || this.isLost) return;
    const gl = this.gl;
    const sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
    if (!sync) { this.costFails++; return; }
    gl.flush();
    this.insetProbe = sync;
    const check = (): void => {
      if (this.insetProbe !== sync) return;
      if (this.isLost) { this.insetProbe = null; return; }
      const now = performance.now();
      const done = gl.getSyncParameter(sync, gl.SYNC_STATUS) === gl.SIGNALED;
      if (!done && now - t0 < 2000) { window.setTimeout(check, 4); return; }
      gl.deleteSync(sync);
      this.insetProbe = null;
      if (!done) { this.costFails++; return; }
      const c = this.insetCost;
      this.insetCost = { key, ms: now - t0, n: c && c.key === key ? c.n + 1 : 1 };
    };
    window.setTimeout(check, 4);
  }

  /** 拡大鏡の M-2：確かめ用。拡大鏡の中を全部の線で描いた時間の見積もり */
  get insetCostInfo(): { ms: number; n: number } | null {
    return this.insetCost ? { ms: this.insetCost.ms, n: this.insetCost.n } : null;
  }

  /** 確かめ用（D-177、拡大鏡の方式の比べ）：画面用・拡大鏡用の表を空にして最初から（GPU の置き場は残す）。指の向きも忘れる */
  resetCullTables(): void {
    clearTimeout(this.cullPump);
    this.cullPump = 0;
    this.kCull?.reset(true);
    this.kCullInset?.reset(true);
    this.insetMove = null;
  }

  /** 拡大鏡の M-1〜M-3 の記録を 0 に戻す（確かめ用の検査が、動きごとに数えるため） */
  resetMagStats(): void {
    const m = this.magStats;
    m.own = m.share = m.finish = m.full = m.finishTries = m.finishMiss = m.finishSkipUnknown = m.finishSkipSlow = 0;
    m.finishMs.length = 0;
  }

  /** 段階 B-2：いま画面に出ているのが動かす間の絵（近似）か */
  get showingMotion(): boolean {
    return this.lastFrame.how === 'motion';
  }

  /** 段階 B-1・B-2：裏へ回るとき。作りかけの表をやめ（使っている表は残す）、動かす間の状態を外す */
  pauseWork(): void {
    clearTimeout(this.cullPump);
    this.cullPump = 0;
    this.kCull?.cancel();
    this.kCullInset?.cancel();
    this.motion = false;
  }

  /** I-114 案 A：細かく描き直す曲線の入れ物を消す */
  private dropFine(): void {
    const gl = this.gl;
    for (const slot of [this.fine.main, this.fine.inset]) {
      if (slot.vao) gl.deleteVertexArray(slot.vao);
      for (const b of slot.bufs) gl.deleteBuffer(b);
      slot.vao = null;
      slot.bufs = [];
      slot.key = '';
      slot.plan = null;
    }
  }

  /**
   * I-114 案 A（D-182）：このこまで細かく描き直す曲線を決め、線分を GPU へ送る（見ている所が変わったときだけ作り直す）。
   * 切り替えが切ってある・確かめ用の別の描き方の間・直す曲線が無いときは null（絵は今のまま）
   */
  private finePlan(view: View, w: number, h: number, dpr: number, widthScale: number, inset: boolean): FinePlan | null {
    const scene = this.scene;
    // W-2 の小さな絵（noFine）は動かす間だけの近似の絵なので、細かく描き直さない（画面用の細かい曲線をこわさない）
    if (!scene || !this.sw().fineCurve || this.lineHook || this.kindFilter || this.noFine) return null;
    const slot = inset ? this.fine.inset : this.fine.main;
    const key = `${this.serial}|${view.cx}|${view.cy}|${view.zoom}|${w}|${h}|${dpr}|${widthScale}`;
    if (slot.key === key) {
      if (!inset) this.lastFine = { curves: slot.plan?.curves ?? 0, left: slot.plan?.left ?? 0, pieces: slot.plan?.count ?? 0, ms: 0, built: false };
      return slot.plan;
    }
    const phys = scene.linePos.length / 4;
    const direct = scene.lineStyle.length === phys && scene.lineDist.length === phys;
    const comp = this.compact && this.compact.scene === scene ? this.compact.style : null;
    const segs = segsOf(scene);
    const dashes = this.dashes;
    const at = (i: number): { style: number; dist: number } => {
      const p = segs.physIndex(i);
      if (p < 0) return { style: segs.style(i), dist: segs.dist(i) };
      if (direct) return { style: scene.lineStyle[p], dist: scene.lineDist[p] };
      return comp ? compactAt(comp, dashes, p) : { style: 0, dist: 0 };
    };
    const halfPx = (lineWidthAt(view.zoom, dpr) * widthScale * dpr) / 2;
    const plan = planFine(scene, view, w, h, dpr, halfPx, { style: (i) => at(i).style, dist: (i) => at(i).dist });
    slot.key = key;
    slot.plan = plan;
    if (!inset) this.lastFine = { curves: plan?.curves ?? 0, left: plan?.left ?? 0, pieces: plan?.count ?? 0, ms: plan?.ms ?? 0, built: true };
    if (!plan || plan.count === 0) return plan;
    const gl = this.gl;
    if (!slot.vao) {
      slot.vao = gl.createVertexArray();
      gl.bindVertexArray(slot.vao);
      const mk = (): WebGLBuffer => { const b = gl.createBuffer()!; slot.bufs.push(b); return b; };
      const corner = mk();
      gl.bindBuffer(gl.ARRAY_BUFFER, corner);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, -1, 0, 1, 1, -1, 1, 1]), gl.STATIC_DRAW);
      gl.enableVertexAttribArray(0);
      gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
      const attr = (loc: number, size: number, type: number, int: boolean): void => {
        gl.bindBuffer(gl.ARRAY_BUFFER, mk());
        gl.enableVertexAttribArray(loc);
        if (int) gl.vertexAttribIPointer(loc, size, type, 0, 0);
        else gl.vertexAttribPointer(loc, size, type, false, 0, 0);
        gl.vertexAttribDivisor(loc, 1);
      };
      attr(1, 4, gl.FLOAT, false);
      attr(2, 1, gl.UNSIGNED_SHORT, true);
      attr(3, 1, gl.UNSIGNED_BYTE, true);
      attr(4, 2, gl.SHORT, true);
      attr(5, 1, gl.UNSIGNED_BYTE, true);
      attr(6, 1, gl.FLOAT, false);
    }
    const data: ArrayBufferView[] = [
      plan.pos, plan.color, plan.layer, joinTangents(plan.pos, plan.color, plan.layer), plan.style, plan.dist,
    ];
    data.forEach((d, i) => {
      gl.bindBuffer(gl.ARRAY_BUFFER, slot.bufs[i + 1]);
      gl.bufferData(gl.ARRAY_BUFFER, d, gl.DYNAMIC_DRAW);
    });
    gl.bindVertexArray(null);
    return plan;
  }

  private dropCull(): void {
    clearTimeout(this.cullPump);
    this.cullPump = 0;
    this.kCull?.dispose();
    this.kCullInset?.dispose();
    this.kCull = null;
    this.kCullInset = null;
    this.insetMove = null;
  }

  /** 段階 B-0・B-1：詰めた番号表の様子（確かめ用の画面と検査に出す。無ければ null） */
  get cullInfo(): { main: KCull | null; inset: KCull | null; off: string | null } {
    return { main: this.kCull, inset: this.kCullInset, off: this.cullOff };
  }

  /** 段階 B-2：動かす間の絵の様子（確かめ用の画面と検査に出す） */
  get motionInfo(): { img: MotionImage | null; off: string | null } {
    return { img: this.motionImg, off: this.motionOff };
  }

  /** T-1（D-187）：表を作るときに先に取った拡大鏡の絵の量（これより大きい絵は作らない。表を作り直すまで変わらない） */
  private tileReserved = 0;
  /** W-2（D-187）：表を作るときに先に取った小さな絵の量 */
  private aroundReserved = 0;

  /** 端末が実際に MSAA を使っているか（F-3 で頼まなくても使うことがあるので、描画面に聞く） */
  get msaaActual(): boolean {
    return this.gl.getContextAttributes()?.antialias ?? this.msaa;
  }

  /**
   * B-1 の表を作る前に予算から先に取っておく量（バイト）：B-2 の絵、W-2 の小さな絵、T-1 の拡大鏡の絵。
   * 表はこれを除いた残りで作るので、全部を一緒に使っても GPU の線データの予算の中に収まる（D-187）
   */
  private extraReserve(): { total: number; around: number; tile: number } {
    const sw = this.sw();
    const W = this.canvas.width, H = this.canvas.height;
    let img = 0, around = 0, tile = 0;
    if (sw.motionImage) {
      img = MotionImage.bytesFor(W, H);
      if (sw.aroundImage) { const [w, h] = aroundSize(W, H); around = w * h * 4; }
    }
    if (sw.magTile && !this.msaaActual) {
      const side = magTileSide(Math.round(MAG_TILE_RESERVE_CSS * (this.lastDpr || 1)));
      tile = side * side * 4;
    }
    return { total: img + around + tile, around, tile };
  }

  /**
   * W-2・T-1（D-187）：bytes の絵を GPU に持ってよいか。B-1 の表があれば、表を作るときに先に取った量の中だけ。
   * 表が無ければ、K の表・B-2 の絵・もう 1 つの絵と合わせて予算の中か
   */
  private extraFits(kind: 'around' | 'tile', bytes: number): boolean {
    if (this.kCull || this.kCullInset) {
      const have = kind === 'tile' ? this.tileReserved : this.aroundReserved;
      if (bytes <= have) return true;
      // 表を作ったあとで切り替えが入った（先に取った量が今の切り替えより少ない）：表を捨て、次のこまで先に取る量を数え直して作り直す
      const rs = this.extraReserve();
      if ((kind === 'tile' ? rs.tile : rs.around) > have) this.dropCull();
      return false;
    }
    const other = kind === 'tile' ? (this.motionImg?.aroundBytes ?? 0) : this.magTileBytes;
    const img = this.sw().motionImage ? MotionImage.bytesFor(this.canvas.width, this.canvas.height) : 0;
    return img + other + bytes <= this.extraBudget();
  }

  /** 確かめ用：GPU に足して持っている量（B-1 の表・B-2 の絵・W-2 の小さな絵・T-1 の拡大鏡の絵、バイト）と、予算に使える量 */
  get extraBytes(): { cull: number; cullPeak: number; motion: number; around: number; tile: number; budget: number; reserved: number } {
    return {
      cull: (this.kCull?.gpuBytes ?? 0) + (this.kCullInset?.gpuBytes ?? 0),
      cullPeak: (this.kCull?.peakGpuBytes ?? 0) + (this.kCullInset?.peakGpuBytes ?? 0),
      motion: this.motionImg?.gpuBytes ?? 0,
      around: this.motionImg?.aroundBytes ?? 0,
      tile: this.magTileBytes,
      budget: this.extraBudget(),
      reserved: this.extraReserve().total,
    };
  }

  /** 段階 B-1・B-2 が GPU に足して持てる量（K の表・今の描き方の線データと合わせて GPU の線データの予算の中） */
  private extraBudget(): number {
    const used = this.kLines ? this.kLines.stats.allocBytes : this.lineCount * NOW_SEG_GPU_BYTES;
    return Math.max(0, GPU_LINE_BUDGET - used);
  }

  /** 段階 B-2：動かす間の絵（使えなければ null。理由は motionOff） */
  private motionFor(w: number, h: number): MotionImage | null {
    if (this.checkMode || this.lineHook || !this.sw().motionImage) { this.motionOff = 'off'; this.motionImg?.release(); return null; }
    if (!this.scene) { this.motionOff = '図面なし'; return null; }
    const need = MotionImage.bytesFor(w, h);
    if (need > this.extraBudget()) { this.motionOff = 'GPU の予算が足りない'; this.motionImg?.release(); return null; }
    try {
      this.motionImg ??= new MotionImage(this.gl);
    } catch (e) {
      this.motionOff = `作れない（${e instanceof Error ? e.message : String(e)}）`;
      return null;
    }
    if (this.motionImg.stats.failed) { this.motionOff = this.motionImg.stats.failed; return null; }
    this.motionOff = null;
    return this.motionImg;
  }

  /** このビューを正確に描くと何本の線分を描くか（見積もり。B-2 で絵を使うかを決める） */
  private segsFor(view: View, w: number, h: number, dpr: number): number {
    if (this.kLines) {
      const c = this.kCull?.current;
      if (c && this.kCull!.covers(needRect(view.cx, view.cy, view.zoom, w, h, dpr))) return c.count;
      return this.kLines.stats.segments;
    }
    return this.lineCount;
  }

  /**
   * 段階 B-1：このビューポートを描くのに使う詰めた番号表（無ければ null＝全部を描く）。
   * 見える範囲を覆う表があればそれを使う。無い・もうすぐ外れる・拡大して表が広すぎるときは作り直しを頼み、このこまで少し進める
   */
  private cullFor(view: View, w: number, h: number, dpr: number, widthScale: number, inset: boolean): { vao: WebGLVertexArrayObject; count: number } | null {
    if (this.probe) return null;
    const c = this.ensureCull(inset);
    if (!c) return null;
    const need = needRect(view.cx, view.cy, view.zoom, w, h, dpr, widthScale);
    const b = this.scene!.bounds;
    const area = Math.max(1e-30, (b.maxX - b.minX) * (b.maxY - b.minY));
    const nw = need[2] - need[0], nh = need[3] - need[1];
    // 見える範囲が図面のかなりの部分なら作らない（全部を描くのとほぼ同じ）
    const visFrac = (Math.max(0, Math.min(need[2], b.maxX) - Math.max(need[0], b.minX)) * Math.max(0, Math.min(need[3], b.maxY) - Math.max(need[1], b.minY))) / area;
    if (visFrac >= drawTune.cullSkipFrac || c.tooBigAt(view.zoom)) {
      c.cancel();
      c.stats.fullFrames++;
      if (inset) this.lastInset = { how: 'full', buildMs: 0 };
      return null;
    }
    if (inset) {
      const sw = this.sw();
      if (sw.magWide || sw.magFinish || sw.magShare) return this.cullForInset(c, view, need, nw, nh, sw);
    }
    let cur = c.current;
    const pw = nw * drawTune.cullPad, ph = nh * drawTune.cullPad;
    const covered = !!cur && c.covers(need);
    // 作り直しを頼むか：覆っていない・広げた分の半分より外へ出た・表を作ったときより cullZoomUp 倍を超えて拡大した
    const inner: Rect | null = cur ? [cur.rect[0] + pw * 0.5, cur.rect[1] + ph * 0.5, cur.rect[2] - pw * 0.5, cur.rect[3] - ph * 0.5] : null;
    const nearEdge = !inner || !(need[0] >= inner[0] && need[1] >= inner[1] && need[2] <= inner[2] && need[3] <= inner[3]);
    const want = !covered || nearEdge || view.zoom > cur!.zoom * drawTune.cullZoomUp;
    if (want && !c.pendingCovers(need)) c.request([need[0] - pw, need[1] - ph, need[2] + pw, need[3] + ph], view.zoom);
    if (c.pending) {
      try {
        c.step(drawTune.cullStepMs);
      } catch {
        // 作れなかった（GPU のメモリなど）。このこまは全部を描く。表はもう作らない
        this.cullOff = '表を作れなかった';
        this.dropCull();
        return null;
      }
      if (c.pending) this.schedulePump();
    }
    cur = c.current;
    if (cur && c.covers(need)) {
      c.stats.usedFrames++;
      if (inset) this.lastInset = { how: 'own', buildMs: 0 };
      return cur;
    }
    c.stats.fullFrames++;
    if (inset) this.lastInset = { how: 'full', buildMs: 0 };
    return null;
  }

  /**
   * 拡大鏡を速くする M-1〜M-3（D-177、拡大鏡のときだけ。切り替えが 1 つでも入っているときに cullFor から呼ぶ）。
   * 選ぶ順：自分の表が覆う → M-3 画面用の表が完全に覆う → M-2 そのこまで作り終える（得なときだけ、magFinishMs まで）→ 全部を描く。
   * どの表で描いても、描くのは「拡大鏡に届く線分を全部含む・小さい順」の番号なので、絵は全部を描いたときと同じ
   */
  private cullForInset(c: KCull, view: View, need: Rect, nw: number, nh: number, sw: DrawSw): { vao: WebGLVertexArrayObject; count: number } | null {
    const t0 = performance.now();
    const st = this.magStats;
    const base: CullAsk = { rect: [need[0] - nw * drawTune.cullPad, need[1] - nh * drawTune.cullPad, need[2] + nw * drawTune.cullPad, need[3] + nh * drawTune.cullPad], pads: [nw * drawTune.cullPad, nh * drawTune.cullPad, nw * drawTune.cullPad, nh * drawTune.cullPad] };
    const move = this.noteInsetMove(view);
    const ask = (): { rect: Rect; zoom: number; opt?: { pads?: Rect; fallback?: CullAsk } } => {
      if (!sw.magWide) return { rect: base.rect, zoom: view.zoom, opt: { pads: base.pads } };
      // M-1：広く。先回りは、指の進む向きの側を (1+lead)、反対の側を (1−lead) 倍にする（広さの合計は同じ）
      const pad = Math.max(drawTune.cullPad, drawTune.magPad);
      const lead = Math.max(0, Math.min(0.9, drawTune.magLead));
      const sx = lead && move ? Math.sign(move.vx) : 0, sy = lead && move ? Math.sign(move.vy) : 0;
      const pads: Rect = [nw * pad * (1 - lead * sx), nh * pad * (1 - lead * sy), nw * pad * (1 + lead * sx), nh * pad * (1 + lead * sy)];
      return { rect: [need[0] - pads[0], need[1] - pads[1], need[2] + pads[2], need[3] + pads[3]], zoom: view.zoom, opt: { pads, fallback: base } };
    };
    let cur = c.current;
    const covered = !!cur && c.covers(need);
    // 作り直しを頼むか：覆っていない・どこかの辺で、足した幅の半分より端へ寄った・表を作ったときより cullZoomUp 倍を超えて拡大した
    let want = !covered;
    if (cur && covered) {
      const r = cur.rect, p = cur.pads ?? base.pads;
      want = need[0] - r[0] < p[0] * 0.5 || need[1] - r[1] < p[1] * 0.5 || r[2] - need[2] < p[2] * 0.5 || r[3] - need[3] < p[3] * 0.5
        || view.zoom > cur.zoom * drawTune.cullZoomUp;
    }
    if (want && !c.pendingCovers(need)) { const a = ask(); c.request(a.rect, a.zoom, a.opt); }
    try {
      if (c.pending) c.step(drawTune.cullStepMs);
      cur = c.current;
      if (cur && c.covers(need)) {
        if (c.pending) this.schedulePump();
        c.stats.usedFrames++; st.own++;
        this.lastInset = { how: 'own', buildMs: performance.now() - t0 };
        return cur;
      }
      // M-3：画面用の表が拡大鏡に見える範囲（線の太さの分を足した範囲）を完全に覆うなら、それで描く
      const main = sw.magShare ? this.kCull : null;
      const mc = main?.current;
      if (main && mc && main.covers(need)) {
        if (c.pending) this.schedulePump();
        st.share++;
        this.lastInset = { how: 'share', buildMs: performance.now() - t0 };
        return mc;
      }
      // M-2：表を作り終える方が全部を描くより早い見込みのときだけ、そのこまで作り終える（拡大鏡の表だけの例外、magFinishMs まで）
      if (sw.magFinish) {
        const full = this.insetCost && this.insetCost.key === this.insetKey(view) ? this.insetCost.ms : null;
        const jobs = c.stats.jobs.slice(-20).sort((a, b) => a - b);
        const est = jobs.length ? jobs[Math.floor(jobs.length / 2)] : drawTune.magFinishMs;
        if (full === null) st.finishSkipUnknown++;
        else if (est > drawTune.magFinishMs || full <= est) st.finishSkipSlow++;
        else {
          st.finishTries++;
          if (!c.pendingCovers(need)) { const a = ask(); c.request(a.rect, a.zoom, a.opt); }
          const deadline = t0 + drawTune.magFinishMs;
          for (let now = performance.now(); c.pending && now < deadline; now = performance.now()) c.step(deadline - now);
          const ms = performance.now() - t0;
          st.finishMs.push(ms);
          if (st.finishMs.length > 500) st.finishMs.splice(0, st.finishMs.length - 500);
          cur = c.current;
          if (cur && c.covers(need)) {
            if (c.pending) this.schedulePump();
            c.stats.usedFrames++; st.finish++;
            this.lastInset = { how: 'finish', buildMs: ms };
            return cur;
          }
          st.finishMiss++;
        }
      }
      if (c.pending) this.schedulePump();
    } catch {
      // 作れなかった（GPU のメモリなど）。このこまは全部を描く。表はもう作らない
      this.cullOff = '表を作れなかった';
      this.dropCull();
      this.lastInset = { how: 'full', buildMs: performance.now() - t0 };
      return null;
    }
    c.stats.fullFrames++; st.full++;
    this.lastInset = { how: 'full', buildMs: performance.now() - t0 };
    return null;
  }

  /** 拡大鏡の M-2：拡大鏡の時間を残す key（状態の番号と、拡大鏡の大きさ） */
  private insetKey(view: View): string {
    void view;
    const v = this.insetVp;
    return `${this.serial}:${v[0]}x${v[1]}`;
  }
  /** いま描いている拡大鏡の大きさ（デバイスピクセル） */
  private insetVp: [number, number] = [0, 0];

  /** 拡大鏡の M-1：拡大鏡の中心の動きを覚え、指の進む向き（なめらかにした値）を返す。しばらく描かなかったら最初から */
  private noteInsetMove(view: View): { vx: number; vy: number } | null {
    const now = performance.now();
    const m = this.insetMove;
    if (!m || now - m.at > 300) { this.insetMove = { x: view.cx, y: view.cy, vx: 0, vy: 0, at: now }; return null; }
    const dx = view.cx - m.x, dy = view.cy - m.y;
    // 向きが変わったらすぐ新しい向きに（急な方向転換）。同じ向きならなめらかに
    const vx = Math.sign(dx) !== Math.sign(m.vx) ? dx : m.vx * 0.5 + dx * 0.5;
    const vy = Math.sign(dy) !== Math.sign(m.vy) ? dy : m.vy * 0.5 + dy * 0.5;
    this.insetMove = { x: view.cx, y: view.cy, vx, vy, at: now };
    return { vx, vy };
  }

  /** 段階 B-1：表を作れる状態なら作って返す（使えない理由は cullOff） */
  private ensureCull(inset: boolean): KCull | null {
    const k = this.kLines;
    if (this.checkMode || !this.sw().kCull) { this.cullOff = 'off'; return null; }
    if (!k || !this.scene) { this.cullOff = 'K で描いていない'; return null; }
    const ix = this.cullIndex;
    if (!ix || ix.levels < 2) { this.cullOff = '吸着の索引が何段かの升目でない'; return null; }
    const n = k.stats.segments;
    if (n < drawTune.cullMinSegs) { this.cullOff = '線分が少ない（全部を描いても速い）'; return null; }
    const have = inset ? this.kCullInset : this.kCull;
    if (have) { this.cullOff = null; return have; }
    // 予算：B-2 の絵（と W-2 の小さな絵・T-1 の拡大鏡の絵）の分を先に取り、残りを画面用 3：拡大鏡用 1 に分ける（どちらも 2 つずつ持つので 8 バイト／本）
    const rs = this.extraReserve();
    this.tileReserved = rs.tile;
    this.aroundReserved = rs.around;
    const img = rs.total;
    const left = Math.max(0, this.extraBudget() - img);
    const cap = Math.min(Math.floor(n / 2), inset ? Math.floor(drawTune.cullMaxSegs / 4) : drawTune.cullMaxSegs, Math.floor((left * (inset ? 0.25 : 0.75)) / 8));
    if (Math.floor(n / 2) < 65536) { this.cullOff = '線分が少ない（全部を描いても速い）'; return null; }
    if (cap < 65536) { this.cullOff = 'GPU の予算が足りない'; return null; }
    const c = new KCull(this.gl, n, ix, cap);
    if (inset) this.kCullInset = c; else this.kCull = c;
    this.cullOff = null;
    return c;
  }

  /** 描かないあいだも、作りかけの表を少しずつ進める（1 回 cullStepMs、こまの合間に） */
  private schedulePump(): void {
    if (this.cullPump) return;
    this.cullPump = window.setTimeout(() => {
      this.cullPump = 0;
      if (this.isLost) return;
      let more = false;
      for (const c of [this.kCull, this.kCullInset]) {
        if (!c?.pending) continue;
        try { c.step(drawTune.cullStepMs); } catch { this.cullOff = '表を作れなかった'; this.dropCull(); return; }
        more ||= c.pending;
      }
      if (more) this.schedulePump();
    }, 8);
  }

  resize(cssW: number, cssH: number, dpr: number): void {
    const w = Math.max(1, Math.round(cssW * dpr));
    const h = Math.max(1, Math.round(cssH * dpr));
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
      this.serial++;
    }
    this.gl.viewport(0, 0, w, h);
  }

  /** 確かめ用（K の検査）だけで使う：線分を別の描き方で描く。普段は null */
  lineHook: ((view: View, w: number, h: number, dpr: number, widthScale: number, x: number, y: number) => void) | null = null;

  draw(view: View, dpr: number): void {
    if (this.isLost) return;
    const gl = this.gl;
    const W = this.canvas.width, H = this.canvas.height;
    gl.viewport(0, 0, W, H);
    // 段階 B-2：同じ表示なら写しを置く。指で動かしている間で、正確に描くと遅い表示なら、写しをずらして見せる
    const m = this.motionFor(W, H);
    const segs = this.segsFor(view, W, H, dpr);
    // W-2：動かし始めたら、作りかけの小さな絵はやめる（これ以上 GPU に頼まない）
    if (this.motion && this.aroundJob) this.cancelAround();
    if (m && m.valid(this.serialFor(dpr), W, H) && (m.sameView(view) || (this.motion && this.motionWanted(segs, W, H, dpr)))) {
      const how = m.draw(view, this.background);
      this.lastFrame = { how, segs: 0, culled: false };
      gl.viewport(0, 0, W, H);
      // W-2：止まっていて写しを置いただけのときも、小さな絵が無ければ（捨てた・切り替えた直後など）作る
      if (!this.motion && how !== 'motion' && this.sw().aroundImage) this.scheduleAround(view, dpr);
      return;
    }
    const t0 = performance.now();
    this.paint(view, 0, 0, W, H, dpr);
    if (m) {
      m.stats.exactFrames++;
      m.capture(view, this.serialFor(dpr), W, H);
      // 絵を使える形のときだけ測る（確かめ用の描画面・切り替え OFF では測らない）
      this.probeExactCost(t0, this.costKey(W, H, dpr), segs);
      // W-2（D-187）：止まって正確に描いたら、少し待ってこの場所のまわりの小さな絵を作る（同じ場所・同じ状態で作ってあれば作らない）
      if (!this.motion && this.sw().aroundImage) this.scheduleAround(view, dpr);
    }
  }

  // ---- W-2（D-187）：止めた場所のまわりの小さな絵 ----
  /** 作る予定・作っている途中（null なら何もしていない）。gen は始めた順の番号（やめたら古い番号の続きは何もしない） */
  private aroundJob: { gen: number; view: View; dpr: number; serial: number; strip: number; t0: number; timer: number; sync: WebGLSync | null; stripT0: number } | null = null;
  private aroundGen = 0;

  /** W-2：作る予定・作りかけをやめる（指が触れた・動かし始めた・図面や状態が変わった）。GPU に頼み済みの分は待たない */
  cancelAround(): void {
    const j = this.aroundJob;
    if (!j) return;
    this.aroundJob = null;
    clearTimeout(j.timer);
    if (j.sync && !this.gl.isContextLost()) this.gl.deleteSync(j.sync);
    // 作り始めていれば（帯を 1 つでも頼んだ）、その絵は使わない
    if (j.strip > 0 || j.sync) { this.motionImg?.abortAround(); if (this.motionImg) this.motionImg.around.aborted++; }
  }

  private scheduleAround(view: View, dpr: number): void {
    const m = this.motionImg;
    if (!m) return;
    const serial = this.serialFor(dpr);
    const have = m.aroundView;
    if (have && have.ready && have.serial === serial && have.view.cx === view.cx && have.view.cy === view.cy && have.view.zoom === (view.zoom * AROUND_SCALE) / AROUND_SPAN) return;
    // 同じ場所・同じ状態の小さな絵を作っている途中なら、そのまま続ける
    const cur = this.aroundJob;
    if (cur && cur.serial === serial && cur.dpr === dpr && cur.view.cx === view.cx && cur.view.cy === view.cy && cur.view.zoom === view.zoom) return;
    this.cancelAround();
    const gen = ++this.aroundGen;
    const job = { gen, view: { ...view }, dpr, serial, strip: 0, t0: 0, timer: 0, sync: null as WebGLSync | null, stripT0: 0 };
    job.timer = window.setTimeout(() => this.stepAround(gen), drawTune.aroundDelayMs);
    this.aroundJob = job;
  }

  /**
   * W-2：小さな絵を aroundStrips 回に分けて 1 回分ずつ GPU に頼む。前の回を GPU が描き終えたか印で見て（待たない。まだなら少しあとで見に来る）、
   * 描き終えていれば次の回を頼む。指が触れたら cancelAround でやめるので、GPU に積まれるのはいつも 1 回分まで。
   * K の図面は線分を番号の範囲で分ける（1 回に頂点も画素も約 1/n。横の帯で分けると毎回全部の線分の頂点を計算するので軽くならない）
   */
  private stepAround(gen: number): void {
    const j = this.aroundJob;
    if (!j || j.gen !== gen) return;
    j.timer = 0;
    const m = this.motionImg;
    const gl = this.gl;
    if (this.isLost || !m || !this.scene || this.motion || !this.sw().aroundImage || this.serialFor(j.dpr) !== j.serial) { this.cancelAround(); return; }
    if (j.sync) {
      const st = gl.clientWaitSync(j.sync, 0, 0);
      if (st === gl.TIMEOUT_EXPIRED) {
        // まだ描き終えていない。15 秒たっても分からなければやめる（GPU が遅いと 1 回分に数秒かかることがある。描画面を取り上げられたときは上でやめる）
        if (performance.now() - j.stripT0 > 15000) { this.cancelAround(); return; }
        j.timer = window.setTimeout(() => this.stepAround(gen), 4);
        return;
      }
      if (st !== gl.ALREADY_SIGNALED && st !== gl.CONDITION_SATISFIED) {
        // WAIT_FAILED など（描き終えたか確かめられない）：作るのをやめ、作りかけの絵は使わない（動かす間は今までどおり空白、止めたら正確な絵）
        m.around.waitFailed++;
        m.around.failed = `GPU の描き終わりを確かめられない（${st === gl.WAIT_FAILED ? 'WAIT_FAILED' : st}）`;
        this.cancelAround();
        return;
      }
      gl.deleteSync(j.sync);
      j.sync = null;
      const ms = performance.now() - j.stripT0;
      if (m.around.stripMs.length >= 200) m.around.stripMs.shift();
      m.around.stripMs.push(Math.round(ms * 10) / 10);
      if (j.strip >= drawTune.aroundStrips) {
        // 全部の帯を描き終えた：使えるようにする
        m.setAround(j.serial);
        m.around.builds++;
        if (m.around.buildMs.length >= 50) m.around.buildMs.shift();
        m.around.buildMs.push(Math.round((performance.now() - j.t0) * 10) / 10);
        this.aroundJob = null;
        return;
      }
    }
    const W = this.canvas.width, H = this.canvas.height;
    const [w, h] = aroundSize(W, H);
    if (j.strip === 0) {
      if (!this.extraFits('around', w * h * 4)) { m.around.failed = 'GPU の予算が足りない'; this.aroundJob = null; return; }
      j.t0 = performance.now();
    }
    const av: View = { cx: j.view.cx, cy: j.view.cy, zoom: (j.view.zoom * AROUND_SCALE) / AROUND_SPAN };
    const fb = j.strip === 0 ? m.beginAround(w, h, av, j.serial) : m.aroundTarget;
    if (!fb) { this.aroundJob = null; return; }
    const n = drawTune.aroundStrips;
    const keepFrame = this.lastFrame;
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.viewport(0, 0, w, h);
    // 分け方：K で描く図面は線分を番号の範囲で n 回に分ける（1 回に頂点も画素も約 1/n）。
    // K でない図面は絵を横の帯 n 本に分ける（画素だけ 1/n。K でない図面は線分が少ないので頂点は軽い）
    const segs = this.kLines && this.kProg && !this.lineHook ? this.kLines.stats.segments : 0;
    if (segs > 0) {
      this.aroundPart = { first: j.strip === 0, last: j.strip === n - 1, range: [Math.floor((segs * j.strip) / n), Math.floor((segs * (j.strip + 1)) / n)] };
    } else {
      const y0 = Math.floor((h * j.strip) / n), y1 = Math.floor((h * (j.strip + 1)) / n);
      gl.enable(gl.SCISSOR_TEST);
      gl.scissor(0, y0, w, Math.max(1, y1 - y0));
    }
    // B-1 の表は使わない（画面用の表の範囲の外を描くので。表を作り直さないよう probe で描く）。線の太さは画面と同じ見え方
    this.probe = true;
    this.noFine = true;
    try {
      this.paint(av, 0, 0, w, h, j.dpr * AROUND_SCALE);
    } finally {
      this.probe = false;
      this.noFine = false;
      this.aroundPart = null;
      this.lastFrame = keepFrame;
      gl.disable(gl.SCISSOR_TEST);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, W, H);
    }
    j.strip++;
    j.stripT0 = performance.now();
    j.sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
    gl.flush();
    if (!j.sync) { this.cancelAround(); return; }
    j.timer = window.setTimeout(() => this.stepAround(gen), 4);
  }

  /** 確かめ用（B-0）：描く部分。ふだんは全部 */
  private parts = { fills: true, lines: true, dots: true };
  /** 確かめ用（B-0）：true のあいだは B-1 の表を使わない（今の描き方の内訳を測るため）。W-2 の小さな絵を描くときも */
  private probe = false;
  /** W-2：true のあいだは曲線を細かく描き直さない */
  private noFine = false;

  /**
   * 確かめ用（B-0、D-170）：描く部分（塗り・線・実点）を選んで、B-1 の表も B-2 の絵も使わずに 1 こまを描く。
   * tiny なら左下の 1 画素だけに描く（頂点の計算の重さだけを見る。画素を塗る量はほぼ 0）
   */
  drawParts(view: View, dpr: number, parts: { fills: boolean; lines: boolean; dots: boolean }, tiny: boolean, opt: PartOpts = {}): void {
    if (this.isLost) return;
    const gl = this.gl;
    let W = this.canvas.width, H = this.canvas.height;
    let v = view;
    // 画素を 1/4 に：同じ見え方を、縦横半分の大きさで描く（D-177 の 2-0「画素数」）
    if (opt.shrink || opt.target) { W = Math.max(1, W >> 1); H = Math.max(1, H >> 1); v = { cx: view.cx, cy: view.cy, zoom: view.zoom / 2 }; }
    let fb: WebGLFramebuffer | null = null;
    if (opt.target) {
      const t = this.ensureProbeTargets(W, H);
      fb = opt.target === 'msaa' ? t.msaaFb : t.plainFb;
    }
    if (opt.kind) {
      if (!this.kLines) throw new Error('K で描いていないので線の種類を分けられません');
      if (!this.kProgKind) this.kProgKind = kProgramKind(gl);
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.viewport(0, 0, W, H);
    this.parts = parts;
    this.probe = true;
    this.kindFilter = opt.kind ?? 0;
    const scissor = tiny || (opt.shrink && !fb);
    if (scissor) { gl.enable(gl.SCISSOR_TEST); gl.scissor(0, 0, tiny ? 1 : W, tiny ? 1 : H); }
    try {
      // 線の太さを 1 画素に（D-177 の 2-0「線幅」）：太さの倍率で、半分の太さを 0.5 画素にする
      const ws = opt.thin ? 1 / Math.max(1e-6, lineWidthAt(v.zoom, dpr) * dpr) : 1;
      this.paint(v, 0, 0, W, H, dpr, ws);
      if (fb) {
        const t = this.probeTargets!;
        if (opt.target === 'msaa') {
          // MSAA の絵をふつうの絵に直す（画面に出すときと同じ手間）
          gl.bindFramebuffer(gl.READ_FRAMEBUFFER, t.msaaFb);
          gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, t.plainFb);
          gl.blitFramebuffer(0, 0, W, H, 0, 0, W, H, gl.COLOR_BUFFER_BIT, gl.NEAREST);
        }
        // 描き終えるまで待つ（その描画先から 1 画素読む）
        gl.bindFramebuffer(gl.FRAMEBUFFER, t.plainFb);
        gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4));
      }
    } finally {
      if (scissor) gl.disable(gl.SCISSOR_TEST);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, this.canvas.width, this.canvas.height);
      this.parts = { fills: true, lines: true, dots: true };
      this.probe = false;
      this.kindFilter = 0;
      // 絵の写しは使えない（部分だけ描いた）
      this.motionImg?.invalidate();
    }
  }

  /** 確かめ用（B-0、D-177）：MSAA あり・なしの描画先（半分の大きさ）を作る */
  private ensureProbeTargets(w: number, h: number): NonNullable<Renderer['probeTargets']> {
    const gl = this.gl;
    const t = this.probeTargets;
    if (t && t.w === w && t.h === h) return t;
    this.releaseProbeTargets();
    const plainTex = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, plainTex);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, w, h);
    const plainFb = gl.createFramebuffer()!;
    gl.bindFramebuffer(gl.FRAMEBUFFER, plainFb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, plainTex, 0);
    const samples = Math.min(4, gl.getParameter(gl.MAX_SAMPLES) as number);
    const msaaRb = gl.createRenderbuffer()!;
    gl.bindRenderbuffer(gl.RENDERBUFFER, msaaRb);
    gl.renderbufferStorageMultisample(gl.RENDERBUFFER, samples, gl.RGBA8, w, h);
    const msaaFb = gl.createFramebuffer()!;
    gl.bindFramebuffer(gl.FRAMEBUFFER, msaaFb);
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.RENDERBUFFER, msaaRb);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.bindRenderbuffer(gl.RENDERBUFFER, null);
    gl.bindTexture(gl.TEXTURE_2D, null);
    this.probeTargets = { w, h, plainFb, plainTex, msaaFb, msaaRb, samples };
    return this.probeTargets;
  }

  /** 確かめ用（B-0、D-177）：MSAA を比べる描画先の大きさと MSAA の数（作っていなければ null） */
  get probeTargetInfo(): { w: number; h: number; samples: number; bytes: number } | null {
    const t = this.probeTargets;
    return t ? { w: t.w, h: t.h, samples: t.samples, bytes: t.w * t.h * 4 * (1 + t.samples) } : null;
  }

  /** 確かめ用（B-0、D-177）：比べる描画先を消す */
  releaseProbeTargets(): void {
    const t = this.probeTargets;
    this.probeTargets = null;
    if (!t || this.isLost) return;
    const gl = this.gl;
    gl.deleteFramebuffer(t.plainFb); gl.deleteTexture(t.plainTex);
    gl.deleteFramebuffer(t.msaaFb); gl.deleteRenderbuffer(t.msaaRb);
  }

  /**
   * 確かめ用（B-0、D-177）：拡大鏡の中だけを描く。tiny なら拡大鏡の左下の 1 画素だけ塗る（頂点の計算の重さ）。
   * table が false なら B-1 の表を使わずに全部の線、true ならふだんどおり（表があれば表で）
   */
  drawInsetParts(view: View, x: number, y: number, w: number, h: number, dpr: number, opt: { tiny?: boolean; table?: boolean } = {}): void {
    if (this.isLost) return;
    const gl = this.gl;
    gl.enable(gl.SCISSOR_TEST);
    gl.scissor(x, y, opt.tiny ? 1 : w, opt.tiny ? 1 : h);
    gl.viewport(x, y, w, h);
    this.probe = !opt.table;
    try {
      this.paint(view, x, y, w, h, dpr, 1.6, true);
    } finally {
      this.probe = false;
      gl.disable(gl.SCISSOR_TEST);
      gl.viewport(0, 0, this.canvas.width, this.canvas.height);
      this.motionImg?.invalidate();
    }
  }

  /**
   * 確かめ用（B-0、D-177、PC で数える）：線を描いたとき、1 つの画素が何回塗られたか（重なり）。
   * 色を全部 1/255 にして足し合わせ、塗った回数を数える（縁のぼかしの画素も 1 回に数える）。画面と同じ大きさの別の描画先に描く
   */
  overdraw(view: View, dpr: number): { pixels: number; painted: number; fragments: number; bins: number[] } {
    const gl = this.gl;
    const W = this.canvas.width, H = this.canvas.height;
    const tex = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, W, H);
    const fb = gl.createFramebuffer()!;
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    const keepPal = this.palette, keepBg = this.background;
    const one = new Uint8Array(keepPal.length);
    for (let q = 0; q < one.length; q += 4) { one[q] = one[q + 1] = one[q + 2] = 1; one[q + 3] = keepPal[q + 3]; }
    this.palette = one; this.uploadPalette();
    this.background = [0, 0, 0];
    gl.blendFunc(gl.ONE, gl.ONE);
    this.parts = { fills: false, lines: true, dots: false };
    this.probe = true;
    const px = new Uint8Array(W * H * 4);
    try {
      gl.viewport(0, 0, W, H);
      this.paint(view, 0, 0, W, H, dpr);
      gl.readPixels(0, 0, W, H, gl.RGBA, gl.UNSIGNED_BYTE, px);
    } finally {
      gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
      this.palette = keepPal; this.uploadPalette();
      this.background = keepBg;
      this.parts = { fills: true, lines: true, dots: true };
      this.probe = false;
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.deleteFramebuffer(fb); gl.deleteTexture(tex);
      this.serial++;
      this.motionImg?.invalidate();
    }
    // 0・1・2・3〜4・5〜8・9〜16・17〜32・33 以上
    const edges = [0, 1, 2, 4, 8, 16, 32, 255];
    const bins = new Array(edges.length).fill(0);
    let painted = 0, fragments = 0;
    for (let q = 0; q < px.length; q += 4) {
      const n = px[q];
      fragments += n;
      if (n) painted++;
      let k = 0; while (n > edges[k]) k++;
      bins[k]++;
    }
    return { pixels: W * H, painted, fragments, bins };
  }

  /**
   * 画面の一部を切り取って別のビューで描く（ルーペ用）。
   * x, y は左下原点のデバイスピクセル座標。
   */
  drawInset(view: View, x: number, y: number, w: number, h: number, dpr: number): void {
    if (this.isLost) return;
    this.insetShown = null;
    // T-1（D-187）：取っておいた正確な絵から写す（使えないとき・失敗したときは下の今の描き方）
    if (this.sw().magTile && !this.probe && !this.lineHook && !this.kindFilter) {
      try {
        if (this.drawInsetTiled(view, x, y, w, h, dpr)) return;
      } catch {
        this.magTStats.fails++;
        this.dropMagTile();
      }
      this.insetShown = null;
    }
    const gl = this.gl;
    gl.enable(gl.SCISSOR_TEST);
    gl.scissor(x, y, w, h);
    gl.viewport(x, y, w, h);
    this.insetVp = [w, h];
    const mainExact = this.lastFrame.how === 'exact';
    this.lastInset = { how: 'off', buildMs: 0 };
    const t0 = performance.now();
    // 拡大して見ている場所なので、線もそれらしく太くする
    this.paint(view, x, y, w, h, dpr, 1.6, true);
    // M-2（D-177）：全部の線で描いたこまの時間を測る（同じこまで画面も描き直したときは、その分が混ざるので測らない）
    const sw = this.sw();
    if (sw.magFinish && this.lastInset.how === 'full' && !mainExact && !this.probe) this.probeInsetCost(t0, this.insetKey(view));
    gl.disable(gl.SCISSOR_TEST);
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
  }

  // ---- T-1（D-187）：拡大鏡の正確な絵の使い回し ----
  private magT: { tex: WebGLTexture; fbo: WebGLFramebuffer; tw: number; th: number; view: View | null; key: string } | null = null;
  private magTProg: WebGLProgram | null = null;
  private magTU: Record<string, WebGLUniformLocation | null> = {};
  /**
   * 拡大鏡の絵が実際に見せている場所（図面座標。写す位置を 1 画素に丸めたぶん、拡大鏡の中心からずれる）。
   * 画面の側は、拡大鏡の中の印・文字をこの場所に合わせて描く（計測・吸着の座標は丸めない）。T-1 で写していないときは null
   */
  insetShown: { cx: number; cy: number; zoom: number } | null = null;
  /**
   * T-1 の記録：写しただけのこま・描き直したこま（最初の 1 回 first とそれ以外 rebuild）・使わなかったこま（MSAA あり・予算・失敗）、
   * 時間（ms、命令を出し終えるまで。GPU が描き終えるまでは画面の側の 1 こまの時間で見る）、丸めの最大（デバイス画素）
   */
  readonly magTStats = { reuse: 0, first: 0, rebuild: 0, skipped: 0, fails: 0, buildMs: [] as number[], reuseMs: [] as number[], maxRound: 0, skipWhy: '' };

  get magTileBytes(): number {
    return this.magT ? this.magT.tw * this.magT.th * 4 : 0;
  }

  /** D-187：切り替えを替えたとき、B-1 の表・取っておいた絵・小さな絵を捨てる（次に要るとき予算を取り直して作る） */
  resetExtras(): void {
    this.dropCull();
    this.dropMagTile();
    this.cancelAround();
    this.motionImg?.dropAround();
  }

  /** 取っておいた拡大鏡の絵を消す（拡大鏡を閉じたとき・図面が変わったとき） */
  dropMagTile(): void {
    const gl = this.gl;
    if (this.magT && !gl.isContextLost()) { gl.deleteFramebuffer(this.magT.fbo); gl.deleteTexture(this.magT.tex); }
    this.magT = null;
  }

  /**
   * T-1：拡大鏡を、取っておいた正確な絵から 1 画素ずつ写す（拡大・縮小しない）。絵は拡大鏡と同じ倍率・同じ描き方で、
   * 拡大鏡の縦横 MAG_TILE_K 倍の範囲を描いたもの。拡大鏡の範囲が絵の中に収まらない・状態（図面・レイヤ・線色・背景・画素の比・
   * 画面の大きさ・倍率・細かい描き直しの入り切り）が違うときは、その場所で描き直す。写す位置は 1 画素単位に丸め、
   * 実際に見せている場所を insetShown に残す。使えないとき（MSAA あり・予算の外・作れない）は false（今の描き方で描く）
   */
  private drawInsetTiled(view: View, x: number, y: number, w: number, h: number, dpr: number): boolean {
    const gl = this.gl;
    const st = this.magTStats;
    if (this.msaaActual) { st.skipped++; st.skipWhy = 'MSAA あり'; return false; }
    const tw = magTileSide(w), th = magTileSide(h);
    if (!this.extraFits('tile', tw * th * 4)) { st.skipped++; st.skipWhy = 'GPU の予算'; this.dropMagTile(); return false; }
    const t1 = performance.now();
    const key = `${this.serialFor(dpr)}|${view.zoom}|${dpr}|${tw}x${th}|${this.canvas.width}x${this.canvas.height}|${this.sw().fineCurve ? 1 : 0}`;
    let t = this.magT;
    if (!t || t.tw !== tw || t.th !== th) {
      this.dropMagTile();
      // 回数に上限を付ける（エラーが出続ける端末・検査の差し替えでも止まらないように。ほかの所〈kdraw.ts・motion.ts の取り込み〉と同じ）
      for (let i = 0; i < 8 && gl.getError() !== gl.NO_ERROR; i++) { /* 前の誤りを読み捨てる */ }
      const tex = gl.createTexture();
      const fbo = gl.createFramebuffer();
      if (!tex || !fbo) { if (tex) gl.deleteTexture(tex); if (fbo) gl.deleteFramebuffer(fbo); st.fails++; st.skipWhy = '作れない'; return false; }
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, tw, th);
      gl.bindTexture(gl.TEXTURE_2D, null);
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
      const fbs = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
      const ok = fbs === gl.FRAMEBUFFER_COMPLETE;
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      const err = gl.getError();
      if (!ok || err !== gl.NO_ERROR) {
        gl.deleteFramebuffer(fbo);
        gl.deleteTexture(tex);
        st.fails++;
        st.skipWhy = `作れない（GL ${err}・${fbs}・${tw}x${th}）`;
        return false;
      }
      t = this.magT = { tex, fbo, tw, th, view: null, key: '' };
    }
    const inside = (tv: View): boolean => {
      // 拡大鏡の範囲（図面座標）が絵の範囲の中か（端に 1 画素の余裕）
      const hx = (w / 2 + 1) / view.zoom, hy = (h / 2 + 1) / view.zoom;
      const tx = tw / 2 / tv.zoom, ty = th / 2 / tv.zoom;
      return Math.abs(view.cx - tv.cx) + hx <= tx && Math.abs(view.cy - tv.cy) + hy <= ty;
    };
    let built = false;
    if (t.key !== key || !t.view || !inside(t.view)) {
      // 描き直す：今の拡大鏡の中心を真ん中にして、拡大鏡と同じ倍率・線の太さで（拡大鏡と同じ描き方。表は拡大鏡用のもの）
      const first = !t.view;
      const tv = { cx: view.cx, cy: view.cy, zoom: view.zoom };
      gl.bindFramebuffer(gl.FRAMEBUFFER, t.fbo);
      gl.viewport(0, 0, tw, th);
      this.insetVp = [tw, th];
      this.lastInset = { how: 'off', buildMs: 0 };
      try {
        this.paint(tv, 0, 0, tw, th, dpr, 1.6, true);
      } finally {
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.viewport(0, 0, this.canvas.width, this.canvas.height);
      }
      t.view = tv;
      t.key = key;
      built = true;
      if (first) st.first++; else st.rebuild++;
      this.lastInset = { ...this.lastInset, tile: first ? 'first' : 'rebuild' };
    } else {
      st.reuse++;
      this.lastInset = { how: 'reuse', buildMs: 0, tile: 'reuse' };
    }
    // 絵の画素 → 画面の画素：拡大鏡の左下 (x, y) が、絵の (ox, oy) に当たる
    const fx = (view.cx - t.view!.cx) * view.zoom + tw / 2 - w / 2;
    const fy = (view.cy - t.view!.cy) * view.zoom + th / 2 - h / 2;
    const ox = Math.round(fx), oy = Math.round(fy);
    st.maxRound = Math.max(st.maxRound, Math.abs(fx - ox), Math.abs(fy - oy));
    // 見せている場所：丸めたぶんだけ中心がずれる（図面座標）
    this.insetShown = { cx: view.cx + (ox - fx) / view.zoom, cy: view.cy + (oy - fy) / view.zoom, zoom: view.zoom };
    if (!this.magTProg) {
      this.magTProg = link(gl, `#version 300 es
void main() { vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2)); gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0); }`, `#version 300 es
precision highp float;
uniform highp sampler2D uT;
uniform ivec2 uOff;
out vec4 c;
void main() { c = texelFetch(uT, ivec2(gl_FragCoord.xy) + uOff, 0); }`);
      for (const n of ['uT', 'uOff']) this.magTU[n] = gl.getUniformLocation(this.magTProg, n);
    }
    gl.enable(gl.SCISSOR_TEST);
    gl.scissor(x, y, w, h);
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    gl.useProgram(this.magTProg);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, t.tex);
    gl.uniform1i(this.magTU.uT, 0);
    // gl_FragCoord は画面の画素。拡大鏡の左下 (x, y) → 絵の (ox, oy)
    gl.uniform2i(this.magTU.uOff, ox - x, oy - y);
    gl.bindVertexArray(null);
    gl.disable(gl.BLEND);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.enable(gl.BLEND);
    gl.bindTexture(gl.TEXTURE_2D, null);
    gl.disable(gl.SCISSOR_TEST);
    const ms = Math.round((performance.now() - t1) * 10) / 10;
    const into = built ? st.buildMs : st.reuseMs;
    if (into.length >= 500) into.shift();
    into.push(ms);
    return true;
  }

  /**
   * W-2（D-187）：小さな絵を何回かに分けて描くとき、この回に描く分（null＝全部を 1 回で）。
   * 線分は番号の範囲で分ける。番号の順に描くので、全部の回を描き終えると 1 回で描いたのと同じ絵になる。
   * 1 回目だけ下地を消して塗りを描き、最後の回だけ実点を描く（1 回で描くときと同じ重なりの順）
   */
  private aroundPart: { first: boolean; last: boolean; range: readonly [number, number] } | null = null;

  /** 左下が (x, y)、大きさ w × h のビューポート（デバイスピクセル）に描く */
  private paint(view: View, x: number, y: number, w: number, h: number, dpr: number, widthScale = 1, inset = false): void {
    const gl = this.gl;
    if (!inset) this.lastFrame = { how: 'exact', segs: 0, culled: false };

    const part = this.aroundPart;
    if (!part || part.first) {
      gl.clearColor(this.background[0], this.background[1], this.background[2], 1);
      gl.clear(gl.COLOR_BUFFER_BIT);
    }

    const sx = (2 * view.zoom) / w;
    const sy = (2 * view.zoom) / h;

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.paletteTex);

    if (this.triCount > 0 && this.parts.fills && (!part || part.first)) {
      // パレットに塗り用の色が続いていれば、塗りはそちらで描く
      const colors = this.scene?.colorGroup?.length ?? 0;
      const fillOffset = colors > 0 && this.palette.length >= colors * 8 ? colors : 0;
      gl.useProgram(this.triProg);
      gl.uniform1i(this.uTri.palette, 0);
      gl.uniform1uiv(this.uTri.layers, this.layerMask);
      gl.uniform2f(this.uTri.center, view.cx, view.cy);
      gl.uniform2f(this.uTri.scale, sx, sy);
      gl.uniform1ui(this.uTri.fillOffset, fillOffset);
      gl.bindVertexArray(this.triVao);
      gl.drawArrays(gl.TRIANGLES, 0, this.triCount);
    }

    if ((this.lineCount > 0 || this.dotCount > 0 || this.lineHook || this.kLines) && (this.parts.lines || this.parts.dots)) {
      gl.useProgram(this.lineProg);
      gl.uniform1i(this.uLine.palette, 0);
      gl.uniform1uiv(this.uLine.layers, this.layerMask);
      gl.uniform2f(this.uLine.center, view.cx, view.cy);
      gl.uniform2f(this.uLine.scale, sx, sy);
      gl.uniform2f(this.uLine.pixel, 2 / w, 2 / h);
      gl.uniform1f(this.uLine.hw, (lineWidthAt(view.zoom, dpr) * widthScale * dpr) / 2);
      gl.uniform1f(this.uLine.zoom, view.zoom);
      gl.uniform2f(this.uLine.winCenter, x + w / 2, y + h / 2);
      // 破線の模様と実点の大きさは画面の上で決まった大きさ。拡大鏡では線と同じく大きくする
      gl.uniform1f(this.uLine.dot, DASH_DOT * dpr * widthScale);
      gl.uniform1f(this.uLine.pointMin, POINT_MIN * dpr * widthScale);
      gl.uniform4uiv(this.uLine.dash, this.dashes);
      // I-114 案 A：とても大きく拡大しているときは、細かく描き直す曲線の弦を描かない（無ければ何もしない）
      const fine = this.parts.lines ? this.finePlan(view, w, h, dpr, widthScale, inset) : null;
      const skip = fine && fine.nRanges > 0 ? { ranges: fine.ranges, n: fine.nRanges } : null;
      if (skip) gl.uniform4uiv(this.uLine.skip, skip.ranges);
      gl.uniform1i(this.uLine.skipN, skip ? skip.n : 0);
      if (!this.parts.lines) {
        // 確かめ用（B-0）：線を描かない
      } else if (this.lineHook) {
        // 確かめ用（K の検査）：線分だけを別の描き方で描く。塗りの後・実点の前で、今と同じ順
        this.lineHook(view, w, h, dpr, widthScale, x, y);
        gl.useProgram(this.lineProg);
      } else if (this.kLines && this.kProg) {
        // K：線分を K の表で描く。塗りの後・実点の前で、今と同じ順。段階 B-1：見える範囲の番号表があればその線分だけ
        const cull = this.cullFor(view, w, h, dpr, widthScale, inset);
        if (!inset) this.lastFrame = { how: 'exact', segs: cull ? cull.count : this.kLines.stats.segments, culled: !!cull };
        let kp = this.kProg;
        if (this.kindFilter && this.kProgKind) {
          // 確かめ用（B-0）：線の種類だけ
          kp = this.kProgKind;
          gl.useProgram(kp.prog);
          gl.uniform1i(kp.u.uKind, this.kindFilter);
        }
        this.kLines.draw(kp, view, x, y, w, h, dpr, widthScale, this.paletteTex, this.layerMask, this.dashes, cull, skip, part ? part.range : null);
        gl.useProgram(this.lineProg);
      } else if (this.lineCount > 0) {
        if (!inset) this.lastFrame = { how: 'exact', segs: this.lineCount, culled: false };
        gl.bindVertexArray(this.lineVao);
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, this.lineCount);
      }
      gl.uniform1i(this.uLine.skipN, 0);
      if (fine && fine.count > 0) {
        // 細かく折った曲線。位置は (ox, oy) からの差で持っているので、中心もその差で渡す
        const slot = inset ? this.fine.inset : this.fine.main;
        gl.uniform2f(this.uLine.center, view.cx - fine.ox, view.cy - fine.oy);
        gl.bindVertexArray(slot.vao);
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, fine.count);
        gl.uniform2f(this.uLine.center, view.cx, view.cy);
      }
      // 実点は線の上に描く
      if (this.dotCount > 0 && this.dotVao && this.parts.dots && (!part || part.last)) {
        gl.bindVertexArray(this.dotVao);
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, this.dotCount);
      }
    }

    gl.bindVertexArray(null);
  }
}
