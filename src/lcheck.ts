/**
 * 確かめ用ビルドだけの検査：「ふだんの開き方で比べる」。
 * いま開いている図面を、ふだんと同じ道筋（端末に取ってある図面を読み、開く処理を通す）で開き直し、
 * 従来の形（切り替え OFF）と本命（第2段階＋3-1＋3-2 を、その 1 回の開き直しの間だけ ON）を比べる。
 *
 * - この file は、開き直した図面から「指紋」（数と、比べるための短い印）を取る部分と、結果の文を作る部分。
 *   開き直しの流れ（順番・中止・後片付け）は main.ts の runLoadCheck
 * - 比べるもの：開き始めから表示完了までの段階ごとの時間、持っている量（数えた量。端末の実測ではない）、
 *   描画（画素）・吸着の答えと候補の順番・計測・累進・属性・レイヤが同じか
 * - 図面の名前や中身（座標・文字）は結果に入れない。数と時間と、中身から作った短い印（元へは戻せない）だけ
 */
import type { Scene } from './render/builder.ts';
import type { View } from './render/renderer.ts';
import { segsOf } from './render/segs.ts';
import type { SnapIndex, SnapResult } from './measure/snap.ts';
import { measureLengths, type MeasurePoint } from './measure/measure.ts';
import { extractChains } from './ruishin/extract.ts';
import { defaultOrigin, ordinates } from './ruishin/ordinate.ts';
import { entBlock, entLength, entLines, entRgb, entSize2, entText, entTris } from './render/entities.ts';

/** 指の位置の数（既定）。半径 4 通りずつ調べる */
export const LC_POINTS = 100;
/** 吸着の半径（画面の CSS 画素。アプリの吸着と同じ） */
const SNAP_PX = 22;
/** 画素の印を取るます目の一辺（画素） */
const TILE = 32;

const r1 = (x: number): number => Math.round(x * 10) / 10;
const r2 = (x: number): number => Math.round(x * 100) / 100;

// ---- 短い印（FNV-1a） ----
const F64 = new Float64Array(1);
const U32 = new Uint32Array(F64.buffer);
function hNum(h: number, x: number): number {
  F64[0] = x;
  h = Math.imul(h ^ U32[0], 16777619) >>> 0;
  return Math.imul(h ^ U32[1], 16777619) >>> 0;
}
function hStr(s: string, h = 2166136261): number {
  for (let k = 0; k < s.length; k++) h = Math.imul(h ^ s.charCodeAt(k), 16777619) >>> 0;
  return h;
}

export interface PrintInput {
  scene: Scene;
  index: SnapIndex;
  /** アプリの今の見え方で、図形・文字が見えているか（累進の列を作るのに使う） */
  entityVisible: (i: number) => boolean;
  textVisible: (ti: number) => boolean;
  /** その表示をアプリの描画面に描いて、画素を読む（読めなければ null）。読んだあとアプリが元の表示に描き直す */
  drawAndRead: (v: View) => { w: number; h: number; data: Uint8Array } | null;
  cssW: number;
  cssH: number;
  tick: (text: string) => Promise<void>;
  points?: number;
}

export interface Print {
  segments: number;
  entities: number;
  /** 線分を持たない円・円弧の数（本命の形で開いたときだけ 0 より大きい） */
  lazyCurves: number;
  /** 吸着の索引の形：今の 1 段の升目か、何段かの升目か。円を 1 件で入れた数 */
  indexLevels: number;
  indexCurves: number;
  queries: number;
  /** 吸着の答え（吸着先・いちばん近い線・近くの線の並び）の印。指の位置×半径×3 */
  snap: Uint32Array;
  /** 吸着 1 回の時間（ms） */
  snapMs: number[];
  /** 吸着した点どうしの計測（実寸 mm）の合計と区間 */
  measure: Float64Array;
  /** 累進の列の数と、列ごとの累進の値の印 */
  chains: number;
  ruishin: Uint32Array;
  ruishinError?: string;
  /** 図形の属性の印（16384 図形ずつ） */
  attrs: Uint32Array;
  texts: number;
  textHash: number;
  layerHash: number;
  scaleHash: number;
  /** 表示ごとの画素の印（32×32 画素のます目ごと） */
  pixels: { label: string; w: number; h: number; tiles: Uint32Array }[];
  /** 画素を読めなかった・描けていない疑いのある表示（ここに入った表示は比べず「未検証」にする） */
  pixelsFailed: string[];
  /** 計測できた組の数（吸着した点が 2 つそろった組） */
  measurePairs: number;
  printMs: number;
}

