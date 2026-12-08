// K の試作（アプリには組み込まない）：円・円弧・楕円弧を、折った線分ではなく元の式のまま GPU へ渡し、
// 線分の端を GPU で計算して描く。分割数は今と同じ（arcSegments、許容誤差 0.02 mm）。
// ここでは (1) GPU で計算した点の精度を、今の点（CPU の倍精度で計算して単精度に丸めたもの）と真の値と比べる仕組み、
// (2) 実際に描いた画素を今の描き方と比べる仕組み、を作る。
import { CURVE_STRIDE, type Scene } from '../render/geometry.ts';
import {
  DASH_DOT, JOIN_MAX_TURN, LINE_FS, LINE_VS, NOT_JOINED, POINT_MIN, joinTangents, lineWidthAt, link,
  type Renderer, type View,
} from '../render/renderer.ts';

/** 線分に置き換えずに GPU へ渡す曲線（1 件 = 元の式 1 つ） */
export interface ArcSet {
  count: number;
  /** cx, cy, ux, uy（単精度） */
  cu: Float32Array;
  /** vx, vy, sweep, 1 区間の弦の長さの平均（破線の位置に使う） */
  vs: Float32Array;
  /** cos(start), sin(start)（倍精度で計算して単精度に） */
  cs: Float32Array;
  /** start（変種 A 用。単精度） */
  start: Float32Array;
  /** 変種 C 用：start だけ回した軸 U・V（倍精度で計算して単精度に）と、1 区間の角 δ を上下 2 つに分けたもの */
  uv: Float32Array;
  dd: Float32Array;
  /** 分割数（今の線分の本数と同じ） */
  segs: Uint16Array;
  color: Uint16Array;
  layer: Uint8Array;
  style: Uint8Array;
  /** 最初の線分の破線の位置 */
  dist0: Float32Array;
  /** 最初の線分の始点の側・最後の線分の終点の側のつながり（今の CPU の値） */
  join: Int16Array;
  /** 今の線分の範囲（最初の線分の番号） */
  first: Uint32Array;
  /** 倍精度の元の式（真の値を出すため） */
  exact: Float64Array;
  /** 線分ごとに、GPU の曲線へ移したものなら 1 */
  moved: Uint8Array;
}

