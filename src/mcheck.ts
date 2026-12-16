/**
 * 確認用ビルドだけの検査（D-165、段階 B-0〜B-2 で広げた：D-170）：表示中の図面を動かしたときの速さを測る。
 * - 比べない。今の描き方の写しなど余分なデータは作らない（100MB 級を K・M で開いた図面でも、予算を超えるものを作らない）
 * - ふだんの描画面で、決まった動き（全体で移動・拡大・縮小・2/4/8/16 倍で移動・続けて拡大縮小）を描き、1 こまの時間
 *   （描く命令を出してから GPU が描き終えるまで）の平均・95%・最大を出す
 * - 段階 B-0：どこが重いか（塗り・線・実点、頂点の計算と画素を塗る量、拡大鏡、文字の描き直し、計測の札などの重ね描き）を分けて測る。
 *   描く命令を出し終えた時間と、GPU が描き終えた時間を分けて出す。図面だけの時間と、ふだんの 1 こま全体の時間も分けて出す
 * - 段階 B-1・B-2：同じ動きを「今の描き方」「B-1（見える線だけ）」「B-1＋B-2（動かす間は直前の絵）」で測り比べる
 *   （開発用の切り替えに関係なく、その間だけ切り替える。終わったら元に戻す）。止めてから正確な絵までの時間も出す
 * - 速さの目安（D-170）：第 1 目標 1 こま 33ms 以下、理想 16ms 以下、止めて正確な絵まで 0.5 秒以内（暫定）
 * - 少しずつ区切って進め、そのたびに「中止」「アプリが裏へ」「別の図面を開いた」「GPU を取り上げられた」を調べる。終わったら元の表示に戻す
 * - 図面の名前や中身（座標・文字）は結果に入れない。数と時間だけ
 */
import type { View } from './render/renderer.ts';
import type { Renderer } from './render/renderer.ts';
import { drawTune } from './render/renderer.ts';
import type { Scene } from './render/builder.ts';
import { segsOf } from './render/segs.ts';
import { timeStats } from './render/kcull.ts';
import { K2Control, STOP_TEXT } from './kcheck2.ts';
import { stage } from './stagelog.ts';

export interface SpeedInput {
  scene: Scene;
  renderer: Renderer;
  view: View;
  dpr: number;
  /** 画面の大きさ（CSS ピクセル） */
  width: number;
  height: number;
  /** 1 つの動きのこまの数 */
  frames?: number;
  /** いまの図面であり続けているか（別の図面を開いたら false） */
  current: () => boolean;
  /** ふだんの 1 こま全体・文字の描き直し・重ね描きだけを描く（アプリの側。無ければ測らない） */
  appFrame?: (view: View, part: 'frame' | 'text' | 'overlay') => void;
  /** 拡大鏡の大きさ（CSS ピクセル）と倍率（アプリと同じ値） */
  magnifier?: { size: number; magnify: number };
}
export interface SpeedFrames { avg: number; p95: number; max: number }
export interface SpeedGesture { label: string; frames: SpeedFrames }
export interface SpeedPart { label: string; issue: number; done: number }
export interface SpeedMode { key: string; label: string; gestures: SpeedGesture[]; still: number; settle: number | null; note: string | null }
export interface SpeedReport {
  method: string;
  fallback: string | null;
  segs: number;
  kAllocMB: number | null;
  gestures: SpeedGesture[];
  /** 止めたときの正確な絵（16 倍で止めたところを 1 こま描く）の時間 */
  still: SpeedFrames;
  /** B-0：見る所ごとの内訳 */
  parts: { label: string; rows: SpeedPart[] }[];
  /** B-1・B-2：描き方ごとの動きの速さ */
  modes: SpeedMode[];
  /** B-1：表の作り直しの 1 こまの時間・回数・量。B-2：絵の量と使ったこま */
  cull: string[];
  stopped: string | null;
  error: string | null;
}

