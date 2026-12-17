// 段階 A-3（D-163）：M（線分の数の代わりに量の予算で止める）と図形の数の安全上限の確かめ（ブラウザ不要）。
//   node --experimental-transform-types tools/verify-budget.ts [図面のパス ...]
// 1. 予算の値（GPU の線データ 140,000,000 バイト・本体の線分 500 万本相当・今の描き方 500 万本・図形 150 万個／合計 500 万個）
// 2. 合成図面（線・円・円弧・楕円・破線・部品）を、予算を小さくした K の予定で読み、4 つの予算（GPU・本体・描く線分・行の数）の
//    どれで止めても：表を実際に作った量が予算の中・予算の近くまで使っている・欠けた原因は「予算」・欠けた図形の数え・
//    描いた線分は上限なしで読んだものの頭と 1 つも違わない・曲線の範囲が正しい・吸着は描いた図形にだけ当たる
// 3. 予算が十分なら、K の予定で読んだものは上限なしで読んだもの（K の予定なし）と描画データが 1 バイトも違わない
// 4. 図形の数の安全上限（小さくして確かめる）：ぴったり上限で止まる・150 万個（部品の展開を止める）の意味はそのまま・
//    欠けた数え・壊れた図形が無い・吸着は出した図形にだけ当たる
// 5. 引数の図面（1 枚ずつ別の子プロセス）：K の予定で読んで、欠けの有無・量（数えた量と、K の表を実際に作った量が同じ）・
//    上限なしで読んだものとの一致（指紋）・後ろの図形への吸着・累進の列・時間・PC の実測メモリ
// 図面の名前は引数のファイル名だけを出す（中身・座標は出さない）
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { spawnSync } from 'node:child_process';
import { loadDrawing } from '../src/formats/load.ts';
import {
  CURVE_STRIDE, KIND, MAX_ENTITIES, MAX_LINE_FLOATS, TRUNCATED_WARNING, buildLimits, lineTable, type Scene,
} from '../src/render/builder.ts';
import {
  CPU_LINE_BUDGET, GPU_LINE_BUDGET, K_MAX_SEGMENTS, MAX_ENTITIES_HARD, NOW_MAX_SEGMENTS, cpuLineBytes, kAllocBytes, kMaxRows,
} from '../src/render/budget.ts';
import { K_TEX_W, kPrecheck, kSize, kTables } from '../src/render/kdraw.ts';
import { segsOf } from '../src/render/segs.ts';
import { SnapIndex, snapTable } from '../src/measure/snap.ts';
import { extractChains } from '../src/ruishin/extract.ts';
import { makeJww } from './jww-synth.mjs';

let failures = 0;
const check = (msg: string, ok: boolean, info?: unknown): void => {
  if (ok) console.log(`OK  ${msg}`);
  else { failures++; console.log(`NG  ${msg}`, info === undefined ? '' : JSON.stringify(info)); }
};
const MB = (b: number): number => Math.round(b / 1e5) / 10;
const toAb = (u: Uint8Array): ArrayBuffer => u.buffer.slice(u.byteOffset, u.byteOffset + u.byteLength) as ArrayBuffer;
const DEF = { ...buildLimits };
const resetLimits = (): void => { Object.assign(buildLimits, DEF); };

