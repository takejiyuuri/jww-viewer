// K の試作 4（アプリには組み込まない）：順番の表を「ひと続きの区切り」だけにして軽くしたもの。
// 線分 1 本ごとの番号は持たず、i 番目に描くもの（gl_InstanceID＝今の線分の番号）が、どの区切り（線のひと続き／円 1 件）に入るかを
// 64 本ごとの目次から二分探索で探す。線の表は今と同じ 28 バイト（位置 16・色など 4・つながり 4・破線の位置 4）。
// 分割数の少ない円（minSegs 未満）は線分のまま（GPU の円の表 64 バイトのほうが大きくなるため）。
// 線分 1 本ごとの「順番の表」（4 バイト：線分か円か＋番号）だけを今の順に並べ、線分と円の中身は表（テクスチャ）に置いて
// シェーダが番号で読みに行く（vertex pulling）。円の点は画面の中心から計算する。大きな円は線分のまま。
import { CURVE_STRIDE, type Scene } from '../render/geometry.ts';
import {
  DASH_DOT, JOIN_MAX_TURN, LINE_FS, LINE_VS, NOT_JOINED, POINT_MIN, joinAt, joinTangents, lineWidthAt, link, type Renderer, type View,
} from '../render/renderer.ts';
import { CONIC_GLSL_C, collectArcs, splitAngle, subsetArcs, type ArcSet } from './arcs.ts';
/** 半径がこれを超える曲線は、目印の点を使わないときは線分のまま描く（GPU の単精度で中心から計算すると誤差が大きい） */
export const K_BIG_RADIUS = 4000;

/**
 * 暫定の安全対策（2026-12-07 承認。恒久の仕様ではない）：原点から遠い図面では K を使わず、今の描き方（線分）で描く。
 * - 判定に使う値：図面のデータ上の座標（Scene の座標。JWW・SXF は用紙の上の mm＝縮尺をかける前、DXF は図面の単位のまま）。
 *   部品（ブロック）は展開したあとの座標。文字・点・塗りも含めた全部の図形の範囲（Scene.bounds）で調べる。
 * - 横（x）か縦（y）の座標の大きさ（プラスでもマイナスでも）が 1,000,000（1km）を「超える」図面は今の描き方。ちょうど 1km は K を使う。
 * - 理由：単精度（GPU の計算）の刻みは座標の大きさに比例し、1km で約 0.06mm、10km で約 1mm。10km の試しで K のほうが少し悪い見え方があった。
 * - 今の描き方に戻しても、その図面の描画・計測の精度が保証されたわけではない（今の描き方も同じ単精度の刻みを持つ）。
 * - 将来の課題：図形を近くの基準点からの差（相対座標）で持てば、遠い図面でも精度を上げられる見込み（今回は作らない）。
 */
export const K_FAR_LIMIT = 1_000_000;

/** 原点から遠いかどうか（K を使わない理由になるか）。maxAbs は横・縦の座標の大きさの最大 */
export function kFarCheck(scene: Pick<Scene, 'bounds'>): { far: boolean; maxAbs: number } {
  const b = scene.bounds;
  const maxAbs = Math.max(Math.abs(b.minX), Math.abs(b.maxX), Math.abs(b.minY), Math.abs(b.maxY));
  return { far: !(maxAbs <= K_FAR_LIMIT), maxAbs };
}

const TEX_W = 4096;
const BLOCK_SHIFT = 6;
const TEX_NAMES = ['uLinePos', 'uLineAttr', 'uLineDist', 'uRuns', 'uBlock', 'uArcA', 'uArcB', 'uArcC', 'uArcD', 'uArcE'];

const hilo = (x: number): [number, number] => {
  const h = Math.fround(x);
  return [h, Math.fround(x - h)];
};

