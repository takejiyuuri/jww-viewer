/**
 * K（円・円弧を GPU で描く案）の GPU の精度を、実機で確かめる検査（大きい図面 段階 5。確かめ用の版の「確かめる」画面から使う）。
 *
 * 図面の表示とは別の小さな描画の場（画面に出さない canvas）で、円・円弧の上の点を 4 つのやり方で GPU に計算させ、
 * その値を読み戻して（transform feedback）、本当の値（倍精度）・今のやり方の値と比べる。図面の表示には何も触らない。
 *
 * - 今：CPU が倍精度で点を出し、図面の原点寄せ（origin）を引いて単精度で持つ。GPU は（点 − 画面の中心）を単精度で
 * - 試作C：中心と軸を単精度で GPU へ渡し、点を GPU で計算する（cos・sin は決まった多項式）
 * - 画面中心から：中心と画面の中心を上下 2 つの単精度で持ち、先に引いてから点を足す
 * - 提案（画面中心から＋大きな円は今のやり方）：K の採用候補
 *
 * 分割数は今と同じ（arcSegments、許容誤差 0.02 mm）。ずれは「画面の中心から見た点の位置」の、本当の値との差（図面の mm）
 */
import { arcSegments } from './render/builder.ts';

/** 大きな円は GPU で計算せず、今のやり方（CPU）で描く境目の半径（mm） */
export const K_BIG_RADIUS = 4000;

const SINCOS_GLSL = `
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
}`;

/** 1 つの点の入力：今の点（単精度）、中心の上下、軸 U・V、角の上下、番号、画面の中心の上下 */
const VS = `#version 300 es
layout(location = 0) in vec2 aNow;
layout(location = 1) in vec4 aCenter;
layout(location = 2) in vec4 aUV;
layout(location = 3) in vec2 aDD;
layout(location = 4) in float aI;
layout(location = 5) in vec4 aEye;
out vec2 vNow;
out vec2 vC;
out vec2 vRte;
${SINCOS_GLSL}
void main() {
  vec2 sc = sincosI(aI, aDD);
  vec2 off = aUV.xy * sc.x + aUV.zw * sc.y;
  vNow = aNow - aEye.xy;
  vC = (aCenter.xy + off) - aEye.xy;
  vRte = ((aCenter.xy - aEye.xy) + (aCenter.zw - aEye.zw)) + off;
  gl_Position = vec4(0.0);
}`;

const FS = `#version 300 es
precision highp float;
out vec4 o;
void main() { o = vec4(0.0); }`;

/** 調べる円・円弧 [中心 x, 中心 y, 半径, 始まりの角, 開き] */
type Arc = [number, number, number, number, number];

interface CaseDef {
  name: string;
  arcs: Arc[];
  /** 図面の原点寄せ（今の Scene.origin と同じ考え。大きな座標の図面では図面の中ほど） */
  origin: [number, number];
}

