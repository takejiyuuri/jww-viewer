/**
 * 確かめ用ビルドだけの検査：吸着の索引の新しい作り（CPU 第2段階・3-1・3-2）を、いま開いている図面で従来の索引と比べる。
 * ふだんの吸着・計測・図面のデータ・設定には触らない。
 *
 * - 比べる索引（いつも 1 つずつ作って、測り終えたら捨てる。2 つ以上の大きな索引を同時に持たない）
 *   1. 従来の索引（従来の形の図面）
 *   2. 3-1：何段かの升目（従来の形の図面）
 *   3. 第2段階：円の線分を持たない形の図面＋従来の索引
 *   4. 第2段階＋3-1
 *   5. 第2段階＋3-1＋3-2（円・円弧を 1 件で入れる）＝本命
 *   3〜5 のために、端末に取ってある同じ図面を「円の線分を持たない形」でもう一度読む（検査の中だけの写し。ふだんの図面とは別）。
 *   もう一度読むのは 100MB 未満の図面だけ（150MB 未満の決まりより狭くしている）。終わったら捨てる
 * - 比べるもの：吸着の答え（吸着先・いちばん近い線・近くの線の並び・指の近くの線分の並び）が 1 つ目と同じか、
 *   吸着 1 回の時間（中央値・95%・最大）、索引を作る時間、索引が持つ量・作る間の一時の量（数えた量。端末の実測ではない）
 * - あわせて、持たない円の線分を何百回も作り直して、毎回 1 ビットも同じか・従来の形の線分と同じかを確かめる（3-3 の前提）
 * - 切り替え（snapTable）は索引を作る間だけ入れ、すぐ元に戻す。localStorage などには何も書かない（ON の設定は残らない）
 * - 少しずつ区切って進め、そのたびに「中止」「アプリが裏へ」「別の図面を開いた」を調べ、どの止まり方でも後片付けをする
 * - 図面の名前や中身（座標・文字）は結果に入れない。数と時間だけ
 */
import type { Scene } from './render/builder.ts';
import { segsOf } from './render/segs.ts';
import { SnapIndex, snapTable } from './measure/snap.ts';
import type { LoadRequest, LoadResponse } from './jww/worker.ts';
import { K2Control, K2_MAX_FILE_BYTES, overBudgetStop, K2_STOP, type K2StopReason } from './kcheck2.ts';
import { mb, stage } from './stagelog.ts';

/** もう一度読む（円の線分を持たない形）のは、この大きさ未満の図面だけ */
export const SC_REPARSE_MAX_BYTES = 100 * 1024 * 1024;

export interface SnapCheckInput {
  /** 比べる土台の図面（従来の形：円の線分を持つ形） */
  scene: Scene;
  /**
   * 円の線分を持たない形の図面がもうあれば（表示中の図面を本命の形で開いているとき）、それを使い、もう一度読まない。
   * 無ければ、端末に取ってある同じ図面を検査の中だけで読む（100MB 未満だけ）
   */
  lazyScene?: Scene;
  fileBytes: number;
  /** 端末に取ってある同じ図面の中身を読む（無ければ null）。もう一度読むときだけ呼ぶ */
  readFile: () => Promise<ArrayBuffer | null>;
  /** 指の位置の数（既定 60。テストでは小さく） */
  points?: number;
  /** 円の作り直しの回数（既定 300） */
  repeats?: number;
}

