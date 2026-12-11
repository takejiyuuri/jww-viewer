// 大きい図面の対策 段階 5 ウ：図形ごとの属性の表を詰めた形と、従来の形で、すべての図形・すべての欄が同じになるかを確かめる。
// 1. Builder に、ふつうの積み方と、前提が崩れる積み方（図形の外の線分・閉じないまま次の図形）を乱数で積み、2 つの形を比べる
// 2. JWW・DXF・SXF（SFC・P21）の合成図面と、手元の見本（samples/）を両方の形で読み、全部の欄と描画用データを比べる
// 3. 読む関数（二分探索）と、順にたどる読み手の速さ
import { readFileSync } from 'node:fs';
import { Builder, Palette, KIND, entityTable, finishScene, type Scene } from '../src/render/builder.ts';
import { RangeWalker, entLines, entTris, entityTableBytes, expandEntities, type ExpandedEntities } from '../src/render/entities.ts';
import { loadDrawing } from '../src/formats/load.ts';
import { makeJww } from './jww-synth.mjs';
import { basicDxf } from './dxf-synth.mjs';
import { listSamples } from './samples.mjs';

let failures = 0;
const check = (msg: string, ok: boolean, info?: unknown): void => {
  if (ok) console.log(`OK  ${msg}`);
  else { failures++; console.log(`NG  ${msg}`, info ?? ''); }
};

const FIELDS: (keyof ExpandedEntities)[] = [
  'kind', 'layer', 'group', 'pen', 'style', 'color', 'block', 'lineStart', 'lineCount', 'triStart', 'triCount',
  'text', 'size', 'size2', 'length', 'rgb',
];

/** 2 つの表の違い（無ければ null）。値はバイトで比べる（-0 と 0、NaN も見分ける） */
function tableDiff(a: ExpandedEntities, b: ExpandedEntities): string | null {
  if (a.count !== b.count) return `図形の数 ${a.count} / ${b.count}`;
  for (const f of FIELDS) {
    const x = a[f] as ArrayBufferView, y = b[f] as ArrayBufferView;
    const xb = new Uint8Array(x.buffer, x.byteOffset, x.byteLength), yb = new Uint8Array(y.buffer, y.byteOffset, y.byteLength);
    if (xb.length !== yb.length) return `${f} の長さ ${xb.length} / ${yb.length}`;
    for (let i = 0; i < xb.length; i++) if (xb[i] !== yb[i]) return `${f} の ${Math.floor(i / (x as unknown as { BYTES_PER_ELEMENT: number }).BYTES_PER_ELEMENT)} 番目`;
  }
  return null;
}

/** 表以外の Scene の中身の違い（無ければ null） */
function sceneDiff(a: Scene, b: Scene): string | null {
  for (const k of Object.keys(a) as (keyof Scene)[]) {
    if (k === 'entities') continue;
    const x = a[k] as unknown, y = b[k] as unknown;
    if (ArrayBuffer.isView(x) && ArrayBuffer.isView(y)) {
      const xb = new Uint8Array(x.buffer, x.byteOffset, x.byteLength), yb = new Uint8Array(y.buffer, y.byteOffset, y.byteLength);
      if (xb.length !== yb.length || xb.some((v, i) => v !== yb[i])) return k;
    } else if (JSON.stringify(x) !== JSON.stringify(y)) return k;
  }
  return null;
}

/** 決まった順の乱数 */
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => ((s = (Math.imul(s, 1103515245) + 12345) >>> 0) / 4294967296);
}

const palette = (): Palette => new Palette({ base: () => [0, 0, 0], label: (p) => `線色${p}` });