/** 描画データの指紋（線・曲線・区切り・塗り・点・吸着点・図形の表・文字・欠けの数え） */
function digest(scene: Scene): string {
  let h = 0x811c9dc5;
  const bytes = (b: Uint8Array): void => { for (let i = 0; i < b.length; i++) { h ^= b[i]; h = Math.imul(h, 0x01000193); } };
  const num = (n: number): void => bytes(new Uint8Array(new Float64Array([n]).buffer));
  const view = (v: ArrayBufferView | undefined): void => {
    if (!v) { num(-1); return; }
    num(v.byteLength); bytes(new Uint8Array(v.buffer, v.byteOffset, v.byteLength));
  };
  for (const [k, v] of Object.entries(scene).sort(([a], [b]) => (a < b ? -1 : 1))) {
    if (k === 'kPlan') continue;
    if (ArrayBuffer.isView(v)) { bytes(new TextEncoder().encode(k)); view(v); }
  }
  for (const [k, v] of Object.entries(scene.entities).sort(([a], [b]) => (a < b ? -1 : 1))) {
    if (ArrayBuffer.isView(v)) { bytes(new TextEncoder().encode(k)); view(v); } else if (typeof v === 'number') num(v);
  }
  num(scene.segCount ?? -1);
  for (const t of scene.texts) { num(t.x); num(t.y); num(t.entity); bytes(new TextEncoder().encode(t.text)); }
  bytes(new TextEncoder().encode(JSON.stringify(scene.missing ?? null)));
  bytes(new TextEncoder().encode(JSON.stringify(scene.curveKeep ?? null)));
  return (h >>> 0).toString(16).padStart(8, '0');
}

/** K の表を実際に作って、確保する量・行の数・本体の量を出す（builder の数え方と同じ式に、作った表の数を入れる） */
function kMeasure(scene: Scene): { n: number; lines: number; runs: number; curves: number; anchors: number; alloc: number; allocBuilder: number; rows: number; cpu: number; ms: number } {
  const t = performance.now();
  const tb = kTables(scene, scene.lineStyle, scene.lineDist, false);
  const ms = performance.now() - t;
  const n = tb.segments, runs = tb.runs.length >> 1;
  const curveRows = tb.A.length / 4 / K_TEX_W, anchorRows = tb.E.length / 4 / K_TEX_W;
  const s = kSize(n, tb.lines, runs, tb.curves, tb.anchors, curveRows, anchorRows);
  return {
    n, lines: tb.lines, runs, curves: tb.curves, anchors: tb.anchors, alloc: s.allocBytes,
    allocBuilder: kAllocBytes(n, tb.lines, runs, tb.curves, tb.anchors),
    rows: kMaxRows(n, tb.lines, runs, tb.curves, tb.anchors),
    cpu: cpuLineBytes(n, tb.lines, runs, tb.curves), ms,
  };
}

/** 曲線の範囲・区切りが壊れていないか（K の予定で予算に当たったあとも） */
function structureOk(scene: Scene): string | null {
  const n = scene.segCount ?? scene.linePos.length / 4;
  const cl = scene.curveLines;
  if (cl) {
    for (let k = 0; k < cl.length; k += 2) {
      if (cl[k] + cl[k + 1] > n) return `曲線 ${k / 2} の線分の範囲が描く線分の外`;
      if (scene.curveKeep && scene.segRuns && cl[k + 1] === 0) return `曲線 ${k / 2} の線分が 0 本`;
    }
  }
  const runs = scene.segRuns;
  if (runs) {
    let at = 0;
    for (let r = 0; r < runs.length; r += 2) {
      if (runs[r] !== at && r > 0 && runs[r] < at) return `区切り ${r / 2} が戻っている`;
      at = runs[r];
    }
    if (at > n) return '区切りが描く線分の外';
  }
  const ent = scene.entities.count;
  const R = segsOf(scene);
  for (let i = 0; i < n; i += Math.max(1, Math.floor(n / 20000))) if (R.entity(i) >= ent) return `線分 ${i} の図形が表の外`;
  for (const t of scene.texts) if (t.entity >= ent) return '文字の図形が表の外';
  return null;
}