/** Scene から GPU へ渡す曲線を集める。今の線分の本数が分割数と合わないもの（上限で欠けたものなど）は線分のまま残す */
export function collectArcs(scene: Scene): ArcSet {
  const curves = scene.curves;
  const ranges = scene.curveLines ?? new Uint32Array(0);
  const total = Math.floor(curves.length / CURVE_STRIDE);
  const nLines = scene.lineColor.length;
  const moved = new Uint8Array(nLines);
  const joins = joinTangents(scene.linePos, scene.lineColor, scene.lineLayer);
  const keep: number[] = [];
  for (let k = 0; k < total; k++) {
    const from = ranges[k * 2], cnt = ranges[k * 2 + 1];
    if (!(cnt >= 1 && cnt <= 65535) || from + cnt > nLines) continue;
    // 同じ線分の範囲が 2 つの式に重ならないこと
    let ok = true;
    for (let i = from; i < from + cnt; i++) if (moved[i]) { ok = false; break; }
    if (!ok) continue;
    // 範囲の中は色・レイヤ・線種が同じ（1 つの図形の中の 1 つの曲線）
    for (let i = from + 1; i < from + cnt; i++) {
      if (scene.lineColor[i] !== scene.lineColor[from] || scene.lineLayer[i] !== scene.lineLayer[from]
        || (scene.lineStyle.length && scene.lineStyle[i] !== scene.lineStyle[from])) { ok = false; break; }
    }
    if (!ok) continue;
    for (let i = from; i < from + cnt; i++) moved[i] = 1;
    keep.push(k);
  }
  const m = keep.length;
  const s: ArcSet = {
    count: m, cu: new Float32Array(m * 4), vs: new Float32Array(m * 4), cs: new Float32Array(m * 2), start: new Float32Array(m),
    uv: new Float32Array(m * 4), dd: new Float32Array(m * 2),
    segs: new Uint16Array(m), color: new Uint16Array(m), layer: new Uint8Array(m), style: new Uint8Array(m),
    dist0: new Float32Array(m), join: new Int16Array(m * 2), first: new Uint32Array(m), exact: new Float64Array(m * 8), moved,
  };
  keep.forEach((k, j) => {
    const o = k * CURVE_STRIDE;
    const [cx, cy, ux, uy, vx, vy, start, sweep] = [1, 2, 3, 4, 5, 6, 7, 8].map((d) => curves[o + d]);
    const from = ranges[k * 2], n = ranges[k * 2 + 1];
    // 破線の位置は、今と同じく弦の長さを足していったもの。1 区間の平均を GPU へ渡す
    let chord = 0;
    let px = cx + ux * Math.cos(start) + vx * Math.sin(start), py = cy + uy * Math.cos(start) + vy * Math.sin(start);
    for (let i = 1; i <= n; i++) {
      const th = start + (sweep * i) / n;
      const x = cx + ux * Math.cos(th) + vx * Math.sin(th), y = cy + uy * Math.cos(th) + vy * Math.sin(th);
      chord += Math.hypot(x - px, y - py);
      px = x; py = y;
    }
    s.cu.set([cx, cy, ux, uy], j * 4);
    s.vs.set([vx, vy, sweep, chord / n], j * 4);
    s.cs.set([Math.cos(start), Math.sin(start)], j * 2);
    s.start[j] = start;
    const cs0 = Math.cos(start), sn0 = Math.sin(start);
    s.uv.set([ux * cs0 + vx * sn0, uy * cs0 + vy * sn0, vx * cs0 - ux * sn0, vy * cs0 - uy * sn0], j * 4);
    s.dd.set(splitAngle(sweep / n), j * 2);
    s.segs[j] = n;
    s.color[j] = scene.lineColor[from];
    s.layer[j] = scene.lineLayer[from];
    s.style[j] = scene.lineStyle.length ? scene.lineStyle[from] : 0;
    s.dist0[j] = scene.lineDist.length ? scene.lineDist[from] : 0;
    s.join[j * 2] = joins[from * 2];
    s.join[j * 2 + 1] = joins[(from + n - 1) * 2 + 1];
    s.first[j] = from;
    s.exact.set([cx, cy, ux, uy, vx, vy, start, sweep], j * 8);
  });
  return s;
}

/** Scene から、GPU の曲線へ移した線分を除いたもの（残りの線分は今と同じ描き方で描く） */
export function withoutArcs(scene: Scene, set: ArcSet): Scene {
  const n = scene.lineColor.length;
  let keep = 0;
  for (let i = 0; i < n; i++) if (!set.moved[i]) keep++;
  const pos = new Float32Array(keep * 4), color = new Uint16Array(keep), layer = new Uint8Array(keep);
  const style = new Uint8Array(keep), dist = new Float32Array(keep);
  let j = 0;
  for (let i = 0; i < n; i++) {
    if (set.moved[i]) continue;
    pos.set(scene.linePos.subarray(i * 4, i * 4 + 4), j * 4);
    color[j] = scene.lineColor[i]; layer[j] = scene.lineLayer[i];
    style[j] = scene.lineStyle.length ? scene.lineStyle[i] : 0;
    dist[j] = scene.lineDist.length ? scene.lineDist[i] : 0;
    j++;
  }
  return { ...scene, linePos: pos, lineColor: color, lineLayer: layer, lineStyle: style, lineDist: dist };
}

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
 * 変種 C：GPU の cos・sin を使わない。π/2 での範囲の割り算を 3 段に分け（Cody–Waite）、残りの小さな角で多項式を計算する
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

