// こわれた図面への対応（年末開発強化 作業4 の試作、既定は切）の検査（ブラウザ不要）。答えの分かっている合成の図面で確かめる。
//   1. 切のとき、こわれた図形も中身の無い部品も、今までどおり何も知らせない
//   2. 入のとき、出なかった図形の種類・数・理由が正しい。描くものは切のときと同じ
//      （何も描かれなかった円の中心だけは、入のとき吸着点からも外れる。量の上限で欠けた図形と同じ扱い）
//   3. 正常な図面では、入でも知らせが 1 つも出ない（図形の種類を全部まぜたでたらめな図面 300 枚）
//   4. こわれた寸法とつながる累進の列は「一部欠け」になり、つながらない列はならない
//   5. 途中で切れた図面：読めた所までの図形が、元の図面の先頭からの図形と同じ。切る位置ごとの表も出す
import { loadDrawing, readableCut } from '../src/formats/load.ts';
import type { LoadedInfo } from '../src/formats/info.ts';
import { DAMAGED_WARNING, KIND, damageReport, lineTable, type MissingReport, type Scene } from '../src/render/builder.ts';
import { SnapIndex, snapTable } from '../src/measure/snap.ts';
import { extractChains } from '../src/ruishin/extract.ts';
import { segsOf } from '../src/render/segs.ts';
import { expandEntities } from '../src/render/entities.ts';
import { sceneDigest } from './scene-digest.ts';
import { makeJww, nestedBomb } from './jww-synth.mjs';

// アプリの正式版と同じ形（円の線分を持たない）
lineTable.lazy = true;
snapTable.levels = true;
snapTable.curves = true;

let failures = 0;
const check = (msg: string, ok: boolean, info?: unknown): void => {
  if (ok) { console.log(`OK: ${msg}`); return; }
  failures++;
  console.log(`NG: ${msg}${info === undefined ? '' : ` ${JSON.stringify(info)?.slice(0, 600)}`}`);
};
type Loaded = { scene: Scene; info: LoadedInfo };
const buffer = (b: Uint8Array): ArrayBuffer => b.slice().buffer as ArrayBuffer;
async function open(bytes: Uint8Array, on: boolean, partial = false): Promise<Loaded> {
  damageReport.on = on;
  try {
    return await loadDrawing(buffer(bytes), 'damage.jww', undefined, partial);
  } finally {
    damageReport.on = false;
  }
}
const sum = (m: MissingReport | undefined): string => {
  if (!m) return 'なし';
  const part = (r: object): string => JSON.stringify(Object.fromEntries(Object.entries(r).filter(([, v]) => v).sort()));
  return `出ない${part(m.none)} 一部${part(m.part)} 理由${m.causes.join('+')}${m.uncounted ? ' 数えられない欠け' : ''}`;
};
const digest = (l: Loaded): string => sceneDigest(l.scene, []);
/** 吸着だけに使う点と曲線の式を除いた、描くものと図形の表（数でない値はどの形でも NaN として比べる） */
const drawnOf = (l: Loaded): string => {
  const snapOnly = ['snapPoint', 'snapPointLayer', 'snapPointColor', 'snapPointEntity', 'curves', 'curveLines', 'lineSnap', 'missing', 'lostDims', 'trust', 'entities'];
  // 線分は窓口を通して 1 本ずつ比べる（円の線分を持つか、元の式から作るかの持ち方の違いは問わない）
  const g = segsOf(l.scene);
  const pos = new Float32Array(g.count * 4), color = new Uint16Array(g.count), layer = new Uint8Array(g.count);
  const style = new Uint8Array(g.count), dist = new Float32Array(g.count);
  g.fill(0, g.count, { pos, color, layer, style, dist });
  const lines = { 線: pos, 線の色: color, 線のレイヤ: layer, 線の線種: style, 線の長さの位置: dist };
  const rows = [...Object.entries(l.scene), ...Object.entries(lines), ...Object.entries(expandEntities(l.scene)).map(([k, v]) => [`図形.${k}`, v] as const)]
    .filter(([k]) => !snapOnly.includes(k) && !k.startsWith('line') && !k.startsWith('curve') && !k.startsWith('seg'));
  return rows.map(([k, v]) => `${k}=${ArrayBuffer.isView(v) ? Array.from(v as unknown as ArrayLike<number>).join() : k === 'texts' ? JSON.stringify(l.scene.texts.map((t) => ({ ...t, lost: undefined }))) : JSON.stringify(v)}`).join('\n');
};
/** 何も描かれていない図形の吸着点の数 */
const ghostPoints = (l: Loaded): number => {
  const drawn = new Set(entitiesDrawn(l.scene));
  return Array.from(l.scene.snapPointEntity).filter((e) => !drawn.has(e)).length;
};