/** 描いた線分の頭が、上限なしで読んだものと同じか（位置・色・レイヤ・吸着・図形） */
function prefixSame(cut: Scene, full: Scene): string | null {
  const A = segsOf(cut), B = segsOf(full);
  const n = A.count;
  if (n > B.count) return `描く線分が多い ${n} > ${B.count}`;
  const a = new Float64Array(2), b = new Float64Array(2);
  const step = Math.max(1, Math.floor(n / 200000));
  for (let i = 0; i < n; i += i > n - 5000 ? 1 : step) {
    for (const end of [false, true]) {
      A.pointOf(i, end, a); B.pointOf(i, end, b);
      if (a[0] !== b[0] || a[1] !== b[1]) return `線分 ${i} の位置が違う`;
    }
    if (A.color(i) !== B.color(i) || A.layer(i) !== B.layer(i) || A.snap(i) !== B.snap(i) || A.entity(i) !== B.entity(i)) return `線分 ${i} の属性が違う`;
  }
  const ec = cut.entities.count;
  for (let e = 0; e < ec; e += Math.max(1, Math.floor(ec / 100000))) {
    if (cut.entities.kind[e] !== full.entities.kind[e] || cut.entities.layer[e] !== full.entities.layer[e]) return `図形 ${e} が違う`;
  }
  return null;
}

/** 吸着：描いた最後の図形の線の端点には吸着し、出さなかった図形（番号が表の外）には当たらない */
function snapOk(scene: Scene): string | null {
  snapTable.levels = true; snapTable.curves = true;
  const snap = new SnapIndex(scene);
  const R = segsOf(scene);
  const n = R.count, ent = scene.entities.count;
  const p = new Float64Array(2);
  let tried = 0;
  for (let i = n - 1; i >= 0 && tried < 20; i -= Math.max(1, Math.floor(n / 997))) {
    // 吸着しない線（文字の飾り・塗りの縁など、吸着の印が 0 の線）は除く
    if (R.snap(i) === 0) continue;
    R.pointOf(i, false, p);
    const got = snap.query(p[0], p[1], 0.5);
    tried++;
    if (got.kind === 'free') return `線分 ${i} の近くで吸着しない`;
    const near = snap.nearestLine(p[0], p[1], 0.5);
    if (near.index >= n || (near.index >= 0 && R.entity(near.index) >= ent)) return `最寄りの線 ${near.index} が描く線分の外`;
  }
  return null;
}

async function loadBuf(buf: ArrayBuffer, name: string): Promise<{ scene: Scene; warnings: string[] }> {
  const { scene, info } = await loadDrawing(buf.slice(0), name);
  return { scene, warnings: info.warnings };
}

// ---------------------------------------------------------------- 1. 予算の値
check('予算の値：GPU の線データ 140,000,000 バイト・今の描き方 500 万本・本体の線分 500 万本相当（1 本 29 バイト）',
  GPU_LINE_BUDGET === 140_000_000 && NOW_MAX_SEGMENTS === 5_000_000 && CPU_LINE_BUDGET === 5_000_000 * 29 && MAX_LINE_FLOATS / 4 === NOW_MAX_SEGMENTS,
  { GPU_LINE_BUDGET, NOW_MAX_SEGMENTS, CPU_LINE_BUDGET, MAX_LINE_FLOATS });
check('図形の数：150 万個（部品の展開を止める）はそのまま・合計の安全上限 500 万個（D-165）', MAX_ENTITIES === 1_500_000 && MAX_ENTITIES_HARD === 5_000_000,
  { MAX_ENTITIES, MAX_ENTITIES_HARD });
check('描く線分の安全上限（暫定）が今の描き方より大きい', K_MAX_SEGMENTS > NOW_MAX_SEGMENTS, { K_MAX_SEGMENTS });
check('既定では K の予定は入っていない（読み込みごとに worker が入れる）', buildLimits.kPlan === false);

const args = process.argv.slice(2);
if (args[0] === '--child') {
  await child(args[1], args[2] as 'plan' | 'full' | 'now');
  process.exit(0);
}