interface Frames { median: number; p95: number; max: number }
export interface SnapIndexResult {
  label: string;
  /** 索引を作る時間（ms） */
  buildMs: number;
  /** 索引が持つ量・作る間の一時の量（バイト、数えた量） */
  bytes: number;
  tempBytes: number;
  /** 吸着 1 回の時間（ms） */
  snap: Frames;
  /** 半径ごとの吸着 1 回の時間（中央値・95%・最大、ms） */
  byRadius: { radius: string; snap: Frames }[];
  /** 1 つ目（従来の索引・従来の形）と比べた回数と、違った回数（違った所は、何番目の比べか・何の比べかだけ） */
  compared: number;
  diff: number;
  firstDiff: string[];
  /** 1 件にした円の数 */
  curveItems: number;
}
export interface SnapCheckReport {
  run: number;
  error?: string;
  stopped?: string;
  /** もう一度読まなかった理由（第2段階・3-2 を調べなかったとき） */
  skippedLazy?: string;
  /** 円の線分を持たない形の図面は、表示中の図面（本命の形で開いたもの）をそのまま使った（もう一度読んでいない） */
  lazyFromShown?: boolean;
  segments: number;
  queries: number;
  /** 図面のデータの量（数えた量）：従来の形・持たない形 */
  sceneBytes: number;
  lazySceneBytes: number;
  lazyParseMs: number;
  lazyCurves: number;
  indexes: SnapIndexResult[];
  /** 円の作り直し：調べた円・点・回数、毎回同じでなかった点、従来の形の線分と違った点 */
  regen: { curves: number; points: number; repeats: number; unstable: number; vsStored: number; viaPoint: number; ms: number } | null;
  /** 検査のあと、切り替えが元に戻っているか */
  restored: boolean;
  totalMs: number;
}

const STOP_TEXT: Record<K2StopReason, string> = {
  user: '中止を押した', hidden: 'アプリが裏へ回った', other: '別の図面を開いた', lost: 'GPU の描画を取り上げられた', error: '途中で失敗した',
};
class Stopped extends Error {}
let runs = 0;
const r2 = (x: number): number => Math.round(x * 100) / 100;
const frames = (t: number[]): Frames => {
  if (!t.length) return { median: 0, p95: 0, max: 0 };
  const s = [...t].sort((a, b) => a - b);
  return { median: r2(s[Math.floor((s.length - 1) / 2)]), p95: r2(s[Math.min(s.length - 1, Math.floor(s.length * 0.95))]), max: r2(s[s.length - 1]) };
};
const arrayBytes = (scene: Scene): number => {
  let n = 0;
  for (const v of Object.values(scene)) if (ArrayBuffer.isView(v)) n += v.byteLength;
  for (const v of Object.values(scene.entities ?? {})) if (ArrayBuffer.isView(v)) n += v.byteLength;
  return n;
};

type Priv = { nearbySegments(x: number, y: number, r: number, limit: number, pickable?: boolean): number[]; cell: number; minX: number; minY: number; gw: number; gh: number; offsets: Int32Array };

/** 索引を作る（切り替えは作る間だけ入れて、すぐ元に戻す） */
function build(scene: Scene, levels: boolean, curves: boolean): { index: SnapIndex; ms: number } {
  const keep = { levels: snapTable.levels, curves: snapTable.curves };
  const t = performance.now();
  try {
    snapTable.levels = levels;
    snapTable.curves = curves;
    const index = new SnapIndex(scene);
    return { index, ms: performance.now() - t };
  } finally {
    snapTable.levels = keep.levels;
    snapTable.curves = keep.curves;
  }
}

/**
 * 端末に取ってある図面を、検査の中だけで別の作業場で読む（ふだんの図面とは別の写し。使い終わったら捨てる）。
 * lazyCurves：円の線分を持たない形で読むか。止められたら Stopped で終わる
 */
export function parseCopy(buf: ArrayBuffer, lazyCurves: boolean, ctl: K2Control, onWorker?: (w: Worker | null) => void): Promise<Scene> {
  return new Promise<Scene>((resolve, reject) => {
    const w = new Worker(new URL('./jww/worker.ts', import.meta.url), { type: 'module' });
    onWorker?.(w);
    const end = (): void => { window.clearInterval(watch); w.terminate(); onWorker?.(null); };
    const watch = window.setInterval(() => {
      if (document.visibilityState === 'hidden') ctl.stop('hidden');
      if (ctl.reason) { end(); reject(new Stopped()); }
    }, 200);
    w.onmessage = (ev: MessageEvent<LoadResponse>) => {
      end();
      if (ev.data.ok) resolve(ev.data.scene); else reject(new Error(ev.data.error));
    };
    w.onerror = (ev) => { end(); reject(new Error(ev.message || '読み込みに失敗しました')); };
    const req: LoadRequest = { buffer: buf, name: 'check.jww', keep: false, compactTable: true, lazyCurves };
    w.postMessage(req, [buf]);
  });
}

