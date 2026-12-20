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
import type { DrawSw, View } from './render/renderer.ts';
import type { Renderer } from './render/renderer.ts';
import { stage5 } from './stage5.ts';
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
/** D-179：33ms 超・100ms 超のこま数と、B-1 で表を使えず全部を描いたこま数（B-1 を使わない描き方では null） */
export interface SpeedGesture {
  label: string; frames: SpeedFrames; n?: number; over33?: number; over100?: number; full?: number | null;
  /**
   * D-182：表ができる前と後に分けた 1 こまの時間。計測中は拡大鏡の表（全部の線で描いたこま＝前）、
   * 動きは B-1 の画面用の表（全部を描いたこま＝前）。B-2 の絵を見せたこまは後に入れない（img に数える）
   */
  pre?: SpeedFrames & { n: number }; post?: SpeedFrames & { n: number }; img?: number;
  /** 計測中：拡大鏡を自分の表・画面用の表（M-3）・そのこまで作り終えた表（M-2）・全部の線で描いたこま */
  how?: { own: number; share: number; finish: number; full: number; off: number; reuse: number };
  /** T-1（D-187）：拡大鏡の絵を最初に描いたこま・描き直したこま・写しただけのこま（T-1 を使ったときだけ） */
  tile?: { first: TileFrames; rebuild: TileFrames; reuse: TileFrames };
}
export type TileFrames = SpeedFrames & { n: number; over33: number; over100: number };
export interface SpeedPart { label: string; issue: number; done: number }
export interface SpeedMode { key: string; label: string; gestures: SpeedGesture[]; still: number; settle: number | null; note: string | null; methods: string }
export interface SpeedReport {
  method: string;
  /** D-182：描画面の MSAA */
  msaa: string;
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
  /** D-177：測った順番と時刻（測り始めからの秒）、最初と最後の同じ 1 こま */
  order: string[];
  stopped: string | null;
  error: string | null;
}

const r1 = (x: number): number => Math.round(x * 10) / 10;

/** D-182：方式の名前（入っているものを並べる） */
export function methodNames(line: string, sw: DrawSw): string {
  const on: string[] = [line === 'k' ? 'K' : line === 'lines' ? '今の描き方' : '線なし'];
  if (sw.kCull) on.push('B-1');
  if (sw.motionImage) on.push('B-2');
  if (sw.magWide) on.push('M-1');
  if (sw.magFinish) on.push('M-2');
  if (sw.magShare) on.push('M-3');
  if (sw.fineCurve) on.push('円の細かい描き直し');
  if (sw.costBySegs) on.push('I-115 本数の比');
  if (sw.magTile) on.push('T-1 拡大鏡の絵の使い回し');
  if (sw.aroundImage) on.push('W-2 まわりの小さな絵');
  const off = [!sw.magWide && !sw.magFinish && !sw.magShare ? '拡大鏡の M なし' : ''].filter(Boolean);
  return on.join('・') + (off.length ? `（${off.join('・')}）` : '');
}

/** D-182：アプリでいま入っている描き方の切り替え（開発用の記録と既定） */
export function actualSw(): DrawSw {
  const s = stage5();
  return {
    kCull: s.kCull, motionImage: s.motionImage, magWide: s.magWide, magFinish: s.magFinish, magShare: s.magShare, fineCurve: s.fineCurve,
    costBySegs: s.costBySegs, magTile: s.magTile, aroundImage: s.aroundImage,
  };
}

/** D-182：描画面の MSAA（頼んだか・端末が実際に使っているか） */
export function msaaText(R: Renderer): string {
  const real = R.context.getContextAttributes()?.antialias;
  return `MSAA ${R.msaa ? '入りで作った' : '切りで作った（F-3）'}${real === undefined ? '' : `・端末の実際 ${real ? '入' : '切'}`}`;
}
/** T-1（D-187）：こまの時間をまとめる（33ms 超・100ms 超の数も） */
const tileFrames = (t: number[]): TileFrames => ({ ...stats(t), n: t.length, over33: t.filter((x) => x > 33).length, over100: t.filter((x) => x > 100).length });

const stats = (t: number[]): SpeedFrames => {
  const s = timeStats(t);
  return { avg: s.avg, p95: s.p95, max: s.max };
};

