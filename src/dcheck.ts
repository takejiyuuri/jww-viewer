/**
 * 確かめ用ビルドだけの検査：描画を速くする試作（A3 と「詰めた写し」の使い分け、全体表示の絵の作り置き）を、
 * いま開いている図面で今の描き方と比べる。ふだんの描画・計測・吸着・拡大鏡には触らない。
 * - ふだんとは別の描画面（別の WebGL）を作って調べ、終わったら全部消して描画面も閉じる
 * - 使い分け：A3 を基本にし、A3 が効かず（描く割合 70% 以上）画面が図面の 1/16 より狭ければ詰めた写しを使う（100 万本まで）。
 *   写しは、まず GPU の中で写す形。ひと続きが写す本数の 0.5% を超えたら（暫定の目安。正式な決まりではない）図面の配列から直接詰める形
 *   （円の線分を持たない形の図面では本体側で詰める形）。使い分けで作り直した所は、ひと続き 8,192 で切り替える形でも作り直して時間を比べる
 * - 比べるもの：9 つの操作で、今・A3・詰めた写し・使い分けの 1 こまの時間（平均・95%・最大）、作り直しの回数と時間、
 *   今と違う画素（4 こまに 1 回）、拡大鏡の画素、追加のメモリ（数えた量）
 * - 全体表示の作り置き：同じ表示に戻ったとき（1 回目＝描く＋写す、2 回目から＝置くだけ）と、全体表示のまま動かしたとき（使えないのが正しい）を分ける。今と違う画素、
 *   表示の状態（位置・倍率・レイヤ・線色・画面の大きさ・背景）が 1 つでも変わったら使わないこと、手放したら使わないこと、絵のメモリ
 * - 吸着の索引（詰めた写しが見える線分を選ぶのに使う）は、検査の中だけで作って最後に捨てる。ふだんの吸着の索引とは別のもの
 * - 少しずつ区切って進め、そのたびに「中止」「アプリが裏へ」「別の図面を開いた」「GPU を取り上げられた」を調べ、どの止まり方でも後片付けをする
 * - 図面の名前や中身（座標・文字）は結果に入れない。数と時間だけ
 */
import { Renderer, type View } from './render/renderer.ts';
import type { Scene } from './render/builder.ts';
import { RunCull, strokeMargin } from './proto/runcull.ts';
import { CompactDraw, FullViewCache, type FullViewState } from './proto/fastdraw2.ts';
import { SnapIndex, snapTable } from './measure/snap.ts';
import { K2Control, K2_MAX_FILE_BYTES, overBudgetStop, K2_STOP, type K2StopReason } from './kcheck2.ts';
import { mb, stage } from './stagelog.ts';

export interface DrawCheckInput {
  scene: Scene;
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
  /**
   * 分けて作る形の比べ（D-138 3 の独立試作）：操作ごとに、今の分けて作る形と、範囲を選ぶ所も分ける形・広めに作る・落ち着いてから作る、を比べる。
   * true は PC の作業用（A〜D の 4 通り。操作ごとの今／A3／写し／使い分けの比べは行わない）。
   * 形の名前の並び（例 ['A', 'D']）は確かめ用の画面から（D-139 2：今の分けて作る形と D 方式を iPhone で比べる）。
   * このときは、ふだんの比べもしたうえで、名前の形だけを操作ごとに順番を入れ替えて比べる（先にしたほうが有利にならないように）
   */
  variants?: boolean | readonly string[];
}

/** 分けて作る形の 1 通り（D-138 3） */
export interface SliceVariant {
  key: string;
  label: string;
  /** こまの時間・作る作業をしたこまの作る時間（rebuild）など */
  method: DrawMethod;
  /** 始めた・出来上がった・取りやめた、範囲を選び終えて写す形で作れた回数、選んだ結果作れなかった回数 */
  starts: number;
  done: number;
  cancels: number;
  copyDone: number;
  splitFail: number;
  /** 取りやめた作りかけにそれまで使った時間の合計（ms。無駄になった分） */
  wastedMs: number;
  /** 範囲を選ぶ所に使った 1 こまのいちばん長い時間（ms。分けない形は作り始めるこまの選ぶ時間） */
  selectMax: number;
  /** 出来上がった写しを使ったこまと、その今と違う画素（毎こま比べる） */
  used: number;
  usedDiff: number;
  usedCompared: number;
  /** 作りかけ・古い写しを使ったこま（0 のはず） */
  stale: number;
  /** 作りかけが持つ、ひと続きの表のいちばん大きい長さ（数。1 つ 8 バイト） */
  runsMax: number;
  /** 動きを止めたあと */
  stop: { pending: boolean; done: boolean; frames: number; ms: number; diff: number };
}

interface Frames { avg: number; p95: number; max: number }
export interface DrawMethod {
  frames: Frames;
  /** 写しを作り直した回数と、作り直し 1 回の時間（ms） */
  rebuilt: number;
  rebuild: Frames;
  /** 作り直した（分けて作るときは、作る作業をした）こまの、こま全体の時間（ms。描く・GPU の完了待ちを含む） */
  rebuildFrame: Frames;
  /** 本体側で詰める形で作り直した回数 */
  packed: number;
  /** 図面の配列から直接詰める形で作り直した回数（ひと続きが写す本数の 0.5% を超えたとき。暫定の目安） */
  direct: number;
  /** 今と違う画素（比べたこまの合計）と、比べたこま */
  diff: number;
  compared: number;
  /** どの描き方を何こま使ったか */
  how: Record<string, number>;
  /** 描いた割合（%）の平均 */
  share: number;
}
export interface DrawGesture {
  label: string;
  now: DrawMethod;
  a3: DrawMethod;
  copy: DrawMethod;
  select: DrawMethod;
  /** 使い分け・分けて作る（D-135 の試作）：直接詰める形を何こまかに分けて作り、作っている間は A3 か今で描く */
  sliced?: DrawMethod & SlicedExtra;
}
/** 分けて作る試作の、数と時間の内訳（D-136） */
export interface SlicedExtra {
  jobs: number;
  jobFrames: number;
  /** 直接詰める形を分けて作り始めた・出来上がった・出来上がる前に取りやめた回数と、GPU の中で写す形でそのこまに作れた回数 */
  starts: number;
  done: number;
  cancels: number;
  copyDone: number;
  /** 始めるこまの内訳のいちばん長い値（ms）：範囲を選ぶ（印を付ける・写す形を試す）・置き場の確保 */
  selectMax: number;
  allocMax: number;
  /** 分けて作って出来上がった写しを使ったこまの数と、そのこまの今と違う画素（毎こま比べた） */
  used: number;
  usedDiff: number;
  usedCompared: number;
  /** 作りかけ・古い写しを使ったこま（0 のはず） */
  stale: number;
  /** 動きを止めたあと（上の回数には入れない）：止めたときに作りかけだったか・出来上がったか・要したこま・時間（ms）・出来上がった絵の今と違う画素 */
  stop: { pending: boolean; done: boolean; frames: number; ms: number; diff: number };
}
/** 分けて作る試作の決まった手順の確かめ（D-136）：古い写し・作りかけを使わないこと */
export interface SliceStaleCheck {
  /** 調べられたか（図面の配列が無い・作る範囲に線分が無いときは調べない） */
  ran: boolean;
  note: string;
  /** 1 つめの写しが出来上がったあと、その範囲を覆うと答えたか */
  firstCovers: boolean;
  /** 2 つめを作り始めたあと、1 つめ（古い写し）の範囲を覆わないと答えたか */
  oldRefused: boolean;
  /** 作りかけの間、2 つめの範囲を覆わないと答えたか（こまごと） */
  pendingRefused: boolean;
  /** 取りやめたあと、どちらの範囲も覆わないと答えたか */
  cancelRefused: boolean;
  /** 作り直して出来上がったあと、2 つめの範囲を覆うと答え、その写しで描いた絵の今と違う画素 */
  finalCovers: boolean;
  finalDiff: number;
  /** 2 つめを作るのに要したこま */
  frames: number;
  /** 回数：始めた・出来上がった・取りやめた */
  counts: { starts: number; done: number; cancels: number };
}

export interface FullViewResult {
  nowMs: number;
  firstMs: number;
  againMs: Frames;
  diff: number;
  blitError: number;
  /** 表示の状態を変えたとき：使わなかったか（理由）・作り直した絵の今と違う画素 */
  changes: { label: string; refused: boolean; reason: string; diff: number }[];
  /** 手放したあとは使わないか */
  releasedRefused: boolean;
  bytes: number;
  /** 古い絵を残したまま作り直すときの、いちばん多い量（数えた量） */
  peakKeepOld: number;
  /** 古い絵を先に手放してから作るときの、いちばん多い量 */
  peakFreeFirst: number;
  /** 全体表示のまま動かしたとき：作り置きを使えた回数（同じ表示の状態でないので 0 のはず）と 1 こまの時間（今の描き方） */
  pan: { frames: number; used: number; ms: Frames };
}