/** 画素を比べる表示（全部そろって初めて「描画が同じ」と言える） */
export const PRINT_VIEWS = ['全体表示', '4 倍', '16 倍', '64 倍'] as const;

function snapKey(s: SnapResult | null): string {
  return JSON.stringify(s);
}

/** 開き直した図面から指紋を取る（区切りごとに tick を呼ぶ。中止はそこで投げる） */
export async function takePrint(input: PrintInput): Promise<Print> {
  const t0 = performance.now();
  const { scene, index } = input;
  const g = segsOf(scene);
  const n = g.count;
  const e = scene.entities;
  const bb = scene.bounds;
  const bw = Math.max(bb.maxX - bb.minX, 1e-6), bh = Math.max(bb.maxY - bb.minY, 1e-6);
  const fit = Math.min(input.cssW / bw, input.cssH / bh) * 0.94;
  let lazy = 0;
  const cl = scene.curveLines;
  if (cl && scene.linePos.length / 4 !== n) g.eachRun(0, n, (lo, hi, k) => { if (k >= 0 && cl[k * 2] === lo && cl[k * 2 + 1] === hi - lo) lazy++; });
  const ix = index as unknown as { levelMode?: boolean; levels?: number; curveCount?: number };
  const pr: Print = {
    segments: n, entities: e.count, lazyCurves: lazy, indexLevels: ix.levelMode ? ix.levels ?? 1 : 0, indexCurves: ix.curveCount ?? 0,
    queries: 0, snap: new Uint32Array(0), snapMs: [], measure: new Float64Array(0), chains: 0, ruishin: new Uint32Array(0),
    attrs: new Uint32Array(0), texts: scene.texts.length, textHash: 0, layerHash: 0, scaleHash: 0, pixels: [], pixelsFailed: [], measurePairs: 0, printMs: 0,
  };

  // ---- 吸着（指の位置は図面の広さと線分の番号から決める。どちらの形でも同じ位置になる）----
  await input.tick('吸着の答えを取っています');
  let seed = 24680;
  const rnd = (): number => ((seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) / 4294967296);
  const NP = Math.max(4, input.points ?? LC_POINTS);
  const span = Math.max(bw, bh);
  const pts: [number, number][] = [];
  for (let k = 0; k < NP; k++) pts.push([bb.minX + rnd() * bw, bb.minY + rnd() * bh]);
  for (let k = 0; k < NP && n > 0; k++) {
    const i = Math.floor(rnd() * n);
    const d = 1e-9 * span * (rnd() - 0.5);
    pts.push([g.x1(i) + d, g.y1(i) - d], [(g.x1(i) + g.x2(i)) / 2, (g.y1(i) + g.y2(i)) / 2]);
  }
  const zooms = [fit, fit * 4, fit * 16, fit * 64];
  const radii = zooms.map((z) => SNAP_PX / z);
  pr.queries = pts.length * radii.length;
  const snap = new Uint32Array(pr.queries * 3);
  const firstHits: (SnapResult | null)[] = [];
  let q = 0;
  for (const [x, y] of pts) {
    for (let ri = 0; ri < radii.length; ri++) {
      const r = radii[ri];
      const t = performance.now();
      let s = index.query(x, y, r);
      s = index.query(x, y, r);
      s = index.query(x, y, r);
      pr.snapMs.push((performance.now() - t) / 3);
      snap[q * 3] = hStr(snapKey(s));
      snap[q * 3 + 1] = hStr(JSON.stringify(index.nearestLine(x, y, r)));
      snap[q * 3 + 2] = hStr(JSON.stringify(index.linesNear(x, y, r, 50)));
      if (ri === 1) firstHits.push(s);
      if (++q % 100 === 0) await input.tick(`吸着の答えを取っています（${q}/${pr.queries}）`);
    }
  }
  pr.snap = snap;

  // ---- 計測：吸着した点を 2 つずつ測る（縮尺の決め方はアプリと同じ）----
  const mp = (h: SnapResult): MeasurePoint => {
    const known = h.kind !== 'free' && !h.ambiguousGroup;
    return { x: h.x, y: h.y, glayer: h.glayer, kind: h.kind, scale: known ? (scene.scales[h.glayer] || null) : null };
  };
  const meas: number[] = [];
  for (let k = 0; k + 1 < firstHits.length; k += 2) {
    const a = firstHits[k], b = firstHits[k + 1];
    if (!a || !b) { meas.push(-1); continue; }
    const m = measureLengths([mp(a), mp(b)], 1);
    pr.measurePairs++;
    meas.push(m.total, m.segments[0] ?? 0, m.scales[0] ?? 0, m.mixed ? 1 : 0);
  }
  pr.measure = Float64Array.from(meas);

  // ---- 累進：アプリと同じ見え方で列を作り、列ごとに既定の起点からの累進の値 ----
  await input.tick('累進の列を作っています');
  try {
    const chains = extractChains(scene, { entity: input.entityVisible, text: input.textVisible });
    pr.chains = chains.length;
    pr.ruishin = Uint32Array.from(chains.map((c) => hStr(JSON.stringify(ordinates(c, defaultOrigin(c))))));
  } catch (err) {
    pr.ruishinError = String((err as Error)?.message ?? err).slice(0, 120);
  }

  // ---- 属性：図形ごとの欄（種類・レイヤ・線色・線種・色・グループ・大きさ・部品・線分の範囲・三角形の範囲・文字・円の短い半径・円弧の長さ・任意色）----
  await input.tick('属性を調べています');
  const CH = 16384;
  const attrs = new Uint32Array(Math.ceil(e.count / CH));
  for (let c = 0; c < attrs.length; c++) {
    let h = 2166136261;
    const end = Math.min(e.count, (c + 1) * CH);
    for (let i = c * CH; i < end; i++) {
      h = hNum(h, e.kind[i]); h = hNum(h, e.layer[i]); h = hNum(h, e.pen[i]); h = hNum(h, e.style[i]); h = hNum(h, e.color[i]);
      h = hNum(h, e.group[i]); h = hNum(h, e.size[i]); h = hNum(h, entBlock(e, i));
      const [ls, lc] = entLines(scene, i); h = hNum(h, ls); h = hNum(h, lc);
      const [ts, tc] = entTris(scene, i); h = hNum(h, ts); h = hNum(h, tc);
      h = hNum(h, entText(e, i)); h = hNum(h, entSize2(e, i)); h = hNum(h, entLength(e, i)); h = hNum(h, entRgb(e, i));
    }
    attrs[c] = h;
    if (c % 16 === 15) await input.tick(`属性を調べています（${Math.min(e.count, (c + 1) * CH)}/${e.count}）`);
  }
  pr.attrs = attrs;
  {
    let h = 2166136261;
    for (const t of scene.texts) h = hStr(JSON.stringify(t), h);
    pr.textHash = h;
    pr.layerHash = hStr(JSON.stringify(Array.from(scene.layerCounts ?? [])));
    let sh = 2166136261;
    for (const v of scene.scales) sh = hNum(sh, v);
    pr.scaleHash = sh;
  }

  // ---- 描画：アプリの描画面に、全体表示・4 倍・16 倍・64 倍を描いて画素の印を取る ----
  const i37 = Math.floor(n * 0.37);
  const px = n ? (g.x1(i37) + g.x2(i37)) / 2 : (bb.minX + bb.maxX) / 2;
  const py = n ? (g.y1(i37) + g.y2(i37)) / 2 : (bb.minY + bb.maxY) / 2;
  const views: [string, View][] = [
    [PRINT_VIEWS[0], { cx: (bb.minX + bb.maxX) / 2, cy: (bb.minY + bb.maxY) / 2, zoom: fit }],
    [PRINT_VIEWS[1], { cx: px, cy: py, zoom: fit * 4 }],
    [PRINT_VIEWS[2], { cx: px, cy: py, zoom: fit * 16 }],
    [PRINT_VIEWS[3], { cx: px, cy: py, zoom: fit * 64 }],
  ];
  for (const [label, v] of views) {
    await input.tick(`描画を調べています（${label}）`);
    let img: ReturnType<PrintInput['drawAndRead']> = null;
    try {
      img = input.drawAndRead(v);
    } catch {
      img = null;
    }
    // 読めなかった表示は飛ばさずに記録する（比べられなかったものを「違い 0」と数えないため）
    if (!img || img.w <= 0 || img.h <= 0 || img.data.length < img.w * img.h * 4) {
      pr.pixelsFailed.push(`${label}（画素を読めなかった）`);
      continue;
    }
    const tx = Math.ceil(img.w / TILE), ty = Math.ceil(img.h / TILE);
    const tiles = new Uint32Array(tx * ty).fill(2166136261);
    const d = img.data;
    for (let y = 0; y < img.h; y++) {
      const row = Math.floor(y / TILE) * tx;
      for (let x = 0; x < img.w; x++) {
        const o = (y * img.w + x) * 4;
        const t = row + Math.floor(x / TILE);
        const rgb = d[o] | (d[o + 1] << 8) | (d[o + 2] << 16);
        tiles[t] = Math.imul(tiles[t] ^ rgb, 16777619) >>> 0;
      }
    }
    // 線分があるのに全体表示が一色だけなら、描けていない疑い（同じように描けていない 2 つを「同じ」としないため）
    if (label === PRINT_VIEWS[0] && n > 0) {
      const c0 = d[0] | (d[1] << 8) | (d[2] << 16);
      let one = true;
      for (let o = 4; o < img.w * img.h * 4; o += 4) if ((d[o] | (d[o + 1] << 8) | (d[o + 2] << 16)) !== c0) { one = false; break; }
      if (one) { pr.pixelsFailed.push(`${label}（一色だけで、描けていない疑い）`); continue; }
    }
    pr.pixels.push({ label, w: img.w, h: img.h, tiles });
  }
  pr.printMs = Math.round(performance.now() - t0);
  return pr;
}