function vs(): string {
  const head = `#version 300 es
precision highp float;
precision highp int;
layout(location = 0) in vec2 aCorner;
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
ivec2 at(uint i) { return ivec2(int(i % ${TEX_W}u), int(i / ${TEX_W}u)); }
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
  uint inst = uint(gl_InstanceID);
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
  body = body.replace('void main() {', `void main() {${prelude}`)
    .replace(/\baSeg\b/g, 'aSeg_').replace(/\baJoin\b/g, 'aJoin_').replace(/\baDist\b/g, 'aDist_')
    .replace(/\baColorIndex\b/g, 'aColorIndex_').replace(/\baLayer\b/g, 'aLayer_').replace(/\baStyle\b/g, 'aStyle_');
  // LINE_VS の入力の宣言（aSeg 等）は head に入れていないので、uniform 以降を使う
  return head + body;
}

/** 検査・見本作りで使う、GPU へ移した曲線の情報（元の式・最初の線分・分割数・線種） */
export type PullSet = Pick<ArcSet, 'count' | 'exact' | 'first' | 'segs' | 'style'>;

interface PullData {
  set: PullSet;
  /** 曲線を集めるのにかかった時間（ms） */
  collectMs: number;
  nSeg: number; n: number; lines: number; arcSegs: number; nRuns: number; nBlocks: number; nAnchors: number; bigKept: number;
  /** 線分の上限などで途中までしか入らなかった曲線（式から作った点が線分の端と合わない）。線分のまま描く */
  partialKept: number;
  lp: Float32Array; la: Uint32Array; ld: Float32Array; runTex: Uint32Array; block: Uint32Array;
  A: Float32Array; B: Float32Array; C: Float32Array; D: Uint32Array; E: Float32Array;
  buildBytes: number;
}

/**
 * 順番の表の中身を作る（速くしたもの）。作る中身は従来の作り方（collectArcs＋subsetArcs＋全部の線分のつながり）と同じ。違いは：
 * - つながりは、線分のまま描く線分と曲線の両端の分だけ調べる（全部の線分の表を作らない）
 * - 曲線の分割の 1 区間の長さは、真円ならその場の式で（楕円・楕円弧は今までどおり足していく）
 * - 一時の配列は数を先に数えて、型付きの配列に直接書く
 */
export function packPull(scene: Scene, o: { bigRadius: number; minSegs: number; anchorL: number; smallR: number }): PullData {
  const t0 = performance.now();
  const curves = scene.curves;
  const ranges = scene.curveLines ?? new Uint32Array(0);
  const total = Math.floor(curves.length / CURVE_STRIDE);
  const nSeg = scene.lineColor.length;
  const pos = scene.linePos, col = scene.lineColor, lay = scene.lineLayer;
  const sty = scene.lineStyle.length ? scene.lineStyle : null;
  const dis = scene.lineDist.length ? scene.lineDist : null;
  // 1. 曲線を選ぶ：従来と同じ決まり（線分の範囲が正しい・ほかの曲線と重ならない・中の色・レイヤ・線種が同じ）。そのうえで分割数と半径で絞る
  const moved = new Uint8Array(nSeg);
  const pick = new Int32Array(total);
  let all = 0, n = 0, partial = 0;
  for (let k = 0; k < total; k++) {
    const from = ranges[k * 2], cnt = ranges[k * 2 + 1];
    if (!(cnt >= 1 && cnt <= 65535) || from + cnt > nSeg) continue;
    let ok = true;
    for (let i = from; i < from + cnt; i++) if (moved[i]) { ok = false; break; }
    if (!ok) continue;
    const c0 = col[from], l0 = lay[from], s0 = sty ? sty[from] : 0;
    for (let i = from + 1; i < from + cnt; i++) {
      if (col[i] !== c0 || lay[i] !== l0 || (sty && sty[i] !== s0)) { ok = false; break; }
    }
    if (!ok) continue;
    // 式から作った点が、今の線分の端と同じか（始め・真ん中・終わり）。上限で途中まで切れた円などは、分割数が違うので線分のまま
    {
      const q = k * CURVE_STRIDE;
      const cx = curves[q + 1], cy = curves[q + 2], ux = curves[q + 3], uy = curves[q + 4], vx = curves[q + 5], vy = curves[q + 6];
      const st = curves[q + 7], sw = curves[q + 8];
      for (const m of [0, cnt >> 1, cnt]) {
        const th = st + (sw * m) / cnt, c = Math.cos(th), sn = Math.sin(th);
        const x = Math.fround(cx + ux * c + vx * sn), y = Math.fround(cy + uy * c + vy * sn);
        const at = m < cnt ? (from + m) * 4 : (from + cnt - 1) * 4 + 2;
        if (x !== pos[at] || y !== pos[at + 1]) { ok = false; break; }
      }
    }
    if (!ok) { partial++; continue; }
    for (let i = from; i < from + cnt; i++) moved[i] = 1;
    all++;
    const q = k * CURVE_STRIDE;
    const rmax = Math.max(Math.hypot(curves[q + 3], curves[q + 4]), Math.hypot(curves[q + 5], curves[q + 6]));
    if (cnt >= o.minSegs && rmax <= o.bigRadius) pick[n++] = k;
  }
  // 図形の順に並んでいるはず。違えば最初の線分の順に並べ替える
  let sorted = true;
  for (let j = 1; j < n; j++) if (ranges[pick[j] * 2] < ranges[pick[j - 1] * 2]) { sorted = false; break; }
  const order = Array.from(pick.subarray(0, n));
  if (!sorted) order.sort((x, y) => ranges[x * 2] - ranges[y * 2]);
  const set: PullSet = { count: n, exact: new Float64Array(n * 8), first: new Uint32Array(n), segs: new Uint16Array(n), style: new Uint8Array(n) };
  let arcSegs = 0;
  for (let j = 0; j < n; j++) {
    const k = order[j];
    set.first[j] = ranges[k * 2];
    set.segs[j] = ranges[k * 2 + 1];
    arcSegs += set.segs[j];
    for (let d = 0; d < 8; d++) set.exact[j * 8 + d] = curves[k * CURVE_STRIDE + 1 + d];
    set.style[j] = sty ? sty[set.first[j]] : 0;
  }
  const t1 = performance.now();
  // 2. 線分の表と区切り
  const minCos = Math.cos(JOIN_MAX_TURN);
  const jAt = (i: number): number => (i >= 1 && i < nSeg ? joinAt(pos, col, lay, i, minCos) : NOT_JOINED);
  const lines = nSeg - arcSegs;
  const lp = new Float32Array(Math.ceil(Math.max(lines, 1) / TEX_W) * TEX_W * 4);
  const la = new Uint32Array(lp.length / 2);
  const ld = new Float32Array(lp.length / 4);
  const runsMax = 2 * n + 1;
  const runs = new Uint32Array(Math.ceil(Math.max(runsMax, 1) / TEX_W) * TEX_W * 2);
  let nRuns = 0, k = 0, i = 0, a = 0;
  while (i < nSeg) {
    const next = a < n ? set.first[a] : nSeg;
    if (i < next) {
      runs[nRuns * 2] = i; runs[nRuns * 2 + 1] = k << 1; nRuns++;
      let js = jAt(i);
      for (; i < next; i++, k++) {
        const je = jAt(i + 1);
        lp[k * 4] = pos[i * 4]; lp[k * 4 + 1] = pos[i * 4 + 1]; lp[k * 4 + 2] = pos[i * 4 + 2]; lp[k * 4 + 3] = pos[i * 4 + 3];
        la[k * 2] = col[i] | (lay[i] << 16) | ((sty ? sty[i] : 0) << 24);
        la[k * 2 + 1] = (js & 0xffff) | ((je & 0xffff) << 16);
        ld[k] = dis ? dis[i] : 0;
        js = je;
      }
    } else {
      runs[nRuns * 2] = i; runs[nRuns * 2 + 1] = (a << 1) | 1; nRuns++;
      i += set.segs[a++];
    }
  }
  const nBlocks = Math.ceil(nSeg / (1 << BLOCK_SHIFT)) + 1;
  const block = new Uint32Array(Math.ceil((nBlocks + 1) / TEX_W) * TEX_W);
  let r = 0;
  for (let bI = 0; bI < nBlocks; bI++) {
    const at = Math.min(bI << BLOCK_SHIFT, nSeg);
    while (r + 1 < nRuns && runs[(r + 1) * 2] <= at) r++;
    block[bI] = r;
  }
  for (let bI = nBlocks; bI < block.length; bI++) block[bI] = Math.max(nRuns - 1, 0);
  // 3. 曲線の表と目印の点（数を先に数える）
  const rows = Math.ceil(Math.max(n, 1) / TEX_W);
  const A = new Float32Array(rows * TEX_W * 4), B = new Float32Array(A.length), C = new Float32Array(A.length), D = new Uint32Array(A.length);
  const kks = new Uint32Array(n);
  let nAnchors = 0;
  for (let j = 0; j < n; j++) {
    const e = j * 8, segs = set.segs[j];
    const rmax = Math.max(Math.hypot(set.exact[e + 2], set.exact[e + 3]), Math.hypot(set.exact[e + 4], set.exact[e + 5]));
    let kk = 0;
    if (o.anchorL > 0 && rmax > o.smallR) {
      const dd = Math.abs(set.exact[e + 7]) / segs;
      const chordMax = 2 * rmax * Math.sin(Math.min(dd, Math.PI) / 2);
      kk = Math.max(1, Math.min(Math.floor(o.anchorL / Math.max(chordMax, 1e-9)), Math.floor((Math.PI / 2) / Math.max(dd, 1e-12)), segs, 65535));
    }
    kks[j] = kk;
    if (kk > 0) nAnchors += Math.ceil(segs / kk);
  }
  const E = new Float32Array(Math.ceil(Math.max(nAnchors, 1) / TEX_W) * TEX_W * 4);
  let an = 0;
  for (let j = 0; j < n; j++) {
    const e = j * 8;
    const cx = set.exact[e], cy = set.exact[e + 1], ux = set.exact[e + 2], uy = set.exact[e + 3];
    const vx = set.exact[e + 4], vy = set.exact[e + 5], st = set.exact[e + 6], sw = set.exact[e + 7];
    const segs = set.segs[j], from = set.first[j], kk = kks[j];
    // 破線の位置に使う 1 区間の弦の長さの平均。真円は式で、楕円は今と同じく点を順に作って足す（従来と同じ値になることを k-same で確かめる）
    let chordAvg: number;
    const ru = Math.hypot(ux, uy), rv = Math.hypot(vx, vy);
    if (Math.abs(ru - rv) <= 1e-12 * ru && Math.abs(ux * vx + uy * vy) <= 1e-12 * ru * rv) {
      // 真円：どの区間の弦も同じ長さ 2r·sin(δ/2)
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
    A[j * 4] = cxH; A[j * 4 + 1] = cyH; A[j * 4 + 2] = ux * cs0 + vx * sn0; A[j * 4 + 3] = uy * cs0 + vy * sn0;
    B[j * 4] = vx * cs0 - ux * sn0; B[j * 4 + 1] = vy * cs0 - uy * sn0; B[j * 4 + 2] = cxL; B[j * 4 + 3] = cyL;
    C[j * 4] = d0; C[j * 4 + 1] = d1; C[j * 4 + 2] = chordAvg; C[j * 4 + 3] = dis ? dis[from] : 0;
    D[j * 4] = col[from] | (lay[from] << 16) | (set.style[j] << 24);
    D[j * 4 + 1] = (jAt(from) & 0xffff) | ((jAt(from + segs) & 0xffff) << 16);
    D[j * 4 + 2] = an;
    D[j * 4 + 3] = segs | (kk << 16);
    if (kk > 0) {
      for (let m = 0; m * kk < segs; m++) {
        const th = st + (sw * m * kk) / segs;
        const [xH, xL] = hilo(cx + ux * Math.cos(th) + vx * Math.sin(th)), [yH, yL] = hilo(cy + uy * Math.cos(th) + vy * Math.sin(th));
        E[an * 4] = xH; E[an * 4 + 1] = yH; E[an * 4 + 2] = xL; E[an * 4 + 3] = yL; an++;
      }
    }
  }
  const runTex = runs.subarray(0, Math.ceil(Math.max(nRuns, 1) / TEX_W) * TEX_W * 2);
  return {
    set, collectMs: t1 - t0, nSeg, n, lines, arcSegs, nRuns, nBlocks, nAnchors, bigKept: all - n, partialKept: partial,
    lp, la, ld, runTex, block, A, B, C, D, E,
    buildBytes: moved.byteLength + pick.byteLength + lp.byteLength + la.byteLength + ld.byteLength + runs.byteLength + block.byteLength + A.byteLength * 4 + E.byteLength,
  };
}

export interface Pull2Stats {
  curves: number;
  movedSegs: number;
  bigKept: number;
  /** 途中までしか入らなかったので線分のまま描いた曲線の数 */
  partialKept: number;
  runs: number;
  anchors: number;
  /** GPU に置くバイト数：区切りの表（1 件 8）＋目次（64 本ごと 4）・線分の表（1 本 28）・円の表（1 件 64） */
  gpuBytes: { order: number; lines: number; curves: number };
  /** 今の描き方の GPU のバイト数（線分 1 本 28） */
  nowBytes: number;
  /** 一時に使う CPU のバイト数（作るときだけ） */
  buildBytes: number;
}

export class KPull2Drawer {
  readonly stats: Pull2Stats;
  readonly set: PullSet;
  /** 比べる用（keepData のときだけ）：作った表の中身 */
  data: PullData | null = null;
  readonly fillsOnly: Scene;
  private prog: WebGLProgram;
  private u: Record<string, WebGLUniformLocation | null> = {};
  private vao: WebGLVertexArrayObject;
  private count: number;
  private textures: WebGLTexture[] = [];
  private buffers: WebGLBuffer[] = [];
  private dotScene: Scene;

  constructor(
    private gl: WebGL2RenderingContext, private renderer: Renderer, scene: Scene,
    opts: { bigRadius?: number; minSegs?: number; anchorL?: number; smallR?: number; legacy?: boolean; keepData?: boolean } = {},
  ) {
    const bigRadius = opts.bigRadius ?? K_BIG_RADIUS, minSegs = opts.minSegs ?? 4;
    const anchorL = opts.anchorL ?? 0, smallR = opts.smallR ?? 20;
    const T0 = performance.now();
    let d: PullData;
    let T1 = T0;
    if (opts.legacy) {
      d = (() => {
        const all = collectArcs(scene);
        const T1 = performance.now();
        const set = subsetArcs(all, (j) => {
          const e = all.exact;
          return all.segs[j] >= minSegs && Math.max(Math.hypot(e[j * 8 + 2], e[j * 8 + 3]), Math.hypot(e[j * 8 + 4], e[j * 8 + 5])) <= bigRadius;
        });
        const nSeg = scene.lineColor.length;
        const n = set.count;
        // 円は first の順に並んでいる（collectArcs は図形の順）。念のため並べ替えた番号で歩く
        const byFirst = Array.from({ length: n }, (_, j) => j).sort((x, y) => set.first[x] - set.first[y]);
        let arcSegs = 0;
        for (let j = 0; j < n; j++) arcSegs += set.segs[j];
        const lines = nSeg - arcSegs;
        const joins = joinTangents(scene.linePos, scene.lineColor, scene.lineLayer);
        // 区切り：[始まりの線分番号, (番号<<1)|円なら1]
        const runs: number[] = [];
        const lp = new Float32Array(Math.ceil(Math.max(lines, 1) / TEX_W) * TEX_W * 4);
        const la = new Uint32Array(lp.length / 2);
        const ld = new Float32Array(lp.length / 4);
        let k = 0, i = 0, a = 0;
        const putLine = (i: number) => {
          lp.set(scene.linePos.subarray(i * 4, i * 4 + 4), k * 4);
          const style = scene.lineStyle.length ? scene.lineStyle[i] : 0;
          la[k * 2] = scene.lineColor[i] | (scene.lineLayer[i] << 16) | (style << 24);
          la[k * 2 + 1] = (joins[i * 2] & 0xffff) | ((joins[i * 2 + 1] & 0xffff) << 16);
          ld[k] = scene.lineDist.length ? scene.lineDist[i] : 0;
          k++;
        };
        while (i < nSeg) {
          const next = a < n ? set.first[byFirst[a]] : nSeg;
          if (i < next) {
            runs.push(i, k << 1);
            for (; i < next; i++) putLine(i);
          } else {
            const j = byFirst[a++];
            runs.push(i, (j << 1) | 1);
            i += set.segs[j];
          }
        }
        const nRuns = runs.length / 2;
        const runTex = new Uint32Array(Math.ceil(Math.max(nRuns, 1) / TEX_W) * TEX_W * 2);
        runTex.set(runs);
        // 目次：64 本ごとの区切りの番号（その区切りの最初の線分の所で、start <= b*64 の最後の区切り）。最後に 1 つ余分
        const nBlocks = Math.ceil(nSeg / (1 << BLOCK_SHIFT)) + 1;
        const block = new Uint32Array(Math.ceil((nBlocks + 1) / TEX_W) * TEX_W);
        let r = 0;
        for (let bI = 0; bI < nBlocks; bI++) {
          const at = Math.min(bI << BLOCK_SHIFT, nSeg);
          while (r + 1 < nRuns && runs[(r + 1) * 2] <= at) r++;
          block[bI] = r;
        }
        // 目次の次の段の上限：次の目次の区切り（その区切りが次の 64 本の最初より前から始まっていてもよい）
        for (let bI = nBlocks; bI < block.length; bI++) block[bI] = Math.max(nRuns - 1, 0);
        const rows = Math.ceil(Math.max(n, 1) / TEX_W);
        const A = new Float32Array(rows * TEX_W * 4), B = new Float32Array(A.length), C = new Float32Array(A.length), D = new Uint32Array(A.length);
        // 目印の点：半径が smallR を超える曲線は、弦の長さの合計が anchorL 以下になる kk 本ごとに、倍精度の点を hi/lo で持つ
        const anchors: number[] = [];
        for (let j = 0; j < n; j++) {
          const [cx, cy, ux, uy, vx, vy, st, sw] = set.exact.subarray(j * 8, j * 8 + 8);
          const segs = set.segs[j];
          const rmax = Math.max(Math.hypot(ux, uy), Math.hypot(vx, vy));
          let kk = 0;
          if (anchorL > 0 && rmax > smallR) {
            const d = Math.abs(sw) / segs;
            const chordMax = 2 * rmax * Math.sin(Math.min(d, Math.PI) / 2);
            kk = Math.max(1, Math.min(Math.floor(anchorL / Math.max(chordMax, 1e-9)), Math.floor((Math.PI / 2) / Math.max(d, 1e-12)), segs, 65535));
          }
          const [cxH, cxL] = hilo(cx), [cyH, cyL] = hilo(cy);
          A.set([cxH, cyH, set.uv[j * 4], set.uv[j * 4 + 1]], j * 4);
          B.set([set.uv[j * 4 + 2], set.uv[j * 4 + 3], cxL, cyL], j * 4);
          C.set([set.dd[j * 2], set.dd[j * 2 + 1], set.vs[j * 4 + 3], set.dist0[j]], j * 4);
          D[j * 4] = set.color[j] | (set.layer[j] << 16) | (set.style[j] << 24);
          D[j * 4 + 1] = (set.join[j * 2] & 0xffff) | ((set.join[j * 2 + 1] & 0xffff) << 16);
          D[j * 4 + 2] = anchors.length / 4;
          D[j * 4 + 3] = segs | (kk << 16);
          if (kk > 0) {
            for (let m = 0; m * kk < segs; m++) {
              const th = st + (sw * m * kk) / segs;
              const [xH, xL] = hilo(cx + ux * Math.cos(th) + vx * Math.sin(th)), [yH, yL] = hilo(cy + uy * Math.cos(th) + vy * Math.sin(th));
              anchors.push(xH, yH, xL, yL);
            }
          }
        }
        const nAnchors = anchors.length / 4;
        const E = new Float32Array(Math.ceil(Math.max(nAnchors, 1) / TEX_W) * TEX_W * 4);
        E.set(anchors);
        return { set, collectMs: T1 - T0, nSeg, n, lines, arcSegs, nRuns, nBlocks, lp, la, ld, runTex, block, A, B, C, D, E, nAnchors, bigKept: all.count - n, partialKept: 0,
          buildBytes: joins.byteLength + lp.byteLength + la.byteLength + ld.byteLength + runs.length * 8 + A.byteLength * 4 + E.byteLength };
      })();
      T1 = T0 + d.collectMs;
    } else {
      d = packPull(scene, { bigRadius, minSegs, anchorL, smallR });
      T1 = T0 + d.collectMs;
    }
    this.set = d.set;
    if (opts.keepData) this.data = d;
    const { nSeg, n, lines, arcSegs, nRuns, nBlocks, lp, la, ld, runTex, block, A, B, C, D, E, nAnchors } = d;
    const T2 = performance.now();
    const tex = (data: Float32Array | Uint32Array | Int32Array, fmt: 'f4' | 'u2' | 'f1' | 'u1' | 'i2'): WebGLTexture => {
      const t = gl.createTexture()!;
      gl.bindTexture(gl.TEXTURE_2D, t);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      const per = { f4: 4, u2: 2, f1: 1, u1: 1, i2: 2 }[fmt];
      const h = data.length / per / TEX_W;
      const [ifmt, f, ty] = {
        f4: [gl.RGBA32F, gl.RGBA, gl.FLOAT], u2: [gl.RG32UI, gl.RG_INTEGER, gl.UNSIGNED_INT], f1: [gl.R32F, gl.RED, gl.FLOAT],
        u1: [gl.R32UI, gl.RED_INTEGER, gl.UNSIGNED_INT], i2: [gl.RG32I, gl.RG_INTEGER, gl.INT],
      }[fmt];
      gl.texImage2D(gl.TEXTURE_2D, 0, ifmt, TEX_W, h, 0, f, ty, data);
      this.textures.push(t);
      return t;
    };
    // 並び：uLinePos uLineAttr uLineDist uRuns uBlock uArcA uArcB uArcC uArcD uDbgJoin
    tex(lp, 'f4'); tex(la, 'u2'); tex(ld, 'f1'); tex(runTex, 'u2'); tex(block, 'u1');
    tex(A, 'f4'); tex(B, 'f4'); tex(C, 'f4');
    {
      const t = gl.createTexture()!;
      gl.bindTexture(gl.TEXTURE_2D, t);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32UI, TEX_W, D.length / 4 / TEX_W, 0, gl.RGBA_INTEGER, gl.UNSIGNED_INT, D);
      this.textures.push(t);
    }
    tex(E, 'f4');
    const T3 = performance.now();

    this.prog = link(gl, vs(), LINE_FS);
    for (const name of [...TEX_NAMES, 'uEyeH', 'uEyeL', 'uCenter', 'uScale', 'uPixel', 'uHalfWidth', 'uPalette', 'uLayerMask', 'uZoom', 'uWinCenter', 'uDot', 'uPointMin', 'uDash']) {
      this.u[name] = gl.getUniformLocation(this.prog, name);
    }
    this.vao = gl.createVertexArray()!;
    gl.bindVertexArray(this.vao);
    const corner = gl.createBuffer()!;
    gl.bindBuffer(gl.ARRAY_BUFFER, corner);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, -1, 0, 1, 1, -1, 1, 1]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.bindVertexArray(null);
    this.buffers.push(corner);
    this.count = nSeg;
    const T4 = performance.now();
    this.times = { collect: T1 - T0, pack: T2 - T1, tex: T3 - T2, link: T4 - T3 };

    const empty = { linePos: new Float32Array(0), lineColor: new Uint16Array(0), lineLayer: new Uint8Array(0), lineStyle: new Uint8Array(0), lineDist: new Float32Array(0) };
    this.fillsOnly = { ...scene, ...empty, dotPos: new Float32Array(0), dotColor: new Uint16Array(0), dotLayer: new Uint8Array(0) } as Scene;
    this.dotScene = { ...scene, ...empty, triPos: new Float32Array(0), triColor: new Uint16Array(0), triLayer: new Uint8Array(0) } as Scene;
    void this.dotScene;
    // 実際に GPU に置く量（テクスチャの余白は除く）
    this.stats = {
      curves: n, movedSegs: arcSegs, bigKept: d.bigKept, partialKept: d.partialKept, runs: nRuns, anchors: nAnchors,
      gpuBytes: { order: nRuns * 8 + nBlocks * 4, lines: lines * 28, curves: n * 64 + nAnchors * 16 },
      nowBytes: nSeg * 28,
      buildBytes: d.buildBytes,
    };
  }

  joinMode = 0;
  /** 作る時間の内訳（ms）：曲線を集める・表を作る・テクスチャへ渡す呼び出し・シェーダを作る。GPU の完了は含まない */
  times: { collect: number; pack: number; tex: number; link: number } = { collect: 0, pack: 0, tex: 0, link: 0 };

  /** rect（左下 x, y・幅・高さ）を渡せば、その中に描く（拡大鏡）。渡さなければ全体（ビューポートも設定する） */
  draw(view: View, dpr: number, widthScale = 1, rect?: [number, number, number, number]): void {
    const gl = this.gl;
    const r = this.renderer as unknown as { paletteTex: WebGLTexture; layerMask: Uint32Array; dashes: Uint32Array; canvas: HTMLCanvasElement };
    const [x0, y0, w, h] = rect ?? [0, 0, r.canvas.width, r.canvas.height];
    if (!rect) gl.viewport(0, 0, w, h);
    gl.useProgram(this.prog);
    const u = this.u;
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, r.paletteTex);
    gl.uniform1i(u.uPalette, 0);
    TEX_NAMES.forEach((name, i) => {
      gl.activeTexture(gl.TEXTURE1 + i);
      gl.bindTexture(gl.TEXTURE_2D, this.textures[i]);
      gl.uniform1i(u[name], 1 + i);
    });
    gl.uniform1uiv(u.uLayerMask, r.layerMask);
    gl.uniform2f(u.uCenter, 0, 0);
    const [xh, xl] = hilo(view.cx), [yh, yl] = hilo(view.cy);
    gl.uniform2f(u.uEyeH, xh, yh);
    gl.uniform2f(u.uEyeL, xl, yl);
    gl.uniform2f(u.uScale, (2 * view.zoom) / w, (2 * view.zoom) / h);
    gl.uniform2f(u.uPixel, 2 / w, 2 / h);
    gl.uniform1f(u.uHalfWidth, (lineWidthAt(view.zoom, dpr) * widthScale * dpr) / 2);
    gl.uniform1f(u.uZoom, view.zoom);
    gl.uniform2f(u.uWinCenter, x0 + w / 2, y0 + h / 2);
    gl.uniform1f(u.uDot, DASH_DOT * dpr * widthScale);
    gl.uniform1f(u.uPointMin, POINT_MIN * dpr * widthScale);
    gl.uniform4uiv(u.uDash, r.dashes);
    gl.bindVertexArray(this.vao);
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, this.count);
    gl.bindVertexArray(null);
    gl.activeTexture(gl.TEXTURE0);
  }

  dispose(): void {
    for (const t of this.textures) this.gl.deleteTexture(t);
    for (const b of this.buffers) this.gl.deleteBuffer(b);
    this.gl.deleteVertexArray(this.vao);
    this.gl.deleteProgram(this.prog);
  }
}

/** 順番の表の頂点シェーダの元（確かめ用の「シェーダの作り置き」の検査で、同じものを作って時間を測るため） */
export const kPullVertexSource = (): string => vs();