export async function runSpeedCheck(input: SpeedInput, ctl: K2Control, progress?: (text: string) => void): Promise<SpeedReport> {
  const { scene, renderer: R, dpr } = input;
  const lm = R.lineMethod;
  const rep: SpeedReport = {
    method: lm.method === 'k' ? 'K（円を GPU で描く）' : lm.method === 'lines' ? '今の描き方' : '線を描いていない',
    msaa: msaaText(R), fallback: lm.fallback ?? null, segs: segsOf(scene).count, kAllocMB: lm.stats?.allocBytes ? r1(lm.stats.allocBytes / 1e6) : null,
    gestures: [], still: { avg: 0, p95: 0, max: 0 }, parts: [], modes: [], cull: [], order: [], stopped: null, error: null,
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
    // 表示の倍率 zoom は「デバイスの画素／図面の単位」。全体表示は画面いっぱい（デバイスの画素で合わせる）。
    // D-177 で直した：ビルド36 までは CSS ピクセルで合わせていたので、iPhone（画素の比 3）では「全体」が画面の 1/3 の大きさ、
    // 「16倍」が画面いっぱいの約 5.3 倍だった
    const z = Math.min((W * dpr) / bw, (H * dpr) / bh) * 0.94;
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
    const moveAt = (m: number): View[] => seq((k) => ({ cx: (m === 1 ? v0.cx : px) + (W * dpr * 0.6 * ease(k)) / (z * m), cy: (m === 1 ? v0.cy : py) + (H * dpr * 0.2 * ease(k)) / (z * m), zoom: z * m }));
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
    const tStart = performance.now();
    const sec = (): number => r1((performance.now() - tStart) / 1000);
    // D-177：B-0 の追加（拡大鏡の内訳・線の種類・太さ・画素数・MSAA）。どれも確かめ用の描き方で、ふだんの描き方は変えない。
    // 1 回目（描き方の準備・別の描画先を作る）は数えず、そのあと REP 回の平均
    const extraRows = (v: View): [string, () => void][] => {
      const iv = insetAt(v, 0);
      const ix = cw - magPx - 8, iy = ch - magPx - 8;
      const small = Math.round(magPx * 2 / 3);
      const L = { fills: false, lines: true, dots: false };
      const rows: [string, () => void][] = [
        ['拡大鏡だけ・全部の線（表なし）', () => R.drawInsetParts(iv, ix, iy, magPx, magPx, dpr)],
        ['拡大鏡だけ・1 画素だけ塗る（頂点の計算の重さ）', () => R.drawInsetParts(iv, ix, iy, magPx, magPx, dpr, { tiny: true })],
        [`拡大鏡だけ・大きさ 2/3（${Math.round(small / dpr)}、表なし）`, () => R.drawInsetParts(iv, cw - small - 8, ch - small - 8, small, small, dpr)],
      ];
      if (lm.method === 'k') {
        rows.push(
          ['円・円弧だけ（線だけ）', () => R.drawParts(v, dpr, L, false, { kind: 1 })],
          ['円・円弧だけ・1 画素', () => R.drawParts(v, dpr, L, true, { kind: 1 })],
          ['直線（実線）だけ', () => R.drawParts(v, dpr, L, false, { kind: 2 })],
          ['直線（実線）だけ・1 画素', () => R.drawParts(v, dpr, L, true, { kind: 2 })],
          ['破線・点線（直線）だけ', () => R.drawParts(v, dpr, L, false, { kind: 3 })],
          ['破線・点線（直線）だけ・1 画素', () => R.drawParts(v, dpr, L, true, { kind: 3 })],
        );
      }
      rows.push(
        ['線の太さを 1 画素に（線だけ）', () => R.drawParts(v, dpr, L, false, { thin: true })],
        ['画素を 1/4 に（同じ見え方を縦横半分で、線だけ）', () => R.drawParts(v, dpr, L, false, { shrink: true })],
        ['縦横半分の別の描画先・MSAA なし（線だけ）', () => R.drawParts(v, dpr, L, false, { target: 'plain' })],
        ['縦横半分の別の描画先・MSAA あり（線だけ）', () => R.drawParts(v, dpr, L, false, { target: 'msaa' })],
      );
      return rows;
    };
    let firstFrame = 0;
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
        if (m === 1 && !firstFrame) firstFrame = r1(done / REP);
      }
      for (const [label, f] of extraRows(v)) {
        f(); sync();
        let issue = 0, done = 0;
        for (let k = 0; k < REP; k++) {
          const t0 = performance.now();
          f();
          const t1 = performance.now();
          sync();
          issue += t1 - t0; done += performance.now() - t0;
        }
        rows.push({ label, issue: r1(issue / REP), done: r1(done / REP) });
      }
      // 拡大鏡だけ・表を作り終えてから（B-1 の拡大鏡用の表。作れない図面では出さない）
      if (lm.method === 'k') {
        const iv = insetAt(v, 0), ix = cw - magPx - 8, iy = ch - magPx - 8;
        R.swOverride = { kCull: true, motionImage: false };
        R.drawInsetParts(iv, ix, iy, magPx, magPx, dpr, { table: true });
        const ci = R.cullInfo.inset;
        for (let k = 0; k < 20000 && ci?.pending; k++) ci.step(4);
        R.drawInsetParts(iv, ix, iy, magPx, magPx, dpr, { table: true }); sync();
        if (ci?.current) {
          let issue = 0, done = 0;
          for (let k = 0; k < REP; k++) {
            const t0 = performance.now();
            R.drawInsetParts(iv, ix, iy, magPx, magPx, dpr, { table: true });
            const t1 = performance.now();
            sync();
            issue += t1 - t0; done += performance.now() - t0;
          }
          rows.push({ label: `拡大鏡だけ・表を作り終えてから（表 ${ci.current.count.toLocaleString()} 本）`, issue: r1(issue / REP), done: r1(done / REP) });
        } else rows.push({ label: `拡大鏡だけ・表を作り終えてから：表を作れない（${R.cullOff ?? '範囲が多すぎる'}）`, issue: 0, done: 0 });
        R.swOverride = { kCull: false, motionImage: false };
      }
      R.releaseProbeTargets();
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
    const runGestures = async (key: string, label: string, sw: DrawSw, motion: boolean, only?: string[]): Promise<SpeedMode> => {
      R.swOverride = sw;
      R.motion = false;
      R.draw(v0, dpr); sync();
      const mode: SpeedMode = { key, label, gestures: [], still: 0, settle: null, note: null, methods: methodNames(lm.method, sw) };
      const list: [string, View[], boolean][] = [...gestures.map(([l, vs]) => [l, vs, false] as [string, View[], boolean]),
        ['計測中（全体、拡大鏡を動かす）', seq(() => v0), true], ['計測中（16倍、拡大鏡を動かす）', seq(() => at(16)), true]];
      for (const [gl, views, withInset] of list) {
        if (only && !only.includes(gl)) continue;
        const t: number[] = [];
        const tPre: number[] = [], tPost: number[] = [];
        const how = { own: 0, share: 0, finish: 0, full: 0, off: 0, reuse: 0 };
        const tiles = { first: [] as number[], rebuild: [] as number[], reuse: [] as number[] };
        let img = 0;
        const full0 = R.cullInfo.main?.stats.fullFrames ?? 0;
        // 計測中は表示を動かさない（指で点を動かしている）ので、B-2 の「動かす間」にはしない
        R.motion = motion && !withInset;
        for (let k = 0; k < views.length; k++) {
          const t0 = performance.now();
          R.draw(views[k], dpr);
          const main = R.lastFrame;
          if (withInset) drawInset(views[k], k);
          sync();
          const dt = performance.now() - t0;
          t.push(dt);
          // D-182：表ができる前と後
          if (withInset) {
            // 表を使わない描き方（B-1 が切・使えない）の拡大鏡は off：前・後に入れない
            const h = R.lastInset.how;
            how[h]++;
            if (h !== 'off') (h === 'full' ? tPre : tPost).push(dt);
            const tl = R.lastInset.tile;
            if (tl) tiles[tl].push(dt);
          } else if (main.how !== 'exact') img++;
          else if (sw.kCull) (main.culled ? tPost : tPre).push(dt);
          if (k % 4 === 3 && !(await tick(`${label}：${gl}（${k + 1}/${views.length}）`))) throw new Error('stopped');
        }
        const full1 = R.cullInfo.main?.stats.fullFrames ?? 0;
        const part = (a: number[]): SpeedFrames & { n: number } => ({ ...stats(a), n: a.length });
        mode.gestures.push({
          label: gl, frames: stats(t), n: t.length, over33: t.filter((x) => x > 33).length, over100: t.filter((x) => x > 100).length,
          // B-1 を使えない図面（線分が少ないなど）では、どのこまも全部を描いている
          full: sw.kCull ? (R.cullOff ? t.length : Math.max(0, full1 - full0)) : null,
          ...(withInset || sw.kCull ? { pre: part(tPre), post: part(tPost) } : {}),
          ...(withInset ? { how } : { img }),
          ...(withInset && tiles.first.length + tiles.rebuild.length + tiles.reuse.length > 0 ? { tile: { first: tileFrames(tiles.first), rebuild: tileFrames(tiles.rebuild), reuse: tileFrames(tiles.reuse) } } : {}),
        });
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
    rep.order.push(`B-0 の内訳：0〜${sec()} 秒`);
    let tAt = sec();
    // D-182：アプリでいま入っている方式（拡大鏡の M-1〜M-3・円の細かい描き直しも）で、最初と最後に測る（順番・熱の揺れを見る）
    const act = actualSw();
    const actMotion = act.motionImage;
    const actOnly = ['全体で移動', '16倍で移動', '計測中（全体、拡大鏡を動かす）', '計測中（16倍、拡大鏡を動かす）'];
    rep.modes.push(await runGestures('actual-1', 'アプリの今の方式（1 回目・最初）', act, actMotion));
    rep.order.push(`アプリの今の方式（1 回目）：${tAt}〜${(tAt = sec())} 秒`);
    const base = await runGestures('now', '今の描き方', { kCull: false, motionImage: false }, false);
    rep.modes.push(base);
    rep.order.push(`今の描き方：${tAt}〜${(tAt = sec())} 秒`);
    rep.gestures = base.gestures;
    rep.still = { avg: base.still, p95: base.still, max: base.still };
    if (lm.method === 'k') { rep.modes.push(await runGestures('b1', 'B-1（見える線だけ描く）', { kCull: true, motionImage: false }, false)); rep.order.push(`B-1：${tAt}〜${(tAt = sec())} 秒`); }
    rep.modes.push(await runGestures('b12', 'B-1＋B-2（動かす間は直前の絵）', { kCull: lm.method === 'k', motionImage: true }, true));
    rep.order.push(`B-1＋B-2：${tAt}〜${(tAt = sec())} 秒`);
    // D-177：測る順番による揺れを見るため、B-1 → 今の描き方 の逆の順でもう一度（全体で移動・16倍で移動・計測中〈全体〉だけ）
    if (lm.method === 'k') {
      const only = ['全体で移動', '16倍で移動', '計測中（全体、拡大鏡を動かす）'];
      rep.modes.push(await runGestures('b1-rev', 'B-1（2 回目・逆の順で先に）', { kCull: true, motionImage: false }, false, only));
      rep.order.push(`B-1（2 回目）：${tAt}〜${(tAt = sec())} 秒`);
      rep.modes.push(await runGestures('now-rev', '今の描き方（2 回目・逆の順で後に）', { kCull: false, motionImage: false }, false, only));
      rep.order.push(`今の描き方（2 回目）：${tAt}〜${(tAt = sec())} 秒`);
    }
    rep.modes.push(await runGestures('actual-2', 'アプリの今の方式（2 回目・最後）', act, actMotion, actOnly));
    rep.order.push(`アプリの今の方式（2 回目）：${tAt}〜${(tAt = sec())} 秒`);
    // 最初と最後に同じ 1 こま（今の描き方・全体・全部）を描いて、続けて測ったことによる変わり方（温まり・熱）を見る
    {
      R.swOverride = { kCull: false, motionImage: false };
      R.motion = false;
      let done = 0;
      for (let k = 0; k < REP; k++) { const t0 = performance.now(); R.drawParts(v0, dpr, { fills: true, lines: true, dots: true }, false); sync(); done += performance.now() - t0; }
      rep.order.push(`同じ 1 こま（今の描き方・全体・全部）：最初 ${firstFrame}ms → 最後（${sec()} 秒後）${r1(done / REP)}ms`);
    }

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
    R.releaseProbeTargets();
    // 元の表示に戻す（ふだんの描き直しは呼び出し側が頼む）
    if (!g.isContextLost()) R.draw(start, dpr);
    stage('speed-end', rep.stopped ? 1 : rep.error ? 2 : 0);
  }
  return rep;
}

export function speedReportText(r: SpeedReport): string {
  const f = (x: SpeedFrames): string => `平均 ${x.avg}ms・95% ${x.p95}ms・最大 ${x.max}ms`;
  const lines = [
    '■ 動かす速さ（確認用ビルド。D-165、段階 B-0〜B-2：D-170、方式の名前・表の前後・最初と最後：D-182）',
    `描き方：${r.method}${r.fallback && r.method !== 'K（円を GPU で描く）' ? `（理由 ${r.fallback}）` : ''}・描く線分 ${r.segs.toLocaleString()} 本${r.kAllocMB !== null ? `・GPU の線データ ${r.kAllocMB}MB` : ''}・${r.msaa}`,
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
  const ff = (x: SpeedFrames & { n: number }): string => (x.n ? `${x.n} こま 平均 ${x.avg}ms・95% ${x.p95}ms・最大 ${x.max}ms` : 'なし');
  for (const m of r.modes) {
    lines.push('', `□ ${m.label}（1 こま、GPU が描き終えるまで）${m.note ? `　※${m.note}` : ''}`, `  方式：${m.methods}`);
    for (const gs of m.gestures) {
      const cnt = gs.n === undefined ? '' : `・33ms超 ${gs.over33}/${gs.n}・100ms超 ${gs.over100}/${gs.n}${gs.full === null || gs.full === undefined ? '' : `・全部描いた ${gs.full}`}`;
      lines.push(`  ${gs.label}：${f(gs.frames)}${cnt}`);
      if (gs.how && gs.how.off === gs.n) {
        lines.push('    拡大鏡は表を使わない描き方（毎こま全部の線）');
      } else if (gs.how) {
        lines.push(`    拡大鏡の表ができる前（全部の線で描いた）：${ff(gs.pre!)}／できた後：${ff(gs.post!)}`
          + `（自分の表 ${gs.how.own}・画面用の表〈M-3〉${gs.how.share}・そのこまで作り終えた〈M-2〉${gs.how.finish}・全部の線 ${gs.how.full}${gs.how.reuse ? `・取っておいた絵を写しただけ〈T-1〉${gs.how.reuse}` : ''}）`);
      }
      if (gs.tile) {
        const tf = (x: TileFrames): string => (x.n ? `${x.n} こま 平均 ${x.avg}ms・95% ${x.p95}ms・最大 ${x.max}ms・33ms超 ${x.over33}・100ms超 ${x.over100}` : 'なし');
        lines.push(`    T-1 拡大鏡の絵：最初に描いた ${tf(gs.tile.first)}／描き直した ${tf(gs.tile.rebuild)}／写しただけ ${tf(gs.tile.reuse)}`);
      }
      if (!gs.how && gs.pre) {
        lines.push(`    画面用の表ができる前（全部を描いた）：${ff(gs.pre)}／できた後：${ff(gs.post!)}${gs.img ? `／絵を見せたこま ${gs.img}` : ''}`);
      }
    }
    lines.push(`  止めた所の正確な絵（16倍）：${r1(m.still)}ms`);
    if (m.settle !== null) lines.push(`  止めてから正確な絵まで：指を離したらすぐ（離さずに止めたら 200ms、S-1 入りなら 120ms 待つ）＋描く ${r1(m.settle)}ms（いちばん遅い動き）`);
  }
  if (r.cull.length) lines.push('', ...r.cull);
  if (r.order.length) lines.push('', '□ 測った順番と時刻（D-177：順番・続けて測ったことによる揺れを見る）', ...r.order.map((x) => `  ${x}`));
  lines.push('', '目安（D-170）：第 1 目標 1 こま 33ms 以下、理想 16ms 以下、止めて正確な絵まで 0.5 秒以内（暫定）。表の作り直しは 1 こま 4ms 以内（暫定）');
  return lines.join('\n');
}

/** 拡大鏡の方式の比べ（D-177、M-1〜M-3）の 1 つの動き */
export interface MagGesture {
  label: string;
  frames: SpeedFrames;
  over33: number;
  over100: number;
  /** 拡大鏡を自分の表・画面用の表（M-3）・そのこまで作り終えた表（M-2）・全部の線で描いたこま */
  own: number; share: number; finish: number; full: number;
  /** 拡大鏡の表の作り始め・作り終え・取りやめ・広い範囲が多すぎて小さい範囲に替えた回数 */
  starts: number; done: number; cancels: number; fallbacks: number; wideSkips: number;
  /** M-2：作り終えようとした回数・間に合わなかった回数・使った時間、見送った回数 */
  finishTries: number; finishMiss: number; finishMs: SpeedFrames; finishSkip: number;
}
export interface MagMode { key: string; label: string; gestures: MagGesture[]; note: string | null; insetPeakMB: number; mainPeakMB: number; cpuMB: number; maxOver: number; insetCostMs: number | null }
export interface MagReport { segs: number; method: string; size: number; modes: MagMode[]; stopped: string | null; error: string | null }

/** 比べる方式（e2e-magcull と同じ並び） */
export const MAG_CONFIGS: { key: string; label: string; wide?: boolean; pad?: number; lead?: number; finish?: boolean; share?: boolean }[] = [
  { key: 'base', label: 'B-1＋B-2 のまま（拡大鏡の表の余白 25%）' },
  { key: 'm1-100', label: 'M-1 余白 100%', wide: true, pad: 1.0 },
  { key: 'm1-150', label: 'M-1 余白 150%', wide: true, pad: 1.5 },
  { key: 'm1-200', label: 'M-1 余白 200%', wide: true, pad: 2.0 },
  { key: 'm1-150-lead', label: 'M-1 余白 150%・先回り', wide: true, pad: 1.5, lead: 0.6 },
  { key: 'm2', label: 'M-2 だけ（そのこまで作り終える）', finish: true },
  { key: 'm3', label: 'M-3 だけ（画面用の表を使い回す）', share: true },
  { key: 'all', label: 'M-1（150%・先回り）＋M-2＋M-3', wide: true, pad: 1.5, lead: 0.6, finish: true, share: true },
];

/**
 * 確認用ビルドだけの検査（D-177）：計測中（画面の図面は止めたまま、拡大鏡だけ指に合わせて動かす）の速さを、拡大鏡の方式
 * （M-1 の余白・先回り、M-2、M-3、全部）ごとに、全体・16 倍 × 指の速さ 3 通り（途中で向きを変える）で測る。
 * 方式はその間だけ切り替え、終わったら元に戻す。図面の名前や中身は出さない（数と時間だけ）
 */
export async function runMagCheck(input: SpeedInput, ctl: K2Control, progress?: (text: string) => void): Promise<MagReport> {
  const { scene, renderer: R, dpr } = input;
  const lm = R.lineMethod;
  const rep: MagReport = { segs: segsOf(scene).count, method: lm.method, size: 0, modes: [], stopped: null, error: null };
  const start = { ...input.view };
  const g = R.context;
  const one = new Uint8Array(4);
  const sync = (): void => g.readPixels(0, 0, 1, 1, g.RGBA, g.UNSIGNED_BYTE, one);
  const tick = async (text: string): Promise<boolean> => {
    progress?.(text);
    await new Promise((r) => setTimeout(r, 0));
    if (!ctl.reason && !input.current()) ctl.stop('other');
    if (!ctl.reason && g.isContextLost()) ctl.stop('lost');
    return !ctl.reason;
  };
  const keepSw = R.swOverride, keepMotion = R.motion;
  const keepTune = { magPad: drawTune.magPad, magLead: drawTune.magLead };
  stage('magcheck', rep.segs / 1e6);
  try {
    if (lm.method !== 'k') throw new Error('K で描いていない図面なので、拡大鏡の表を使えません');
    const bb = scene.bounds;
    const W = input.width, H = input.height;
    const z = Math.min((W * dpr) / Math.max(1e-9, bb.maxX - bb.minX), (H * dpr) / Math.max(1e-9, bb.maxY - bb.minY)) * 0.94;
    const v0: View = { cx: (bb.minX + bb.maxX) / 2, cy: (bb.minY + bb.maxY) / 2, zoom: z };
    const segs = segsOf(scene);
    const p = new Float64Array(2);
    let px = v0.cx, py = v0.cy;
    if (segs.count) { segs.pointOf(Math.floor(segs.count * 0.37), false, p); px = p[0]; py = p[1]; }
    const v16: View = { cx: px, cy: py, zoom: z * 16 };
    const mag = input.magnifier ?? { size: 150, magnify: 3.5 };
    const magPx = Math.round(mag.size * dpr);
    rep.size = mag.size;
    const cw = g.drawingBufferWidth, ch = g.drawingBufferHeight;
    const FR = Math.max(12, Math.min(40, input.frames ?? 30));
    // 指の道：画面の中ほどから右下へ、途中で向きを変えて戻り、最後に横へ（急な方向転換）。step はこまごとの CSS ピクセル
    const path = (mv: View, step: number): View[] => {
      const out: View[] = [];
      let fx = -W * 0.1 * dpr, fy = H * 0.05 * dpr;
      for (let k = 0; k < FR; k++) {
        const ph = k / FR;
        const [dx, dy] = ph < 0.45 ? [1, -0.6] : ph < 0.8 ? [-1, 0.6] : [0.2, 1];
        fx += dx * step * dpr; fy += dy * step * dpr;
        out.push({ cx: mv.cx + fx / mv.zoom, cy: mv.cy + fy / mv.zoom, zoom: mv.zoom * mag.magnify });
      }
      return out;
    };
    const views: [string, View][] = [['全体', v0], ['16倍', v16]];
    const speeds: [string, number][] = [['ゆっくり', 2], ['ふつう', 8], ['速い', 24]];
    for (const c of MAG_CONFIGS) {
      drawTune.magPad = c.pad ?? keepTune.magPad;
      drawTune.magLead = c.lead ?? 0;
      R.swOverride = { kCull: true, motionImage: true, magWide: !!c.wide, magFinish: !!c.finish, magShare: !!c.share, fineCurve: stage5().fineCurve };
      R.resetCullTables();
      const mode: MagMode = { key: c.key, label: c.label, gestures: [], note: null, insetPeakMB: 0, mainPeakMB: 0, cpuMB: 0, maxOver: 0, insetCostMs: null };
      for (const [vl, mv] of views) {
        // 画面の図面を正確に描き、画面用の表を作り終えておく（計測中は画面は止まっている）
        R.motion = false;
        R.draw(mv, dpr);
        const mainT = R.cullInfo.main;
        for (let k = 0; k < 20000 && mainT?.pending; k++) mainT.step(4);
        R.draw(mv, dpr); sync();
        for (const [sl, sp] of speeds) {
          R.resetMagStats();
          const ins0 = R.cullInfo.inset ? { ...R.cullInfo.inset.stats } : null;
          const t: number[] = [];
          const how = { own: 0, share: 0, finish: 0, full: 0, off: 0, reuse: 0 };
          const vs = path(mv, sp);
          for (let k = 0; k < vs.length; k++) {
            const t0 = performance.now();
            R.draw(mv, dpr);
            R.drawInset(vs[k], cw - magPx - 8, ch - magPx - 8, magPx, magPx, dpr);
            sync();
            t.push(performance.now() - t0);
            how[R.lastInset.how]++;
            if (!(await tick(`${c.label}：${vl}・指${sl}（${k + 1}/${vs.length}）`))) throw new Error('stopped');
          }
          const ci = R.cullInfo.inset, st = ci?.stats, ms = R.magStats;
          mode.gestures.push({
            label: `${vl}・指${sl}`, frames: stats(t), over33: t.filter((x) => x > 33).length, over100: t.filter((x) => x > 100).length,
            own: how.own, share: how.share, finish: how.finish, full: how.full,
            starts: st ? st.starts - (ins0?.starts ?? 0) : 0, done: st ? st.done - (ins0?.done ?? 0) : 0, cancels: st ? st.cancels - (ins0?.cancels ?? 0) : 0,
            fallbacks: st ? st.fallbacks - (ins0?.fallbacks ?? 0) : 0,
            wideSkips: st ? st.wideSkips - (ins0?.wideSkips ?? 0) : 0,
            finishTries: ms.finishTries, finishMiss: ms.finishMiss, finishMs: stats(ms.finishMs), finishSkip: ms.finishSkipUnknown + ms.finishSkipSlow,
          });
        }
      }
      const ci = R.cullInfo.inset, cm = R.cullInfo.main;
      mode.insetPeakMB = ci ? r1(ci.peakGpuBytes / 1e6) : 0;
      mode.mainPeakMB = cm ? r1(cm.peakGpuBytes / 1e6) : 0;
      mode.cpuMB = r1(((ci?.cpuBytes ?? 0) + (cm?.cpuBytes ?? 0)) / 1e6);
      mode.maxOver = ci ? r1(ci.stats.maxOver) : 0;
      mode.insetCostMs = R.insetCostInfo ? r1(R.insetCostInfo.ms) : null;
      if (R.cullOff) mode.note = `B-1 を使えない：${R.cullOff}`;
      rep.modes.push(mode);
    }
  } catch (e) {
    if (ctl.reason) rep.stopped = STOP_TEXT[ctl.reason];
    else rep.error = e instanceof Error ? e.message : String(e);
  } finally {
    drawTune.magPad = keepTune.magPad;
    drawTune.magLead = keepTune.magLead;
    R.swOverride = keepSw;
    R.motion = keepMotion;
    R.resetCullTables();
    if (!g.isContextLost()) R.draw(start, dpr);
    stage('magcheck-end', rep.stopped ? 1 : rep.error ? 2 : 0);
  }
  return rep;
}

export function magReportText(r: MagReport): string {
  const f = (x: SpeedFrames): string => `平均 ${x.avg}・95% ${x.p95}・最大 ${x.max}ms`;
  const lines = [
    '■ 計測中の拡大鏡の方式の比べ（確認用ビルド、D-177：M-1〜M-3）',
    `描く線分 ${r.segs.toLocaleString()} 本・拡大鏡の大きさ ${r.size}・画面の図面は止めたまま拡大鏡だけ動かす（指は途中で 2 回向きを変える）`,
  ];
  if (r.error) lines.push(`測れませんでした：${r.error}`);
  if (r.stopped) lines.push(`止めました：${r.stopped}`);
  for (const m of r.modes) {
    lines.push('', `□ ${m.label}${m.note ? `　※${m.note}` : ''}`);
    for (const x of m.gestures) {
      lines.push(`  ${x.label}：${f(x.frames)}・33ms超 ${x.over33}・100ms超 ${x.over100}／自分の表 ${x.own}・画面用の表 ${x.share}・作り終えた ${x.finish}・全部 ${x.full}`
        + `／表 作り始め ${x.starts}・作り終え ${x.done}・取りやめ ${x.cancels}${x.fallbacks ? `・小さく替えた ${x.fallbacks}` : ''}${x.wideSkips ? `・初めから小さく ${x.wideSkips}` : ''}`
        + `${x.finishTries || x.finishSkip ? `／M-2 試した ${x.finishTries}・間に合わず ${x.finishMiss}・作る時間 ${f(x.finishMs)}・見送り ${x.finishSkip}` : ''}`);
    }
    lines.push(`  量：拡大鏡の表 GPU 最大 ${m.insetPeakMB}MB・画面用の表 GPU 最大 ${m.mainPeakMB}MB（作りかけと使っている表の両方、取り直しの途中も）・本体 ${m.cpuMB}MB`
      + `／表づくり 1 回の超過 最大 ${m.maxOver}ms${m.insetCostMs !== null ? `／拡大鏡を全部の線で描く時間 約 ${m.insetCostMs}ms` : ''}`);
  }
  lines.push('', '目安（D-170・D-177）：1 こま平均 16ms 以下・95% 33ms 以下。M-2 の作る時間は 20ms まで（拡大鏡の表だけの例外）');
  return lines.join('\n');
}