export interface PrintDiff {
  snap: { compared: number; diff: number; first: string[] };
  measure: { compared: number; diff: number };
  ruishin: { chains: [number, number]; diff: number };
  attrs: { chunks: number; diff: number };
  texts: boolean;
  layers: boolean;
  scales: boolean;
  segments: boolean;
  entities: boolean;
  pixels: { label: string; tiles: number; diff: number }[];
  /** 比べられなかった項目（ひとつでもあれば「同じ」とは言わない） */
  unverified: string[];
}

const SNAP_KINDS = ['吸着の答え', 'いちばん近い線', '近くの線の並び'];

/** 2 つの指紋を比べる（a を基準に） */
export function comparePrints(a: Print, b: Print): PrintDiff {
  const d: PrintDiff = {
    snap: { compared: Math.min(a.snap.length, b.snap.length), diff: 0, first: [] },
    measure: { compared: Math.min(a.measure.length, b.measure.length), diff: 0 },
    ruishin: { chains: [a.chains, b.chains], diff: 0 },
    attrs: { chunks: a.attrs.length, diff: 0 },
    texts: a.texts === b.texts && a.textHash === b.textHash,
    layers: a.layerHash === b.layerHash,
    scales: a.scaleHash === b.scaleHash,
    segments: a.segments === b.segments,
    entities: a.entities === b.entities,
    pixels: [],
    unverified: [],
  };
  const nv = (s: string): void => { if (!d.unverified.includes(s)) d.unverified.push(s); };
  if (d.snap.compared === 0) nv('吸着（比べた答えが 0 件）');
  if (a.snap.length !== b.snap.length) { d.snap.diff += Math.abs(a.snap.length - b.snap.length); nv('吸着（調べた数が合わない）'); }
  if (a.measurePairs === 0 || b.measurePairs === 0) nv('計測（吸着した点の組がない）');
  if (a.measure.length !== b.measure.length) nv('計測（組の数が合わない）');
  if (a.ruishinError || b.ruishinError) nv('累進（列を作れなかった）');
  if (a.attrs.length === 0 || a.attrs.length !== b.attrs.length) nv('属性（比べるまとまりがない・数が合わない）');
  for (let k = 0; k < d.snap.compared; k++) {
    if (a.snap[k] !== b.snap[k]) { d.snap.diff++; if (d.snap.first.length < 3) d.snap.first.push(`${Math.floor(k / 3) + 1} 番目の${SNAP_KINDS[k % 3]}`); }
  }
  for (let k = 0; k < d.measure.compared; k++) if (!Object.is(a.measure[k], b.measure[k])) d.measure.diff++;
  d.measure.diff += Math.abs(a.measure.length - b.measure.length);
  const nr = Math.max(a.ruishin.length, b.ruishin.length);
  for (let k = 0; k < nr; k++) if (a.ruishin[k] !== b.ruishin[k]) d.ruishin.diff++;
  if ((a.ruishinError ?? '') !== (b.ruishinError ?? '')) d.ruishin.diff++;
  const na = Math.max(a.attrs.length, b.attrs.length);
  for (let k = 0; k < na; k++) if (a.attrs[k] !== b.attrs[k]) d.attrs.diff++;
  for (const f of [...a.pixelsFailed, ...b.pixelsFailed]) nv(`画素 ${f}`);
  for (const label of PRINT_VIEWS) {
    const pa = a.pixels.find((p) => p.label === label);
    const pb = b.pixels.find((p) => p.label === label);
    if (!pa || !pb) { nv(`画素 ${label}（片方または両方で取れていない）`); continue; }
    if (pb.w !== pa.w || pb.h !== pa.h) { nv(`画素 ${label}（描画面の大きさが違う）`); continue; }
    let k = 0;
    for (let t = 0; t < pa.tiles.length; t++) if (pa.tiles[t] !== pb.tiles[t]) k++;
    d.pixels.push({ label: pa.label, tiles: pa.tiles.length, diff: k });
  }
  return d;
}