export interface DrawReport {
  run: number;
  error?: string;
  stopped?: string;
  width: number;
  height: number;
  segments: number;
  a3: { buildMs: number; cpuKB: number };
  index: { buildMs: number; mb: number };
  copy: { gpuMB: number; capacity: number; cpuKB: number; maxRuns: number; peakMB: number };
  /** 使い分けで作り直した所を、切り替えの目安 2 通りで作り直したときの時間（ms）：本数の 0.5%（暫定）と、ひと続き 8,192 */
  switchRule: { views: number; ratio: { sum: number; max: number; direct: number }; runs8192: { sum: number; max: number; packed: number } } | null;
  gestures: DrawGesture[];
  magnifier: { diff: number; compared: number };
  /** 拡大鏡を分けて作る形で描いたとき：今と違う画素・比べたこま・写しが出来上がった所の数（4 か所のうち） */
  magnifierSliced: { diff: number; compared: number; finished: number };
  sliceStale: SliceStaleCheck | null;
  full: FullViewResult | null;
  /** 分けて作る形の比べ（D-138 3。variants のときだけ）：操作ごと */
  variants?: { label: string; list: SliceVariant[] }[];
  /** 範囲を選ぶ所も分ける形の拡大鏡の比べ（variants のときだけ） */
  magnifierSplit?: { diff: number; compared: number; finished: number };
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

export async function runDrawCheck(input: DrawCheckInput, ctl: K2Control, progress?: (text: string) => void): Promise<DrawReport> {
  const t00 = performance.now();
  const run = ++runs;
  const { dpr } = input;
  const scene = { ...input.scene, lineStyle: input.style, lineDist: input.dist } as Scene;
  const W = Math.max(64, Math.min(input.width, 1290)), H = Math.max(64, Math.min(input.height, 2796));
  const FR = Math.max(4, input.frames ?? 16);
  const rep: DrawReport = {
    run, width: W, height: H, segments: scene.lineColor.length, a3: { buildMs: 0, cpuKB: 0 }, index: { buildMs: 0, mb: 0 },
    copy: { gpuMB: 0, capacity: 0, cpuKB: 0, maxRuns: 0, peakMB: 0 }, switchRule: null, gestures: [], magnifier: { diff: 0, compared: 0 },
    magnifierSliced: { diff: 0, compared: 0, finished: 0 }, sliceStale: null, full: null,
    glMade: 0, glFreed: 0, released: false, liveAfter: 0, totalMs: 0,
  };
  if (input.fileBytes >= K2_MAX_FILE_BYTES) {
    rep.stopped = `大きい図面（${Math.round(mb(input.fileBytes))} MB）なので調べませんでした（150MB 以上の図面では行いません）`;
    return rep;
  }
  { const why = overBudgetStop(input.scene); if (why) { rep.stopped = why; return rep; } }
  stage('dc', run, mb(input.fileBytes));
  let step = 0;
  let canvas: HTMLCanvasElement | null = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  live++;
  let r: Renderer | null = null;
  let gl: WebGL2RenderingContext | null = null;
  let counts: { made: number; freed: number } | null = null;
  let A: Uint8Array | null = null, B: Uint8Array | null = null;
  let comp: CompactDraw | null = null;
  let fv: FullViewCache | null = null;
  let index: SnapIndex | null = null;
  let cull: RunCull | null = null;
  const tick = async (text: string): Promise<void> => {
    progress?.(text);
    await new Promise((res) => setTimeout(res, 0));
    if (document.visibilityState === 'hidden') ctl.stop('hidden');
    if (gl?.isContextLost()) ctl.stop('lost');
    if (ctl.reason) throw new Stopped();
    stage('dc-step', ++step);
  };
  try {
    r = new Renderer(canvas, { check: true });
    gl = (r as unknown as { gl: WebGL2RenderingContext }).gl;
    counts = countGl(gl);
    const g = gl;
    const R = r;
    const one = new Uint8Array(4);
    const sync = (): void => g.readPixels(0, 0, 1, 1, g.RGBA, g.UNSIGNED_BYTE, one);
    R.setBackground(input.background); R.setPalette(input.palette); R.setLayerVisibility(input.layers);
    await tick('今の描き方で送っています');
    R.setScene(scene); sync();
    await tick('A3 の箱を作っています');
    cull = new RunCull(scene);
    rep.a3 = { buildMs: r1(cull.buildMs), cpuKB: Math.round(cull.bytes / 1024) };
    await tick('見える線分を選ぶ索引を作っています');
    {
      // 検査の中だけの索引（何段かの升目）。切り替えは作る間だけ入れ、すぐ元に戻す（ふだんの索引・設定には残さない）
      const keep = { levels: snapTable.levels, curves: snapTable.curves };
      const t = performance.now();
      try {
        snapTable.levels = true; snapTable.curves = false;
        index = new SnapIndex(scene);
      } finally {
        snapTable.levels = keep.levels; snapTable.curves = keep.curves;
      }
      rep.index = { buildMs: r1(performance.now() - t), mb: r1(index.bytes / 1048576) };
    }
    const vao = (R as unknown as { lineVao: WebGLVertexArrayObject | null }).lineVao;
    g.bindVertexArray(vao);
    const src = [1, 2, 3, 4, 5, 6].map((k) => g.getVertexAttrib(k, g.VERTEX_ATTRIB_ARRAY_BUFFER_BINDING) as WebGLBuffer);
    g.bindVertexArray(null);
    comp = new CompactDraw(g, scene, index);
    const C = comp, cullR = cull;
    const n = scene.lineColor.length;
    // 直接詰める形が使う図面の配列（円の線分を持たない形の図面では持っていないので、本体側で詰める形になる）
    const arr = scene.linePos.length / 4 === n
      ? { pos: scene.linePos, color: scene.lineColor, layer: scene.lineLayer, style: input.style, dist: input.dist } : null;
    // 使い分けで作り直した所（あとで切り替えの目安 2 通りで作り直して比べる）
    const rebuiltAt: [number, number, number, number, number][] = [];
    const point = (s: number): void => {
      g.bindBuffer(g.ARRAY_BUFFER, src[0]); g.vertexAttribPointer(1, 4, g.FLOAT, false, 0, s * 16);
      g.bindBuffer(g.ARRAY_BUFFER, src[1]); g.vertexAttribIPointer(2, 1, g.UNSIGNED_SHORT, 0, s * 2);
      g.bindBuffer(g.ARRAY_BUFFER, src[2]); g.vertexAttribIPointer(3, 1, g.UNSIGNED_BYTE, 0, s);
      g.bindBuffer(g.ARRAY_BUFFER, src[3]); g.vertexAttribIPointer(4, 2, g.SHORT, 0, s * 4);
      g.bindBuffer(g.ARRAY_BUFFER, src[4]); g.vertexAttribIPointer(5, 1, g.UNSIGNED_BYTE, 0, s);
      g.bindBuffer(g.ARRAY_BUFFER, src[5]); g.vertexAttribPointer(6, 1, g.FLOAT, false, 0, s * 4);
    };
    // 線分の描き方の差し替え（範囲を描く／写しを描く）。null なら今の描き方
    let runsSel: Uint32Array | null = null;
    let useCopy = false;
    const hook = (): void => {
      if (useCopy) {
        g.bindVertexArray(C.vao);
        if (C.count > 0) g.drawArraysInstanced(g.TRIANGLE_STRIP, 0, 4, C.count);
        return;
      }
      g.bindVertexArray(vao);
      if (!runsSel) { if (n > 0) g.drawArraysInstanced(g.TRIANGLE_STRIP, 0, 4, n); return; }
      for (let k = 0; k < runsSel.length; k += 2) {
        point(runsSel[k]);
        g.drawArraysInstanced(g.TRIANGLE_STRIP, 0, 4, runsSel[k + 1]);
      }
      point(0);
    };
    const none = (): void => { R.lineHook = null; runsSel = null; useCopy = false; };
    const rectOf = (v: View, pad: number, ws = 1, w = W, h = H): [number, number, number, number] => {
      const m = strokeMargin(v.zoom, dpr, ws);
      const hw = (w / 2 / v.zoom) * (1 + pad) + m, hh = (h / 2 / v.zoom) * (1 + pad) + m;
      return [v.cx - hw, v.cy - hh, v.cx + hw, v.cy + hh];
    };
    const sum = (x: Uint32Array): number => x.reduce((s, v, k) => s + (k & 1 ? v : 0), 0);
    const bb = scene.bounds;
    const bw = Math.max(bb.maxX - bb.minX, 1e-6), bh = Math.max(bb.maxY - bb.minY, 1e-6);
    type Use = { drawn: number; how: string; rebuilt: boolean; packed: boolean; direct?: boolean; ms: number; sliceCopy?: boolean };
    const useA3 = (v: View, ws = 1, w = W, h = H): Use => {
      const [x0, y0, x1, y1] = rectOf(v, 0, ws, w, h);
      runsSel = cullR.query(x0, y0, x1, y1); useCopy = false; R.lineHook = hook;
      return { drawn: runsSel ? sum(runsSel) : n, how: runsSel ? 'A3' : '今', rebuilt: false, packed: false, ms: 0 };
    };
    // 詰めた写しだけ（作れなければ A3）
    let copyFail = 0;
    const useOnlyCopy = (v: View): Use => {
      const [x0, y0, x1, y1] = rectOf(v, 0);
      let rebuilt = false, packed = false, direct = false, ms = 0;
      if (!C.covers(x0, y0, x1, y1, v.zoom)) {
        if (copyFail && v.zoom <= copyFail) return useA3(v);
        const [p0, q0, p1, q1] = rectOf(v, 1);
        rebuilt = true;
        const ok = C.buildAuto(p0, q0, p1, q1, v.zoom, src, arr);
        ms = C.lastMs; packed = C.lastHow === '詰める'; direct = C.lastHow === '直接';
        rep.copy.maxRuns = Math.max(rep.copy.maxRuns, C.runCount);
        if (!ok) { copyFail = v.zoom; const u = useA3(v); return { ...u, rebuilt, ms }; }
        copyFail = 0;
      }
      useCopy = true; runsSel = null; R.lineHook = hook;
      return { drawn: C.count, how: '写し', rebuilt, packed, direct, ms };
    };
    // 使い分け：写しが覆っていればそのまま。覆っていなければ A3。A3 が効かず画面が図面の 1/16 より狭ければ写しを作る
    let selFail = 0;
    const useSelect = (v: View, ws = 1, w = W, h = H): Use => {
      const [x0, y0, x1, y1] = rectOf(v, 0, ws, w, h);
      if (C.covers(x0, y0, x1, y1, v.zoom)) { useCopy = true; runsSel = null; R.lineHook = hook; return { drawn: C.count, how: '写し', rebuilt: false, packed: false, ms: 0 }; }
      const q = cullR.query(x0, y0, x1, y1);
      if (q) { runsSel = q; useCopy = false; R.lineHook = hook; return { drawn: sum(q), how: 'A3', rebuilt: false, packed: false, ms: 0 }; }
      if ((x1 - x0) * (y1 - y0) * 16 < bw * bh && !(selFail && v.zoom <= selFail)) {
        const [p0, q0, p1, q1] = rectOf(v, 1, ws, w, h);
        const ok = C.buildAuto(p0, q0, p1, q1, v.zoom, src, arr);
        rep.copy.maxRuns = Math.max(rep.copy.maxRuns, C.runCount);
        if (rebuiltAt.length < 64) rebuiltAt.push([p0, q0, p1, q1, v.zoom]);
        if (ok) { selFail = 0; useCopy = true; runsSel = null; R.lineHook = hook; return { drawn: C.count, how: '写し', rebuilt: true, packed: C.lastHow === '詰める', direct: C.lastHow === '直接', ms: C.lastMs }; }
        selFail = v.zoom;
      }
      none();
      return { drawn: n, how: '今', rebuilt: false, packed: false, ms: 0 };
    };
    // 使い分け・分けて作る（D-135 の試作）。写しが覆っていればそのまま。作りかけが覆う間は 1 こまに SLICE_MS ほど進め、
    // そのこまは A3（効かなければ今の描き方）で描く。直接詰める形が要るときだけ分ける（GPU の中で写す形はそのこまで作る）
    const SLICE_MS = 4;
    let slFail = 0, jobs = 0, jobFrames = 0, stale = 0, selectMax = 0, allocMax = 0;
    // 分けて作って出来上がった写しの番号（その写しを使ったこまを毎こま比べる）
    let slicedSerial = -1;
    const fallback = (x0: number, y0: number, x1: number, y1: number, built: boolean, ms: number): Use => {
      const q = cullR.query(x0, y0, x1, y1);
      if (q) { runsSel = q; useCopy = false; R.lineHook = hook; return { drawn: sum(q), how: 'A3', rebuilt: built, packed: false, direct: built, ms }; }
      none();
      return { drawn: n, how: '今', rebuilt: built, packed: false, direct: built, ms };
    };
    const copyUse = (x0: number, y0: number, x1: number, y1: number, zoom: number, built: boolean, ms: number, direct: boolean): Use => {
      // 作りかけ・古い写し（この表示を覆わない写し）を使っていないか（0 のはず）
      if (C.pending || !C.covers(x0, y0, x1, y1, zoom)) stale++;
      useCopy = true; runsSel = null; R.lineHook = hook;
      return { drawn: C.count, how: '写し', rebuilt: built, packed: false, direct, ms, sliceCopy: C.serial === slicedSerial };
    };
    const step = (): { done: boolean; ms: number } => {
      const t = performance.now();
      const done = C.stepSliced(SLICE_MS);
      if (done) { jobs++; jobFrames = Math.max(jobFrames, C.jobFrames); slicedSerial = C.serial; }
      return { done, ms: performance.now() - t };
    };
    // 画素を比べたあと同じ表示でもう一度呼ばれたときは、作りかけを進めずに同じ描き方へ戻すだけにする（時間の数え方を変えないため）
    let slLast: View | null = null, slLastHow = '';
    const useSelectSliced = (v: View, ws = 1, w = W, h = H): Use => {
      const [x0, y0, x1, y1] = rectOf(v, 0, ws, w, h);
      if (v === slLast) {
        if (slLastHow === '写し') return copyUse(x0, y0, x1, y1, v.zoom, false, 0, false);
        if (slLastHow === 'A3') return fallback(x0, y0, x1, y1, false, 0);
        none();
        return { drawn: n, how: '今', rebuilt: false, packed: false, ms: 0 };
      }
      const u = useSelectSlicedNew(v, x0, y0, x1, y1, ws, w, h);
      slLast = v; slLastHow = u.how;
      return u;
    };
    const useSelectSlicedNew = (v: View, x0: number, y0: number, x1: number, y1: number, ws: number, w: number, h: number): Use => {
      if (C.covers(x0, y0, x1, y1, v.zoom)) { C.cancelJob(); return copyUse(x0, y0, x1, y1, v.zoom, false, 0, false); }
      if (C.pendingCovers(x0, y0, x1, y1, v.zoom)) {
        const r = step();
        return r.done ? copyUse(x0, y0, x1, y1, v.zoom, true, r.ms, true) : fallback(x0, y0, x1, y1, true, r.ms);
      }
      C.cancelJob();
      const q = cullR.query(x0, y0, x1, y1);
      if (q) { runsSel = q; useCopy = false; R.lineHook = hook; return { drawn: sum(q), how: 'A3', rebuilt: false, packed: false, ms: 0 }; }
      if ((x1 - x0) * (y1 - y0) * 16 < bw * bh && !(slFail && v.zoom <= slFail)) {
        const [p0, q0, p1, q1] = rectOf(v, 1, ws, w, h);
        const t = performance.now();
        const how = C.startSliced(p0, q0, p1, q1, v.zoom, src, arr);
        selectMax = Math.max(selectMax, C.lastStart.select); allocMax = Math.max(allocMax, C.lastStart.alloc);
        rep.copy.maxRuns = Math.max(rep.copy.maxRuns, C.runCount);
        if (how === 'done') { jobs++; jobFrames = Math.max(jobFrames, 1); slFail = 0; return copyUse(x0, y0, x1, y1, v.zoom, true, performance.now() - t, false); }
        if (how === 'fail') slFail = v.zoom;
        else {
          slFail = 0;
          const r = step();
          const ms = performance.now() - t;
          return r.done ? copyUse(x0, y0, x1, y1, v.zoom, true, ms, true) : fallback(x0, y0, x1, y1, true, ms);
        }
      }
      none();
      return { drawn: n, how: '今', rebuilt: false, packed: false, ms: 0 };
    };
    A = new Uint8Array(W * H * 4); B = new Uint8Array(W * H * 4);
    const AA = A, BB = B;
    const read = (into: Uint8Array): void => g.readPixels(0, 0, W, H, g.RGBA, g.UNSIGNED_BYTE, into);
    const differ = (a: Uint8Array, b: Uint8Array): number => {
      let d = 0;
      for (let q = 0; q < a.length; q += 4) if (a[q] !== b[q] || a[q + 1] !== b[q + 1] || a[q + 2] !== b[q + 2]) d++;
      return d;
    };
    const fit = Math.min(W / bw, H / bh) * 0.94;
    const lp = scene.linePos;
    const i37 = Math.floor(n * 0.37);
    const px = n ? lp[i37 * 4] : (bb.minX + bb.maxX) / 2, py = n ? lp[i37 * 4 + 1] : (bb.minY + bb.maxY) / 2;
    const v0: View = { cx: (bb.minX + bb.maxX) / 2, cy: (bb.minY + bb.maxY) / 2, zoom: fit };
    const z = fit;
    const ease = (k: number): number => k / (FR - 1);
    const half = Math.floor(FR / 2);
    const seq = (f: (k: number) => View): View[] => Array.from({ length: FR }, (_, k) => f(k));
    const gestures: [string, View[]][] = [
      ['全体で移動', seq((k) => ({ cx: v0.cx + (W * 0.3 * ease(k)) / z, cy: v0.cy, zoom: z }))],
      ['拡大', seq((k) => ({ cx: v0.cx + (px - v0.cx) * ease(k), cy: v0.cy + (py - v0.cy) * ease(k), zoom: z * Math.pow(16, ease(k)) }))],
      ['縮小', seq((k) => ({ cx: px + (v0.cx - px) * ease(k), cy: py + (v0.cy - py) * ease(k), zoom: (z * 16) / Math.pow(16, ease(k)) }))],
      ['4倍で移動', seq((k) => ({ cx: px + (W * 0.6 * ease(k)) / (z * 4), cy: py + (H * 0.2 * ease(k)) / (z * 4), zoom: z * 4 }))],
      ['16倍で移動', seq((k) => ({ cx: px + (W * 0.6 * ease(k)) / (z * 16), cy: py + (H * 0.2 * ease(k)) / (z * 16), zoom: z * 16 }))],
      ['速く移動（16倍）', seq((k) => ({ cx: px + (W * 0.5 * k) / (z * 16), cy: py + (H * 0.1 * k) / (z * 16), zoom: z * 16 }))],
      ['向きを変える（16倍）', seq((k) => {
        const s = (W * 0.4) / (z * 16);
        const x = k < half ? k * s : (half - (k - half)) * s;
        const y = k < half ? 0 : (k - half) * ((H * 0.3) / (z * 16));
        return { cx: px + x, cy: py + y, zoom: z * 16 };
      })],
      ['続けて拡大縮小', seq((k) => ({ cx: px, cy: py, zoom: z * 8 * Math.pow(8, 0.5 - 0.5 * Math.cos((k / (FR - 1)) * Math.PI * 4)) }))],
      ['速く拡大縮小', seq((k) => ({ cx: px + ((k % 3) * W * 0.05) / (z * 16), cy: py, zoom: z * (k % 2 ? 64 : 4) }))],
    ];
    let slUsed = 0, slUsedDiff = 0, slUsedCompared = 0;
    // 動きを止めたとき：最後の表示のまま、作りかけが出来上がるまで（最大 400 こま）描き続ける
    const stopAndFinish = async (last: View): Promise<SlicedExtra['stop']> => {
      const res = { pending: C.pending, done: false, frames: 0, ms: 0, diff: 0 };
      if (!res.pending) return res;
      const t = performance.now();
      let u: Use | null = null;
      for (let k = 0; k < 400; k++) {
        const v = { ...last };
        u = useSelectSliced(v); R.draw(v, dpr); sync();
        res.frames++;
        if (!C.pending) break;
        if (k % 16 === 15) await tick('動きを止めたあと、写しが出来上がるのを待っています');
      }
      res.ms = r1(performance.now() - t);
      res.done = !C.pending && !!u && u.how === '写し';
      read(BB); none(); R.draw(last, dpr); read(AA); res.diff = differ(AA, BB);
      return res;
    };
    const measure = async (label: string, views: View[], use: (v: View) => Use, reset: () => void, check: boolean): Promise<DrawMethod> => {
      reset();
      const tt: number[] = [], tr: number[] = [], tf: number[] = [], how: Record<string, number> = {};
      let rebuilt = 0, packed = 0, direct = 0, diff = 0, compared = 0, drawn = 0;
      slUsed = 0; slUsedDiff = 0; slUsedCompared = 0;
      for (let k = 0; k < views.length; k++) {
        const v = views[k];
        const t0 = performance.now(); const c = use(v); R.draw(v, dpr); sync(); tt.push(performance.now() - t0);
        drawn += c.drawn; how[c.how] = (how[c.how] ?? 0) + 1;
        if (c.rebuilt) { rebuilt++; tr.push(c.ms); tf.push(tt[tt.length - 1]); if (c.packed) packed++; if (c.direct) direct++; }
        if (c.sliceCopy) slUsed++;
        // 分けて作って出来上がった写しを使ったこまは、毎こま比べる（D-136）
        if (check && (k % 4 === 0 || k === views.length - 1 || c.sliceCopy)) {
          read(BB); none(); R.draw(v, dpr); read(AA);
          const d = differ(AA, BB);
          diff += d; compared++;
          if (c.sliceCopy) { slUsedDiff += d; slUsedCompared++; }
          use(v);
        }
        if (k % 4 === 3) await tick(`${label}（${k + 1}/${views.length}）`);
      }
      none();
      return { frames: stats(tt), rebuilt, rebuild: stats(tr), rebuildFrame: stats(tf), packed, direct, diff, compared, how, share: r1((drawn / views.length / Math.max(1, n)) * 100) };
    };
    // ---------- 分けて作る形の比べ（D-138 3 の独立試作。D-139 で A（今）と D を確かめ用の画面からも） ----------
    type VCfg = { key: string; label: string; split: boolean; pad: number; settle: boolean };
    const VARIANTS: VCfg[] = [
      { key: 'A', label: '今の分けて作る（範囲を選ぶ所は作り始めるこまで）', split: false, pad: 1, settle: false },
      { key: 'B', label: '範囲を選ぶ所も分ける', split: true, pad: 1, settle: false },
      { key: 'C', label: '範囲も分ける＋広めに作る（画面の 5 倍の幅）', split: true, pad: 2, settle: false },
      { key: 'D', label: '範囲も分ける＋落ち着いてから作り始める', split: true, pad: 1, settle: true },
    ];
    const runVariant = async (label: string, views: View[], cfg: VCfg): Promise<SliceVariant> => {
      C.reset(); C.cancelJob();
      C.sliceCount = { starts: 0, done: 0, cancels: 0, copyDone: 0 }; C.splitCount = { copyDone: 0, fail: 0 };
      let fail = 0, prev: View | null = null, wasted = 0, vStale = 0, selMax = 0, serialV = -1, runsMax = 0;
      let last: View | null = null, lastHow = '';
      const startFn = (p0: number, q0: number, p1: number, q1: number, zm: number): 'done' | 'started' | 'fail' =>
        (cfg.split ? C.startSplit(p0, q0, p1, q1, zm, src, arr) : C.startSliced(p0, q0, p1, q1, zm, src, arr));
      const cancel = (): void => { if (C.pending) { wasted += C.jobMs; C.cancelJob(); } };
      const asCopy = (x0: number, y0: number, x1: number, y1: number, zoom: number, built: boolean, ms: number): Use => {
        if (C.pending || !C.covers(x0, y0, x1, y1, zoom)) vStale++;
        useCopy = true; runsSel = null; R.lineHook = hook;
        return { drawn: C.count, how: '写し', rebuilt: built, packed: false, direct: built, ms, sliceCopy: C.serial === serialV };
      };
      // 作る作業を 1 こま分進める。出来上がれば写しで、まだなら A3（効かなければ今）で描く
      const advance = (v: View, x0: number, y0: number, x1: number, y1: number, t: number): Use => {
        const f0 = C.splitCount.fail;
        const done = C.stepSliced(SLICE_MS);
        runsMax = Math.max(runsMax, C.pendingRuns);
        if (cfg.split) selMax = Math.max(selMax, C.lastSelectStep);
        const ms = performance.now() - t;
        if (done) { serialV = C.serial; return asCopy(x0, y0, x1, y1, v.zoom, true, ms); }
        if (C.splitCount.fail > f0) fail = v.zoom;
        return fallback(x0, y0, x1, y1, true, ms);
      };
      const useV = (v: View, ws = 1, w = W, h = H): Use => {
        const [x0, y0, x1, y1] = rectOf(v, 0, ws, w, h);
        if (v === last) {
          if (lastHow === '写し') return asCopy(x0, y0, x1, y1, v.zoom, false, 0);
          if (lastHow === 'A3') return fallback(x0, y0, x1, y1, false, 0);
          none(); return { drawn: n, how: '今', rebuilt: false, packed: false, ms: 0 };
        }
        const settled = !prev || (Math.abs(v.cx - prev.cx) * v.zoom < w * 0.1 && Math.abs(v.cy - prev.cy) * v.zoom < h * 0.1
          && Math.max(v.zoom / prev.zoom, prev.zoom / v.zoom) < 1.1);
        prev = v;
        const u = ((): Use => {
          if (C.covers(x0, y0, x1, y1, v.zoom)) { cancel(); return asCopy(x0, y0, x1, y1, v.zoom, false, 0); }
          if (C.pendingCovers(x0, y0, x1, y1, v.zoom)) return advance(v, x0, y0, x1, y1, performance.now());
          cancel();
          const q = cullR.query(x0, y0, x1, y1);
          if (q) { runsSel = q; useCopy = false; R.lineHook = hook; return { drawn: sum(q), how: 'A3', rebuilt: false, packed: false, ms: 0 }; }
          if ((x1 - x0) * (y1 - y0) * 16 < bw * bh && !(fail && v.zoom <= fail) && (!cfg.settle || settled)) {
            const [p0, q0, p1, q1] = rectOf(v, cfg.pad, ws, w, h);
            const t = performance.now();
            const how = startFn(p0, q0, p1, q1, v.zoom);
            selMax = Math.max(selMax, C.lastStart.select);
            if (how === 'done') { serialV = C.serial; return asCopy(x0, y0, x1, y1, v.zoom, true, performance.now() - t); }
            if (how === 'fail') fail = v.zoom;
            else { fail = 0; return advance(v, x0, y0, x1, y1, t); }
          }
          none();
          return { drawn: n, how: '今', rebuilt: false, packed: false, ms: 0 };
        })();
        last = v; lastHow = u.how;
        return u;
      };
      const method = await measure(`${label}：${cfg.key}`, views, (v) => useV(v), () => {}, true);
      const used = slUsed, usedDiff = slUsedDiff, usedCompared = slUsedCompared;
      const sc = { ...C.sliceCount }, sp = { ...C.splitCount };
      // 動きを止めたあと：最後の表示のまま、出来上がるまで（最大 400 こま）
      const stop = { pending: C.pending, done: false, frames: 0, ms: 0, diff: 0 };
      const lastV = views[views.length - 1];
      if (stop.pending || !C.covers(...rectOf(lastV, 0), lastV.zoom)) {
        const t = performance.now();
        let u: Use | null = null;
        for (let k = 0; k < 400; k++) {
          const vv = { ...lastV };
          u = useV(vv); R.draw(vv, dpr); sync();
          stop.frames++;
          if (!C.pending) break;
          if (k % 16 === 15) await tick(`${label}：${cfg.key} 動きを止めたあと`);
        }
        stop.ms = r1(performance.now() - t);
        stop.done = !C.pending && !!u && u.how === '写し';
        read(BB); none(); R.draw(lastV, dpr); read(AA); stop.diff = differ(AA, BB);
      }
      cancel();
      return {
        key: cfg.key, label: cfg.label, method, starts: sc.starts, done: sc.done, cancels: sc.cancels, copyDone: sc.copyDone + sp.copyDone,
        splitFail: sp.fail, wastedMs: r1(wasted), selectMax: r1(selMax), used, usedDiff, usedCompared, stale: vStale, runsMax, stop,
      };
    };
    // C（広めに作る）は D-139 で不採用。PC の作業用の 4 通りの比べにだけ残す（記録のため）
    const vList = input.variants === true ? VARIANTS
      : Array.isArray(input.variants) ? VARIANTS.filter((c) => (input.variants as readonly string[]).includes(c.key) && c.key !== 'C') : [];
    const vSwap = Array.isArray(input.variants);
    if (vList.length) {
      rep.variants = [];
      let gi = 0;
      for (const [label, views] of gestures) {
        const list: SliceVariant[] = [];
        // 確かめ用の画面からのときは、操作ごとに順番を入れ替える（1 つめの操作は A→D、2 つめは D→A …）。結果は A・D の順に並べる
        const order = vSwap && gi++ % 2 ? [...vList].reverse() : vList;
        for (const cfg of order) {
          await tick(`${label}：分けて作る形 ${cfg.key}`);
          list.push(await runVariant(label, views, cfg));
        }
        list.sort((a, b) => vList.findIndex((c) => c.key === a.key) - vList.findIndex((c) => c.key === b.key));
        rep.variants.push({ label, list });
      }
      // 範囲を選ぶ所も分ける形で、拡大鏡の 4 か所を今と比べる（1 こまめと出来上がったこま）
      await tick('拡大鏡で比べています（範囲も分ける）');
      const size = Math.min(W, H) >> 1;
      const ms = { diff: 0, compared: 0, finished: 0 };
      for (let k = 0; k < 4; k++) {
        const v: View = { cx: px + ((k - 1.5) * 40) / (fit * 16), cy: py + ((k % 2) * 30) / (fit * 16), zoom: fit * 16 * 4 };
        g.clearColor(0, 0, 0, 1); g.clear(g.COLOR_BUFFER_BIT);
        none(); R.drawInset(v, 0, 0, size, size, dpr); read(AA);
        C.reset(); C.cancelJob();
        const [x0, y0, x1, y1] = rectOf(v, 0, 1.6, size, size);
        const [p0, q0, p1, q1] = rectOf(v, 1, 1.6, size, size);
        let how = C.startSplit(p0, q0, p1, q1, v.zoom, src, arr);
        for (let f = 0; f < 400; f++) {
          g.clearColor(0, 0, 0, 1); g.clear(g.COLOR_BUFFER_BIT);
          if (how === 'started' && C.stepSliced(SLICE_MS)) how = 'done';
          if (how === 'done' && C.covers(x0, y0, x1, y1, v.zoom)) { useCopy = true; runsSel = null; R.lineHook = hook; } else fallback(x0, y0, x1, y1, false, 0);
          R.drawInset(v, 0, 0, size, size, dpr); read(BB);
          if (f === 0 || !C.pending) { ms.diff += differ(AA, BB); ms.compared++; }
          if (!C.pending) break;
        }
        if (how === 'done') ms.finished++;
        none();
      }
      rep.magnifierSplit = ms;
    }
    for (const [label, views] of gestures) {
      if (input.variants === true) break;
      await tick(`${label}：今の描き方`);
      const now = await measure(`${label}：今`, views, () => { none(); return { drawn: n, how: '今', rebuilt: false, packed: false, ms: 0 }; }, () => {}, false);
      await tick(`${label}：A3`);
      const a3 = await measure(`${label}：A3`, views, (v) => useA3(v), () => {}, true);
      await tick(`${label}：詰めた写し`);
      const copy = await measure(`${label}：詰めた写し`, views, useOnlyCopy, () => { C.reset(); copyFail = 0; }, true);
      await tick(`${label}：使い分け`);
      const select = await measure(`${label}：使い分け`, views, (v) => useSelect(v), () => { C.reset(); selFail = 0; }, true);
      await tick(`${label}：使い分け（分けて作る）`);
      jobs = 0; jobFrames = 0; stale = 0; selectMax = 0; allocMax = 0;
      const sl = await measure(`${label}：使い分け（分けて作る）`, views, (v) => useSelectSliced(v), () => { C.reset(); C.cancelJob(); slFail = 0; slLast = null; C.sliceCount = { starts: 0, done: 0, cancels: 0, copyDone: 0 }; }, true);
      const used = slUsed, usedDiff = slUsedDiff, usedCompared = slUsedCompared;
      // 回数は操作の間だけ（止めたあとの分は stop に分けて書く）
      const sc = { ...C.sliceCount };
      await tick(`${label}：動きを止めたあと`);
      const stop = await stopAndFinish(views[views.length - 1]);
      C.cancelJob();
      rep.gestures.push({ label, now, a3, copy, select, sliced: {
        ...sl, jobs, jobFrames, starts: sc.starts, done: sc.done, cancels: sc.cancels, copyDone: sc.copyDone,
        selectMax: r1(selectMax), allocMax: r1(allocMax), used, usedDiff, usedCompared, stale, stop,
      } });
    }
    rep.copy.gpuMB = r1(C.gpuBytes / 1048576); rep.copy.capacity = C.capacity; rep.copy.cpuKB = Math.round(C.cpuBytes / 1024);
    // 切り替えの目安の比べ：使い分けで作り直した所を、本数の 0.5%（暫定）と、ひと続き 8,192 の 2 通りで作り直して時間を測る
    if (rebuiltAt.length) {
      await tick('切り替えの目安を比べています');
      const sr = { views: rebuiltAt.length, ratio: { sum: 0, max: 0, direct: 0 }, runs8192: { sum: 0, max: 0, packed: 0 } };
      for (let k = 0; k < rebuiltAt.length; k++) {
        const [p0, q0, p1, q1, zm] = rebuiltAt[k];
        C.reset(); C.buildAuto(p0, q0, p1, q1, zm, src, arr); sync();
        sr.ratio.sum += C.lastMs; sr.ratio.max = Math.max(sr.ratio.max, C.lastMs); if (C.lastHow === '直接') sr.ratio.direct++;
        C.reset(); C.build(p0, q0, p1, q1, zm, src); sync();
        sr.runs8192.sum += C.lastMs; sr.runs8192.max = Math.max(sr.runs8192.max, C.lastMs); if (C.lastHow === '詰める') sr.runs8192.packed++;
        if (k % 4 === 3) await tick(`切り替えの目安を比べています（${k + 1}/${rebuiltAt.length}）`);
      }
      sr.ratio.sum = r1(sr.ratio.sum); sr.ratio.max = r1(sr.ratio.max); sr.runs8192.sum = r1(sr.runs8192.sum); sr.runs8192.max = r1(sr.runs8192.max);
      rep.switchRule = sr;
      C.reset();
    }
    rep.copy.peakMB = r1(C.peakBytes / 1048576);
    // 拡大鏡（線を太く描く小さな枠）：4 か所で、使い分けで描いても今と同じ画素か
    await tick('拡大鏡で比べています');
    const size = Math.min(W, H) >> 1;
    for (let k = 0; k < 4; k++) {
      const v: View = { cx: px + ((k - 1.5) * 40) / (fit * 16), cy: py + ((k % 2) * 30) / (fit * 16), zoom: fit * 16 * 4 };
      g.clearColor(0, 0, 0, 1); g.clear(g.COLOR_BUFFER_BIT);
      none(); R.drawInset(v, 0, 0, size, size, dpr); read(AA);
      g.clearColor(0, 0, 0, 1); g.clear(g.COLOR_BUFFER_BIT);
      C.reset(); selFail = 0;
      useSelect(v, 1.6, size, size); R.drawInset(v, 0, 0, size, size, dpr); read(BB);
      none();
      rep.magnifier.diff += differ(AA, BB); rep.magnifier.compared++;
    }
    // 拡大鏡を分けて作る形で：4 か所で、作りかけのこま（A3 か今）と出来上がった写しのこまを今と比べる（D-136）
    await tick('拡大鏡で比べています（分けて作る）');
    for (let k = 0; k < 4; k++) {
      const v: View = { cx: px + ((k - 1.5) * 40) / (fit * 16), cy: py + ((k % 2) * 30) / (fit * 16), zoom: fit * 16 * 4 };
      g.clearColor(0, 0, 0, 1); g.clear(g.COLOR_BUFFER_BIT);
      none(); R.drawInset(v, 0, 0, size, size, dpr); read(AA);
      C.reset(); C.cancelJob(); slFail = 0; slLast = null;
      let u: Use | null = null;
      for (let f = 0; f < 400; f++) {
        const vf = { ...v };
        g.clearColor(0, 0, 0, 1); g.clear(g.COLOR_BUFFER_BIT);
        u = useSelectSliced(vf, 1.6, size, size); R.drawInset(vf, 0, 0, size, size, dpr); read(BB);
        // 1 こまめと、出来上がったこま（作りかけが無くなったこま）を比べる
        if (f === 0 || !C.pending) { rep.magnifierSliced.diff += differ(AA, BB); rep.magnifierSliced.compared++; }
        if (!C.pending) break;
      }
      if (u && u.how === '写し') rep.magnifierSliced.finished++;
      none();
    }
    // 古い写し・作りかけを使わないことの確かめ（D-136）。直接詰める形を必ず通すため、切り替えの目安を 0 にして始める
    await tick('古い写し・作りかけを使わないか確かめています');
    {
      const sc: SliceStaleCheck = {
        ran: false, note: '', firstCovers: false, oldRefused: false, pendingRefused: true, cancelRefused: false,
        finalCovers: false, finalDiff: -1, frames: 0, counts: { starts: 0, done: 0, cancels: 0 },
      };
      const vA: View = { cx: px, cy: py, zoom: fit * 16 };
      const vB: View = { cx: px + (W * 1.5) / (fit * 16), cy: py + (H * 0.5) / (fit * 16), zoom: fit * 16 };
      const [a0, b0, a1, b1] = rectOf(vA, 0), [c0, d0, c1, d1] = rectOf(vB, 0);
      const [pa0, qa0, pa1, qa1] = rectOf(vA, 1), [pb0, qb0, pb1, qb1] = rectOf(vB, 1);
      C.reset(); C.cancelJob(); C.sliceCount = { starts: 0, done: 0, cancels: 0, copyDone: 0 };
      const finish = (): number => { let f = 0; while (C.pending && f < 100000) { C.stepSliced(SLICE_MS); f++; } return f; };
      if (!arr) sc.note = '図面の配列が無い（円の線分を持たない形）ので直接詰める形は使わない';
      else if (C.startSliced(pa0, qa0, pa1, qa1, vA.zoom, src, arr, 0) !== 'started') sc.note = '1 つめの範囲で分けて作る形にならなかった（線分が無いなど）';
      else {
        finish(); sync();
        sc.firstCovers = C.covers(a0, b0, a1, b1, vA.zoom);
        if (C.startSliced(pb0, qb0, pb1, qb1, vB.zoom, src, arr, 0) !== 'started') sc.note = '2 つめの範囲で分けて作る形にならなかった';
        else {
          sc.ran = true;
          sc.oldRefused = !C.covers(a0, b0, a1, b1, vA.zoom);
          // 途中まで（印の 1 語＝32 本分だけ）進めて、作りかけの間は覆わないと答えるか。そのあと取りやめる
          C.stepSliced(SLICE_MS, 1);
          if (!C.pending) sc.note = '2 つめが 1 語で出来上がった（小さすぎて途中を調べられない）';
          if (C.covers(c0, d0, c1, d1, vB.zoom) && C.pending) sc.pendingRefused = false;
          C.cancelJob();
          sc.cancelRefused = !C.covers(a0, b0, a1, b1, vA.zoom) && !C.covers(c0, d0, c1, d1, vB.zoom) && !C.pending;
          C.startSliced(pb0, qb0, pb1, qb1, vB.zoom, src, arr, 0);
          let f = 0;
          // 作り直しは 1 こまに印の 64 語ずつ進めて、毎回「作りかけの間は覆わない」を確かめる
          while (C.pending && f < 100000) {
            if (C.covers(c0, d0, c1, d1, vB.zoom)) sc.pendingRefused = false;
            C.stepSliced(SLICE_MS, 64); f++;
          }
          sc.frames = f;
          sc.finalCovers = C.covers(c0, d0, c1, d1, vB.zoom);
          none(); R.draw(vB, dpr); read(AA);
          useCopy = true; runsSel = null; R.lineHook = hook; R.draw(vB, dpr); read(BB); none();
          sc.finalDiff = differ(AA, BB);
        }
      }
      sc.counts = { starts: C.sliceCount.starts, done: C.sliceCount.done, cancels: C.sliceCount.cancels };
      rep.sliceStale = sc;
      C.reset(); C.cancelJob();
    }
    // 写しはここで捨てる（全体表示の作り置きの検査と同時に持たない）
    C.release(); comp = null;
    index = null; cull = null;
    // ---- 全体表示の作り置き ----
    await tick('全体表示の作り置きを調べています');
    fv = new FullViewCache(g);
    const F = fv;
    const st0: FullViewState = { drawing: `check-${run}`, view: { ...v0 }, width: W, height: H, dpr, layers: input.layers, palette: input.palette, background: input.background };
    none();
    let t = performance.now(); R.draw(v0, dpr); sync(); const nowMs = performance.now() - t;
    read(AA);
    t = performance.now(); F.capture(R, st0); sync(); const firstMs = performance.now() - t;
    const again: number[] = [];
    for (let k = 0; k < 5; k++) { t = performance.now(); F.show(st0); sync(); again.push(performance.now() - t); }
    read(BB);
    const full: FullViewResult = {
      nowMs: r1(nowMs), firstMs: r1(firstMs), againMs: stats(again), diff: differ(AA, BB), blitError: F.blitError, changes: [],
      releasedRefused: false, bytes: F.bytes, peakKeepOld: F.bytes * 2, peakFreeFirst: F.bytes, pan: { frames: 0, used: 0, ms: stats([]) },
    };
    rep.full = full;
    // 全体表示のまま動かしたとき：表示の位置が変わるので作り置きは使えない（使えたら要確認）。そのときの 1 こまの時間（今の描き方）
    {
      await tick('作り置き：全体表示のまま動かす');
      const pt: number[] = [];
      for (let k = 1; k <= 8; k++) {
        const v: View = { cx: v0.cx + (W * 0.02 * k) / fit, cy: v0.cy, zoom: fit };
        const s: FullViewState = { ...st0, view: v };
        const tp = performance.now();
        if (F.show(s)) full.pan.used++;
        else R.draw(v, dpr);
        sync(); pt.push(performance.now() - tp);
      }
      full.pan.frames = pt.length; full.pan.ms = stats(pt);
    }
    // 表示の状態を 1 つずつ変えて、古い絵を使わないこと、作り直した絵が今と同じ画素であることを確かめる
    const otherLayers = input.layers.slice(); { const k = otherLayers.findIndex((x) => x !== 0); if (k >= 0) otherLayers[k] = 0; else otherLayers[0] = 1; }
    const otherPalette = input.palette.slice(); for (let q = 4; q < Math.min(otherPalette.length, 4 * 64); q += 4) otherPalette[q] = 255 - otherPalette[q];
    const changes: [string, FullViewState][] = [
      ['1 画素動かした', { ...st0, view: { ...v0, cx: v0.cx + 1 / fit } }],
      ['倍率を変えた', { ...st0, view: { ...v0, zoom: fit * 1.25 } }],
      ['レイヤを 1 つ隠した', { ...st0, layers: otherLayers }],
      ['線色を変えた', { ...st0, palette: otherPalette }],
      ['画面の大きさが変わった（縦横を入れ替えた）', { ...st0, width: H, height: W }],
      ['背景を変えた', { ...st0, background: [1 - input.background[0], 1 - input.background[1], 1 - input.background[2]] }],
      ['別の図面', { ...st0, drawing: `check-${run}-other` }],
    ];
    for (const [label, s] of changes) {
      await tick(`作り置き：${label}`);
      F.capture(R, st0);
      const refused = !F.show(s);
      const reason = F.missed ?? '';
      // 作り直した絵が、その状態を今の描き方で描いたのと同じか（画面の大きさは同じ描画面の中で調べるので、元の大きさのまま）
      let diff = 0;
      if (s.width === W && s.height === H) {
        R.setLayerVisibility(s.layers); R.setPalette(s.palette); R.setBackground(s.background);
        none(); R.draw(s.view, dpr); read(AA);
        F.capture(R, s, true); F.show(s); read(BB);
        diff = differ(AA, BB);
        R.setLayerVisibility(input.layers); R.setPalette(input.palette); R.setBackground(input.background);
      }
      full.changes.push({ label, refused, reason, diff });
    }
    await tick('作り置き：手放したあと');
    F.capture(R, st0);
    F.release();
    full.releasedRefused = !F.show(st0) && F.missed === '作っていない';
    stage('dc-ok', run);
  } catch (e) {
    if (e instanceof Stopped) {
      rep.stopped = STOP_TEXT[ctl.reason ?? 'user'];
    } else {
      rep.error = String((e as Error)?.message ?? e).slice(0, 200);
      ctl.stop('error');
    }
    stage('dc-stop', K2_STOP[ctl.reason ?? 'error'], step);
  } finally {
    // 後片付け：写し・絵・GPU のデータを消し、描画面を閉じる。検査の中で作った索引も捨てる。どの止まり方でもここを通る
    try {
      if (r) r.lineHook = null;
      comp?.release();
      fv?.dispose();
      r?.clearScene();
      gl?.getExtension('WEBGL_lose_context')?.loseContext();
      rep.released = !!gl?.isContextLost();
    } catch { /* 後片付けで失敗しても結果は返す */ }
    if (canvas) { canvas.width = 1; canvas.height = 1; }
    live--;
    if (counts) { rep.glMade = counts.made; rep.glFreed = counts.freed; }
    A = null; B = null; r = null; canvas = null; gl = null; comp = null; fv = null; index = null; cull = null;
    stage('dc-free', rep.released ? 1 : 0);
  }
  void A; void B; void index; void cull;
  rep.liveAfter = live;
  rep.totalMs = Math.round(performance.now() - t00);
  return rep;
}

const fr = (f: Frames): string => `${f.avg}／${f.p95}／${f.max}`;
/** 0 のときは省く欄（合否に関わらない回数だけに使う。違う画素・古い写しなどには使わない） */
const nz = (label: string, v: number): string => (v ? `・${label} ${v}` : '');
const howText = (h: Record<string, number>): string => Object.entries(h).map(([k, v]) => `${k}${v}`).join('・');

export function drawReportText(r: DrawReport, lastEndedInCheck: boolean): string {
  const lines = [`■ 描き方の使い分けと全体表示の作り置き（今 ／ A3 ／ 詰めた写し ／ 使い分け）・この起動で ${r.run} 回目`];
  if (r.stopped) lines.push(`途中で止めました：${r.stopped}`);
  if (r.error) lines.push(`調べられませんでした：${r.error}`);
  lines.push(`前回の起動は確かめ用の検査の途中で終わった：${lastEndedInCheck ? 'はい' : 'いいえ'}`);
  lines.push(`画面 ${r.width}×${r.height}・線分 ${r.segments}`);
  lines.push(`追加のメモリ（数えた量。端末の実測ではない）：A3 の箱 ${r.a3.cpuKB} KB（準備 ${r.a3.buildMs} ms）・見える線分を選ぶ索引 ${r.index.mb} MB（作る ${r.index.buildMs} ms。検査の中だけで作った）・詰めた写し GPU ${r.copy.gpuMB} MB（置き場 ${r.copy.capacity} 本）・本体側 ${r.copy.cpuKB} KB・作り直しの間の最大 ${r.copy.peakMB} MB・ひと続きの最大 ${r.copy.maxRuns}`);
  lines.push('操作ごと（1 こまの時間 ms：平均／95%／最大）。写しと使い分けは、作り直し回数・作り直し 1 回の時間（平均／95%／最大）・本体側で詰めた回数・図面の配列から直接詰めた回数・使った描き方。違う画素は今との比べ（比べたこま）');
  lines.push('写しの作り直しの形の切り替え：ひと続きが写す本数の 0.5% を超えたら直接詰める（暫定の目安。正式な決まりではない）');
  for (const g of r.gestures) {
    lines.push(`- ${g.label}：今 ${fr(g.now.frames)} ／ A3 ${fr(g.a3.frames)}（違う画素 ${g.a3.diff}・${g.a3.compared}）`);
    lines.push(`  写し ${fr(g.copy.frames)}・作り直し ${g.copy.rebuilt} 回 ${fr(g.copy.rebuild)}・詰めた ${g.copy.packed}・直接 ${g.copy.direct}・${howText(g.copy.how)}（違う画素 ${g.copy.diff}・${g.copy.compared}）`);
    lines.push(`  使い分け ${fr(g.select.frames)}・作り直し ${g.select.rebuilt} 回 ${fr(g.select.rebuild)}・詰めた ${g.select.packed}・直接 ${g.select.direct}・${howText(g.select.how)}（違う画素 ${g.select.diff}・${g.select.compared}）`);
    const sl = g.sliced;
    if (sl) {
      lines.push(`  分けて作る ${fr(sl.frames)}・作ったこま ${sl.rebuilt}（1 こまで作る作業の時間 ${fr(sl.rebuild)}／そのこま全体 ${fr(sl.rebuildFrame)}）・始めた ${sl.starts ?? 0}・出来上がった ${sl.done ?? 0}・取りやめた ${sl.cancels ?? 0}・写す形でそのこまに作れた ${sl.copyDone ?? 0}・1 回に要したこま 最大 ${sl.jobFrames}・${howText(sl.how)}（違う画素 ${sl.diff}・${sl.compared}）`);
      lines.push(`    始めるこまの最大：範囲を選ぶ ${sl.selectMax ?? 0} ms・置き場の確保 ${sl.allocMax ?? 0} ms ／ 出来上がった写しを使ったこま ${sl.used ?? 0}（毎こま比べた：違う画素 ${sl.usedDiff ?? 0}・${sl.usedCompared ?? 0}）・作りかけや古い写しを使ったこま ${sl.stale ?? 0}`);
      const st = sl.stop;
      if (st) lines.push(st.pending ? `    動きを止めたあと（上の回数とは別）：${st.done ? '出来上がった' : '出来上がらなかった'}（${st.frames} こま・${st.ms} ms）・その絵の今と違う画素 ${st.diff}` : `    動きを止めたあと：作りかけは無かった（今と違う画素 ${st.diff}）`);
    }
  }
  lines.push(`拡大鏡（使い分け）：今と違う画素 ${r.magnifier.diff}（${r.magnifier.compared} か所）`);
  const ms = r.magnifierSliced;
  if (ms) lines.push(`拡大鏡（分けて作る）：今と違う画素 ${ms.diff}（比べたこま ${ms.compared}・写しが出来上がった所 ${ms.finished}／4）`);
  if (r.variants?.length) {
    lines.push('分けて作る形の比べ（D-139：A＝今の分けて作る形・D＝範囲も分けて落ち着いてから作り始める形。操作ごとに先にする形を入れ替え。こま・作る作業は ms の 平均／95%／最大。'
      + '0 の欄（取りやめた・写す形で作れた・選んで作れなかった・取りやめで無駄になった作業）は省いた。違う画素・古い写し・止めたあとは 0 でも出す）');
    for (const g of r.variants) {
      lines.push(`- ${g.label}`);
      for (const v of g.list) {
        const m = v.method;
        const rate = v.starts ? Math.round((v.done / v.starts) * 100) : 0;
        lines.push(`  ${v.key} ${v.label}：こま ${fr(m.frames)}・作る作業をしたこま ${m.rebuilt}（作る作業 ${fr(m.rebuild)}／そのこま全体 ${fr(m.rebuildFrame)}）`
          + `・範囲を選ぶ 1 こまの最大 ${v.selectMax}・始めた ${v.starts}・出来上がった ${v.done}（${rate}%）`
          + nz('取りやめた', v.cancels) + nz('写す形で作れた', v.copyDone) + nz('選んで作れなかった', v.splitFail) + nz('取りやめで無駄になった作業', v.wastedMs)
          + `・ひと続きの表の最大 ${v.runsMax}（約 ${Math.ceil((v.runsMax * 8) / 1024)} KB、数えた量）`
          + `・出来上がった写しを使ったこま ${v.used}（違う画素 ${v.usedDiff}・${v.usedCompared}）・作りかけや古い写しを使ったこま ${v.stale}・今と違う画素 ${m.diff}（${m.compared}）`
          + `・止めたあと ${v.stop.pending || v.stop.frames ? `${v.stop.done ? '出来上がった' : '出来上がらなかった'}（${v.stop.frames} こま・${v.stop.ms} ms・違う画素 ${v.stop.diff}）` : '作りかけなし'}`);
      }
    }
  }
  if (r.magnifierSplit) lines.push(`拡大鏡（範囲も分ける）：今と違う画素 ${r.magnifierSplit.diff}（比べたこま ${r.magnifierSplit.compared}・写しが出来上がった所 ${r.magnifierSplit.finished}／4）`);
  const ss = r.sliceStale;
  if (ss) {
    lines.push(ss.ran
      ? `古い写し・作りかけを使わないか（分けて作る）：出来上がった写しは覆う ${ss.firstCovers ? '○' : '×'}・次を作り始めたら古い写しを使わない ${ss.oldRefused ? '○' : '×'}・作りかけの間は使わない ${ss.pendingRefused ? '○' : '×'}・取りやめたら使わない ${ss.cancelRefused ? '○' : '×'}・作り直して出来上がったら使う ${ss.finalCovers ? '○' : '×'}（${ss.frames} こま、今と違う画素 ${ss.finalDiff}）・始めた ${ss.counts.starts}・出来上がった ${ss.counts.done}・取りやめた ${ss.counts.cancels}`
      : `古い写し・作りかけを使わないか（分けて作る）：調べなかった（${ss.note}）`);
  }
  const sw = r.switchRule;
  if (sw) {
    lines.push(`切り替えの目安の比べ（使い分けで作り直した ${sw.views} か所を作り直した合計／いちばん長い 1 回 ms）：本数の 0.5% ${sw.ratio.sum}／${sw.ratio.max}（直接 ${sw.ratio.direct}）・ひと続き 8,192 ${sw.runs8192.sum}／${sw.runs8192.max}（本体側で詰めた ${sw.runs8192.packed}）`);
  } else {
    lines.push('切り替えの目安の比べ：使い分けで写しを作り直した所がなかった（詰めた写しは選ばれなかった）');
  }
  const f = r.full;
  if (f) {
    lines.push(`全体表示の作り置き（同じ表示に戻ったとき）：今 ${f.nowMs} ms ／ 1 回目（描く＋写す）${f.firstMs} ms ／ 2 回目から ${fr(f.againMs)} ms・今と違う画素 ${f.diff}・写したときのエラー ${f.blitError}`);
    lines.push(`全体表示の作り置き（全体表示のまま動かしたとき）：作り置きを使えた ${f.pan.used}／${f.pan.frames} こま（同じ表示でないので使わないのが正しい）・1 こま ${fr(f.pan.ms)} ms（今の描き方と同じ）`);
    lines.push(`  絵 ${r1(f.bytes / 1048576)} MB（数えた量）・古い絵を残して作り直すと最大 ${r1(f.peakKeepOld / 1048576)} MB・先に手放せば ${r1(f.peakFreeFirst / 1048576)} MB`);
    for (const c of f.changes) lines.push(`  - ${c.label}：古い絵を${c.refused ? '使わなかった' : '使った（要確認）'}（${c.reason}）・作り直した絵の今と違う画素 ${c.diff}`);
    lines.push(`  - 手放したあと：${f.releasedRefused ? '使わなかった' : '使った（要確認）'}`);
  }
  if (!r.released && r.glMade === 0) {
    lines.push(`後片付け：比べる検査はしていません（検査用のデータは作っていません）・閉じていない検査の描画面 ${r.liveAfter}・全体 ${r.totalMs} ms`);
  } else {
    lines.push(`後片付け：${r.released ? '済み（検査用の描画面を閉じた）' : '要確認'}・GPU の部品 作った ${r.glMade}／消した ${r.glFreed}（残りは描画面を閉じて解放）・閉じていない検査の描画面 ${r.liveAfter}・全体 ${r.totalMs} ms`);
  }
  return lines.join('\n');
}

/**
 * 描き方の比べの合計（確かめ用の欄の短い文と要点で使う）。
 * diff＝今の描き方と違った画素の合計、stale＝古い絵・作りかけの写しを使ってしまった所（決まった手順の確かめで × の所も数える）、
 * tidy＝後片付けの状態
 */
export function drawTotals(r: DrawReport): { diff: number; stale: number; tidy: string; tidyOk: boolean } {
  const diff = r.gestures.reduce((a, g) => a + g.a3.diff + g.copy.diff + g.select.diff + (g.sliced ? g.sliced.diff + g.sliced.stop.diff : 0), 0) + r.magnifier.diff + (r.magnifierSliced?.diff ?? 0)
    + (r.sliceStale?.ran ? r.sliceStale.finalDiff : 0) + (r.full ? r.full.diff + r.full.changes.reduce((a, c) => a + c.diff, 0) : 0)
    + (r.variants ?? []).reduce((a, g) => a + g.list.reduce((b, v) => b + v.method.diff + v.usedDiff + v.stop.diff, 0), 0) + (r.magnifierSplit?.diff ?? 0);
  const ss = r.sliceStale;
  const sliceBad = r.gestures.reduce((a, g) => a + (g.sliced?.stale ?? 0), 0) + (r.variants ?? []).reduce((a, g) => a + g.list.reduce((b, v) => b + v.stale, 0), 0)
    + (ss?.ran ? [ss.firstCovers, ss.oldRefused, ss.pendingRefused, ss.cancelRefused, ss.finalCovers].filter((x) => !x).length : 0);
  const stale = (r.full ? r.full.changes.filter((c) => !c.refused).length + (r.full.releasedRefused ? 0 : 1) : 0) + sliceBad;
  const tidyOk = r.released || r.glMade === 0;
  const tidy = r.released ? '後片付け 済み' : r.glMade === 0 ? '検査用のデータは作っていません' : '後片付け 要確認';
  return { diff, stale, tidy, tidyOk };
}

/**
 * 要点（D-142 3）：分けてコピーするときに先頭へ出す短い行。違う画素・古い絵・調べなかった所・後片付けは省かない。
 * A／D は操作ごとの 95% と最大のうちいちばん大きいもの、無駄になった作業の合計、出来上がった割合
 */
export function drawPoints(r: DrawReport): string[] {
  const t = drawTotals(r);
  const head = r.error ? `調べられなかった（${r.error}）` : r.stopped ? `途中で止めた（${r.stopped}）` : '比べ終わった';
  const lines = [`- 描き方：${head}・今の描き方と違う画素 ${t.diff}・古い絵や作りかけを使ってしまった所 ${t.stale}・${t.tidy}${t.tidyOk ? '' : `（閉じていない描画面 ${r.liveAfter}）`}`];
  const keys = new Map<string, { p95: number; max: number; wasted: number; starts: number; done: number; label: string }>();
  for (const g of r.variants ?? []) {
    for (const v of g.list) {
      const k = keys.get(v.key) ?? { p95: 0, max: 0, wasted: 0, starts: 0, done: 0, label: v.label };
      k.p95 = Math.max(k.p95, v.method.frames.p95);
      k.max = Math.max(k.max, v.method.frames.max);
      k.wasted += v.wastedMs;
      k.starts += v.starts;
      k.done += v.done;
      keys.set(v.key, k);
    }
  }
  if (keys.size) {
    lines.push(`  分けて作る形（操作ごとのこまの 95%／最大 のいちばん大きいもの ms・取りやめで無駄になった作業の合計 ms・出来上がった割合）：`
      + [...keys.entries()].map(([key, k]) => `${key} ${k.p95}／${k.max}・無駄 ${Math.round(k.wasted * 10) / 10}・${k.starts ? Math.round((k.done / k.starts) * 100) : 0}%`).join(' ／ '));
  }
  const nv: string[] = [];
  if (r.sliceStale && !r.sliceStale.ran) nv.push(`古い写しの確かめ（${r.sliceStale.note}）`);
  if (!r.full && !r.error && !r.stopped) nv.push('全体表示の作り置き');
  if (!r.error && !r.stopped && r.gestures.some((g) => !g.a3.compared || !g.select.compared)) nv.push('比べられなかった操作がある');
  if (nv.length) lines.push(`  未検証：${nv.join('／')}`);
  return lines;
}