export async function runSnapCheck(input: SnapCheckInput, ctl: K2Control, progress?: (text: string) => void): Promise<SnapCheckReport> {
  const t00 = performance.now();
  const run = ++runs;
  const before = { levels: snapTable.levels, curves: snapTable.curves };
  const base = input.scene;
  const rep: SnapCheckReport = {
    run, segments: segsOf(base).count, queries: 0, sceneBytes: arrayBytes(base), lazySceneBytes: 0, lazyParseMs: 0, lazyCurves: 0,
    indexes: [], regen: null, restored: false, totalMs: 0,
  };
  if (input.fileBytes >= K2_MAX_FILE_BYTES) {
    rep.stopped = `大きい図面（${Math.round(mb(input.fileBytes))} MB）なので調べませんでした（150MB 以上の図面では行いません）`;
    rep.restored = true;
    return rep;
  }
  { const why = overBudgetStop(input.scene); if (why) { rep.stopped = why; rep.restored = true; return rep; } }
  stage('sc', run, mb(input.fileBytes));
  let step = 0;
  let worker: Worker | null = null;
  let lazy: Scene | null = null;
  let cur: SnapIndex | null = null;
  const tick = async (text: string): Promise<void> => {
    progress?.(text);
    await new Promise((res) => setTimeout(res, 0));
    if (document.visibilityState === 'hidden') ctl.stop('hidden');
    if (ctl.reason) throw new Stopped();
    stage('sc-step', ++step);
  };
  try {
    // ---- 指の位置と半径（1 つ目の索引の升の大きさで決める。図面の中身は結果に入れない）----
    await tick('従来の索引を作っています');
    let b0 = build(base, false, false);
    cur = b0.index;
    const P = cur as unknown as Priv;
    const g0 = segsOf(base);
    const n = g0.count;
    const bb = base.bounds;
    const span = Math.max(bb.maxX - bb.minX, bb.maxY - bb.minY, 1e-6);
    let seed = 12345;
    const rnd = (): number => ((seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) / 4294967296);
    const NP = Math.max(4, input.points ?? 60);
    const pts: [number, number][] = [];
    for (let k = 0; k < NP; k++) pts.push([bb.minX + rnd() * (bb.maxX - bb.minX), bb.minY + rnd() * (bb.maxY - bb.minY)]);
    for (let k = 0; k < NP && n > 0; k++) {
      const i = Math.floor(rnd() * n);
      const e = 1e-9 * span * (rnd() - 0.5);
      pts.push([g0.x1(i) + e, g0.y1(i) - e], [(g0.x1(i) + g0.x2(i)) / 2, (g0.y1(i) + g0.y2(i)) / 2]);
    }
    for (let k = 0; k < NP / 3; k++) {
      const gx = Math.floor(rnd() * (P.gw + 1)), gy = Math.floor(rnd() * (P.gh + 1));
      pts.push([P.minX + gx * P.cell, P.minY + gy * P.cell]);
    }
    if (n > 0) {
      // 線分がいちばん混んだ升の中
      let best = 0, bc = 0;
      for (let c = 0; c < P.gw * P.gh; c++) { const k = P.offsets[c + 1] - P.offsets[c]; if (k > best) { best = k; bc = c; } }
      const gx = bc % P.gw, gy = Math.floor(bc / P.gw);
      for (let k = 0; k < NP / 2; k++) pts.push([P.minX + (gx + rnd()) * P.cell, P.minY + (gy + rnd()) * P.cell]);
    }
    const radii: [string, number][] = [['升の 1/4', P.cell / 4], ['升の 1 倍', P.cell], ['升の 4 倍', P.cell * 4], ['升の 16 倍', P.cell * 16]];
    rep.queries = pts.length * radii.length;
    // ---- 1 つの索引で、全部の指の位置・半径の答えと時間を取る ----
    const REP = 5;
    const answer = async (idx: SnapIndex, label: string): Promise<{ ans: string[]; times: number[][] }> => {
      const ans: string[] = [];
      const times: number[][] = radii.map(() => []);
      const pv = idx as unknown as Priv;
      let q = 0;
      for (const [x, y] of pts) {
        for (let ri = 0; ri < radii.length; ri++) {
          const r = radii[ri][1];
          const t = performance.now();
          let s = idx.query(x, y, r);
          for (let k = 1; k < REP; k++) s = idx.query(x, y, r);
          times[ri].push((performance.now() - t) / REP);
          ans.push(JSON.stringify(s));
          ans.push(JSON.stringify(idx.nearestLine(x, y, r)));
          ans.push(JSON.stringify(idx.linesNear(x, y, r)));
          ans.push(JSON.stringify(pv.nearbySegments(x, y, r, 400, false)));
          ans.push(JSON.stringify(pv.nearbySegments(x, y, r, 400, true)));
          if (++q % 40 === 0) await tick(`${label}：吸着の答えを取っています（${q}/${rep.queries}）`);
        }
      }
      return { ans, times };
    };
    const KINDS = ['吸着の答え', 'いちばん近い線', '近くの線', '指の近くの線分', '指の近くの線分（吸着先にしない線も）'];
    let ref: string[] = [];
    const record = (label: string, idx: SnapIndex, ms: number, res: { ans: string[]; times: number[][] }): void => {
      let diff = 0;
      const firstDiff: string[] = [];
      if (ref.length) {
        for (let k = 0; k < res.ans.length; k++) {
          if (res.ans[k] !== ref[k]) { diff++; if (firstDiff.length < 3) firstDiff.push(`${Math.floor(k / 5) + 1} 番目の${KINDS[k % 5]}`); }
        }
      }
      rep.indexes.push({
        label, buildMs: r2(ms), bytes: idx.bytes, tempBytes: idx.buildTempBytes,
        snap: frames(res.times.flat()), byRadius: radii.map(([name], ri) => ({ radius: name, snap: frames(res.times[ri]) })),
        compared: ref.length ? res.ans.length : 0, diff, firstDiff, curveItems: idx.curveCount,
      });
    };
    {
      const res = await answer(cur, '従来の索引');
      record('従来の索引（従来の形）', cur, b0.ms, res);
      ref = res.ans;
    }
    cur = null;
    await tick('3-1 の索引を作っています');
    b0 = build(base, true, false);
    cur = b0.index;
    record('3-1：何段かの升目（従来の形）', cur, b0.ms, await answer(cur, '3-1'));
    cur = null;
    // ---- 円の線分を持たない形でもう一度読む（検査の中だけ）----
    if (input.lazyScene && segsOf(input.lazyScene).count === n && input.lazyScene.linePos.length / 4 !== n) {
      lazy = input.lazyScene;
      rep.lazyFromShown = true;
      rep.lazySceneBytes = arrayBytes(lazy);
    } else if (input.fileBytes >= SC_REPARSE_MAX_BYTES) {
      rep.skippedLazy = `${Math.round(mb(input.fileBytes))} MB の図面なので、もう一度読む比べ（第2段階・3-2）はしませんでした（100MB 未満だけ）`;
    } else {
      await tick('端末に取ってある図面を読んでいます');
      const buf = await input.readFile();
      if (!buf) {
        rep.skippedLazy = '端末に取ってある図面が見つからないので、もう一度読む比べ（第2段階・3-2）はしませんでした';
      } else {
        await tick('円の線分を持たない形で読んでいます');
        const t = performance.now();
        lazy = await parseCopy(buf, true, ctl, (w) => { worker = w; });
        worker = null;
        rep.lazyParseMs = Math.round(performance.now() - t);
        rep.lazySceneBytes = arrayBytes(lazy);
      }
    }
    if (lazy) {
      const gl = segsOf(lazy);
      if (gl.count !== n) throw new Error(`円の線分を持たない形の図面の線分の数が違います（${gl.count}／${n}）`);
      const cl = lazy.curveLines;
      let lc = 0;
      gl.eachRun(0, n, (lo, hi, k) => { if (k >= 0 && cl && cl[k * 2] === lo && cl[k * 2 + 1] === hi - lo) lc++; });
      rep.lazyCurves = lc;
      const L = lazy;
      for (const [label, lv, cv] of [['第2段階：円の線分を持たない形＋従来の索引', false, false], ['第2段階＋3-1', true, false], ['第2段階＋3-1＋3-2（本命）', true, true]] as const) {
        await tick(`${label}：索引を作っています`);
        const bx = build(L, lv, cv);
        cur = bx.index;
        record(label, cur, bx.ms, await answer(cur, label));
        cur = null;
      }
      // ---- 円の作り直しが毎回同じか（持たない円の点を何百回も作り直す）----
      await tick('円の作り直しを確かめています');
      const want: [number, number][] = [];
      gl.eachRun(0, n, (lo, hi, k) => { if (k >= 0 && cl && cl[k * 2] === lo && cl[k * 2 + 1] === hi - lo) want.push([lo, hi]); });
      const pick = want.length <= 64 ? want : Array.from({ length: 64 }, (_, k) => want[Math.floor((k * want.length) / 64)]);
      const RP = Math.max(2, input.repeats ?? 300);
      const tr = performance.now();
      let points = 0, unstable = 0, vsStored = 0, viaPoint = 0;
      const stored = base.linePos;
      for (let c = 0; c < pick.length; c++) {
        const [lo, hi] = pick[c];
        const m = hi - lo;
        points += m * 2;
        const first = new Float32Array(m * 4), again = new Float32Array(m * 4);
        const reader = segsOf(L);
        reader.fill(lo, hi, { pos: first });
        const fu = new Uint32Array(first.buffer), au = new Uint32Array(again.buffer);
        const su = new Uint32Array(stored.buffer, stored.byteOffset + lo * 16, m * 4);
        for (let q = 0; q < m * 4; q++) if (fu[q] !== su[q]) vsStored++;
        for (let rr = 1; rr < RP; rr++) {
          reader.fill(lo, hi, { pos: again });
          for (let q = 0; q < m * 4; q++) if (au[q] !== fu[q]) unstable++;
          if (rr % 50 === 0) {
            // 1 本ずつ読む道（点を 1 つずつ作る）でも同じか。読むたびに新しい窓口にして、取っておいた点を使わせない
            const one = segsOf(L);
            for (let i = lo; i < hi; i++) {
              const o = (i - lo) * 4;
              if (Math.fround(one.x1(i)) !== first[o] || Math.fround(one.y1(i)) !== first[o + 1] || Math.fround(one.x2(i)) !== first[o + 2] || Math.fround(one.y2(i)) !== first[o + 3]) viaPoint++;
            }
          }
        }
        if (c % 8 === 7) await tick(`円の作り直しを確かめています（${c + 1}/${pick.length}）`);
      }
      rep.regen = { curves: pick.length, points, repeats: RP, unstable, vsStored, viaPoint, ms: Math.round(performance.now() - tr) };
    }
    stage('sc-ok', run);
  } catch (e) {
    if (e instanceof Stopped) {
      rep.stopped = STOP_TEXT[ctl.reason ?? 'user'];
    } else {
      rep.error = String((e as Error)?.message ?? e).slice(0, 200);
      ctl.stop('error');
    }
    stage('sc-stop', K2_STOP[ctl.reason ?? 'error'], step);
  } finally {
    // 後片付け：検査の中で作った索引・もう一度読んだ図面を捨て、切り替えを元に戻す。どの止まり方でもここを通る
    (worker as Worker | null)?.terminate();
    worker = null; lazy = null; cur = null;
    snapTable.levels = before.levels;
    snapTable.curves = before.curves;
    rep.restored = snapTable.levels === before.levels && snapTable.curves === before.curves;
    stage('sc-free', rep.restored ? 1 : 0);
  }
  void lazy; void cur;
  rep.totalMs = Math.round(performance.now() - t00);
  return rep;
}