/** 曲線の点の計算（GLSL）。variant A は θ = start + sweep·t をそのまま、B は start の cos・sin を倍精度で先に計算しておき、加法定理で回す */
const CONIC_GLSL = (variant: 'A' | 'B') => `
vec2 conicOff(vec4 cu, vec4 vs, vec2 cs, float start, float t) {
  ${variant === 'A'
    ? 'float th = start + vs.z * t; float c = cos(th), s = sin(th);'
    : 'float ph = vs.z * t; float cp = cos(ph), sp = sin(ph); float c = cs.x * cp - cs.y * sp, s = cs.y * cp + cs.x * sp;'}
  return cu.zw * c + vs.xy * s;
}`;

/** 点だけを計算して取り出す（transform feedback）。曲線 1 件につき 分割数 + 1 個の点 */
export function gpuPoints(gl: WebGL2RenderingContext, set: ArcSet, variant: 'A' | 'B' | 'C'): Float32Array {
  let total = 0;
  for (let j = 0; j < set.count; j++) total += set.segs[j] + 1;
  const cu = new Float32Array(total * 4), vs = new Float32Array(total * 4), cs = new Float32Array(total * 2);
  const st = new Float32Array(total), t = new Float32Array(total);
  let p = 0;
  for (let j = 0; j < set.count; j++) {
    const n = set.segs[j];
    for (let i = 0; i <= n; i++, p++) {
      cu.set(set.cu.subarray(j * 4, j * 4 + 4), p * 4);
      vs.set(set.vs.subarray(j * 4, j * 4 + 4), p * 4);
      if (variant === 'C') {
        // C では cu の後ろ 2 つ・vs に U・V、cs に δ の上下、t に i を入れる
        cu.set([set.cu[j * 4], set.cu[j * 4 + 1], set.uv[j * 4], set.uv[j * 4 + 1]], p * 4);
        vs.set([set.uv[j * 4 + 2], set.uv[j * 4 + 3], 0, 0], p * 4);
        cs.set(set.dd.subarray(j * 2, j * 2 + 2), p * 2);
        t[p] = i;
      } else {
        cs.set(set.cs.subarray(j * 2, j * 2 + 2), p * 2);
        // 今の CPU と同じく i / n を倍精度で割ってから単精度に
        t[p] = i / n;
      }
      st[p] = set.start[j];
    }
  }
  const vsSrc = `#version 300 es
layout(location = 0) in vec4 aCU;
layout(location = 1) in vec4 aVS;
layout(location = 2) in vec2 aCS;
layout(location = 3) in float aStart;
layout(location = 4) in float aT;
out vec2 vPoint;
${variant === 'C' ? CONIC_GLSL_C : CONIC_GLSL(variant)}
void main() {
  vPoint = aCU.xy + ${variant === 'C' ? 'conicOffC(vec4(aCU.zw, aVS.xy), aCS, aT)' : 'conicOff(aCU, aVS, aCS, aStart, aT)'};
  gl_Position = vec4(0.0);
}`;
  const fsSrc = `#version 300 es
precision highp float;
out vec4 o;
void main() { o = vec4(0.0); }`;
  const prog = gl.createProgram()!;
  const sh = (type: number, src: string) => {
    const s = gl.createShader(type)!;
    gl.shaderSource(s, src);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s) ?? 'compile');
    gl.attachShader(prog, s);
  };
  sh(gl.VERTEX_SHADER, vsSrc);
  sh(gl.FRAGMENT_SHADER, fsSrc);
  gl.transformFeedbackVaryings(prog, ['vPoint'], gl.INTERLEAVED_ATTRIBS);
  gl.linkProgram(prog);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog) ?? 'link');
  const vao = gl.createVertexArray();
  gl.bindVertexArray(vao);
  const bufs: WebGLBuffer[] = [];
  const attr = (loc: number, data: Float32Array, size: number) => {
    const b = gl.createBuffer()!;
    bufs.push(b);
    gl.bindBuffer(gl.ARRAY_BUFFER, b);
    gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, size, gl.FLOAT, false, 0, 0);
  };
  attr(0, cu, 4); attr(1, vs, 4); attr(2, cs, 2); attr(3, st, 1); attr(4, t, 1);
  const out = gl.createBuffer()!;
  gl.bindBuffer(gl.TRANSFORM_FEEDBACK_BUFFER, out);
  gl.bufferData(gl.TRANSFORM_FEEDBACK_BUFFER, total * 8, gl.STATIC_READ);
  const tf = gl.createTransformFeedback();
  gl.bindTransformFeedback(gl.TRANSFORM_FEEDBACK, tf);
  gl.bindBufferBase(gl.TRANSFORM_FEEDBACK_BUFFER, 0, out);
  gl.useProgram(prog);
  gl.enable(gl.RASTERIZER_DISCARD);
  gl.beginTransformFeedback(gl.POINTS);
  gl.drawArrays(gl.POINTS, 0, total);
  gl.endTransformFeedback();
  gl.disable(gl.RASTERIZER_DISCARD);
  gl.bindTransformFeedback(gl.TRANSFORM_FEEDBACK, null);
  const res = new Float32Array(total * 2);
  gl.bindBuffer(gl.TRANSFORM_FEEDBACK_BUFFER, out);
  gl.getBufferSubData(gl.TRANSFORM_FEEDBACK_BUFFER, 0, res);
  gl.bindBufferBase(gl.TRANSFORM_FEEDBACK_BUFFER, 0, null);
  gl.bindVertexArray(null);
  for (const b of bufs) gl.deleteBuffer(b);
  gl.deleteBuffer(out);
  gl.deleteVertexArray(vao);
  gl.deleteTransformFeedback(tf);
  gl.deleteProgram(prog);
  return res;
}

