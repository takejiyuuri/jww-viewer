/**
 * 確かめ用ビルドだけの検査：描画を速くする試作 A3（画面にかかる線分のひと続きだけを描く）を、いま開いている図面で今の描き方と比べる。
 * - ふだんの描画とは別の描画面（別の WebGL）を作って調べ、終わったら全部消して描画面も閉じる（ふだんの描画・計測・拡大鏡には触らない）
 * - A3 は線分だけを選んで描く。塗り・文字・実点は今のまま。描く順番とシェーダは今と同じ
 * - 比べるもの：操作（全体で移動・4 倍で移動・16 倍で移動・いちばんの拡大で移動・拡大・縮小）ごとの 1 こまの時間（GPU が描き終わるまで待つ）
 *   の平均・95%・最大、選ぶ時間、描いた割合、全部を描いたこま（A3 が効かずに今と同じにしたこま）、4 こまに 1 回の画素の比べ、拡大鏡の画素の比べ、
 *   A3 の準備の時間と CPU の追加メモリ
 * - 少しずつ区切って進め、そのたびに「中止」「アプリが裏へ」「別の図面を開いた」「GPU を取り上げられた」を調べ、どの止まり方でも後片付けをする
 * - 図面の名前や中身（座標・文字）は結果に入れない。数と時間だけ
 */
import { Renderer, type View } from './render/renderer.ts';
import type { Scene } from './render/builder.ts';
import { RunCull, strokeMargin } from './proto/runcull.ts';
import { K2Control, K2_MAX_FILE_BYTES, overBudgetStop, K2_STOP, type K2StopReason } from './kcheck2.ts';
import { mb, stage } from './stagelog.ts';

export interface A3Input {
  scene: Scene;
  /** 線分ごとの線種と破線の位置（普段の描画が詰めて持っているときは広げた写し） */
  style: Uint8Array;
  dist: Float32Array;
  palette: Uint8Array;
  layers: Uint8Array;
  background: [number, number, number];
  width: number;
  height: number;
  dpr: number;
  fileBytes: number;
  /** 1 回の操作のこま数（既定 16） */
  frames?: number;
}

interface Frames { avg: number; p95: number; max: number }
export interface A3Gesture {
  label: string;
  now: Frames;
  a3: Frames;
  /** 選ぶ時間（ms）の最大 */
  pickMax: number;
  /** 描いた割合（%）の平均 */
  share: number;
  /** A3 が効かずに全部を描いたこま */
  full: number;
  /** 今と違う画素（比べたこまの合計）と、比べたこま */
  diff: number;
  compared: number;
}

export interface A3Report {
  run: number;
  error?: string;
  stopped?: string;
  width: number;
  height: number;
  segments: number;
  buildMs: number;
  cpuKB: number;
  runs: number;
  avgRun: number;
  passes: number;
  gestures: A3Gesture[];
  magnifier: { diff: number; compared: number };
  glMade: number;
  glFreed: number;
  released: boolean;
  liveAfter: number;
  totalMs: number;
}

const STOP_TEXT: Record<K2StopReason, string> = {
  user: '中止を押した', hidden: 'アプリが裏へ回った', other: '別の図面を開いた', lost: 'GPU の描画を取り上げられた', error: '途中で失敗した',
};
class Stopped extends Error {}
let runs = 0;
let live = 0;
const r1 = (x: number): number => Math.round(x * 10) / 10;
const stats = (t: number[]): Frames => {
  if (!t.length) return { avg: 0, p95: 0, max: 0 };
  const s = [...t].sort((a, b) => a - b);
  return { avg: r1(t.reduce((a, b) => a + b, 0) / t.length), p95: r1(s[Math.min(s.length - 1, Math.floor(s.length * 0.95))]), max: r1(s[s.length - 1]) };
};

function countGl(gl: WebGL2RenderingContext): { made: number; freed: number } {
  const c = { made: 0, freed: 0 };
  const g = gl as unknown as Record<string, (...a: unknown[]) => unknown>;
  for (const k of ['createTexture', 'createBuffer', 'createVertexArray', 'createProgram', 'createShader', 'createFramebuffer', 'createRenderbuffer']) {
    const f = g[k].bind(gl);
    g[k] = (...a: unknown[]) => { c.made++; return f(...a); };
  }
  for (const k of ['deleteTexture', 'deleteBuffer', 'deleteVertexArray', 'deleteProgram', 'deleteShader', 'deleteFramebuffer', 'deleteRenderbuffer']) {
    const f = g[k].bind(gl);
    g[k] = (...a: unknown[]) => { c.freed++; return f(...a); };
  }
  return c;
}