/** 乱数で図形を積む。broken なら、前提の崩れる積み方も混ぜる */
function randomScene(seed: number, broken: boolean): Scene {
  const r = rng(seed);
  const b = new Builder(palette(), { arcTolerance: 0.01, pointRadius: () => 0 });
  const n = 3000 + Math.floor(r() * 3000);
  // 文字の番号が指す先（中身は比べない。番号が同じかを見る）
  for (let k = 0; k < 100; k++) b.texts.push({ x: k, y: 0, width: 1, height: 1, angle: 0, text: `T${k}`, color: 0, layer: 0, entity: 0 });
  let open = false;
  const seg = (): void => {
    const x = r() * 1000, y = r() * 1000;
    b.addSegment(x, y, x + r() * 10, y + r() * 10, b.palette.entry(1), 0, true);
  };
  for (let i = 0; i < n; i++) {
    if (broken && r() < 0.01) seg(); // 図形の外の線分
    if (broken && r() < 0.005) {
      const x = r() * 100;
      b.addTriangle(x, 0, x + 1, 0, x, 1, b.palette.entry(1), 0); // 図形の外の三角形
    }
    const kinds = [KIND.line, KIND.arc, KIND.circle, KIND.text, KIND.solid, KIND.point, KIND.dim, KIND.dimText, KIND.polyline];
    const kind = kinds[Math.floor(r() * kinds.length)];
    const block = r() < 0.7 ? -1 : Math.floor(r() * 4);
    const rgb = r() < 0.1 ? Math.floor(r() * 0xffffff) : -1;
    const ent = b.begin(kind, Math.floor(r() * 9), Math.floor(r() * 5), Math.floor(r() * 256), b.palette.entry(1), block, rgb, Math.floor(r() * 16));
    open = true;
    const lines = r() < 0.2 ? 0 : Math.floor(r() * (kind === KIND.arc || kind === KIND.circle ? 80 : 3));
    for (let k = 0; k < lines; k++) seg();
    if (kind === KIND.solid || r() < 0.05) {
      for (let k = 0; k < 1 + Math.floor(r() * 3); k++) b.addTriangle(0, 0, 1, 0, 0, r(), b.palette.entry(1), 0);
    }
    if (kind === KIND.text || kind === KIND.dim || kind === KIND.dimText) {
      // 文字の番号は、後から前の図形へ付け直すこともある（寸法の補助線など）
      const t = r() < 0.5 ? ent : Math.floor(r() * (ent + 1));
      b.setText(t, r() < 0.05 ? -1 : Math.floor(r() * 100));
    }
    if (broken && r() < 0.01) continue; // 閉じないまま次の図形へ
    const size = r() < 0.05 ? 0 : r() * 100;
    // 短い半径：円・円弧はふつう size と同じ（楕円だけ違う）。ほかの図形は 0。ときどき -0・NaN・ずれた値
    const v = r();
    const size2 = kind === KIND.arc || kind === KIND.circle
      ? (v < 0.8 ? size : v < 0.9 ? size * 0.5 : v < 0.95 ? -0 : NaN)
      : (v < 0.95 ? 0 : v < 0.97 ? -0 : v < 0.99 ? 3 : NaN);
    const w = r();
    const length = kind === KIND.arc ? r() * 50 : w < 0.97 ? 0 : w < 0.98 ? -0 : 7;
    b.end(size, length, size2);
    open = false;
  }
  if (open) b.end(1, 0, 0);
  return finishScene(b, { paper: null, dashes: new Uint32Array(0), scales: new Float64Array(16).fill(1) });
}

function both<T>(fn: () => T): { compact: T; full: T } {
  const before = entityTable.compact;
  try {
    entityTable.compact = true;
    const compact = fn();
    entityTable.compact = false;
    const full = fn();
    return { compact, full };
  } finally {
    entityTable.compact = before;
  }
}

// ---------- 1. Builder に直接積む ----------
for (const broken of [false, true]) {
  let bad: string | null = null;
  let kept = 0;
  for (let seed = 1; seed <= 20 && !bad; seed++) {
    const { compact, full } = both(() => randomScene(seed * 7919 + (broken ? 1 : 0), broken));
    if (compact.entities.lineStart) kept++;
    if (!broken && compact.entities.lineStart) bad = `seed ${seed}：前提どおりなのに範囲の欄を持った`;
    bad ??= tableDiff(expandEntities(compact), expandEntities(full)) ?? sceneDiff(compact, full);
    if (bad) bad = `seed ${seed}：${bad}`;
  }
  check(broken
    ? `前提の崩れる積み方（図形の外の線分・閉じない図形）でも、詰めた形は従来の形と全部の欄が同じ（範囲の欄に切り替えたのは ${kept}/20 回）`
    : 'ふつうの積み方で、詰めた形は従来の形と全部の欄・描画用データが同じ（20 通り）', !bad && (!broken || kept > 0), bad);
}
{
  // 詰めた形では、まばらな欄が図形の数だけの配列にならない
  entityTable.compact = true;
  const s = randomScene(42, false);
  const e = s.entities;
  check('詰めた形は、範囲・文字・任意色・短い半径・長さ・部品名の欄を図形の数だけ持たない',
    !e.lineStart && !e.lineCount && !e.triStart && !e.triCount && !e.text && !e.rgb && !e.size2 && !e.length && !e.block
    && !!e.textKey && !!e.rgbKey && !!e.size2Key && !!e.lengthKey && !!e.blockAt);
  entityTable.compact = false;
  const f = randomScene(42, false).entities;
  check('従来の形は、今までどおり全部の欄を図形の数だけ持つ',
    [f.lineStart, f.lineCount, f.triStart, f.triCount, f.text, f.rgb, f.size2, f.length, f.block].every((a) => a?.length === f.count));
  entityTable.compact = true;
}

