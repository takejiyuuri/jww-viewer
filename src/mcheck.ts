/**
 * 確認用ビルドだけの検査（D-165）：表示中の図面を、いまの描き方のまま（K・M を入れた確認用ビルドでは K）動かしたときの速さを測る。
 * - 比べない。今の描き方の写しなど余分なデータは作らない（100MB 級を K・M で開いた図面でも、予算を超えるものを作らない）
 * - ふだんの描画面で、決まった動き（全体で移動・拡大・縮小・4 倍で移動・16 倍で移動・続けて拡大縮小）を描き、1 こまの時間
 *   （描く命令を出してから GPU が描き終えるまで）の平均・95%・最大を出す。止めたときの正確な絵は、ふだんと同じく 1 こまで描き終える
 * - 速さの目安（D-159 の暫定）：拡大して動かす 1 こま平均 16ms 以下・95% 33ms 以下、止めて正確な絵まで 0.5 秒以内
 * - 少しずつ区切って進め、そのたびに「中止」「アプリが裏へ」「別の図面を開いた」「GPU を取り上げられた」を調べる。終わったら元の表示に戻す
 * - 図面の名前や中身（座標・文字）は結果に入れない。数と時間だけ
 */
import type { View } from './render/renderer.ts';
import type { Renderer } from './render/renderer.ts';
import type { Scene } from './render/builder.ts';
import { segsOf } from './render/segs.ts';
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
}
export interface SpeedFrames { avg: number; p95: number; max: number }
export interface SpeedGesture { label: string; frames: SpeedFrames }
export interface SpeedReport {
  method: string;
  fallback: string | null;
  segs: number;
  kAllocMB: number | null;
  gestures: SpeedGesture[];
  /** 止めたときの正確な絵（16 倍で止めたところを 1 こま描く）の時間 */
  still: SpeedFrames;
  stopped: string | null;
  error: string | null;
}

const r1 = (x: number): number => Math.round(x * 10) / 10;
const stats = (t: number[]): SpeedFrames => {
  if (!t.length) return { avg: 0, p95: 0, max: 0 };
  const s = [...t].sort((a, b) => a - b);
  return { avg: r1(t.reduce((a, b) => a + b, 0) / t.length), p95: r1(s[Math.min(s.length - 1, Math.floor(s.length * 0.95))]), max: r1(s[s.length - 1]) };
};

export async function runSpeedCheck(input: SpeedInput, ctl: K2Control, progress?: (text: string) => void): Promise<SpeedReport> {
  const { scene, renderer: R, dpr } = input;
  const lm = R.lineMethod;
  const rep: SpeedReport = {
    method: lm.method === 'k' ? 'K（円を GPU で描く）' : lm.method === 'lines' ? '今の描き方' : '線を描いていない',
    fallback: lm.fallback ?? null, segs: segsOf(scene).count, kAllocMB: lm.stats?.allocBytes ? r1(lm.stats.allocBytes / 1e6) : null,
    gestures: [], still: { avg: 0, p95: 0, max: 0 }, stopped: null, error: null,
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
    const gestures: [string, View[]][] = [
      ['全体で移動', seq((k) => ({ cx: v0.cx + (W * 0.3 * ease(k)) / z, cy: v0.cy, zoom: z }))],
      ['拡大（全体→16倍）', seq((k) => ({ cx: v0.cx + (px - v0.cx) * ease(k), cy: v0.cy + (py - v0.cy) * ease(k), zoom: z * Math.pow(16, ease(k)) }))],
      ['縮小（16倍→全体）', seq((k) => ({ cx: px + (v0.cx - px) * ease(k), cy: py + (v0.cy - py) * ease(k), zoom: (z * 16) / Math.pow(16, ease(k)) }))],
      ['4倍で移動', seq((k) => ({ cx: px + (W * 0.6 * ease(k)) / (z * 4), cy: py + (H * 0.2 * ease(k)) / (z * 4), zoom: z * 4 }))],
      ['16倍で移動', seq((k) => ({ cx: px + (W * 0.6 * ease(k)) / (z * 16), cy: py + (H * 0.2 * ease(k)) / (z * 16), zoom: z * 16 }))],
      ['続けて拡大縮小', seq((k) => ({ cx: px, cy: py, zoom: z * 8 * Math.pow(8, 0.5 - 0.5 * Math.cos((k / (FR - 1)) * Math.PI * 4)) }))],
    ];
    // 最初の 1 こまは描く準備（シェーダなど）が入るので数えない
    R.draw(v0, dpr); sync();
    for (const [label, views] of gestures) {
      const t: number[] = [];
      for (let k = 0; k < views.length; k++) {
        const t0 = performance.now();
        R.draw(views[k], dpr); sync();
        t.push(performance.now() - t0);
        if (k % 4 === 3 && !(await tick(`${label}（${k + 1}/${views.length}）`))) throw new Error('stopped');
      }
      rep.gestures.push({ label, frames: stats(t) });
    }
    const still: number[] = [];
    const vs: View = { cx: px, cy: py, zoom: z * 16 };
    for (let k = 0; k < 8; k++) {
      const t0 = performance.now();
      R.draw(vs, dpr); sync();
      still.push(performance.now() - t0);
    }
    rep.still = stats(still);
  } catch (e) {
    if (ctl.reason) rep.stopped = STOP_TEXT[ctl.reason];
    else rep.error = e instanceof Error ? e.message : String(e);
  } finally {
    // 元の表示に戻す（ふだんの描き直しは呼び出し側が頼む）
    if (!g.isContextLost()) R.draw(start, dpr);
    stage('speed-end', rep.stopped ? 1 : rep.error ? 2 : 0);
  }
  return rep;
}

export function speedReportText(r: SpeedReport): string {
  const f = (x: SpeedFrames): string => `平均 ${x.avg}ms・95% ${x.p95}ms・最大 ${x.max}ms`;
  const lines = [
    '■ 動かす速さ（確認用ビルド、いまの描き方のまま。D-165）',
    `描き方：${r.method}${r.fallback && r.method !== 'K（円を GPU で描く）' ? `（理由 ${r.fallback}）` : ''}・描く線分 ${r.segs.toLocaleString()} 本${r.kAllocMB !== null ? `・GPU の線データ ${r.kAllocMB}MB` : ''}`,
  ];
  if (r.error) lines.push(`測れませんでした：${r.error}`);
  if (r.stopped) lines.push(`止めました：${r.stopped}`);
  for (const gs of r.gestures) lines.push(`${gs.label}：1 こま ${f(gs.frames)}`);
  if (r.still.max > 0) lines.push(`止めた所の正確な絵（16倍）：1 こま ${f(r.still)}`);
  lines.push('目安（暫定）：拡大して動かす 1 こま平均 16ms 以下・95% 33ms 以下、止めて正確な絵まで 0.5 秒以内');
  return lines.join('\n');
}
