/**
 * 確かめ用ビルドだけの検査：K（円を GPU で描く「順番の表」方式）を、いま開いている図面で今の描き方と比べる。
 * - 普段の描画とは別の描画面（別の WebGL）を作って調べ、終わったら全部消して描画面も閉じる（普段の描画には触らない）
 * - 比べるもの：画素（今・順番の表・倍精度の見本）、GPU へ送る時間（作る計算と、GPU に渡して終わるまでを分ける）、
 *   最初の 1 枚、移動・拡大縮小を続けたときの 1 枚の時間（GPU が描き終わるまで待った時間）
 * - 少しずつ区切って進め、そのたびに「中止」「アプリが裏へ」「別の図面を開いた」「GPU を取り上げられた」を調べ、
 *   どの止まり方でも、検査用のデータを消して描画面を閉じる
 * - 段階の記録（stagelog）に k2 の段階を残し、検査中に強制終了したのか、普段の読み込み中なのかを後から分けられるようにする
 * - 図面の名前や中身（座標・文字）は結果に入れない。数と時間だけ
 */
import { Renderer, type View } from './render/renderer.ts';
import type { Scene } from './render/builder.ts';
import { KPull2Drawer, K_FAR_LIMIT, kFarCheck } from './proto/kpull2.ts';
import { mb, stage } from './stagelog.ts';
import { segsOf } from './render/segs.ts';
import { NOW_MAX_SEGMENTS, nowOverBudget } from './render/budget.ts';

export interface KDrawInput {
  scene: Scene;
  /** 線分ごとの線種と破線の位置（普段の描画が詰めて持っているときは広げた写し） */
  style: Uint8Array;
  dist: Float32Array;
  /** 普段の描画と同じ表示色（buildPalette の結果） */
  palette: Uint8Array;
  /** レイヤ（0〜255）ごとの表示 */
  layers: Uint8Array;
  background: [number, number, number];
  /** 画面の大きさ（デバイスピクセル）と dpr */
  width: number;
  height: number;
  dpr: number;
  /** ファイルの大きさ（バイト）。大きすぎる図面では調べない */
  fileBytes: number;
  /** 目印の点の間隔（mm、既定 100）。0 なら中心から計算する */
  anchorL?: number;
  /**
   * 調べるだけの比べ：原点から 1km を超える図面でも、順番の表と今の描き方を見本と比べる。
   * 暫定の決まり（1km 超は今の描き方）は変えない。結果の「使った描き方」は「今」のままで、比べた数字だけを出す
   */
  study?: boolean;
}

/** この大きさ以上の図面（200MB 近く）では、当面この検査をしない（検査は今の描き方の写しも作るので、メモリを一時に多く使う） */
export const K2_MAX_FILE_BYTES = 150 * 1024 * 1024;

/** M（D-163）：比べる検査は今の描き方の写しも作るので、今の描き方の予算（線分 500 万本相当）を超える図面では行わない。
 *  超えるときは止める理由の文、超えないときは null。 */
export function overBudgetStop(scene: Scene): string | null {
  const n = segsOf(scene).count;
  if (!nowOverBudget(n)) return null;
  return `線分が ${n.toLocaleString()} 本あり、今の描き方の予算（${NOW_MAX_SEGMENTS.toLocaleString()} 本相当）を超える図面なので調べませんでした`;
}

/** 止める理由（段階の記録の a の番号） */
export const K2_STOP = { user: 1, hidden: 2, other: 3, lost: 4, error: 5 } as const;
export type K2StopReason = keyof typeof K2_STOP;
export const STOP_TEXT: Record<K2StopReason, string> = {
  user: '中止を押した', hidden: 'アプリが裏へ回った', other: '別の図面を開いた', lost: 'GPU の描画を取り上げられた', error: '途中で失敗した',
};

/** 検査を止めるための持ち手。stop を呼ぶと、次の区切りで止めて後片付けをする */
export class K2Control {
  reason: K2StopReason | null = null;
  stop(r: K2StopReason): void { if (!this.reason) this.reason = r; }
}

class Stopped extends Error {}

interface ViewResult {
  label: string; lit: number; pullVsNow: number; nowVsRef: number; pullVsRef: number;
  /** 判定の候補「座標の大きさ ÷ 画面に見えている幅」（見ている所の中心の座標の大きさ ÷ 画面の幅に見えている図面の長さ） */
  ratio: number;
  /** 今の描き方の単精度の刻みが、この見え方で何画素になるかの目安（座標の大きさ × 2^-24 × 1mm あたりの画素数） */
  stepPx: number;
}
interface Frames { avg: number; max: number; batch: number }