// ---------------------------------------------------------------- 2・3. 合成図面で予算に当てる
/** 線・円・円弧・楕円・破線・部品の合成図面（並びを混ぜて、どこで切れても曲線と線が混ざるように） */
function synth(nGroups: number): ArrayBuffer {
  const entities: Record<string, unknown>[] = [];
  const defs = [{ no: 1, name: 'B', entities: [{ arc: [0, 0, 30, 0, 0, true] }, { line: [-30, 0, 30, 0] }, { arc: [0, 0, 12, 0.3, 2.0, false, 0.4, 0.6] }] }];
  for (let g = 0; g < nGroups; g++) {
    const x = (g % 60) * 200, y = Math.floor(g / 60) * 200;
    entities.push({ line: [x, y, x + 150, y + 40], color: 1 + (g % 8) });
    entities.push({ arc: [x + 80, y + 80, 20 + (g % 50) * 3, 0, 0, true], color: 2, style: 1 + (g % 3) });
    entities.push({ arc: [x + 60, y + 120, 15 + (g % 7), 0.2, 4.0, false], color: 3 });
    entities.push({ arc: [x + 120, y + 60, 25, 0, 0, true, 0.5, 0.4], color: 4 });
    if (g % 5 === 0) entities.push({ ref: 1, at: [x + 100, y + 150] });
    if (g % 3 === 0) entities.push({ line: [x, y + 190, x + 190, y + 190], style: 2 });
  }
  return toAb(makeJww({ entities, defs }));
}

lineTable.lazy = true;
snapTable.levels = true; snapTable.curves = true;
const synBuf = synth(2400);
resetLimits();
const full = (await loadBuf(synBuf, 'synth.jww')).scene;
const fullK = kMeasure(full);
console.log(`INFO 合成図面：図形 ${full.entities.count.toLocaleString()}・描く線分 ${(full.segCount ?? 0).toLocaleString()}・実の線分 ${fullK.lines.toLocaleString()}・曲線 ${fullK.curves.toLocaleString()}・目印 ${fullK.anchors.toLocaleString()}・K の確保 ${MB(fullK.alloc)}MB`);
check('合成図面は上限なし（今の上限の中）で欠けない', full.missing === undefined);

// 予算が十分：K の予定と K の予定なしで同じ
resetLimits(); buildLimits.kPlan = true;
const planBig = (await loadBuf(synBuf, 'synth.jww')).scene;
check('予算が十分なら、K の予定で読んだものは K の予定なしと描画データが 1 バイトも違わない', digest(planBig) === digest(full) && planBig.kPlan === true,
  { plan: digest(planBig), now: digest(full) });
check('K の予定で数えた確保量（builder の式）と、K の表を実際に作った量が同じ', fullK.alloc === fullK.allocBuilder, fullK);