/** 1 回の開き直しの記録 */
export interface LoadRun {
  /** 何回目か・どちらの形か・どの図面か（1：比べる図面、0：続けて開く前の図面） */
  no: number;
  on: boolean;
  target: boolean;
  fileMB: number;
  ok: boolean;
  error?: string;
  /** 段階ごとの時間（ms） */
  readMs: number;
  totalMs: number;
  releaseMs: number;
  releasedMB: number;
  pendingMs: number;
  parseMs: number;
  indexMs: number;
  gpuMs: number;
  firstDrawMs: number;
  commitMs: number;
  /** 解析の中の内訳（ファイルを読む・図形を作る・全体の範囲）と、画面側で全体の範囲を求め直した時間（ms。D-138） */
  stepReadMs: number;
  stepBuildMs: number;
  stepFitMs: number;
  mainFitMs: number;
  /** アプリを起動してから開き始めるまでの秒数（続けての実行・順番の影響を見るため） */
  sinceLaunchS: number;
  /** 持っている量（数えた量。端末の実測ではない） */
  sceneMB: number;
  indexMB: number;
  indexTempMB: number;
  gpuMB: number;
  /** 前の図面を手放さずに持っていた量（手放したら 0） */
  prevKeptMB: number;
  print: Print | null;
}

export interface LoadCheckReport {
  run: number;
  kind: 'one' | 'chain';
  error?: string;
  stopped?: string;
  /** ふだんの形が本命（CPU 本命を既定 ON にした版）なら true。開き直す順番と、後片付けで戻す形がこれで決まる */
  usualOn?: boolean;
  /** K（円を GPU で描く）の切り替えが入っていて、比べる間は今の描き方にそろえたなら true */
  kPaused?: boolean;
  /** M（D-163）：ふだんは K の予定で開く設定なので、比べる回は K の予定なし（線分 500 万本相当まで）で開いたなら true */
  noKPlan?: boolean;
  runs: LoadRun[];
  /** 本命と従来の形の指紋の比べ（同じ図面どうし、従来の形の 1 回目を基準に） */
  diffs: { label: string; d: PrintDiff }[];
  /**
   * 終わったあと：ふだんの形に戻っているか。
   * override＝検査の形で開いている途中の読み込みが残っていない、flags＝ふだんの切り替えが検査の前と同じ、devSame＝開発用の記録が前と同じ、
   * sceneNow・indexNow＝表示中の図面と吸着の索引がふだんの形、reloaded＝後片付けでふだんの形に開き直した。
   * cleanupOk：true＝後片付けが済んだと確かめた、false＝ふだんの形に戻っていない、null＝確かめられなかった（成功とは表示しない）
   */
  after: {
    override: boolean; flags: boolean; devSame: boolean; sceneNow: boolean; indexNow: boolean; reloaded: boolean;
    cleanupOk: boolean | null; note?: string;
  };
  totalMs: number;
}