function entitiesDrawn(s: Scene): number[] {
  const e = expandEntities(s);
  const out: number[] = [];
  for (let i = 0; i < e.count; i++) if (e.lineCount[i] > 0 || e.triCount[i] > 0 || e.kind[i] === KIND.point || e.kind[i] === KIND.text) out.push(i);
  return out;
}

const BAD = [NaN, Infinity, -Infinity, 1e300, -2e9];
const line = (i: number): object => ({ line: [i * 5, 0, i * 5 + 4, 3] });
const defs = [{ no: 1, entities: [{ line: [0, 0, 10, 10] }, { arc: [5, 5, 3, 0, Math.PI * 2, true] }] }];

// ---- 1・2. こわれた図形を 1 つずつ
interface Case { name: string; entities: object[]; defs?: object[]; want: string }
const cases: Case[] = [];
for (const v of BAD) {
  const n = String(v);
  cases.push(
    { name: `線の端が ${n}`, entities: [{ line: [0, 0, v, 5] }], want: '出ない{"line":1} 一部{} 理由broken' },
    { name: `円の中心が ${n}`, entities: [{ arc: [v, 0, 10, 0, Math.PI * 2, true] }], want: '出ない{"arc":1} 一部{} 理由broken' },
    { name: `円弧の半径が ${n}`, entities: [{ arc: [0, 0, v, 0, 1, false] }], want: '出ない{"arc":1} 一部{} 理由broken' },
    { name: `塗りの角が ${n}`, entities: [{ solid: [v, 0, 10, 0, 10, 10, 0, 10] }], want: '出ない{"solid":1} 一部{} 理由broken' },
    { name: `円の塗りの中心が ${n}`, entities: [{ fill: [v, 0, 10, 1, 0, 0, 1, 0], style: 101 }], want: '出ない{"solid":1} 一部{} 理由broken' },
    { name: `文字の場所が ${n}`, entities: [{ text: 'A', at: [v, 0], angle: 0 }], want: '出ない{"text":1} 一部{} 理由broken' },
    { name: `点の場所が ${n}`, entities: [{ point: [v, 0] }], want: '出ない{"point":1} 一部{} 理由broken' },
    { name: `部品を置いた場所が ${n}`, entities: [{ ref: 1, at: [v, 0] }], defs, want: '出ない{"block":1} 一部{} 理由broken' },
    { name: `寸法線の端が ${n}（数字は残る）`, entities: [{ dim: [0, 0, 100, 0], value: '100', lineAs: [0, 0, v, 0] }], want: '出ない{} 一部{"dim":1} 理由broken' },
  );
}
cases.push(
  { name: '塗りの角 1 つだけがこわれている（半分は出る）', entities: [{ solid: [0, 0, 10, 0, 10, 10, NaN, 10] }], want: '出ない{} 一部{"solid":1} 理由broken' },
  { name: '部品の中の線 1 本がこわれている', entities: [{ ref: 1, at: [0, 0] }], defs: [{ no: 1, entities: [line(0), { line: [NaN, 0, 1, 1] }] }], want: '出ない{} 一部{"block":1} 理由broken' },
  { name: '中身の無い番号の部品', entities: [{ ref: 9, at: [0, 0] }, { ref: 1, at: [0, 0] }], defs, want: '出ない{"block":1} 一部{} 理由nodef' },
  { name: '自分自身を呼び出す部品', entities: [{ ref: 1, at: [0, 0] }], defs: [{ no: 1, entities: [line(0), { ref: 1, at: [5, 5] }] }], want: '出ない{} 一部{"block":1} 理由nodef' },
  { name: '部品の中に、中身の無い番号の部品だけ', entities: [{ ref: 1, at: [0, 0] }], defs: [{ no: 1, entities: [{ ref: 9, at: [0, 0] }] }], want: '出ない{"block":1} 一部{} 理由nodef' },
  { name: '空の部品（中身が 0 個。正しい図面）', entities: [{ ref: 1, at: [0, 0] }], defs: [{ no: 1, entities: [] }], want: 'なし' },
  { name: '仮点（作図の途中の印。出さないのが正しい）', entities: [{ point: [0, 0], temporary: true }], want: 'なし' },
  { name: '空の文字', entities: [{ text: '', at: [0, 0] }], want: 'なし' },
);
{
  const silent: unknown[] = [], wrong: unknown[] = [], drawn: unknown[] = [], ghost: unknown[] = [], warn: unknown[] = [];
  for (const c of cases) {
    // 前後にふつうの線を置き、ほかの図形を巻き込まないことも見る
    const bytes = makeJww({ entities: [line(1), ...c.entities, line(2)], defs: c.defs });
    const off = await open(bytes, false);
    const on = await open(bytes, true);
    if (off.scene.missing || off.info.warnings.length || off.scene.lostDims) silent.push([c.name, sum(off.scene.missing), off.info.warnings]);
    if (sum(on.scene.missing) !== c.want) wrong.push([c.name, sum(on.scene.missing), c.want]);
    if (drawnOf(off) !== drawnOf(on)) drawn.push(c.name);
    if (ghostPoints(on) > 0) ghost.push(c.name);
    if (on.info.warnings.includes(DAMAGED_WARNING) !== (c.want !== 'なし') || on.info.warnings.length > 1) warn.push([c.name, on.info.warnings]);
  }
  check(`切のとき、こわれた図形があっても今までどおり何も出さない（${cases.length} 通り）`, silent.length === 0, silent);
  check(`入のとき、出なかった図形の種類・数・理由が正しい（${cases.length} 通り）`, wrong.length === 0, wrong);
  check('入でも切でも、描くもの・図形の表は同じ', drawn.length === 0, drawn);
  check('入のとき、描かれていない図形の点には吸着しない', ghost.length === 0, ghost);
  check('図面情報の知らせは、こわれているときだけ 1 つ出る（量の上限の知らせは出さない）', warn.length === 0, warn);
}
{
  // 上限（部品の入れ子・量）とこわれた図形の両方：理由がどちらも出る
  const bomb = await open(nestedBomb(), true);
  check('量の上限で欠けた図面は、こわれているとは知らせない', !!bomb.scene.missing && !bomb.info.warnings.includes(DAMAGED_WARNING), bomb.info.warnings);
}