// 予算を小さくして、それぞれで止める
const budgets: { name: string; set: () => void; used: (m: ReturnType<typeof kMeasure>) => number; limit: () => number; slack: number }[] = [
  { name: 'GPU の線データ', set: () => { buildLimits.kGpuBytes = Math.floor(fullK.alloc * 0.6); }, used: (m) => m.alloc, limit: () => buildLimits.kGpuBytes, slack: 0 },
  { name: '本体の線データ', set: () => { buildLimits.kCpuBytes = Math.floor(fullK.cpu * 0.55); }, used: (m) => m.cpu, limit: () => buildLimits.kCpuBytes, slack: 0.97 },
  { name: '描く線分の数', set: () => { buildLimits.kSegments = Math.floor(fullK.n * 0.45); }, used: (m) => m.n, limit: () => buildLimits.kSegments, slack: 0.999 },
  { name: 'テクスチャの行の数', set: () => { buildLimits.kMaxRows = Math.max(1, fullK.rows - 1); }, used: (m) => m.rows, limit: () => buildLimits.kMaxRows, slack: 0.5 },
];
for (const bg of budgets) {
  resetLimits(); buildLimits.kPlan = true; bg.set();
  const { scene, warnings } = await loadBuf(synBuf, 'synth.jww');
  const m = kMeasure(scene);
  const used = bg.used(m), lim = bg.limit();
  console.log(`INFO 予算「${bg.name}」で止める：上限 ${lim.toLocaleString()}・使った ${used.toLocaleString()}・描く線分 ${m.n.toLocaleString()}・図形 ${scene.entities.count.toLocaleString()}・原因 ${JSON.stringify(scene.missing?.causes)}`);
  check(`予算「${bg.name}」：作った表は予算の中`, used <= lim && m.alloc <= buildLimits.kGpuBytes && m.cpu <= buildLimits.kCpuBytes && m.n <= buildLimits.kSegments
    && (buildLimits.kMaxRows === 0 || m.rows <= buildLimits.kMaxRows), { used, lim, m });
  // GPU はテクスチャの行（4096 件）ごとに確保するので、余りは曲線の表の 1 行ぶん（16 行×4096×4 バイト）と目印の 1 行ぶんまで
  const rowStep = (16 + 4) * K_TEX_W * 4;
  if (bg.slack > 0) check(`予算「${bg.name}」：予算の近くまで使っている（${Math.round(bg.slack * 100)}% 以上）`, used >= lim * bg.slack, { used, lim });
  else check(`予算「${bg.name}」：予算の近くまで使っている（余りがテクスチャの行の刻み ${rowStep.toLocaleString()} バイト以内）`, lim - used <= rowStep, { used, lim });
  check(`予算「${bg.name}」：欠けた原因は「予算」で、欠けた図形の数えと「一部未表示」の警告が出る`,
    !!scene.missing && scene.missing.causes[0] === 'budget' && warnings.includes(TRUNCATED_WARNING)
    && Object.values(scene.missing.none).reduce((s, v) => s + (v ?? 0), 0) + Object.values(scene.missing.part).reduce((s, v) => s + (v ?? 0), 0) > 0,
    scene.missing);
  check(`予算「${bg.name}」：描いた線分・図形は上限なしで読んだものの頭と同じ`, prefixSame(scene, full) === null, prefixSame(scene, full));
  check(`予算「${bg.name}」：曲線の範囲・区切り・図形の番号が壊れていない`, structureOk(scene) === null, structureOk(scene));
  check(`予算「${bg.name}」：吸着は描いた図形にだけ当たる`, snapOk(scene) === null, snapOk(scene));
  check(`予算「${bg.name}」：K の表を作れる（使えない理由が無い）`, kPrecheck(scene) === null, kPrecheck(scene));
}

// K の予定なしは今までどおり線分の数で止まる（予算を小さくしても効かない）
resetLimits(); buildLimits.kGpuBytes = 1000; buildLimits.lineFloats = Math.floor(fullK.n * 0.5) * 4;
{
  const { scene } = await loadBuf(synBuf, 'synth.jww');
  check('K の予定なしでは予算は見ず、今までどおり線分の数で止まる（原因は「線分」）', scene.missing?.causes[0] === 'lines' && segsOf(scene).count === fullK.n * 0.5 - (fullK.n * 0.5 % 1),
    { causes: scene.missing?.causes, n: segsOf(scene).count, want: Math.floor(fullK.n * 0.5) });
}
// 円の線分を持つ形（CPU 本命 OFF）では、K の予定を渡しても入らない
resetLimits(); buildLimits.kPlan = true; buildLimits.kGpuBytes = 1000; lineTable.lazy = false;
{
  const { scene } = await loadBuf(synBuf, 'synth.jww');
  check('円の線分を持つ形（CPU 本命 OFF）では K の予定は入らない', scene.kPlan === undefined && scene.missing === undefined, { kPlan: scene.kPlan, missing: scene.missing });
}
lineTable.lazy = true;