export interface PrecisionReport {
  curves: number;
  points: number;
  /** GPU の点と今の点（単精度に丸めたもの）の差の最大（図面の mm） */
  gpuVsNow: number;
  /** 今の点と真の点（倍精度）の差の最大 */
  nowVsTrue: number;
  /** GPU の点と真の点の差の最大 */
  gpuVsTrue: number;
  /** GPU の点と真の点の差が、今の点と真の点の差より大きかった点の割合 */
  worseShare: number;
  /** 差が最大だった曲線の半径と中心の大きさ */
  worst: { radius: number; center: number; sweep: number } | null;
}

/** GPU の点を、今の点（scene.linePos）と真の点と比べる */
export function comparePoints(scene: Scene, set: ArcSet, gpu: Float32Array): PrecisionReport {
  let p = 0;
  let gpuVsNow = 0, nowVsTrue = 0, gpuVsTrue = 0, worse = 0, points = 0;
  let worst: PrecisionReport['worst'] = null;
  for (let j = 0; j < set.count; j++) {
    const n = set.segs[j];
    const [cx, cy, ux, uy, vx, vy, start, sweep] = set.exact.subarray(j * 8, j * 8 + 8);
    const from = set.first[j];
    for (let i = 0; i <= n; i++, p++) {
      const th = start + (sweep * i) / n;
      const tx = cx + ux * Math.cos(th) + vx * Math.sin(th);
      const ty = cy + uy * Math.cos(th) + vy * Math.sin(th);
      // 今の点：i 番目の線分の始点（最後だけは最後の線分の終点）
      const li = i < n ? from + i : from + n - 1;
      const nx = i < n ? scene.linePos[li * 4] : scene.linePos[li * 4 + 2];
      const ny = i < n ? scene.linePos[li * 4 + 1] : scene.linePos[li * 4 + 3];
      const gx = gpu[p * 2], gy = gpu[p * 2 + 1];
      const dNow = Math.hypot(nx - tx, ny - ty);
      const dGpu = Math.hypot(gx - tx, gy - ty);
      const dGN = Math.hypot(gx - nx, gy - ny);
      if (dGN > gpuVsNow) {
        gpuVsNow = dGN;
        worst = { radius: Math.hypot(ux, uy), center: Math.max(Math.abs(cx), Math.abs(cy)), sweep };
      }
      nowVsTrue = Math.max(nowVsTrue, dNow);
      gpuVsTrue = Math.max(gpuVsTrue, dGpu);
      if (dGpu > dNow + 1e-12) worse++;
      points++;
    }
  }
  return { curves: set.count, points, gpuVsNow, nowVsTrue, gpuVsTrue, worseShare: points ? worse / points : 0, worst };
}