// ---- 3. 正常な図面で、誤った知らせが出ない
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function randomDoc(seed: number): { version: number; entities: object[]; defs: object[] } {
  const r = rng(seed);
  // 小さな部品の図面から、縮尺 1/1 の測量座標（原点から数百 km）までの広さ
  const span = 10 ** (1 + r() * 7);
  const off = r() < 0.3 ? (r() - 0.5) * 9e8 : 0;
  const p = (): number => off + (r() - 0.5) * span;
  const len = (): number => r() * span * 0.1;
  const one = (depth: number): object => {
    const layer = [Math.floor(r() * 16), Math.floor(r() * 16)];
    const k = Math.floor(r() * (depth > 0 ? 8 : 7));
    const x = depth === 0 ? (r() - 0.5) * 100 : p(), y = depth === 0 ? (r() - 0.5) * 100 : p();
    switch (k) {
      case 0: return { line: [x, y, x + len(), y + len()], layer, color: 1 + Math.floor(r() * 9) };
      // 大きさ 0・角度 0・ひどく平たい楕円など、つぶれていても数としては正しいものもまぜる
      case 1: return { arc: [x, y, r() < 0.1 ? 0 : len(), r() * 7, r() < 0.1 ? 0 : r() * 6.3, r() < 0.4, r() * 6, r() < 0.2 ? 1e-4 : r() + 0.1], layer };
      case 2: return { solid: [x, y, x + len(), y, x + len(), y + len(), x, y + len()], layer, color: r() < 0.5 ? 10 : 3, rgb: 255 };
      case 3: return { fill: [x, y, len(), r() + 0.1, r(), r(), r() * 6, [0, 5, -1, 100][Math.floor(r() * 4)]], style: 101, layer };
      case 4: return { text: r() < 0.1 ? '' : `T${seed}`, at: [x, y], angle: r() * 360, size: r() * 10, layer };
      case 5: return { point: [x, y], temporary: r() < 0.3, layer, ...(r() < 0.3 ? { code: 1 + Math.floor(r() * 8) } : {}) };
      case 6: { const w = r() < 0.05 ? 0 : len(); return { dim: [x, y, x + w, y], value: String(Math.round(w)), layer }; }
      default: return { ref: 1 + Math.floor(r() * 4), at: [x, y], scale: [r() * 4 - 2, r() * 4 - 2], rot: r() * 6, layer };
    }
  };
  const out = [];
  for (let no = 1; no <= 4; no++) {
    const n = no === 4 ? 0 : 3 + Math.floor(r() * 5);
    // 番号の大きい部品だけを中に置く（めぐりめぐって自分に戻ることはない）
    out.push({ no, entities: [...Array.from({ length: n }, () => one(0)), ...(no < 4 ? [{ ref: no + 1, at: [r() * 50, r() * 50] }] : [])] });
  }
  return { version: [230, 300, 351, 420, 600, 700][Math.floor(r() * 6)], entities: Array.from({ length: 60 }, () => one(1)), defs: out };
}
{
  const N = 300;
  const noisy: unknown[] = [], differ: number[] = [], doubt: unknown[] = [];
  let shapes = 0;
  for (let seed = 1; seed <= N; seed++) {
    const bytes = makeJww(randomDoc(seed));
    const off = await open(bytes, false);
    const on = await open(bytes, true);
    shapes += on.scene.entities.count;
    if (on.scene.missing || on.info.warnings.length) noisy.push([seed, sum(on.scene.missing), on.info.warnings]);
    if (digest(off) !== digest(on)) differ.push(seed);
    // こわれていない図面を「読めた所だけ」で開いても、確かめられない図形・縮尺は 1 つも無く、ほかは同じ
    const part = await open(bytes, true, true);
    const t = part.scene.trust;
    if (!t || t.doubtful > 0 || t.groups.some((g) => !g)) doubt.push([seed, t?.doubtful, t && Array.from(t.groups).join('')]);
    delete part.scene.trust;
    if (digest(part) !== digest(on)) doubt.push([seed, '違う']);
    if (readableCut(buffer(bytes))) noisy.push([seed, '途中まで、とみなした']);
  }
  check(`正常な図面 ${N} 枚（図形 ${shapes.toLocaleString()} 個、2.30〜7.00）で、誤った知らせが 0 件`, noisy.length === 0, noisy.slice(0, 5));
  check('正常な図面で、入でも切でも描くものは同じ', differ.length === 0, differ);
  check(`正常な図面 ${N} 枚で、「確かめられない」とされる図形も縮尺も 0`, doubt.length === 0, doubt.slice(0, 8));
}