export interface KDrawReport {
  /** 何回目の検査か（この起動で） */
  run: number;
  error?: string;
  stopped?: string;
  width: number;
  height: number;
  /** 使った描き方：'表'＝順番の表（K）、'今'＝今の描き方のまま（K を使わない） */
  method: '表' | '今';
  /** 今の描き方にした理由（method が '今' のとき） */
  fallback?: string;
  /** 図面のデータ上の座標の大きさの最大（横・縦、mm。縮尺をかける前） */
  maxAbsMm: number;
  /** 1km を超える図面で、調べるためだけに順番の表とも比べた（使った描き方は「今」のまま） */
  study?: boolean;
  segments: number;
  dashed: number;
  /** 途中までしか入らなかったので線分のまま描いた曲線の数 */
  partialCurves: number;
  curves: number;
  runs: number;
  anchors: number;
  gpuNowMB: number;
  gpuPullMB: number;
  /** 検査が一時に使った量の目安（MB）：画素を読む場所・表を作る一時の配列・GPU に置いた今の写しと順番の表 */
  tempMB: { pixels: number; build: number; gpu: number };
  now: { sendMs: number; firstMs: number; pan: Frames; zoom: Frames };
  pull: { buildMs: number; collectMs: number; packMs: number; texMs: number; shaderMs: number; gpuWaitMs: number; sendMs: number; firstMs: number; pan: Frames; zoom: Frames };
  views: ViewResult[];
  /** GPU の部品（テクスチャ・バッファなど）を作った数と消した数。残りは描画面を閉じるときにまとめて解放される */
  glMade: number;
  glFreed: number;
  released: boolean;
  /** 検査の描画面のうち、まだ閉じていないもの（この検査のあと。0 なら残りなし） */
  liveAfter: number;
  totalMs: number;
}

const glOf = (r: Renderer): WebGL2RenderingContext => (r as unknown as { gl: WebGL2RenderingContext }).gl;
const r1 = (x: number): number => Math.round(x * 10) / 10;
let runs = 0;
/** 閉じていない検査の描画面の数（連続で調べたときに残っていないかを見る） */
let live = 0;

/** この描画面で作った GPU の部品と消した部品を数える（数えるだけで、中身は変えない） */
function countGl(gl: WebGL2RenderingContext): { made: number; freed: number } {
  const c = { made: 0, freed: 0 };
  const g = gl as unknown as Record<string, (...a: unknown[]) => unknown>;
  for (const k of ['createTexture', 'createBuffer', 'createVertexArray', 'createProgram', 'createShader', 'createFramebuffer', 'createRenderbuffer']) {
    const f = g[k].bind(gl);
    g[k] = (...a: unknown[]) => { c.made++; return f(...a); };
  }
  for (const k of ['deleteTexture', 'deleteBuffer', 'deleteVertexArray', 'deleteProgram', 'deleteShader', 'deleteFramebuffer', 'deleteRenderbuffer']) {
    const f = g[k].bind(gl);
    g[k] = (...a: unknown[]) => { if (a[0]) c.freed++; return f(...a); };
  }
  return c;
}