/**
 * 曲線を GPU で描く。線分の描き方（太さ・継ぎ目・破線・ぼかし）は今の LINE_VS と同じで、
 * 線分の端・継ぎ目・破線の位置だけを元の式から計算する。分割数ごとにまとめて描く（属性を分割数ごとに 1 つ進める）
 */
export class ArcDrawer {
  private prog: WebGLProgram;
  private vaos: Array<{ vao: WebGLVertexArrayObject; n: number; count: number }> = [];
  private buffers: WebGLBuffer[] = [];
  private u: Record<string, WebGLUniformLocation | null> = {};

  constructor(private gl: WebGL2RenderingContext, private renderer: Renderer, set: ArcSet) {
    // LINE_VS の線分の入力（aSeg・aJoin・aDist）を、元の式から計算した値に置き換える
    const head = `#version 300 es
layout(location = 0) in vec2 aCorner;
layout(location = 1) in vec4 aCU;
layout(location = 2) in uint aColorIndex;
layout(location = 3) in uint aLayer;
layout(location = 4) in vec4 aVS;
layout(location = 5) in uint aStyle;
layout(location = 6) in float aDist0;
layout(location = 7) in vec2 aCS;
layout(location = 8) in ivec2 aJ;
uniform int uSegs;
${CONIC_GLSL_C}
`;
    let body = LINE_VS.slice(LINE_VS.indexOf('const float JOIN_TAN'));
    const prelude = `
  int segI = gl_InstanceID % uSegs;
  vec4 UV = vec4(aCU.zw, aVS.xy);
  vec2 o0 = conicOffC(UV, aCS, float(segI));
  vec2 o1 = conicOffC(UV, aCS, float(segI + 1));
  vec4 aSeg_ = vec4(aCU.xy + o0, aCU.xy + o1);
  // 継ぎ目：曲線の中は前後の点から今と同じ式で、両端は今の CPU の値
  ivec2 aJoin_ = aJ;
  float minCos = ${Math.cos(JOIN_MAX_TURN).toFixed(9)};
  if (segI > 0) {
    vec2 om = conicOffC(UV, aCS, float(segI - 1));
    vec2 u = o0 - om, v = o1 - o0;
    float lu = length(u), lv = length(v), d = dot(u, v);
    aJoin_.x = (lu > 0.0 && lv > 0.0 && d / (lu * lv) >= minCos)
      ? int(clamp(round((u.x * v.y - u.y * v.x) / (lu * lv + d) / JOIN_TAN * 32767.0), -32767.0, 32767.0)) : ${NOT_JOINED};
  }
  if (segI < uSegs - 1) {
    vec2 op = conicOffC(UV, aCS, float(segI + 2));
    vec2 u = o1 - o0, v = op - o1;
    float lu = length(u), lv = length(v), d = dot(u, v);
    aJoin_.y = (lu > 0.0 && lv > 0.0 && d / (lu * lv) >= minCos)
      ? int(clamp(round((u.x * v.y - u.y * v.x) / (lu * lv + d) / JOIN_TAN * 32767.0), -32767.0, 32767.0)) : ${NOT_JOINED};
  }
  float aDist_ = aDist0 + float(segI) * aVS.w;
`;
    body = body.replace('void main() {', `void main() {${prelude}`)
      .replace(/\baSeg\b/g, 'aSeg_').replace(/\baJoin\b/g, 'aJoin_').replace(/\baDist\b/g, 'aDist_');
    this.prog = link(gl, head + body, LINE_FS);
    for (const k of ['uCenter', 'uScale', 'uPixel', 'uHalfWidth', 'uPalette', 'uLayerMask', 'uZoom', 'uWinCenter', 'uDot', 'uPointMin', 'uDash', 'uSegs']) {
      this.u[k] = gl.getUniformLocation(this.prog, k);
    }
    // 分割数の順に並べ直し、分割数ごとに VAO を作る
    const order = Array.from({ length: set.count }, (_, j) => j).sort((a, b) => set.segs[a] - set.segs[b]);
    const pick = <T extends Float32Array | Uint16Array | Uint8Array | Int16Array>(src: T, w: number, make: (n: number) => T): T => {
      const out = make(set.count * w);
      order.forEach((j, i) => out.set(src.subarray(j * w, j * w + w), i * w));
      return out;
    };
    // 変種 C：cu = 中心と U、vs = V と 1 区間の弦の長さ、cs = δ の上下
    const cuC = new Float32Array(set.count * 4), vsC = new Float32Array(set.count * 4);
    for (let j = 0; j < set.count; j++) {
      cuC.set([set.cu[j * 4], set.cu[j * 4 + 1], set.uv[j * 4], set.uv[j * 4 + 1]], j * 4);
      vsC.set([set.uv[j * 4 + 2], set.uv[j * 4 + 3], 0, set.vs[j * 4 + 3]], j * 4);
    }
    const cu = pick(cuC, 4, (n) => new Float32Array(n));
    const vs = pick(vsC, 4, (n) => new Float32Array(n));
    const cs = pick(set.dd, 2, (n) => new Float32Array(n));
    const dist = pick(set.dist0, 1, (n) => new Float32Array(n));
    const color = pick(set.color, 1, (n) => new Uint16Array(n));
    const layer = pick(set.layer, 1, (n) => new Uint8Array(n));
    const style = pick(set.style, 1, (n) => new Uint8Array(n));
    const join = pick(set.join, 2, (n) => new Int16Array(n));
    const buf = (data: ArrayBufferView) => {
      const b = gl.createBuffer()!;
      gl.bindBuffer(gl.ARRAY_BUFFER, b);
      gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
      this.buffers.push(b);
      return b;
    };
    const corner = buf(new Float32Array([0, -1, 0, 1, 1, -1, 1, 1]));
    const bCu = buf(cu), bVs = buf(vs), bCs = buf(cs), bDist = buf(dist), bColor = buf(color), bLayer = buf(layer), bStyle = buf(style), bJoin = buf(join);
    let at = 0;
    while (at < set.count) {
      const n = set.segs[order[at]];
      let end = at;
      while (end < set.count && set.segs[order[end]] === n) end++;
      const vao = gl.createVertexArray()!;
      gl.bindVertexArray(vao);
      gl.bindBuffer(gl.ARRAY_BUFFER, corner);
      gl.enableVertexAttribArray(0);
      gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
      const f = (loc: number, b: WebGLBuffer, size: number, bytes: number, type: number, int: boolean) => {
        gl.bindBuffer(gl.ARRAY_BUFFER, b);
        gl.enableVertexAttribArray(loc);
        if (int) gl.vertexAttribIPointer(loc, size, type, 0, at * size * bytes);
        else gl.vertexAttribPointer(loc, size, type, false, 0, at * size * bytes);
        gl.vertexAttribDivisor(loc, n);
      };
      f(1, bCu, 4, 4, gl.FLOAT, false);
      f(2, bColor, 1, 2, gl.UNSIGNED_SHORT, true);
      f(3, bLayer, 1, 1, gl.UNSIGNED_BYTE, true);
      f(4, bVs, 4, 4, gl.FLOAT, false);
      f(5, bStyle, 1, 1, gl.UNSIGNED_BYTE, true);
      f(6, bDist, 1, 4, gl.FLOAT, false);
      f(7, bCs, 2, 4, gl.FLOAT, false);
      f(8, bJoin, 2, 2, gl.SHORT, true);
      gl.bindVertexArray(null);
      this.vaos.push({ vao, n, count: end - at });
      at = end;
    }
  }