// ---- 4. こわれた寸法とつながる累進の列
{
  // 横の列 0-100-250-400-600（y=0）の 1 つをこわす。y=50 は、こわれた寸法とは関係のない列
  const at = [0, 100, 250, 400, 600];
  const dim = (i: number, y: number, more: object = {}): object => ({ dim: [at[i], y, at[i + 1], y], value: String(at[i + 1] - at[i]), ...more });
  const other = [0, 1, 2, 3].map((i) => dim(i, 50));
  const row = async (k: number, more: object): Promise<string> => {
    const bytes = makeJww({ entities: [...[0, 1, 2, 3].map((i) => dim(i, 0, i === k ? more : {})), ...other] });
    const { scene } = await open(bytes, true);
    return extractChains(scene).filter((c) => c.spans.length >= 1)
      .map((c) => `y${Math.round(c.offset)}:${c.stops.map((s) => Math.round(s)).join('-')}${c.broken ? ` 欠け@${c.broken.map((s) => Math.round(s)).join(',')}` : ''}`)
      .sort().join(' ');
  };
  const y50 = 'y50:0-100-250-400-600';
  const nan = [NaN, NaN, NaN, NaN];
  const got: Record<string, [string, string]> = {
    '右端の寸法の右の端がこわれている': [await row(3, { lineAs: [400, 0, NaN, 0] }), `y0:0-100-250-400 欠け@400 ${y50}`],
    '真ん中の寸法の左の端がこわれている': [await row(1, { lineAs: [NaN, 0, 250, 0] }), `y0:250-400-600 欠け@250 ${y50}`],
    '両端がこわれ、場所がまったく分からない（列には印を付けられない）': [await row(3, { lineAs: nan }), `y0:0-100-250-400 ${y50}`],
    '縦の寸法が列の端に触れている（向きは分からないので、つながりうるとして印を付ける）': [await row(3, { lineAs: [400, 0, 400, NaN] }), `y0:0-100-250-400 欠け@400 ${y50}`],
  };
  for (const [name, [a, b]] of Object.entries(got)) check(`累進：${name}`, a === b, { 結果: a, 正解: b });
  const bytes = makeJww({ entities: [dim(0, 0, { lineAs: nan }), dim(1, 0)] });
  const on = await open(bytes, true);
  const off = await open(bytes, false);
  check('寸法線の出ない寸法の数字だけに ⚠ の印が付く（切のときは付かない）',
    on.scene.texts.map((t) => !!t.lost).join() === 'true,false' && off.scene.texts.every((t) => !t.lost), on.scene.texts.map((t) => t.lost));
}