/** 比べの組の数（この数がそろわなければ「同じ」と言わない）：1 枚は従来の形の 1 回目を基準に 3 組、続けて開くは 1 組 */
export function expectedDiffs(kind: LoadCheckReport['kind']): number {
  return kind === 'one' ? 3 : 1;
}

/** 1 組の違いの合計（未検証の項目は数に入れない。別に数える） */
export function diffCount(d: PrintDiff): number {
  return d.snap.diff + d.measure.diff + d.ruishin.diff + d.attrs.diff + d.pixels.reduce((b, p) => b + p.diff, 0)
    + (d.texts ? 0 : 1) + (d.layers ? 0 : 1) + (d.scales ? 0 : 1) + (d.segments ? 0 : 1) + (d.entities ? 0 : 1);
}

export type LoadVerdict = 'same' | 'diff' | 'unverified' | 'cleanup' | 'failed';

/**
 * 検査ぜんたいの判定。必要な比べがすべて行えて、どこも違わなかったときだけ 'same'。
 * 止めた・失敗した → 'failed'、比べの組が足りない・比べられなかった項目がある → 'unverified'（違いがあれば 'diff' を先に出す）。
 * 比べた所がすべて同じでも、後片付けを確かめられなかった・終えられなかったときは 'cleanup'（検査全体は合格としない）
 */