// ---------------------------------------------------------------- 4. 図形の数の安全上限
{
  // ふつうの図形 1,200 個（安全上限 1,000・部品の展開を止める 600）：ぴったり 1,000 個で止まり、部品は展開しない
  const ents: Record<string, unknown>[] = [];
  for (let i = 0; i < 1200; i++) ents.push(i % 4 === 0 ? { arc: [i * 10, 0, 4, 0, 0, true] } : { line: [i * 10, 0, i * 10 + 5, 5] });
  ents.push({ ref: 1, at: [0, 100] });
  const buf = toAb(makeJww({ entities: ents, defs: [{ no: 1, entities: [{ line: [0, 0, 1, 1] }] }] }));
  for (const plan of [false, true]) {
    resetLimits(); buildLimits.kPlan = plan; buildLimits.entitiesHard = 1000; buildLimits.entities = 600;
    const { scene, warnings } = await loadBuf(buf, 'ent.jww');
    const none = scene.missing?.none ?? {};
    check(`図形の安全上限（${plan ? 'K の予定' : 'K の予定なし'}）：ふつうの図形がぴったり上限で止まる・原因は「図形の合計」・部品は展開しない`,
      scene.entities.count === 1000 && !!scene.missing?.causes.includes('entitiesHard') && warnings.includes(TRUNCATED_WARNING)
      && (none.line ?? 0) + (none.arc ?? 0) === 200 && (none.block ?? 0) === 1,
      { count: scene.entities.count, missing: scene.missing });
    check(`図形の安全上限（${plan ? 'K の予定' : 'K の予定なし'}）：壊れた所が無く、吸着は出した図形にだけ当たる`, structureOk(scene) === null && snapOk(scene) === null,
      [structureOk(scene), snapOk(scene)]);
  }
  // 部品の中で合計が上限に届く：ふつうの図形 300 個＋部品（線 900 本）。展開を止める 500 個は部品の途中で立つが、その部品は最後まで出し（今と同じ）、合計 1,000 個で止まる
  const ents2: Record<string, unknown>[] = [];
  for (let i = 0; i < 300; i++) ents2.push({ line: [i, 0, i, 5] });
  ents2.push({ ref: 1, at: [0, 0] }, { ref: 1, at: [0, 50] });
  const blk: Record<string, unknown>[] = [];
  for (let i = 0; i < 900; i++) blk.push({ line: [i, 10, i, 20] });
  const buf2 = toAb(makeJww({ entities: ents2, defs: [{ no: 1, entities: blk }] }));
  resetLimits(); buildLimits.entitiesHard = 1000; buildLimits.entities = 500;
  {
    const { scene } = await loadBuf(buf2, 'ent2.jww');
    check('図形の安全上限：部品の中で届いてもぴったり上限で止まり、2 つ目の部品は展開しない・欠けた数えが出る',
      scene.entities.count === 1000 && !!scene.missing && scene.missing.causes.includes('entitiesHard') && structureOk(scene) === null && snapOk(scene) === null,
      { count: scene.entities.count, missing: scene.missing });
  }
  // 上限に届かなければ、展開を止める上限だけで今と同じ（安全上限を足しても変わらない）
  resetLimits(); buildLimits.entities = 500;
  const a = (await loadBuf(buf2, 'ent2.jww')).scene;
  buildLimits.entitiesHard = 50_000_000;
  const b = (await loadBuf(buf2, 'ent2.jww')).scene;
  check('図形の安全上限に届かない図面は、安全上限が無いときと描画データが同じ', digest(a) === digest(b) && a.entities.count === 1200, { a: a.entities.count });
}
resetLimits();