export async function runKDrawCheck(input: KDrawInput, ctl: K2Control, progress?: (text: string) => void): Promise<KDrawReport> {
  const t00 = performance.now();
  const run = ++runs;
  const { dpr } = input;
  // 普段の描画が詰めた線種を広げた写しで調べる（図面の配列は書き換えない）
  const scene = { ...input.scene, lineStyle: input.style, lineDist: input.dist } as Scene;
  // 画面と同じ大きさ（大きすぎる画面は iPhone 15 Pro Max の大きさまで）
  const W = Math.max(64, Math.min(input.width, 1290)), H = Math.max(64, Math.min(input.height, 2796));
  const zf = (): Frames => ({ avg: 0, max: 0, batch: 0 });
  let dashed = 0;
  const far = kFarCheck(scene);
  for (let i = 0; i < input.style.length; i++) if (input.style[i] > 1) dashed++;
  const rep: KDrawReport = {
    run, width: W, height: H, method: '表', maxAbsMm: Math.round(far.maxAbs), segments: scene.lineColor.length, dashed, partialCurves: 0, curves: 0, runs: 0, anchors: 0, gpuNowMB: 0, gpuPullMB: 0,
    tempMB: { pixels: 0, build: 0, gpu: 0 },
    now: { sendMs: 0, firstMs: 0, pan: zf(), zoom: zf() },
    pull: { buildMs: 0, collectMs: 0, packMs: 0, texMs: 0, shaderMs: 0, gpuWaitMs: 0, sendMs: 0, firstMs: 0, pan: zf(), zoom: zf() },
    views: [], glMade: 0, glFreed: 0, released: false, liveAfter: 0, totalMs: 0,
  };
  if (input.fileBytes >= K2_MAX_FILE_BYTES) {
    rep.stopped = `大きい図面（${Math.round(mb(input.fileBytes))} MB）なので調べませんでした（200MB 近い図面では当面行いません）`;
    return rep;
  }
  { const why = overBudgetStop(input.scene); if (why) { rep.stopped = why; return rep; } }
  if (far.far) {
    // 暫定の安全対策：原点から 1km を超える図面は K を使わない（ふだんの描き方に組み込むときも同じ決まりにする）
    rep.method = '今';
    if (!input.study) {
      rep.fallback = `原点から ${Math.round(K_FAR_LIMIT / 1e6)}km を超える図面（座標の大きさ ${(far.maxAbs / 1e6).toFixed(3)} km）。暫定の安全対策で、順番の表は使わず比べませんでした`;
      return rep;
    }
    // 調べるだけ：決まりは変えず（使った描き方は「今」）、判定の候補を確かめるために順番の表とも比べる
    rep.study = true;
    rep.fallback = `原点から ${Math.round(K_FAR_LIMIT / 1e6)}km を超える図面（座標の大きさ ${(far.maxAbs / 1e6).toFixed(3)} km）。暫定の安全対策で今の描き方。調べるためだけに順番の表とも比べました`;
  }
  stage('k2', run, mb(input.fileBytes));
  let step = 0;
  let canvas: HTMLCanvasElement | null = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  live++;
  let rNow: Renderer | null = null, rPull: Renderer | null = null, rRef: Renderer | null = null;
  let pull: KPull2Drawer | null = null;
  let bufs: Uint8Array[] = [];
  let counts: { made: number; freed: number } | null = null;
  let gl: WebGL2RenderingContext | null = null;
  /** 区切り：画面に返してから、止める理由がないか調べる */
  const tick = async (text: string): Promise<void> => {
    progress?.(text);
    await new Promise((r) => setTimeout(r, 0));
    if (document.visibilityState === 'hidden') ctl.stop('hidden');
    if (gl?.isContextLost()) ctl.stop('lost');
    if (ctl.reason) throw new Stopped();
    stage('k2-step', ++step);
  };
  try {
    rNow = new Renderer(canvas, { check: true });
    gl = glOf(rNow);
    counts = countGl(gl);
    const g = gl;
    const one = new Uint8Array(4);
    // GPU が描き終わるまで待つ（1 画素を読み戻すと、それまでの GPU の仕事が終わるまで待つ）
    const sync = (): void => g.readPixels(0, 0, 1, 1, g.RGBA, g.UNSIGNED_BYTE, one);
    const setup = (r: Renderer): void => { r.setBackground(input.background); r.setPalette(input.palette); r.setLayerVisibility(input.layers); };
    // 3 つの描き方は同じ描画面で、塗り・実点は今のもの。順番の表は線分だけを差し替える（lineHook）
    await tick('今の描き方で送っています');
    setup(rNow);
    let t = performance.now();
    rNow.setScene(scene); sync();
    rep.now.sendMs = r1(performance.now() - t);

    await tick('順番の表を作って送っています');
    rPull = new Renderer(canvas, { check: true });
    setup(rPull);
    const noLines = {
      ...scene, linePos: new Float32Array(0), lineColor: new Uint16Array(0), lineLayer: new Uint8Array(0),
      lineStyle: new Uint8Array(0), lineDist: new Float32Array(0), lineSnap: new Uint8Array(0), lineEntity: new Uint32Array(0),
    } as Scene;
    rPull.setScene(noLines); sync();
    t = performance.now();
    const p = new KPull2Drawer(g, rPull, scene, { anchorL: input.anchorL ?? 100, smallR: 0, bigRadius: 1e9 });
    const tCall = performance.now() - t;
    pull = p;
    sync();
    rep.pull.sendMs = r1(performance.now() - t);
    rep.pull.collectMs = r1(p.times.collect); rep.pull.packMs = r1(p.times.pack);
    rep.pull.texMs = r1(p.times.tex); rep.pull.shaderMs = r1(p.times.link);
    rep.pull.buildMs = r1(p.times.collect + p.times.pack);
    rep.pull.gpuWaitMs = r1(rep.pull.sendMs - tCall);
    rPull.lineHook = (view, w, h, d, ws, x, y) => p.draw(view, d, ws, [x, y, w, h]);
    rep.partialCurves = p.stats.partialKept;
    rep.curves = p.stats.curves; rep.runs = p.stats.runs; rep.anchors = p.stats.anchors;
    const gb = p.stats.gpuBytes;
    rep.gpuNowMB = Math.round(p.stats.nowBytes / 1e5) / 10;
    rep.gpuPullMB = Math.round((gb.order + gb.lines + gb.curves) / 1e5) / 10;
    rep.tempMB.build = Math.round(p.stats.buildBytes / 1e5) / 10;
    rep.tempMB.gpu = r1(rep.gpuNowMB + rep.gpuPullMB);

    const b = scene.bounds;
    const fit = Math.min(W / (b.maxX - b.minX || 1), H / (b.maxY - b.minY || 1)) * 0.94;
    const v0: View = { cx: (b.minX + b.maxX) / 2, cy: (b.minY + b.maxY) / 2, zoom: fit };
    // 最初の 1 枚（送ったあとの最初）
    await tick('最初の 1 枚を描いています');
    const first = (r: Renderer): number => { const s = performance.now(); r.draw(v0, dpr); sync(); return r1(performance.now() - s); };
    rep.now.firstMs = first(rNow);
    rep.pull.firstMs = first(rPull);
    // 続けて 30 コマ：1 コマごとに描き終わるまで待った時間（平均・最大）と、30 コマを続けて出して最後に待った時間（1 コマあたり）
    const frame = (kind: 'pan' | 'zoom', k: number): View => (kind === 'pan'
      ? { ...v0, cx: v0.cx + (k * 12) / v0.zoom, cy: v0.cy - (k * 7) / v0.zoom }
      : { ...v0, zoom: v0.zoom * Math.pow(1.06, k % 15 < 8 ? k % 15 : 15 - (k % 15)) });
    const seq = (r: Renderer, kind: 'pan' | 'zoom'): Frames => {
      let sum = 0, max = 0;
      for (let k = 0; k < 30; k++) {
        const s = performance.now();
        r.draw(frame(kind, k), dpr); sync();
        const d = performance.now() - s;
        sum += d; max = Math.max(max, d);
      }
      const s = performance.now();
      for (let k = 0; k < 30; k++) r.draw(frame(kind, k), dpr);
      sync();
      return { avg: r1(sum / 30), max: r1(max), batch: r1((performance.now() - s) / 30) };
    };
    await tick('移動を続けて描いています');
    rep.now.pan = seq(rNow, 'pan'); rep.pull.pan = seq(rPull, 'pan');
    await tick('拡大縮小を続けて描いています');
    rep.now.zoom = seq(rNow, 'zoom'); rep.pull.zoom = seq(rPull, 'zoom');

    // 画素：全体と、曲線のまわりを 4 段階の拡大（いちばん大きい拡大は、アプリの最大の拡大＝画面の幅 0.02 mm）
    const set = p.set;
    const views: (View & { label: string; inset?: boolean })[] = [{ ...v0, label: '全体' }];
    const picks: [string, number][] = [];
    if (set.count) {
      picks.push(['曲線A', 0], ['曲線B', Math.floor(set.count / 2)]);
      let big = 0, ell = -1, dash = -1, arc = -1;
      const rOf = (j: number): number => Math.max(Math.hypot(set.exact[j * 8 + 2], set.exact[j * 8 + 3]), Math.hypot(set.exact[j * 8 + 4], set.exact[j * 8 + 5]));
      for (let j = 0; j < set.count; j++) {
        if (rOf(j) > rOf(big)) big = j;
        const ru = Math.hypot(set.exact[j * 8 + 2], set.exact[j * 8 + 3]), rv = Math.hypot(set.exact[j * 8 + 4], set.exact[j * 8 + 5]);
        if (ell < 0 && Math.abs(ru - rv) > 0.05 * ru) ell = j;
        if (dash < 0 && set.style[j] > 1) dash = j;
        if (arc < 0 && Math.abs(set.exact[j * 8 + 7]) < 2 * Math.PI - 1e-9) arc = j;
      }
      picks.push(['いちばん大きい円', big]);
      if (ell >= 0) picks.push(['楕円', ell]);
      if (dash >= 0) picks.push(['破線の曲線', dash]);
      if (arc >= 0) picks.push(['円弧', arc]);
    }
    for (const [tag, q] of picks) {
      const e = set.exact.subarray(q * 8, q * 8 + 8);
      const th = e[6] + e[7] * 0.37;
      const cx = e[0] + e[2] * Math.cos(th) + e[4] * Math.sin(th), cy = e[1] + e[3] * Math.cos(th) + e[5] * Math.sin(th);
      const rad = Math.max(Math.hypot(e[2], e[3]), Math.hypot(e[4], e[5]));
      const lab = `${tag}（半径 ${rad < 10 ? rad.toFixed(2) : Math.round(rad)} mm）`;
      views.push({ label: `${lab}・半径の4倍の幅`, cx, cy, zoom: W / Math.max(rad * 4, 0.05) });
      views.push({ label: `${lab}・幅5mm`, cx, cy, zoom: W / 5 });
      views.push({ label: `${lab}・幅0.02mm（最大の拡大）`, cx, cy, zoom: W / 0.02 });
      views.push({ label: `${lab}・拡大鏡`, cx, cy, zoom: W / Math.max(rad * 2, 0.05), inset: true });
    }
    // 倍精度の見本：見ている所にかかる線分だけ、見ている所を原点に移してから単精度にする（円は元の式から）
    rRef = new Renderer(canvas, { check: true });
    setup(rRef);
    const firsts = Array.from(set.first);
    const arcAt = (i: number): number => {
      // i を含む曲線（first <= i < first + segs）を二分探索で（set は最初の線分の順）
      let lo = 0, hi = firsts.length - 1, f = -1;
      while (lo <= hi) { const mid = (lo + hi) >> 1; if (firsts[mid] <= i) { f = mid; lo = mid + 1; } else hi = mid - 1; }
      return f >= 0 && i < set.first[f] + set.segs[f] ? f : -1;
    };
    // 線分を選ぶ所は単精度の位置（lp）で判定するので、単精度の丸め（座標の大きさ × 2^-24）の分だけ広く選ぶ。
    // 広く選んでも描くのは見ている所だけなので見本は変わらず、遠い図面で本当は見えている線分を見本から落とさない（PC の比べで見つけた不具合の直し）
    const selPad = far.maxAbs * 2 ** -22;
    const refScene = (v: View): Scene => {
      const hw = (W / v.zoom) * 0.75 + selPad, hh = (H / v.zoom) * 0.75 + selPad;
      const lp = scene.linePos, n = scene.lineColor.length;
      const keep: number[] = [];
      for (let i = 0; i < n; i++) {
        const a0 = lp[i * 4], a1 = lp[i * 4 + 1], a2 = lp[i * 4 + 2], a3 = lp[i * 4 + 3];
        if (Math.max(a0, a2) < v.cx - hw || Math.min(a0, a2) > v.cx + hw || Math.max(a1, a3) < v.cy - hh || Math.min(a1, a3) > v.cy + hh) continue;
        keep.push(i);
      }
      const m = keep.length;
      const pos = new Float32Array(m * 4), col = new Uint16Array(m), lay = new Uint8Array(m), sty = new Uint8Array(m), dis = new Float32Array(m);
      keep.forEach((i, k) => {
        const j = arcAt(i);
        if (j < 0) {
          pos.set([lp[i * 4] - v.cx, lp[i * 4 + 1] - v.cy, lp[i * 4 + 2] - v.cx, lp[i * 4 + 3] - v.cy], k * 4);
        } else {
          const e = set.exact.subarray(j * 8, j * 8 + 8);
          const nn = set.segs[j], s = i - set.first[j];
          const t0 = e[6] + (e[7] * s) / nn, t1 = e[6] + (e[7] * (s + 1)) / nn;
          pos.set([
            e[0] - v.cx + e[2] * Math.cos(t0) + e[4] * Math.sin(t0), e[1] - v.cy + e[3] * Math.cos(t0) + e[5] * Math.sin(t0),
            e[0] - v.cx + e[2] * Math.cos(t1) + e[4] * Math.sin(t1), e[1] - v.cy + e[3] * Math.cos(t1) + e[5] * Math.sin(t1),
          ], k * 4);
        }
        col[k] = scene.lineColor[i]; lay[k] = scene.lineLayer[i];
        sty[k] = scene.lineStyle[i] ?? 0; dis[k] = scene.lineDist[i] ?? 0;
      });
      const shift = (src: Float32Array, w: number): Float32Array => {
        const o = Float32Array.from(src);
        for (let k = 0; k + 1 < o.length; k += w) { o[k] = src[k] - v.cx; o[k + 1] = src[k + 1] - v.cy; }
        return o;
      };
      return { ...scene, linePos: pos, lineColor: col, lineLayer: lay, lineStyle: sty, lineDist: dis, dotPos: shift(scene.dotPos, 3), triPos: shift(scene.triPos, 2) } as Scene;
    };
    bufs = [new Uint8Array(W * H * 4), new Uint8Array(W * H * 4), new Uint8Array(W * H * 4)];
    rep.tempMB.pixels = Math.round((W * H * 12) / 1e5) / 10;
    const [A, B, C] = bufs;
    const read = (into: Uint8Array): void => g.readPixels(0, 0, W, H, g.RGBA, g.UNSIGNED_BYTE, into);
    const paint = (r: Renderer, v: View & { inset?: boolean }): void => {
      if (v.inset) r.drawInset(v, 0, 0, W, H, dpr); else r.draw(v, dpr);
    };
    const bg = input.background;
    const diff = (a: Uint8Array, c: Uint8Array): [number, number] => {
      let lit = 0, d = 0;
      for (let q = 0; q < a.length; q += 4) {
        if (Math.max(Math.abs(a[q] - bg[0]), Math.abs(a[q + 1] - bg[1]), Math.abs(a[q + 2] - bg[2])) > 40
          || Math.max(Math.abs(c[q] - bg[0]), Math.abs(c[q + 1] - bg[1]), Math.abs(c[q + 2] - bg[2])) > 40) lit++;
        if (Math.max(Math.abs(a[q] - c[q]), Math.abs(a[q + 1] - c[q + 1]), Math.abs(a[q + 2] - c[q + 2])) > 48) d++;
      }
      return [lit, d];
    };
    for (const [vi, v] of views.entries()) {
      await tick(`画素を比べています（${vi + 1}/${views.length}）`);
      paint(rNow, v); read(A);
      paint(rPull, v); read(B);
      rRef.setScene(refScene(v));
      paint(rRef, { ...v, cx: 0, cy: 0 }); read(C);
      rRef.clearScene();
      const [lit, pn] = diff(A, B);
      const at = Math.max(Math.abs(v.cx), Math.abs(v.cy));
      rep.views.push({
        label: v.label, lit, pullVsNow: pn, nowVsRef: diff(C, A)[1], pullVsRef: diff(C, B)[1],
        ratio: at / (W / v.zoom), stepPx: at * 2 ** -24 * v.zoom,
      });
    }
    stage('k2-ok', run);
  } catch (e) {
    if (e instanceof Stopped) {
      rep.stopped = STOP_TEXT[ctl.reason ?? 'user'];
    } else {
      rep.error = String((e as Error)?.message ?? e).slice(0, 200);
      ctl.stop('error');
    }
    stage('k2-stop', K2_STOP[ctl.reason ?? 'error'], step);
  } finally {
    // 後片付け：GPU のデータを消し、描画面を閉じる（普段の描画とは別の描画面）。どの止まり方でもここを通る
    try {
      if (rPull) rPull.lineHook = null;
      pull?.dispose();
      rNow?.clearScene(); rPull?.clearScene(); rRef?.clearScene();
      gl?.getExtension('WEBGL_lose_context')?.loseContext();
      rep.released = !!gl?.isContextLost();
    } catch { /* 後片付けで失敗しても結果は返す */ }
    if (canvas) { canvas.width = 1; canvas.height = 1; }
    live--;
    if (counts) { rep.glMade = counts.made; rep.glFreed = counts.freed; }
    bufs = [];
    pull = null; rNow = null; rPull = null; rRef = null; canvas = null; gl = null;
    stage('k2-free', rep.released ? 1 : 0);
  }
  void bufs;
  rep.liveAfter = live;
  rep.totalMs = Math.round(performance.now() - t00);
  return rep;
}