export async function runA3Check(input: A3Input, ctl: K2Control, progress?: (text: string) => void): Promise<A3Report> {
  const t00 = performance.now();
  const run = ++runs;
  const { dpr } = input;
  const scene = { ...input.scene, lineStyle: input.style, lineDist: input.dist } as Scene;
  const W = Math.max(64, Math.min(input.width, 1290)), H = Math.max(64, Math.min(input.height, 2796));
  const FR = Math.max(4, input.frames ?? 16);
  const rep: A3Report = {
    run, width: W, height: H, segments: scene.lineColor.length, buildMs: 0, cpuKB: 0, runs: 0, avgRun: 0, passes: 0,
    gestures: [], magnifier: { diff: 0, compared: 0 }, glMade: 0, glFreed: 0, released: false, liveAfter: 0, totalMs: 0,
  };
  if (input.fileBytes >= K2_MAX_FILE_BYTES) {
    rep.stopped = `大きい図面（${Math.round(mb(input.fileBytes))} MB）なので調べませんでした（150MB 以上の図面では行いません）`;
    return rep;
  }
  { const why = overBudgetStop(input.scene); if (why) { rep.stopped = why; return rep; } }
  stage('a3', run, mb(input.fileBytes));
  let step = 0;
  let canvas: HTMLCanvasElement | null = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  live++;
  let r: Renderer | null = null;
  let gl: WebGL2RenderingContext | null = null;
  let counts: { made: number; freed: number } | null = null;
  let A: Uint8Array | null = null, B: Uint8Array | null = null;
  const tick = async (text: string): Promise<void> => {
    progress?.(text);
    await new Promise((res) => setTimeout(res, 0));
    if (document.visibilityState === 'hidden') ctl.stop('hidden');
    if (gl?.isContextLost()) ctl.stop('lost');
    if (ctl.reason) throw new Stopped();
    stage('a3-step', ++step);
  };
  try {
    r = new Renderer(canvas, { check: true });
    gl = (r as unknown as { gl: WebGL2RenderingContext }).gl;
    counts = countGl(gl);
    const g = gl;
    const one = new Uint8Array(4);
    const sync = (): void => g.readPixels(0, 0, 1, 1, g.RGBA, g.UNSIGNED_BYTE, one);
    r.setBackground(input.background); r.setPalette(input.palette); r.setLayerVisibility(input.layers);
    await tick('今の描き方で送っています');
    r.setScene(scene); sync();
    await tick('A3 の箱を作っています');
    const cull = new RunCull(scene);
    rep.buildMs = r1(cull.buildMs); rep.cpuKB = Math.round(cull.bytes / 1024); rep.runs = cull.runs; rep.avgRun = r1(cull.avg); rep.passes = cull.passes;
    // 線分の入力（今の描き方のバッファ）を、線分の VAO から読み出す（描画の仕組みは今と同じものを使う）
    const vao = (r as unknown as { lineVao: WebGLVertexArrayObject | null }).lineVao;
    g.bindVertexArray(vao);
    const buf = [1, 2, 3, 4, 5, 6].map((k) => g.getVertexAttrib(k, g.VERTEX_ATTRIB_ARRAY_BUFFER_BINDING) as WebGLBuffer);
    g.bindVertexArray(null);
    const n = scene.lineColor.length;
    let last = { pick: 0, drawn: n, full: true };
    const point = (s: number): void => {
      g.bindBuffer(g.ARRAY_BUFFER, buf[0]); g.vertexAttribPointer(1, 4, g.FLOAT, false, 0, s * 16);
      g.bindBuffer(g.ARRAY_BUFFER, buf[1]); g.vertexAttribIPointer(2, 1, g.UNSIGNED_SHORT, 0, s * 2);
      g.bindBuffer(g.ARRAY_BUFFER, buf[2]); g.vertexAttribIPointer(3, 1, g.UNSIGNED_BYTE, 0, s);
      g.bindBuffer(g.ARRAY_BUFFER, buf[3]); g.vertexAttribIPointer(4, 2, g.SHORT, 0, s * 4);
      g.bindBuffer(g.ARRAY_BUFFER, buf[4]); g.vertexAttribIPointer(5, 1, g.UNSIGNED_BYTE, 0, s);
      g.bindBuffer(g.ARRAY_BUFFER, buf[5]); g.vertexAttribPointer(6, 1, g.FLOAT, false, 0, s * 4);
    };
    // A3 の描き方：見ている範囲（線の太さの分だけ広げる）にかかるひと続きだけを、番号の順に描く
    const a3Hook = (view: View, w: number, h: number, d: number, ws: number): void => {
      const t = performance.now();
      const m = strokeMargin(view.zoom, d, ws);
      const hw = w / 2 / view.zoom + m, hh = h / 2 / view.zoom + m;
      const runsSel = cull.query(view.cx - hw, view.cy - hh, view.cx + hw, view.cy + hh);
      last = { pick: performance.now() - t, drawn: runsSel ? runsSel.reduce((s, x, k) => s + (k & 1 ? x : 0), 0) : n, full: !runsSel };
      g.bindVertexArray(vao);
      if (!runsSel) {
        if (n > 0) g.drawArraysInstanced(g.TRIANGLE_STRIP, 0, 4, n);
      } else {
        for (let k = 0; k < runsSel.length; k += 2) {
          point(runsSel[k]);
          g.drawArraysInstanced(g.TRIANGLE_STRIP, 0, 4, runsSel[k + 1]);
        }
        point(0);
      }
    };
    A = new Uint8Array(W * H * 4); B = new Uint8Array(W * H * 4);
    const read = (into: Uint8Array): void => g.readPixels(0, 0, W, H, g.RGBA, g.UNSIGNED_BYTE, into);
    const differ = (a: Uint8Array, b: Uint8Array): number => {
      let d = 0;
      for (let q = 0; q < a.length; q += 4) if (a[q] !== b[q] || a[q + 1] !== b[q + 1] || a[q + 2] !== b[q + 2]) d++;
      return d;
    };
    const bb = scene.bounds;
    const fit = Math.min(W / Math.max(bb.maxX - bb.minX, 1e-6), H / Math.max(bb.maxY - bb.minY, 1e-6)) * 0.94;
    const lp = scene.linePos;
    const i37 = Math.floor(n * 0.37);
    const px = n ? lp[i37 * 4] : (bb.minX + bb.maxX) / 2, py = n ? lp[i37 * 4 + 1] : (bb.minY + bb.maxY) / 2;
    const cx0 = (bb.minX + bb.maxX) / 2, cy0 = (bb.minY + bb.maxY) / 2;
    const maxZoom = W / 0.02;
    const pan = (cx: number, cy: number, zoom: number): View[] => Array.from({ length: FR }, (_, f) => ({ cx: cx + ((f / FR) * W) / 2 / zoom, cy: cy + ((f / FR) * H) / 6 / zoom, zoom }));
    const zoomSeq = (from: number, to: number): View[] => Array.from({ length: FR }, (_, f) => ({ cx: px, cy: py, zoom: from * Math.pow(to / from, f / (FR - 1)) }));
    const gestures: [string, View[]][] = [
      ['全体で移動', pan(cx0, cy0, fit)],
      ['4倍で移動', pan(px, py, fit * 4)],
      ['16倍で移動', pan(px, py, fit * 16)],
      ['いちばんの拡大で移動', pan(px, py, maxZoom)],
      ['拡大', zoomSeq(fit, fit * 64)],
      ['縮小', zoomSeq(fit * 64, fit)],
    ];
    for (const [label, views] of gestures) {
      await tick(`${label}：今の描き方`);
      const tNow: number[] = [];
      r.lineHook = null;
      for (const v of views) { const t = performance.now(); r.draw(v, dpr); sync(); tNow.push(performance.now() - t); }
      await tick(`${label}：A3`);
      const tA: number[] = [], picks: number[] = [], shares: number[] = [];
      let full = 0;
      r.lineHook = a3Hook;
      for (const v of views) {
        const t = performance.now(); r.draw(v, dpr); sync(); tA.push(performance.now() - t);
        picks.push(last.pick); shares.push((last.drawn / Math.max(1, n)) * 100); if (last.full) full++;
      }
      await tick(`${label}：画素を比べています`);
      let diff = 0, compared = 0;
      for (let f = 0; f < views.length; f += 4) {
        r.lineHook = null; r.draw(views[f], dpr); read(A);
        r.lineHook = a3Hook; r.draw(views[f], dpr); read(B);
        diff += differ(A, B); compared++;
      }
      r.lineHook = null;
      rep.gestures.push({
        label, now: stats(tNow), a3: stats(tA), pickMax: r1(Math.max(0, ...picks)),
        share: r1(shares.reduce((a, b) => a + b, 0) / Math.max(1, shares.length)), full, diff, compared,
      });
    }
    // 拡大鏡（線を太く描く小さな枠）：4 か所で今と A3 が同じ画素か
    await tick('拡大鏡で比べています');
    const size = Math.min(W, H) >> 1;
    for (let k = 0; k < 4; k++) {
      const v: View = { cx: px + ((k - 1.5) * 40) / (fit * 16), cy: py + ((k % 2) * 30) / (fit * 16), zoom: fit * 16 * 4 };
      g.clearColor(0, 0, 0, 1); g.clear(g.COLOR_BUFFER_BIT);
      r.lineHook = null; r.drawInset(v, 0, 0, size, size, dpr); read(A);
      g.clearColor(0, 0, 0, 1); g.clear(g.COLOR_BUFFER_BIT);
      r.lineHook = a3Hook; r.drawInset(v, 0, 0, size, size, dpr); read(B);
      rep.magnifier.diff += differ(A, B); rep.magnifier.compared++;
    }
    r.lineHook = null;
    stage('a3-ok', run);
  } catch (e) {
    if (e instanceof Stopped) {
      rep.stopped = STOP_TEXT[ctl.reason ?? 'user'];
    } else {
      rep.error = String((e as Error)?.message ?? e).slice(0, 200);
      ctl.stop('error');
    }
    stage('a3-stop', K2_STOP[ctl.reason ?? 'error'], step);
  } finally {
    // 後片付け：GPU のデータを消し、描画面を閉じる（普段の描画とは別の描画面）。どの止まり方でもここを通る
    try {
      if (r) r.lineHook = null;
      r?.clearScene();
      gl?.getExtension('WEBGL_lose_context')?.loseContext();
      rep.released = !!gl?.isContextLost();
    } catch { /* 後片付けで失敗しても結果は返す */ }
    if (canvas) { canvas.width = 1; canvas.height = 1; }
    live--;
    if (counts) { rep.glMade = counts.made; rep.glFreed = counts.freed; }
    A = null; B = null; r = null; canvas = null; gl = null;
    stage('a3-free', rep.released ? 1 : 0);
  }
  void A; void B;
  rep.liveAfter = live;
  rep.totalMs = Math.round(performance.now() - t00);
  return rep;
}