// ---------------------------------------------------------------- 5. 引数の図面
interface ChildOut {
  file: string; mode: string; fileMB: number; loadMs: number; snapMs: number; entities: number; segs: number; phys: number; curves: number;
  causes: string[] | null; digest: string; chains: number; k: ReturnType<typeof kMeasure> | null; kUsable: string | null;
  structure: string | null; snap: string | null; lateSnap: string; snapBytes: number; texts: number; tris: number;
  rss: { base: number; peak: number; after: number };
}
async function child(path: string, mode: 'plan' | 'full' | 'now'): Promise<void> {
  lineTable.lazy = true; snapTable.levels = true; snapTable.curves = true;
  if (mode === 'plan') { buildLimits.kPlan = true; buildLimits.kMaxRows = 16384; }
  if (mode === 'full') buildLimits.lineFloats = 400_000_000;
  const status = (): Record<string, number> => {
    const o: Record<string, number> = {};
    for (const l of readFileSync('/proc/self/status', 'utf8').split('\n')) {
      const m = /^(Vm\w+):\s+(\d+) kB/.exec(l);
      if (m) o[m[1]] = Number(m[2]) * 1024;
    }
    return o;
  };
  const base = status().VmRSS;
  let b: Buffer | null = readFileSync(path);
  const fileBytes = b.byteLength;
  const t = performance.now();
  const { scene } = await loadDrawing(b.byteOffset === 0 && b.byteLength === b.buffer.byteLength ? b.buffer as ArrayBuffer : toAb(b), basename(path));
  const loadMs = performance.now() - t;
  b = null;
  (globalThis as { gc?: () => void }).gc?.();
  const t2 = performance.now();
  const index = new SnapIndex(scene);
  const snapMs = performance.now() - t2;
  const st = status();
  // いちばん後ろの線の図形（線）の端点に吸着するか（500 万本より後ろ）
  const R = segsOf(scene);
  const n = R.count;
  let lateSnap = 'なし';
  const p = new Float64Array(2), q = new Float64Array(2);
  for (let i = n - 1; i >= Math.max(0, n - 200000); i--) {
    const e = R.entity(i);
    if (scene.entities.kind[e] !== KIND.line || R.snap(i) === 0) continue;
    R.pointOf(i, false, p); R.pointOf(i, true, q);
    const len = Math.hypot(q[0] - p[0], q[1] - p[1]);
    if (!(len > 1e-3)) continue;
    const r = Math.max(len * 0.05, 0.05);
    const g = index.query(p[0] + r * 0.3, p[1] + r * 0.3, r);
    const err = Math.hypot(g.x - p[0], g.y - p[1]);
    lateSnap = `${i}:${g.kind}:${err < 1e-6 ? 'ok' : err.toExponential(1)}`;
    break;
  }
  const pre = kPrecheck(scene);
  const out: ChildOut = {
    file: basename(path), mode, fileMB: MB(fileBytes), loadMs: Math.round(loadMs), snapMs: Math.round(snapMs),
    entities: scene.entities.count, segs: n, phys: scene.linePos.length / 4, curves: scene.curves ? scene.curves.length / CURVE_STRIDE : 0,
    causes: scene.missing ? scene.missing.causes.map(String) : null, digest: digest(scene), chains: extractChains(scene).length,
    k: pre ? null : kMeasure(scene), kUsable: pre, structure: structureOk(scene), snap: snapOk(scene), lateSnap, snapBytes: index.bytes,
    texts: scene.texts.length, tris: scene.triPos.length / 6,
    rss: { base, peak: st.VmHWM, after: st.VmRSS },
  };
  process.stdout.write(`${JSON.stringify(out)}\n`);
}