/** 決まった並びの乱数（毎回同じ図形で調べる） */
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function cases(): CaseDef[] {
  const r = rng(20261206);
  const practical: Arc[] = [];
  // 実務の図面の大きさ：座標 ±20 万 mm（1/100 で 2 m の用紙ほど）、半径 1〜2 万 mm（多いのは小さな円）
  for (let k = 0; k < 600; k++) {
    const rad = Math.exp(Math.log(1) + r() * (Math.log(20000) - Math.log(1)));
    const full = r() < 0.6;
    practical.push([(r() - 0.5) * 4e5, (r() - 0.5) * 4e5, rad, r() * 6.283, full ? Math.PI * 2 : 0.2 + r() * 3]);
  }
  const survey: Arc[] = [];
  // 測量座標のまま描いた図面：座標 3,000 万 mm 前後（原点寄せで図面の中ほどを引く）
  for (let k = 0; k < 200; k++) {
    survey.push([-3.6e7 + r() * 2e5, 1.2e7 + r() * 2e5, Math.exp(r() * Math.log(5000)), r() * 6.283, Math.PI * 2]);
  }
  return [
    { name: 'ふつうの円', arcs: [[1234.5, 678.9, 500, 0.3, Math.PI * 2], [-2500.25, 1300.75, 1500, 1, 2.5]], origin: [0, 0] },
    { name: '小さな円', arcs: [[100.123, 50.456, 0.005, 0, Math.PI * 2], [100.123, 50.456, 2, 0.1, Math.PI * 2], [-8000.7, 4000.3, 0.5, 0, Math.PI * 2]], origin: [0, 0] },
    { name: '大きな円', arcs: [[0, 0, 1e4, 0.2, Math.PI * 2], [3000, -2000, 1e5, 0.2, 1.0], [0, 0, 1e6, 0.1, 0.2]], origin: [0, 0] },
    { name: '大きな座標（原点寄せなし）', arcs: [[1e5 + 0.37, 2e5 + 0.11, 300, 0.5, Math.PI * 2], [3e7 + 0.37, -2e7 + 0.11, 500, 0.5, Math.PI * 2], [1e8 + 0.37, 1e8 + 0.11, 1000, 0.5, Math.PI * 2]], origin: [0, 0] },
    { name: '実務の大きさ（600 個）', arcs: practical, origin: [0, 0] },
    { name: '測量座標（200 個・原点寄せあり）', arcs: survey, origin: [-3.59e7, 1.21e7] },
  ];
}

/** 角を上の桁（12 ビット）と残りに分ける（i·δ上 が単精度でも丸めなしになるように） */
function splitAngle(d: number): [number, number] {
  if (d === 0 || !Number.isFinite(d)) return [0, 0];
  const e = Math.floor(Math.log2(Math.abs(d)));
  const unit = 2 ** (e - 11);
  const hi = Math.round(d / unit) * unit;
  return [hi, Math.fround(d - hi)];
}

/** 倍精度を上下 2 つの単精度に */
function hilo(x: number): [number, number] {
  const h = Math.fround(x);
  return [h, Math.fround(x - h)];
}

interface Points {
  n: number;
  now: Float32Array;
  center: Float32Array;
  uv: Float32Array;
  dd: Float32Array;
  idx: Float32Array;
  eye: Float32Array;
  /** 本当の値（画面の中心から見た位置、倍精度） */
  exact: Float64Array;
  /** 点ごとの半径（大きな円の見分け） */
  radius: Float64Array;
}

function buildPoints(c: CaseDef): Points {
  let n = 0;
  const segs = c.arcs.map(([, , rad, , sweep]) => arcSegments(rad, sweep));
  for (const s of segs) n += s + 1;
  const p: Points = {
    n, now: new Float32Array(n * 2), center: new Float32Array(n * 4), uv: new Float32Array(n * 4), dd: new Float32Array(n * 2),
    idx: new Float32Array(n), eye: new Float32Array(n * 4), exact: new Float64Array(n * 2), radius: new Float64Array(n),
  };
  const [ox, oy] = c.origin;
  let k = 0;
  c.arcs.forEach(([cx, cy, rad, start, sweep], j) => {
    const m = segs[j];
    const d = sweep / m;
    const ux = rad * Math.cos(start), uy = rad * Math.sin(start);
    const vx = -rad * Math.sin(start), vy = rad * Math.cos(start);
    // 見ている所：円の近く（拡大して見ている）
    const ex = cx + 0.3 * rad, ey = cy + 0.2 * rad;
    const [chx, clx] = hilo(cx - ox), [chy, cly] = hilo(cy - oy);
    const [ehx, elx] = hilo(ex - ox), [ehy, ely] = hilo(ey - oy);
    const [d0, d1] = splitAngle(d);
    for (let i = 0; i <= m; i++, k++) {
      const th = start + d * i;
      const tx = cx + rad * Math.cos(th), ty = cy + rad * Math.sin(th);
      p.exact[k * 2] = tx - ex;
      p.exact[k * 2 + 1] = ty - ey;
      // 今の点：倍精度で計算して原点寄せを引き、単精度に
      p.now[k * 2] = tx - ox;
      p.now[k * 2 + 1] = ty - oy;
      p.center.set([chx, chy, clx, cly], k * 4);
      p.uv.set([ux, uy, vx, vy], k * 4);
      p.dd.set([d0, d1], k * 2);
      p.idx[k] = i;
      p.eye.set([ehx, ehy, elx, ely], k * 4);
      p.radius[k] = rad;
    }
  });
  return p;
}