export function a3ReportText(r: A3Report, lastEndedInCheck: boolean): string {
  const lines = [`■ A3 描き方の比べ（今 ／ A3：画面にかかる線分のひと続きだけを描く）・この起動で ${r.run} 回目`];
  if (r.stopped) lines.push(`途中で止めました：${r.stopped}`);
  if (r.error) lines.push(`調べられませんでした：${r.error}`);
  lines.push(`前回の起動は確かめ用の検査の途中で終わった：${lastEndedInCheck ? 'はい' : 'いいえ'}`);
  lines.push(`画面 ${r.width}×${r.height}・線分 ${r.segments}・A3 の準備 ${r.buildMs} ms・CPU の追加メモリ ${r.cpuKB} KB（ひと続き ${r.runs}、平均 ${r.avgRun} 本、作った回数 ${r.passes}）・GPU の追加 0`);
  lines.push('操作ごと（1 こまの時間 ms：平均／95%／最大）：今 ／ A3・選ぶ時間の最大・描いた割合・全部を描いたこま・今と違う画素（比べたこま）');
  for (const g of r.gestures) {
    lines.push(`- ${g.label}：今 ${g.now.avg}／${g.now.p95}／${g.now.max} ／ A3 ${g.a3.avg}／${g.a3.p95}／${g.a3.max}・選ぶ ${g.pickMax} ms・${g.share}%・全部 ${g.full}・違う画素 ${g.diff}（${g.compared}）`);
  }
  lines.push(`拡大鏡：今と違う画素 ${r.magnifier.diff}（${r.magnifier.compared} か所）`);
  if (!r.released && r.glMade === 0) {
    lines.push(`後片付け：比べる検査はしていません（検査用のデータは作っていません）・閉じていない検査の描画面 ${r.liveAfter}・全体 ${r.totalMs} ms`);
  } else {
    lines.push(`後片付け：${r.released ? '済み（検査用の描画面を閉じた）' : '要確認'}・GPU の部品 作った ${r.glMade}／消した ${r.glFreed}（残りは描画面を閉じて解放）・閉じていない検査の描画面 ${r.liveAfter}・全体 ${r.totalMs} ms`);
  }
  return lines.join('\n');
}