const files = args;
if (!files.length) console.log('INFO 図面のパスが無いので、実際の図面での確かめは省いた');
for (const f of files) {
  const res: Record<string, ChildOut> = {};
  for (const mode of ['plan', 'full', 'now'] as const) {
    const r = spawnSync(process.execPath, [...process.execArgv, '--max-old-space-size=12000', '--expose-gc', process.argv[1], '--child', f, mode], { encoding: 'utf8', maxBuffer: 1 << 26 });
    const line = r.stdout.split('\n').find((l) => l.startsWith('{'));
    if (r.status !== 0 || !line) { check(`${basename(f)} ${mode}：読めた`, false, r.stderr.split('\n').filter((l) => !/Experimental|trace-warnings/.test(l)).slice(0, 4)); continue; }
    res[mode] = JSON.parse(line) as ChildOut;
  }
  const P = res.plan, F = res.full, N = res.now;
  if (!P || !F || !N) continue;
  const name = basename(f);
  const d = (x: number): number => MB(x - P.rss.base);
  console.log(`INFO ${name}（${P.fileMB}MB）K の予定：図形 ${P.entities.toLocaleString()}・描く線分 ${P.segs.toLocaleString()}（実の線分 ${P.phys.toLocaleString()}・曲線 ${P.curves.toLocaleString()}）・文字 ${P.texts.toLocaleString()}・塗り ${P.tris.toLocaleString()}・欠け ${JSON.stringify(P.causes)}`);
  if (P.k) console.log(`INFO   K の表：確保 ${MB(P.k.alloc)}MB（予算 140MB）・本体の線データ ${MB(P.k.cpu)}MB（予算 ${MB(CPU_LINE_BUDGET)}MB）・いちばん長いテクスチャ ${P.k.rows} 行・作る時間 ${Math.round(P.k.ms)}ms`);
  console.log(`INFO   読み込み ${P.loadMs}ms（今の上限 ${N.loadMs}ms）・吸着索引 ${P.snapMs}ms・${MB(P.snapBytes)}MB（今の上限 ${MB(N.snapBytes)}MB）・PC の Node 実測 読み込み中の最大 +${d(P.rss.peak)}MB・あと +${d(P.rss.after)}MB（今の上限 +${MB(N.rss.peak - N.rss.base)}MB）`);
  console.log(`INFO   今の上限（K の予定なし）：描く線分 ${N.segs.toLocaleString()}・欠け ${JSON.stringify(N.causes)}・累進の列 ${N.chains}（K の予定 ${P.chains}・上限なし ${F.chains}）`);
  if (P.kUsable) {
    console.log(`INFO   K は使えない図面（${P.kUsable}）`);
    continue;
  }
  check(`${name}：K の予定で作った表は予算の中（GPU ${MB(P.k!.alloc)}MB・本体 ${MB(P.k!.cpu)}MB・描く線分 ${P.segs.toLocaleString()}）`,
    P.k!.alloc <= GPU_LINE_BUDGET && P.k!.cpu <= CPU_LINE_BUDGET && P.segs <= K_MAX_SEGMENTS && P.k!.rows <= 16384, P.k);
  check(`${name}：数えた確保量（読み込みの式）と、K の表を実際に作った量が同じ`, P.k!.alloc === P.k!.allocBuilder, P.k);
  const fullFits = F.causes === null || !F.causes.includes('lines');
  if (P.causes === null) {
    check(`${name}：K の予定で全部表示（欠けなし）、上限なしで読んだものと描画データが 1 バイトも違わない`, P.digest === F.digest && P.segs === F.segs, { P: P.digest, F: F.digest });
    check(`${name}：累進の列が上限なしと同じ`, P.chains === F.chains);
  } else {
    check(`${name}：K の予定で欠けたなら、原因は予算か図形の上限（線分 500 万本ではない）`, !P.causes.includes('lines'), P.causes);
    console.log(`INFO   上限なしで全部を表示するのに要る量：描く線分 ${F.segs.toLocaleString()}（${fullFits ? '' : '線分で欠け'}）`);
  }
  check(`${name}：曲線の範囲・区切り・図形の番号が壊れていない`, P.structure === null, P.structure);
  check(`${name}：吸着は描いた図形にだけ当たる`, P.snap === null, P.snap);
  check(`${name}：いちばん後ろの線の端点に吸着する（${P.lateSnap}）`, /:ok$/.test(P.lateSnap) || P.lateSnap === 'なし', P.lateSnap);
  if (N.segs >= NOW_MAX_SEGMENTS) console.log(`INFO   今の上限では ${N.segs.toLocaleString()} 本で欠ける（K の予定では ${P.segs.toLocaleString()} 本）`);
}

console.log(failures ? `NG: ${failures} 件` : 'すべて OK');
process.exit(failures ? 1 : 0);