// ---- 5. 途中で切れた図面
{
  const r = rng(77);
  const L = (i: number): object => ({ line: [i % 200, Math.floor(i / 200), (i % 200) + 0.8, Math.floor(i / 200) + 0.5], layer: [0, i % 16] });
  const entities: object[] = [];
  // 種類をまぜる（ファイルの中の並びは書いた順）
  for (let i = 0; i < 6000; i++) {
    entities.push(i % 20 === 7 ? { dim: [i, -20, i + 1, -20], value: '1' } : i % 20 === 11 ? { text: `N${i}`, at: [r() * 200, r() * 30] }
      : i % 20 === 13 ? { ref: 1 + (i % 30), at: [r() * 200, r() * 30] } : i % 20 === 17 ? { arc: [r() * 200, r() * 30, 1, 0, 6.28, true] } : L(i));
  }
  const parts = Array.from({ length: 30 }, (_, k) => ({ no: k + 1, entities: Array.from({ length: 100 }, (__, i) => L(i + k)) }));
  const doc = { entities, defs: parts };
  const full = makeJww(doc);
  const whole = await open(full, true);
  const kinds = whole.info.counts;
  console.log('   切る位置｜開けるか（今）｜読めた図形｜読めた部品の中身｜表示される図形（部品の中も数える）');
  const bad: unknown[] = [];
  const cuts = [0.02, 0.05, 0.1, 0.25, 0.5, 0.6, 0.7, 0.8, 0.9, 0.95, 0.99, 0.999];
  for (const ratio of cuts) {
    const bytes = full.slice(0, Math.floor(full.length * ratio));
    const now = await open(bytes, true).then(() => '開ける', () => '開けない');
    const cut = readableCut(buffer(bytes));
    if (!cut) { console.log(`   ${(ratio * 100).toFixed(1)}%｜${now}｜0｜0｜0`); if (ratio > 0.02) bad.push([ratio, '読めない']); continue; }
    const got = await open(bytes, true, true);
    // 正解：先頭から cut.read 個と、読めた部品の中身だけの図面を、はじめから書いて読んだもの
    const have = makeJww({ entities: entities.slice(0, cut.read), defs: parts.slice(0, cut.defs) });
    const want = await open(have, true);
    console.log(`   ${(ratio * 100).toFixed(1)}%｜${now}｜${cut.read.toLocaleString()} / ${cut.count.toLocaleString()}｜${cut.defCount < 0 ? '0（一覧まで届かない）' : `${cut.defs} / ${cut.defCount}`}｜${got.scene.entities.count.toLocaleString()} / ${whole.scene.entities.count.toLocaleString()}`);
    // 吸着だけは、切れた所の近くの図形を外す（確かめられる図形の吸着は 6 で見る）
    if (drawnOf(got) !== drawnOf(want)) bad.push([ratio, '図形が違う']);
    if (!got.scene.missing?.cut || got.scene.missing.causes[0] !== 'cutoff' || !got.info.warnings.includes(DAMAGED_WARNING)) bad.push([ratio, sum(got.scene.missing)]);
    // 計測の準備まで通る
    new SnapIndex(got.scene);
  }
  check(`切れた図面 ${cuts.length} 通り：読めた所までの図形が、元の図面の先頭からの図形とまったく同じ`, bad.length === 0, bad);
  check('切れていない図面は「読めた所だけ」にならない', !readableCut(buffer(full)) && !whole.scene.missing && kinds.lines > 0);
  // 「読めた所だけ」で開いても、切れていなければふつうに開いたのと同じ
  const p = await open(full, true, true);
  delete p.scene.trust;
  check('切れていない図面を「読めた所だけ」で開いても、ふつうに開いたのと同じ', digest(p) === digest(whole) && !p.scene.missing);
}

console.log(failures ? `${failures} 件 NG` : 'すべて OK');
process.exit(failures ? 1 : 0);