/** GPU で 3 つのやり方の点を計算して読み戻す [今, 試作C, 画面中心から] */
function runGpu(gl: WebGL2RenderingContext, p: Points): [Float32Array, Float32Array, Float32Array] {
  const prog = gl.createProgram()!;
  const sh = (type: number, src: string): void => {
    const s = gl.createShader(type)!;
    gl.shaderSource(s, src);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s) ?? 'compile');
    gl.attachShader(prog, s);
  };
  sh(gl.VERTEX_SHADER, VS);
  sh(gl.FRAGMENT_SHADER, FS);
  gl.transformFeedbackVaryings(prog, ['vNow', 'vC', 'vRte'], gl.SEPARATE_ATTRIBS);
  gl.linkProgram(prog);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog) ?? 'link');
  const vao = gl.createVertexArray();
  gl.bindVertexArray(vao);
  const bufs: WebGLBuffer[] = [];
  const attr = (loc: number, data: Float32Array, size: number): void => {
    const b = gl.createBuffer()!;
    bufs.push(b);
    gl.bindBuffer(gl.ARRAY_BUFFER, b);
    gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, size, gl.FLOAT, false, 0, 0);
  };
  attr(0, p.now, 2); attr(1, p.center, 4); attr(2, p.uv, 4); attr(3, p.dd, 2); attr(4, p.idx, 1); attr(5, p.eye, 4);
  const outs = [0, 1, 2].map(() => {
    const b = gl.createBuffer()!;
    gl.bindBuffer(gl.TRANSFORM_FEEDBACK_BUFFER, b);
    gl.bufferData(gl.TRANSFORM_FEEDBACK_BUFFER, p.n * 8, gl.STATIC_READ);
    return b;
  });
  const tf = gl.createTransformFeedback();
  gl.bindTransformFeedback(gl.TRANSFORM_FEEDBACK, tf);
  outs.forEach((b, i) => gl.bindBufferBase(gl.TRANSFORM_FEEDBACK_BUFFER, i, b));
  gl.useProgram(prog);
  gl.enable(gl.RASTERIZER_DISCARD);
  gl.beginTransformFeedback(gl.POINTS);
  gl.drawArrays(gl.POINTS, 0, p.n);
  gl.endTransformFeedback();
  gl.disable(gl.RASTERIZER_DISCARD);
  gl.bindTransformFeedback(gl.TRANSFORM_FEEDBACK, null);
  const res = outs.map((b, i) => {
    const r = new Float32Array(p.n * 2);
    gl.bindBufferBase(gl.TRANSFORM_FEEDBACK_BUFFER, i, null);
    gl.bindBuffer(gl.TRANSFORM_FEEDBACK_BUFFER, b);
    gl.getBufferSubData(gl.TRANSFORM_FEEDBACK_BUFFER, 0, r);
    gl.deleteBuffer(b);
    return r;
  });
  gl.bindVertexArray(null);
  for (const b of bufs) gl.deleteBuffer(b);
  gl.deleteVertexArray(vao);
  gl.deleteTransformFeedback(tf);
  gl.deleteProgram(prog);
  return [res[0], res[1], res[2]];
}

// ---- 単精度のまね（パソコンで見積もった値と同じ計算。GPU が同じ丸め方をしているかを見る） ----
const f = Math.fround;
const fm = (a: number, b: number): number => f(a * b);
const fa = (a: number, b: number): number => f(a + b);
const fs = (a: number, b: number): number => f(a - b);