const fr = (f: Frames): string => `${f.median}／${f.p95}／${f.max}`;
const MB = (b: number): string => (b < 1048576 ? `${Math.round(b / 1024)} KB` : `${(b / 1048576).toFixed(1)} MB`);

export function snapReportText(r: SnapCheckReport, lastEndedInCheck: boolean): string {
  const lines = [`■ 吸着の索引の比べ（従来 ／ 3-1 ／ 第2段階 ／ 第2段階＋3-1 ／ 第2段階＋3-1＋3-2）・この起動で ${r.run} 回目`];
  if (r.stopped) lines.push(`途中で止めました：${r.stopped}`);
  if (r.error) lines.push(`調べられませんでした：${r.error}`);
  if (r.skippedLazy) lines.push(r.skippedLazy);
  lines.push(`前回の起動は確かめ用の検査の途中で終わった：${lastEndedInCheck ? 'はい' : 'いいえ'}`);
  lines.push(`線分 ${r.segments}・指の位置×半径 ${r.queries} 通り（吸着 1 回の時間は 5 回の平均）`);
  lines.push(`図面のデータ（数えた量。端末の実測ではない）：従来の形 ${MB(r.sceneBytes)}${r.lazySceneBytes ? `・円の線分を持たない形 ${MB(r.lazySceneBytes)}（${r.lazyFromShown ? '表示中の図面をそのまま使った' : `もう一度読む ${r.lazyParseMs} ms`}、持たない円 ${r.lazyCurves}）` : ''}`);
  lines.push('索引ごと：作る時間・持つ量／作る間の一時の量（数えた量）・吸着 1 回 ms（中央値／95%／最大）・1 件にした円・従来の索引と違った答え（比べた数）');
  for (const x of r.indexes) {
    lines.push(`- ${x.label}：作る ${x.buildMs} ms・持つ ${MB(x.bytes)}／一時 ${MB(x.tempBytes)}・吸着 ${fr(x.snap)}・円 1 件 ${x.curveItems}・違った答え ${x.compared ? `${x.diff}（${x.compared}）` : '（これが基準）'}${x.firstDiff.length ? `・はじめの違い ${x.firstDiff.join('、')}` : ''}`);
    lines.push(`  半径ごと（中央値／95%／最大）：${x.byRadius.map((b) => `${b.radius} ${fr(b.snap)}`).join('・')}`);
  }
  if (r.regen) {
    const g = r.regen;
    lines.push(`円の作り直し：円 ${g.curves}・点 ${g.points}・${g.repeats} 回ずつ作り直して、毎回同じでなかった値 ${g.unstable}・従来の形の線分と違った値 ${g.vsStored}・1 本ずつ読む道で違った値 ${g.viaPoint}（${g.ms} ms）`);
  }
  lines.push(`後片付け：検査の索引と写しを捨てた・切り替えは${r.restored ? '元のまま（ふだんの吸着の索引には触っていない）' : '要確認'}・設定には何も書いていない・全体 ${r.totalMs} ms`);
  return lines.join('\n');
}