export function loadVerdict(r: LoadCheckReport): { v: LoadVerdict; diff: number; unverified: string[]; text: string } {
  const diff = r.diffs.reduce((a, x) => a + diffCount(x.d), 0);
  const unverified: string[] = [];
  for (const x of r.diffs) for (const u of x.d.unverified) unverified.push(`${x.label}：${u}`);
  const need = expectedDiffs(r.kind);
  if (r.diffs.length < need) unverified.push(`比べた組が ${r.diffs.length}／${need}`);
  if (r.error || r.stopped) {
    return { v: 'failed', diff, unverified, text: `判定：検査失敗（${r.stopped ? `途中で止めた：${r.stopped}` : `調べられなかった：${r.error}`}。合格とはしない）` };
  }
  if (diff > 0) return { v: 'diff', diff, unverified, text: `判定：違いあり（${diff} か所${unverified.length ? `。ほかに未検証 ${unverified.length} 項目` : ''}）` };
  if (unverified.length) return { v: 'unverified', diff, unverified, text: `判定：未検証あり（${unverified.length} 項目。比べられた所に違いはないが、合格とはしない）` };
  const c = r.after.cleanupOk;
  if (c !== true) {
    return { v: 'cleanup', diff, unverified, text: `判定：合格としない（比べた ${need} 組は同じ・違い 0。ただし後片付けを${c === false ? '終えられなかった（ふだんの形に戻っていない）' : '確かめられなかった'}）` };
  }
  return { v: 'same', diff, unverified, text: `判定：同じ（必要な比べ ${need} 組をすべて行い、違い 0。後片付けも確かめた）` };
}

const med = (v: number[]): number => {
  if (!v.length) return 0;
  const s = [...v].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};
const p95 = (v: number[]): number => {
  if (!v.length) return 0;
  const s = [...v].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(s.length * 0.95))];
};

function runLine(r: LoadRun): string {
  const how = r.on ? '本命' : '従来の形';
  const which = r.target ? '' : '（前に開く図面）';
  if (!r.ok) return `- ${r.no} 回目 ${how}${which}：開けませんでした（${r.error ?? ''}）`;
  const p = r.print;
  const snap = p ? `・吸着 1 回 中央 ${r2(med(p.snapMs))}／95% ${r2(p95(p.snapMs))}／最大 ${r2(Math.max(0, ...p.snapMs))} ms` : '';
  return `- ${r.no} 回目 ${how}${which} ${r.fileMB} MB：端末から読む ${r.readMs}・開き始め〜表示完了 ${r.totalMs}（前の図面を手放す ${r.releaseMs}・仮保存 ${r.pendingMs}・解析 ${r.parseMs}［読む ${r.stepReadMs}・作る ${r.stepBuildMs}・全体の範囲 ${r.stepFitMs}］・画面側の全体の範囲 ${r.mainFitMs}・吸着の索引 ${r.indexMs}・GPU へ送る ${r.gpuMs}・最初の描画まで ${r.firstDrawMs}）・正式保存 ${r.commitMs} ms・起動から ${r.sinceLaunchS} 秒${snap}`
    + `\n  持っている量：図面のデータ ${r.sceneMB}・吸着の索引 ${r.indexMB}（作る間の一時 ${r.indexTempMB}）・GPU へ送った ${r.gpuMB} MB・前の図面 ${r.releasedMB > 0 ? `手放した ${r.releasedMB} MB` : r.prevKeptMB > 0 ? `持ったまま ${r.prevKeptMB} MB` : 'なし'}`
    + (p ? `・線分 ${p.segments}・図形 ${p.entities}・持たない円 ${p.lazyCurves}・索引 ${p.indexLevels ? `何段かの升目（${p.indexLevels} 段、円 1 件 ${p.indexCurves}）` : '従来の 1 段の升目'}` : '');
}