export function kDrawReportText(r: KDrawReport, lastEndedInCheck: boolean): string {
  const lines = [`■ K 描き方の比べ（今 ／ 順番の表）・この起動で ${r.run} 回目`];
  lines.push(`使った描き方：${r.method === '表' ? '順番の表（K）' : `今の描き方（${r.fallback ?? ''}）`}・座標の大きさの最大 ${r.maxAbsMm} mm（縮尺をかける前）`);
  if (r.study) lines.push('調べるだけの比べ：1km を超える図面ですが、判定の候補（座標の大きさ ÷ 見えている幅）を確かめるために順番の表とも比べました。決まり（1km 超は今の描き方）は変えていません');
  if (r.stopped) lines.push(`途中で止めました：${r.stopped}`);
  if (r.error) lines.push(`調べられませんでした：${r.error}`);
  lines.push(`前回の起動は K の検査中に終わった：${lastEndedInCheck ? 'はい' : 'いいえ'}`);
  lines.push(`画面 ${r.width}×${r.height}・線分 ${r.segments}（破線 ${r.dashed}）・曲線 ${r.curves}（途中で切れて線分のまま ${r.partialCurves}）・区切り ${r.runs}・目印 ${r.anchors}`);
  lines.push(`GPU の線のデータ：今 ${r.gpuNowMB} MB ／ 順番の表 ${r.gpuPullMB} MB`);
  lines.push(`検査が一時に使った量：画素を読む場所 ${r.tempMB.pixels} MB・表を作る一時の配列 ${r.tempMB.build} MB・GPU（今の写し＋順番の表）${r.tempMB.gpu} MB`);
  const fps = (x: number): string => (x > 0 ? `${Math.min(999, Math.round(1000 / x))}コマ/秒` : '-');
  lines.push(`送る（GPU が終わるまで）：今 ${r.now.sendMs} ms ／ 表 ${r.pull.sendMs} ms`);
  lines.push(`　表の内訳：作る計算 ${r.pull.buildMs} ms（曲線を集める ${r.pull.collectMs}・表を作る ${r.pull.packMs}）・GPU へ渡す ${r.pull.texMs} ms・シェーダ ${r.pull.shaderMs} ms・GPU の終わり待ち ${r.pull.gpuWaitMs} ms`);
  lines.push(`最初の 1 枚：今 ${r.now.firstMs} ms ／ 表 ${r.pull.firstMs} ms`);
  const fr = (f: Frames): string => `平均 ${f.avg} ms（${fps(f.avg)}）・最大 ${f.max} ms・続けて出すと ${f.batch} ms（${fps(f.batch)}）`;
  lines.push(`移動を続けて 1 枚：今 ${fr(r.now.pan)} ／ 表 ${fr(r.pull.pan)}`);
  lines.push(`拡大縮小を続けて 1 枚：今 ${fr(r.now.zoom)} ／ 表 ${fr(r.pull.zoom)}`);
  lines.push('画素の違い（はっきり違う画素の数）：表と今 ／ 見本と今 ／ 見本と表（光っている画素）・座標の大きさ÷見えている幅・今の刻みの目安');
  const e = (x: number): string => (x >= 1e3 ? x.toExponential(1) : x < 0.01 ? x.toExponential(0) : String(Math.round(x * 100) / 100));
  for (const v of r.views) lines.push(`- ${v.label}：${v.pullVsNow} ／ ${v.nowVsRef} ／ ${v.pullVsRef}（${v.lit}）・比 ${e(v.ratio)}・刻み ${e(v.stepPx)} 画素`);
  if (!r.released && r.glMade === 0) {
    lines.push(`後片付け：比べる検査はしていません（検査用のデータは作っていません）・閉じていない検査の描画面 ${r.liveAfter}・全体 ${r.totalMs} ms`);
    return lines.join('\n');
  }
  lines.push(`後片付け：${r.released ? '済み（検査用の描画面を閉じた）' : '要確認'}・GPU の部品 作った ${r.glMade}／消した ${r.glFreed}（残りは描画面を閉じて解放）・閉じていない検査の描画面 ${r.liveAfter}・全体 ${r.totalMs} ms`);
  return lines.join('\n');
}