function sincosEmul(i: number, d0: number, d1: number): [number, number] {
  const a = fm(i, d0);
  const q = Math.floor(fa(fm(a, f(0.6366197723675814)), 0.5));
  let r = fs(a, fm(q, f(1.5703125)));
  r = fs(r, fm(q, f(4.837512969970703125e-4)));
  r = fs(r, fm(q, f(7.54978995489188216e-8)));
  r = fa(r, fm(i, d1));
  const z = fm(r, r);
  const sn = fa(r, fm(fm(r, z), fa(f(-1.6666654611e-1), fm(z, fa(f(8.3321608736e-3), fm(z, f(-1.9515295891e-4)))))));
  const cs = fa(fs(1, fm(0.5, z)), fm(fm(z, z), fa(f(4.166664568298827e-2), fm(z, fa(f(-1.388731625493765e-3), fm(z, f(2.443315711809948e-5)))))));
  const k = q & 3;
  return k === 0 ? [cs, sn] : k === 1 ? [-sn, cs] : k === 2 ? [-cs, -sn] : [sn, -cs];
}

function emulate(p: Points): [Float64Array, Float64Array, Float64Array] {
  const now = new Float64Array(p.n * 2), c = new Float64Array(p.n * 2), rte = new Float64Array(p.n * 2);
  for (let k = 0; k < p.n; k++) {
    const [s0, s1] = sincosEmul(p.idx[k], p.dd[k * 2], p.dd[k * 2 + 1]);
    const ox = fa(fm(p.uv[k * 4], s0), fm(p.uv[k * 4 + 2], s1));
    const oy = fa(fm(p.uv[k * 4 + 1], s0), fm(p.uv[k * 4 + 3], s1));
    const e = p.eye.subarray(k * 4, k * 4 + 4), ce = p.center.subarray(k * 4, k * 4 + 4);
    now[k * 2] = fs(p.now[k * 2], e[0]);
    now[k * 2 + 1] = fs(p.now[k * 2 + 1], e[1]);
    c[k * 2] = fs(fa(ce[0], ox), e[0]);
    c[k * 2 + 1] = fs(fa(ce[1], oy), e[1]);
    rte[k * 2] = fa(fa(fs(ce[0], e[0]), fs(ce[2], e[2])), ox);
    rte[k * 2 + 1] = fa(fa(fs(ce[1], e[1]), fs(ce[3], e[3])), oy);
  }
  return [now, c, rte];
}

/** 1 つの場合の結果（ずれはすべて図面の mm） */
export interface KCase {
  name: string;
  curves: number;
  points: number;
  /** 本当の値とのずれの最大：今・試作C・画面中心から・提案 */
  trueErr: { now: number; c: number; rte: number; plan: number };
  /** 今のやり方とのずれの最大：提案 */
  planVsNow: number;
  /** 提案のずれが今より大きかった点の割合 */
  planWorse: number;
  /** GPU の値と、単精度のまね（パソコンでの見積もり）の差の最大：今・試作C・画面中心から */
  emulDiff: { now: number; c: number; rte: number };
  /** 提案が今と同等以上か（今のずれ＋0.0001 mm 以内） */
  ok: boolean;
}

export interface KReport {
  ok: boolean;
  gpu: string;
  precision: string;
  ms: number;
  cases: KCase[];
  error?: string;
}

const dist = (a: ArrayLike<number>, b: ArrayLike<number>, k: number): number => Math.hypot(a[k * 2] - b[k * 2], a[k * 2 + 1] - b[k * 2 + 1]);