/**
 * 要点（D-142 3）：分けてコピーするときに先頭へ出す短い行。違った答え・作り直しの違い・調べなかった所・後片付けは省かない。
 * 速さは 従来の索引 → 本命（いちばん最後に作った索引）
 */
export function snapPoints(r: SnapCheckReport): string[] {
  const diff = r.indexes.reduce((a, x) => a + x.diff, 0);
  const g = r.regen;
  const regenDiff = g ? g.unstable + g.vsStored + g.viaPoint : 0;
  const head = r.error ? `調べられなかった（${r.error}）` : r.stopped ? `途中で止めた（${r.stopped}）` : '比べ終わった';
  const lines = [`- 吸着：${head}・従来の索引と違った答え ${diff}・円の作り直しで違った値 ${g ? regenDiff : '調べず'}`];
  const base = r.indexes[0];
  const last = r.indexes.length > 1 ? r.indexes[r.indexes.length - 1] : null;
  if (base && last) {
    lines.push(`  ${base.label} → ${last.label}：作る ${base.buildMs} → ${last.buildMs} ms・持つ ${MB(base.bytes)} → ${MB(last.bytes)}・吸着 1 回 中央／95%／最大 ${fr(base.snap)} → ${fr(last.snap)} ms（数えた量）`);
  }
  const nv: string[] = [];
  if (r.skippedLazy) nv.push(r.skippedLazy);
  if (!g && !r.error && !r.stopped) nv.push('円の作り直しを調べなかった');
  for (const x of r.indexes.slice(1)) if (!x.compared) nv.push(`${x.label} は比べられなかった`);
  if (nv.length) lines.push(`  未検証：${nv.join('／')}`);
  lines.push(`  後片付け：検査の索引と写しを捨てた・切り替えは${r.restored ? '元のまま' : '要確認'}`);
  return lines;
}