  /** いまのフレームの上に、曲線を描く（renderer.draw のあとで呼ぶ。画面は消さない） */
  draw(view: View, dpr: number, widthScale = 1): void {
    const gl = this.gl;
    const r = this.renderer as unknown as { paletteTex: WebGLTexture; layerMask: Uint32Array; dashes: Uint32Array; canvas: HTMLCanvasElement };
    const w = r.canvas.width, h = r.canvas.height;
    gl.viewport(0, 0, w, h);
    gl.useProgram(this.prog);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, r.paletteTex);
    gl.uniform1i(this.u.uPalette, 0);
    gl.uniform1uiv(this.u.uLayerMask, r.layerMask);
    gl.uniform2f(this.u.uCenter, view.cx, view.cy);
    gl.uniform2f(this.u.uScale, (2 * view.zoom) / w, (2 * view.zoom) / h);
    gl.uniform2f(this.u.uPixel, 2 / w, 2 / h);
    gl.uniform1f(this.u.uHalfWidth, (lineWidthAt(view.zoom, dpr) * widthScale * dpr) / 2);
    gl.uniform1f(this.u.uZoom, view.zoom);
    gl.uniform2f(this.u.uWinCenter, w / 2, h / 2);
    gl.uniform1f(this.u.uDot, DASH_DOT * dpr * widthScale);
    gl.uniform1f(this.u.uPointMin, POINT_MIN * dpr * widthScale);
    gl.uniform4uiv(this.u.uDash, r.dashes);
    for (const g of this.vaos) {
      gl.uniform1i(this.u.uSegs, g.n);
      gl.bindVertexArray(g.vao);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, g.count * g.n);
    }
    gl.bindVertexArray(null);
  }

  dispose(): void {
    for (const b of this.buffers) this.gl.deleteBuffer(b);
    for (const g of this.vaos) this.gl.deleteVertexArray(g.vao);
    this.gl.deleteProgram(this.prog);
  }
}