/** 検査を行う（数百ミリ秒）。描画の場はこの中で作って捨てる */
export function runKCheck(): KReport {
  const t0 = performance.now();
  const canvas = document.createElement('canvas');
  canvas.width = 1;
  canvas.height = 1;
  const gl = canvas.getContext('webgl2', { antialias: false, preserveDrawingBuffer: false });
  if (!gl) return { ok: false, gpu: '', precision: '', ms: 0, cases: [], error: 'WebGL2 が使えません' };
  const report: KReport = { ok: true, gpu: '', precision: '', ms: 0, cases: [] };
  try {
    const dbg = gl.getExtension('WEBGL_debug_renderer_info');
    report.gpu = String(gl.getParameter(dbg ? dbg.UNMASKED_RENDERER_WEBGL : gl.RENDERER));
    const hp = gl.getShaderPrecisionFormat(gl.VERTEX_SHADER, gl.HIGH_FLOAT);
    report.precision = hp ? `頂点の highp：仮数 ${hp.precision} ビット・範囲 2^${hp.rangeMin}〜2^${hp.rangeMax}` : '';
    for (const c of cases()) {
      const p = buildPoints(c);
      const [gNow, gC, gRte] = runGpu(gl, p);
      const [eNow, eC, eRte] = emulate(p);
      const r: KCase = {
        name: c.name, curves: c.arcs.length, points: p.n,
        trueErr: { now: 0, c: 0, rte: 0, plan: 0 }, planVsNow: 0, planWorse: 0, emulDiff: { now: 0, c: 0, rte: 0 }, ok: true,
      };
      let worse = 0;
      for (let k = 0; k < p.n; k++) {
        const dNow = dist(gNow, p.exact, k);
        const dC = dist(gC, p.exact, k);
        const dRte = dist(gRte, p.exact, k);
        const big = p.radius[k] > K_BIG_RADIUS;
        const plan = big ? gNow : gRte;
        const dPlan = big ? dNow : dRte;
        r.trueErr.now = Math.max(r.trueErr.now, dNow);
        r.trueErr.c = Math.max(r.trueErr.c, dC);
        r.trueErr.rte = Math.max(r.trueErr.rte, dRte);
        r.trueErr.plan = Math.max(r.trueErr.plan, dPlan);
        r.planVsNow = Math.max(r.planVsNow, dist(plan, gNow, k));
        if (dPlan > dNow + 1e-9) worse++;
        r.emulDiff.now = Math.max(r.emulDiff.now, dist(gNow, eNow, k));
        r.emulDiff.c = Math.max(r.emulDiff.c, dist(gC, eC, k));
        r.emulDiff.rte = Math.max(r.emulDiff.rte, dist(gRte, eRte, k));
      }
      r.planWorse = p.n ? worse / p.n : 0;
      r.ok = r.trueErr.plan <= r.trueErr.now + 1e-4;
      if (!r.ok) report.ok = false;
      report.cases.push(r);
    }
  } catch (e) {
    report.ok = false;
    report.error = e instanceof Error ? e.message : String(e);
  } finally {
    gl.getExtension('WEBGL_lose_context')?.loseContext();
  }
  report.ms = Math.round(performance.now() - t0);
  return report;
}

/** mm を読みやすい桁で */
function mmText(v: number): string {
  if (v === 0) return '0';
  if (v < 1e-4) return v.toExponential(1);
  return v < 0.1 ? v.toFixed(5) : v.toFixed(3);
}

/** コピーする文 */
export function kReportText(r: KReport): string {
  const lines = [
    `■ K GPU 精度検査（${r.ok ? '提案は全部の場合で今と同等以上' : '今より悪い場合あり・要確認'}）`,
    `GPU: ${r.gpu}`,
    r.precision,
    `かかった時間: ${r.ms} ms`,
  ];
  if (r.error) lines.push(`エラー: ${r.error}`);
  lines.push('ずれ（mm）＝画面の中心から見た点の位置の、本当の値（倍精度）との差の最大。許容誤差（円を線分に折るとき）は 0.02 mm');
  for (const c of r.cases) {
    lines.push(
      `[${c.name}] 曲線 ${c.curves}・点 ${c.points.toLocaleString()} ${c.ok ? 'OK' : '要確認'}`,
      `  本当の値とのずれ: 今 ${mmText(c.trueErr.now)} ／ 試作C ${mmText(c.trueErr.c)} ／ 画面中心から ${mmText(c.trueErr.rte)} ／ 提案 ${mmText(c.trueErr.plan)}`,
      `  提案と今の差 ${mmText(c.planVsNow)}・提案が今より悪い点 ${(c.planWorse * 100).toFixed(2)}%`,
      `  GPU と見積もり（単精度のまね）の差: 今 ${mmText(c.emulDiff.now)} ／ 試作C ${mmText(c.emulDiff.c)} ／ 画面中心から ${mmText(c.emulDiff.rte)}`,
    );
  }
  return lines.join('\n');
}