// ---------- 2. 形式ごとの図面 ----------
async function compareFile(label: string, bytes: Uint8Array, name: string): Promise<void> {
  const ab = (): ArrayBuffer => bytes.slice().buffer as ArrayBuffer;
  const before = entityTable.compact;
  const load = async (compact: boolean) => {
    entityTable.compact = compact;
    try { return await loadDrawing(ab(), name); } catch (err) { return (err as Error).message; } finally { entityTable.compact = before; }
  };
  const c = await load(true), f = await load(false);
  if (typeof c === 'string' || typeof f === 'string') {
    // 読めない図面は、どちらの形でも同じ理由で読めないこと
    check(`${label}：どちらの形でも同じ理由で読めない（${c}）`, c === f, [c, f]);
    return;
  }
  const diff = tableDiff(expandEntities(c.scene), expandEntities(f.scene)) ?? sceneDiff(c.scene, f.scene)
    ?? (JSON.stringify({ ...c.info, parseMs: 0, steps: undefined }) !== JSON.stringify({ ...f.info, parseMs: 0, steps: undefined }) ? '図面の情報' : null);
  const kb = (n: number): string => `${(n / 1024).toFixed(0)}KB`;
  check(`${label}：全部の欄・描画用データ・図面の情報・警告が従来の形と同じ（表 ${kb(entityTableBytes(f.scene.entities))} → ${kb(entityTableBytes(c.scene.entities))}）`
    + (c.scene.entities.lineStart ? '【範囲の欄あり】' : ''), !diff, diff);
}

await compareFile('JWW 合成（線・円・文字・寸法・部品）', makeJww({
  entities: [
    { line: [0, 0, 100, 0] }, { arc: [50, 50, 20, 0, Math.PI * 2, true] }, { arc: [0, 0, 30, 0, 1, false] },
    { text: 'ABC', at: [0, 10] }, { dim: [0, 20, 100, 20], value: '100' }, { ref: 2, at: [10, 10] }, { ref: 2, at: [20, 10] },
    { point: [5, 5] }, { solid: [0, 0, 10, 0, 10, 10, 0, 10] },
  ],
  defs: [{ no: 2, entities: [{ line: [0, 0, 5, 0] }, { text: 'B', at: [0, 1] }] }],
}) as Uint8Array, 'synth.jww');
await compareFile('DXF 合成', basicDxf() as Uint8Array, 'basic.dxf');
// 手元の見本と、引数で渡した図面（28 図面・実務型など）
for (const f of [...listSamples() as string[], ...process.argv.slice(2)]) {
  const name = f.split('/').pop()!;
  await compareFile(`見本 ${name}`, new Uint8Array(readFileSync(f)), name);
}

// ---------- 3. 速さ ----------
{
  entityTable.compact = true;
  const s = randomScene(9, false);
  const n = s.entities.count;
  const full = expandEntities(s);
  let sum = 0;
  const reps = 200;
  let t = performance.now();
  for (let r = 0; r < reps; r++) for (let i = 0; i < n; i++) sum += full.lineStart[i] + full.lineCount[i];
  const tArray = (performance.now() - t) / reps / n * 1e6;
  t = performance.now();
  for (let r = 0; r < reps; r++) for (let i = 0; i < n; i++) { const [a, c] = entLines(s, i); sum += a + c; }
  const tSearch = (performance.now() - t) / reps / n * 1e6;
  t = performance.now();
  for (let r = 0; r < reps; r++) { const w = new RangeWalker(s); for (let i = 0; i < n; i++) { w.at(i); sum += w.start + w.count; } }
  const tWalk = (performance.now() - t) / reps / n * 1e6;
  // 読み手は二分探索と同じ答え
  const w = new RangeWalker(s);
  let same = true;
  for (let i = 0; i < n && same; i++) {
    w.at(i);
    const [a, c] = entLines(s, i), [ta, tc] = entTris(s, i);
    same = w.start === a && w.count === c && w.triStart === ta && w.triCount === tc;
  }
  // 飛び飛び・戻る読み方でも同じ答え
  const r = rng(3);
  for (let k = 0; k < 5000 && same; k++) {
    const i = Math.floor(r() * n);
    w.at(i);
    same = w.start === full.lineStart[i] && w.count === full.lineCount[i] && w.triStart === full.triStart[i] && w.triCount === full.triCount[i];
  }
  check(`順にたどる読み手は、飛び飛び・戻る読み方でも二分探索・従来の欄と同じ答え`, same);
  console.log(`    1 図形あたり：配列 ${tArray.toFixed(1)}ns・二分探索 ${tSearch.toFixed(1)}ns・順にたどる ${tWalk.toFixed(1)}ns（${n} 図形・線分 ${s.lineEntity.length} 本、合計 ${sum > 0 ? 'ok' : ''}）`);
}

console.log(failures === 0 ? 'すべて OK' : `NG が ${failures} 件`);
process.exit(failures === 0 ? 0 : 1);