const r1 = (x: number): number => Math.round(x * 10) / 10;
const stats = (t: number[]): SpeedFrames => {
  const s = timeStats(t);
  return { avg: s.avg, p95: s.p95, max: s.max };
};

export async function runSpeedCheck(input: SpeedInput, ctl: K2Control, progress?: (text: string) => void): Promise<SpeedReport> {
  const { scene, renderer: R, dpr } = input;
  const lm = R.lineMethod;
  const rep: SpeedReport = {
    method: lm.method === 'k' ? 'K（円を GPU で描く）' : lm.method === 'lines' ? '今の描き方' : '線を描いていない',
    fallback: lm.fallback ?? null, segs: segsOf(scene).count, kAllocMB: lm.stats?.allocBytes ? r1(lm.stats.allocBytes / 1e6) : null,
    gestures: [], still: { avg: 0, p95: 0, max: 0 }, parts: [], modes: [], cull: [], stopped: null, error: null,
  };
  const start = { ...input.view };
  const g = R.context;
  const one = new Uint8Array(4);
  // GPU が描き終えるまで待つ（1 画素だけ読む）
  const sync = (): void => g.readPixels(0, 0, 1, 1, g.RGBA, g.UNSIGNED_BYTE, one);
  const tick = async (text: string): Promise<boolean> => {
    progress?.(text);
    await new Promise((r) => setTimeout(r, 0));
    if (!ctl.reason && !input.current()) ctl.stop('other');
    if (!ctl.reason && g.isContextLost()) ctl.stop('lost');
    return !ctl.reason;
  };
  const keepSw = R.swOverride;
  const keepMotion = R.motion;
  stage('speed', rep.segs / 1e6);
  try {
    if (lm.method === 'none') throw new Error('線を描いていない図面なので測れません');
    const bb = scene.bounds;
    const bw = Math.max(1e-9, bb.maxX - bb.minX), bh = Math.max(1e-9, bb.maxY - bb.minY);
    const W = input.width, H = input.height;
    const z = Math.min(W / bw, H / bh) * 0.94;
    const v0: View = { cx: (bb.minX + bb.maxX) / 2, cy: (bb.minY + bb.maxY) / 2, zoom: z };
    // 拡大する先：図面の 37% の所にある線分の端（線のある所）
    const segs = segsOf(scene);
    const p = new Float64Array(2);
    let px = v0.cx, py = v0.cy;
    if (segs.count) { segs.pointOf(Math.floor(segs.count * 0.37), false, p); px = p[0]; py = p[1]; }
    const FR = Math.max(8, input.frames ?? 40);
    const ease = (k: number): number => k / (FR - 1);
    const seq = (f: (k: number) => View): View[] => Array.from({ length: FR }, (_, k) => f(k));
    const at = (m: number): View => (m === 1 ? v0 : { cx: px, cy: py, zoom: z * m });
    const moveAt = (m: number): View[] => seq((k) => ({ cx: (m === 1 ? v0.cx : px) + (W * 0.6 * ease(k)) / (z * m), cy: (m === 1 ? v0.cy : py) + (H * 0.2 * ease(k)) / (z * m), zoom: z * m }));
    const gestures: [string, View[]][] = [
      ['全体で移動', moveAt(1)],
      ['拡大（全体→16倍）', seq((k) => ({ cx: v0.cx + (px - v0.cx) * ease(k), cy: v0.cy + (py - v0.cy) * ease(k), zoom: z * Math.pow(16, ease(k)) }))],
      ['縮小（16倍→全体）', seq((k) => ({ cx: px + (v0.cx - px) * ease(k), cy: py + (v0.cy - py) * ease(k), zoom: (z * 16) / Math.pow(16, ease(k)) }))],
      ['2倍で移動', moveAt(2)],
      ['4倍で移動', moveAt(4)],
      ['8倍で移動', moveAt(8)],
      ['16倍で移動', moveAt(16)],
      ['続けて拡大縮小', seq((k) => ({ cx: px, cy: py, zoom: z * 8 * Math.pow(8, 0.5 - 0.5 * Math.cos((k / (FR - 1)) * Math.PI * 4)) }))],
    ];
    const mag = input.magnifier ?? { size: 150, magnify: 3.5 };
    const magPx = Math.round(mag.size * dpr);
    // 拡大鏡：画面の右上、指は画面の真ん中から右下へ動かす（表示は止めたまま）
    const insetAt = (v: View, k: number): View => ({ cx: v.cx + ((k / FR) * W * 0.3 * dpr) / v.zoom, cy: v.cy - ((k / FR) * H * 0.2 * dpr) / v.zoom, zoom: v.zoom * mag.magnify });
    const cw = g.drawingBufferWidth, ch = g.drawingBufferHeight;
    const drawInset = (v: View, k: number): void => R.drawInset(insetAt(v, k), cw - magPx - 8, ch - magPx - 8, magPx, magPx, dpr);

    // 最初の 1 こまは描く準備（シェーダなど）が入るので数えない
    R.swOverride = { kCull: false, motionImage: false };
    R.motion = false;
    R.draw(v0, dpr); sync();

    // ---- B-0：内訳（今の描き方。B-1 の表・B-2 の絵は使わない） ----
    const partRows: [string, { fills: boolean; lines: boolean; dots: boolean }, boolean][] = [
      ['全部（塗り・線・実点）', { fills: true, lines: true, dots: true }, false],
      ['線だけ', { fills: false, lines: true, dots: false }, false],
      ['線だけ・1 画素だけ塗る（頂点の計算の重さ）', { fills: false, lines: true, dots: false }, true],
      ['塗りだけ', { fills: true, lines: false, dots: false }, false],
      ['実点だけ', { fills: false, lines: false, dots: true }, false],
      ['画面を消すだけ', { fills: false, lines: false, dots: false }, false],
    ];
    const REP = 4;
    for (const m of [1, 4, 16]) {
      const v = at(m);
      const rows: SpeedPart[] = [];
      for (const [label, parts, tiny] of partRows) {
        let issue = 0, done = 0;
        for (let k = 0; k < REP; k++) {
          const t0 = performance.now();
          R.drawParts(v, dpr, parts, tiny);
          const t1 = performance.now();
          sync();
          issue += t1 - t0; done += performance.now() - t0;
        }
        rows.push({ label, issue: r1(issue / REP), done: r1(done / REP) });
      }
      // 拡大鏡ありのこま（図面＋拡大鏡）
      let issue = 0, done = 0;
      for (let k = 0; k < REP; k++) {
        const t0 = performance.now();
        R.draw(v, dpr); drawInset(v, k);
        const t1 = performance.now();
        sync();
        issue += t1 - t0; done += performance.now() - t0;
      }
      rows.push({ label: '図面＋拡大鏡', issue: r1(issue / REP), done: r1(done / REP) });
      if (input.appFrame) {
        for (const [label, part] of [['ふだんの 1 こま全体（図面・文字の位置合わせ・計測の札）', 'frame'], ['文字の描き直し（止めて 110ms 後）', 'text'], ['計測の札などの重ね描きだけ', 'overlay']] as const) {
          let tt = 0;
          for (let k = 0; k < REP; k++) {
            const t0 = performance.now();
            input.appFrame(v, part);
            if (part === 'frame') sync();
            tt += performance.now() - t0;
          }
          rows.push({ label, issue: r1(tt / REP), done: r1(tt / REP) });
        }
      }
      rep.parts.push({ label: m === 1 ? '全体' : `${m}倍`, rows });
      if (!(await tick(`どこが重いか（${m === 1 ? '全体' : `${m}倍`}）`))) throw new Error('stopped');
    }

    // ---- 動き：今の描き方・B-1・B-1＋B-2 ----
    const runGestures = async (key: string, label: string, sw: { kCull: boolean; motionImage: boolean }, motion: boolean): Promise<SpeedMode> => {
      R.swOverride = sw;
      R.motion = false;
      R.draw(v0, dpr); sync();
      const mode: SpeedMode = { key, label, gestures: [], still: 0, settle: null, note: null };
      const list: [string, View[], boolean][] = [...gestures.map(([l, vs]) => [l, vs, false] as [string, View[], boolean]),
        ['計測中（全体、拡大鏡を動かす）', seq(() => v0), true], ['計測中（16倍、拡大鏡を動かす）', seq(() => at(16)), true]];
      for (const [gl, views, withInset] of list) {
        const t: number[] = [];
        // 計測中は表示を動かさない（指で点を動かしている）ので、B-2 の「動かす間」にはしない
        R.motion = motion && !withInset;
        for (let k = 0; k < views.length; k++) {
          const t0 = performance.now();
          R.draw(views[k], dpr);
          if (withInset) drawInset(views[k], k);
          sync();
          t.push(performance.now() - t0);
          if (k % 4 === 3 && !(await tick(`${label}：${gl}（${k + 1}/${views.length}）`))) throw new Error('stopped');
        }
        mode.gestures.push({ label: gl, frames: stats(t) });
        if (motion && !withInset) {
          // 止めた：正確な絵を描く（アプリでは指を離すとすぐ、離さずに止めたら 200ms 待って描く）
          R.motion = false;
          const t0 = performance.now();
          R.draw(views[views.length - 1], dpr); sync();
          const ms = performance.now() - t0;
          mode.settle = Math.max(mode.settle ?? 0, ms);
        }
      }
      R.motion = false;
      // 16 倍で止めた所の正確な絵（表を作り終えてから）
      const vs = at(16);
      for (let k = 0; k < 200 && (R.draw(vs, dpr), R.cullInfo.main?.pending); k++) { /* 表を作り終えるまで */ }
      const still: number[] = [];
      for (let k = 0; k < 6; k++) { const t0 = performance.now(); R.draw(vs, dpr); sync(); still.push(performance.now() - t0); }
      mode.still = stats(still).avg;
      if (sw.kCull && R.cullOff) mode.note = `B-1 を使えない：${R.cullOff}`;
      if (sw.motionImage && R.motionInfo.off) mode.note = `${mode.note ? mode.note + '／' : ''}B-2 を使えない：${R.motionInfo.off}`;
      return mode;
    };
    const base = await runGestures('now', '今の描き方', { kCull: false, motionImage: false }, false);
    rep.modes.push(base);
    rep.gestures = base.gestures;
    rep.still = { avg: base.still, p95: base.still, max: base.still };
    if (lm.method === 'k') rep.modes.push(await runGestures('b1', 'B-1（見える線だけ描く）', { kCull: true, motionImage: false }, false));
    rep.modes.push(await runGestures('b12', 'B-1＋B-2（動かす間は直前の絵）', { kCull: lm.method === 'k', motionImage: true }, true));

    // B-1 の表・B-2 の絵の記録
    const c = R.cullInfo, mi = R.motionInfo;
    for (const [name, k] of [['画面用', c.main], ['拡大鏡用', c.inset]] as const) {
      if (!k) continue;
      const s = timeStats(k.stats.steps), j = timeStats(k.stats.jobs);
      rep.cull.push(`B-1 ${name}の表：作り直しの 1 こま 平均 ${s.avg}ms・95% ${s.p95}ms・最大 ${s.max}ms（${s.n} 回）、1 回の合計 平均 ${j.avg}ms・95% ${j.p95}ms・最大 ${j.max}ms`
        + `、作り始め ${k.stats.starts}・作り終え ${k.stats.done}・取りやめ ${k.stats.cancels}・多すぎて作らず ${k.stats.tooBig}`
        + `、表を使ったこま ${k.stats.usedFrames}・全部を描いたこま ${k.stats.fullFrames}`
        + `、GPU ${r1(k.gpuBytes / 1e6)}MB（作りかけと使っている表の 2 つ）・本体 ${r1(k.cpuBytes / 1e6)}MB・上限 ${k.cap.toLocaleString()} 本`);
    }
    if (mi.img) {
      const s = mi.img.stats;
      rep.cull.push(`B-2 の絵：GPU ${r1(mi.img.gpuBytes / 1e6)}MB（画面 1 枚分）、ずらして見せたこま ${s.motionFrames}・同じ表示で置いたこま ${s.sameFrames}・正確に描いたこま ${s.exactFrames}・写した回数 ${s.captures}${s.failed ? `、写せない：${s.failed}` : ''}`);
      const ec = R.exactCostInfo;
      if (ec) rep.cull.push(`B-2 の決め（D-176）：正確な 1 こまを GPU が描き終えるまで 約 ${r1(ec.ms)}ms（最後に測った値、測った回数 ${ec.n}）→ 動かす間は${ec.slow ? '絵を使う' : '正確に描く'}（${drawTune.motionSlowMs}ms 以上で絵、${drawTune.motionFastMs}ms 以下で正確に戻す）`);
    } else if (mi.off && mi.off !== 'off') {
      rep.cull.push(`B-2 を使えない：${mi.off}`);
    }
  } catch (e) {
    if (ctl.reason) rep.stopped = STOP_TEXT[ctl.reason];
    else rep.error = e instanceof Error ? e.message : String(e);
  } finally {
    R.swOverride = keepSw;
    R.motion = keepMotion;
    // 元の表示に戻す（ふだんの描き直しは呼び出し側が頼む）
    if (!g.isContextLost()) R.draw(start, dpr);
    stage('speed-end', rep.stopped ? 1 : rep.error ? 2 : 0);
  }
  return rep;
}