function diffLine(label: string, d: PrintDiff): string {
  const px = d.pixels.map((p) => `${p.label} ${p.diff}`).join('・');
  const nv = d.unverified.length ? `\n  未検証：${d.unverified.join('、')}` : '';
  return `- ${label}：吸着の答え 違い ${d.snap.diff}／${d.snap.compared}${d.snap.first.length ? `（${d.snap.first.join('、')}）` : ''}・計測 違い ${d.measure.diff}／${d.measure.compared}`
    + `・累進 違い ${d.ruishin.diff}（列 ${d.ruishin.chains[0]}／${d.ruishin.chains[1]}）・属性 違い ${d.attrs.diff}／${d.attrs.chunks} まとまり`
    + `・文字 ${d.texts ? '同じ' : '違う'}・レイヤ ${d.layers ? '同じ' : '違う'}・縮尺 ${d.scales ? '同じ' : '違う'}・線分の数 ${d.segments ? '同じ' : '違う'}・図形の数 ${d.entities ? '同じ' : '違う'}`
    + `\n  画素（32×32 画素のます目で違った数）：${px || '比べられた表示なし'}${nv}`;
}

export function loadReportText(r: LoadCheckReport, lastEndedInCheck: boolean): string {
  const [a1, b1] = r.usualOn ? ['本命', '従来の形'] : ['従来の形', '本命'];
  const title = r.kind === 'one' ? `ふだんの開き方で比べる（${a1} → ${b1} → ${b1} → ${a1}）` : `続けて開いて比べる（前の図面→この図面 を ${b1} と ${a1} で）`;
  const lines = [`■ ${title}・この起動で ${r.run} 回目`];
  if (r.stopped) lines.push(`途中で止めました：${r.stopped}`);
  if (r.error) lines.push(`調べられませんでした：${r.error}`);
  lines.push(`前回の起動は確かめ用の検査の途中で終わった：${lastEndedInCheck ? 'はい' : 'いいえ'}`);
  lines.push(`どれも端末に取ってある同じ図面を、ふだんと同じ道筋で開き直したもの（保存の状態をそろえている）。本命は第2段階＋3-1＋3-2 を入れた形、従来の形は 3 つとも切った形で、どちらもその 1 回の開き直しの間だけ。ふだんの形は${r.usualOn ? '本命（既定 ON）' : '従来の形（既定 OFF）'}`);
  if (r.noKPlan) lines.push('描き方：ふだんは大きな図面を K の予定（線データの予算の中で全部持つ）で開く設定だが、比べる回は本命も従来の形も K の予定なし（線分 500 万本相当まで）でそろえた。後片付けではふだんの形で開き直した');
  if (r.kPaused) lines.push('描き方：K（円を GPU で描く）の切り替えが入っているが、比べる間は本命も従来の形も今の描き方にそろえた（本体の形どうしを画素まで比べるため）。終わったあと表示中の図面は K に戻した');
  lines.push('時間は ms。開き始め〜表示完了は、文字を描くのを待つ 400 ms を除いたもの。量は MB で、数えた量（端末の実メモリではない。実メモリは iPhone のアプリの中からは測れない）');
  for (const run of r.runs) lines.push(runLine(run));
  const tg = r.runs.filter((x) => x.ok && x.target);
  const sum = (on: boolean, f: (x: LoadRun) => number): number => r1(med(tg.filter((x) => x.on === on).map(f)));
  if (tg.some((x) => x.on) && tg.some((x) => !x.on)) {
    lines.push(`まとめ（比べる図面の中央値 従来の形 → 本命）：表示完了 ${sum(false, (x) => x.totalMs)} → ${sum(true, (x) => x.totalMs)}・解析 ${sum(false, (x) => x.parseMs)} → ${sum(true, (x) => x.parseMs)}`
      + `・吸着の索引 ${sum(false, (x) => x.indexMs)} → ${sum(true, (x) => x.indexMs)} ms・図面のデータ ${sum(false, (x) => x.sceneMB)} → ${sum(true, (x) => x.sceneMB)}`
      + `・吸着の索引 ${sum(false, (x) => x.indexMB)} → ${sum(true, (x) => x.indexMB)} MB`);
    lines.push(`  解析の中と画面側（中央値 従来の形 → 本命 ms）：読む ${sum(false, (x) => x.stepReadMs)} → ${sum(true, (x) => x.stepReadMs)}`
      + `・作る ${sum(false, (x) => x.stepBuildMs)} → ${sum(true, (x) => x.stepBuildMs)}・全体の範囲 ${sum(false, (x) => x.stepFitMs)} → ${sum(true, (x) => x.stepFitMs)}`
      + `・画面側の全体の範囲 ${sum(false, (x) => x.mainFitMs)} → ${sum(true, (x) => x.mainFitMs)}`);
    const onSnap = tg.filter((x) => x.on && x.print).flatMap((x) => x.print!.snapMs);
    const offSnap = tg.filter((x) => !x.on && x.print).flatMap((x) => x.print!.snapMs);
    lines.push(`  吸着 1 回（中央／95%／最大 ms）：従来の形 ${r2(med(offSnap))}／${r2(p95(offSnap))}／${r2(Math.max(0, ...offSnap))} → 本命 ${r2(med(onSnap))}／${r2(p95(onSnap))}／${r2(Math.max(0, ...onSnap))}`);
  }
  lines.push('同じか（従来の形の 1 回目を基準に）：');
  for (const x of r.diffs) lines.push(diffLine(x.label, x.d));
  if (!r.diffs.length) lines.push('- 比べられた組がありません');
  const vd = loadVerdict(r);
  lines.push(vd.text);
  if (vd.unverified.length) lines.push(`  未検証の項目：${vd.unverified.join('／')}`);
  const a = r.after;
  lines.push(`後片付け：${a.cleanupOk === true ? 'ふだんの形に戻ったことを確かめた' : a.cleanupOk === false ? 'ふだんの形に戻っていない（要確認）' : '確かめられなかった（要確認）'}${a.note ? `（${a.note}）` : ''}`);
  lines.push(`終わったあと：検査の形で開いている途中の読み込み ${a.override ? '残っていない' : '残っている（要確認）'}・切り替え ${a.flags ? 'ふだんのまま' : '変わった（要確認）'}・開発用の記録 ${a.devSame ? '前と同じ' : '変わった（要確認）'}`
    + `・表示中の図面 ${a.sceneNow ? 'ふだんの形' : 'ふだんの形でない（要確認）'}・吸着の索引 ${a.indexNow ? 'ふだんの形' : 'ふだんの形でない（要確認）'}${a.reloaded ? '・後片付けでふだんの形に開き直した' : ''}・全体 ${r.totalMs} ms`);
  return lines.join('\n');
}