/** 1 本の線分を今の形で持つときの大きさ（CPU 側の Scene ＋ GPU 側）と、曲線 1 件を GPU で描くときの大きさ */
export const BYTES = {
  /** 線分 1 本：CPU（位置 16・色 2・レイヤ 1・吸着 1・図形 4・線種 1・破線の位置 4）＋ GPU（位置 16・つながり 4・色 2・レイヤ 1・線種 1・破線の位置 4） */
  segment: { cpu: 29, gpu: 28 },
  /** 曲線 1 件：GPU（式 40・色 2・レイヤ 1・線種 1・破線 4・つながり 4）。CPU は元の式（Scene.curves、もとからある）と範囲だけ */
  curve: { gpu: 52 },
};

/** set のうち pick を満たす曲線だけにしたもの（図形の種類ごとに精度を見るため） */
export function subsetArcs(set: ArcSet, pick: (j: number) => boolean): ArcSet {
  const idx: number[] = [];
  for (let j = 0; j < set.count; j++) if (pick(j)) idx.push(j);
  const take = <T extends Float32Array | Float64Array | Uint16Array | Uint8Array | Int16Array | Uint32Array>(src: T, w: number, make: (n: number) => T): T => {
    const out = make(idx.length * w);
    idx.forEach((j, i) => out.set(src.subarray(j * w, j * w + w), i * w));
    return out;
  };
  return {
    count: idx.length, cu: take(set.cu, 4, (n) => new Float32Array(n)), vs: take(set.vs, 4, (n) => new Float32Array(n)),
    cs: take(set.cs, 2, (n) => new Float32Array(n)), start: take(set.start, 1, (n) => new Float32Array(n)),
    uv: take(set.uv, 4, (n) => new Float32Array(n)), dd: take(set.dd, 2, (n) => new Float32Array(n)),
    segs: take(set.segs, 1, (n) => new Uint16Array(n)), color: take(set.color, 1, (n) => new Uint16Array(n)),
    layer: take(set.layer, 1, (n) => new Uint8Array(n)), style: take(set.style, 1, (n) => new Uint8Array(n)),
    dist0: take(set.dist0, 1, (n) => new Float32Array(n)), join: take(set.join, 2, (n) => new Int16Array(n)),
    first: take(set.first, 1, (n) => new Uint32Array(n)), exact: take(set.exact, 8, (n) => new Float64Array(n)), moved: set.moved,
  };
}