export function speedReportText(r: SpeedReport): string {
  const f = (x: SpeedFrames): string => `平均 ${x.avg}ms・95% ${x.p95}ms・最大 ${x.max}ms`;
  const lines = [
    '■ 動かす速さ（確認用ビルド。D-165、段階 B-0〜B-2：D-170）',
    `描き方：${r.method}${r.fallback && r.method !== 'K（円を GPU で描く）' ? `（理由 ${r.fallback}）` : ''}・描く線分 ${r.segs.toLocaleString()} 本${r.kAllocMB !== null ? `・GPU の線データ ${r.kAllocMB}MB` : ''}`,
  ];
  if (r.error) lines.push(`測れませんでした：${r.error}`);
  if (r.stopped) lines.push(`止めました：${r.stopped}`);
  if (r.parts.length) {
    lines.push('', '□ B-0 どこが重いか（今の描き方、1 こま。「命令」＝描く命令を出し終えるまで、「完了」＝GPU が描き終えるまで）');
    for (const p of r.parts) {
      lines.push(`[${p.label}]`);
      for (const row of p.rows) lines.push(`  ${row.label}：命令 ${row.issue}ms・完了 ${row.done}ms`);
    }
  }
  for (const m of r.modes) {
    lines.push('', `□ ${m.label}（1 こま、GPU が描き終えるまで）${m.note ? `　※${m.note}` : ''}`);
    for (const gs of m.gestures) lines.push(`  ${gs.label}：${f(gs.frames)}`);
    lines.push(`  止めた所の正確な絵（16倍）：${r1(m.still)}ms`);
    if (m.settle !== null) lines.push(`  止めてから正確な絵まで：指を離したらすぐ（離さずに止めたら 200ms 待つ）＋描く ${r1(m.settle)}ms（いちばん遅い動き）`);
  }
  if (r.cull.length) lines.push('', ...r.cull);
  lines.push('', '目安（D-170）：第 1 目標 1 こま 33ms 以下、理想 16ms 以下、止めて正確な絵まで 0.5 秒以内（暫定）。表の作り直しは 1 こま 4ms 以内（暫定）');
  return lines.join('\n');
}