/**
 * 要点（D-142 3）：分けてコピーするときに先頭へ出す短い行。判定・違い・未検証・後片付けは省かない。
 * 速さは比べる図面の中央値（従来の形 → 本命）と、その比（本命÷従来）
 */
export function loadPoints(r: LoadCheckReport): string[] {
  const vd = loadVerdict(r);
  const lines = [`- 開き方：${vd.text}`];
  const tg = r.runs.filter((x) => x.ok && x.target);
  const m = (on: boolean, f: (x: LoadRun) => number): number => r1(med(tg.filter((x) => x.on === on).map(f)));
  const ratio = (a: number, b: number): string => (a > 0 ? (b / a).toFixed(2) : '—');
  if (tg.some((x) => x.on) && tg.some((x) => !x.on)) {
    const t0 = m(false, (x) => x.totalMs), t1 = m(true, (x) => x.totalMs);
    const onSnap = tg.filter((x) => x.on && x.print).flatMap((x) => x.print!.snapMs);
    const offSnap = tg.filter((x) => !x.on && x.print).flatMap((x) => x.print!.snapMs);
    lines.push(`  表示完了の中央値 従来の形 ${t0} → 本命 ${t1} ms（本命÷従来 ${ratio(t0, t1)}）・図面のデータ ${m(false, (x) => x.sceneMB)} → ${m(true, (x) => x.sceneMB)} MB`
      + `・吸着の索引 ${m(false, (x) => x.indexMB)} → ${m(true, (x) => x.indexMB)} MB・吸着 1 回 95%／最大 ${r2(p95(offSnap))}／${r2(Math.max(0, ...offSnap))} → ${r2(p95(onSnap))}／${r2(Math.max(0, ...onSnap))} ms（数えた量）`);
  } else {
    lines.push('  速さの比べ：本命と従来の形の両方がそろわなかったので、比べられなかった（未検証）');
  }
  const bad = r.runs.filter((x) => !x.ok);
  if (bad.length) lines.push(`  開けなかった回：${bad.map((x) => `${x.no} 回目（${x.error ?? ''}）`).join('・')}`);
  if (vd.unverified.length) lines.push(`  未検証：${vd.unverified.join('／')}`);
  const a = r.after;
  lines.push(`  後片付け：${a.cleanupOk === true ? 'ふだんの形に戻ったことを確かめた' : a.cleanupOk === false ? 'ふだんの形に戻っていない（要確認）' : '確かめられなかった（要確認）'}${a.note ? `（${a.note}）` : ''}`);
  return lines;
}
