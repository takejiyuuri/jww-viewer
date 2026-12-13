// 上限に当たって実際に表示しなかった図形の数え（Scene.missing）の検査（ブラウザ不要）。
// 答えの分かっている合成の図面を読み、欠けた図形の種類・数・原因が正確か、
// 上限に当たっても何も欠けていなければ警告も数えも出ないか（誤った警告をなくす）を確かめる。
// 描画データそのものは変えていないことも、上限の値と円の分け方から計算した線分の数で確かめる
import { lines as fullLines } from './full-lines.ts';
import { loadDrawing } from '../src/formats/load.ts';
import {
  DEEP_WARNING, KIND, MAX_ENTITIES, MAX_LINE_FLOATS, TRUNCATED_WARNING, arcSegments, type MissingReport, type Scene,
} from '../src/render/builder.ts';
import { makeJww, nestedBomb } from './jww-synth.mjs';
import { SnapIndex } from '../src/measure/snap.ts';
import { extractChains } from '../src/ruishin/extract.ts';
import { ordinates, defaultOrigin } from '../src/ruishin/ordinate.ts';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { entLineCount } from '../src/render/entities.ts';

let failures = 0;
const check = (msg: string, ok: boolean, info?: unknown): void => {
  if (ok) { console.log(`OK: ${msg}`); return; }
  failures++;
  console.log(`NG: ${msg}${info === undefined ? '' : ` ${JSON.stringify(info)}`}`);
};

const buf = (u: Uint8Array): ArrayBuffer => u.slice().buffer;
const same = (m: MissingReport | undefined, want: Partial<MissingReport>): boolean => {
  if (!m) return false;
  const norm = (r: Partial<Record<string, number>> | undefined): string =>
    JSON.stringify(Object.entries(r ?? {}).filter(([, v]) => v).sort());
  return norm(m.none) === norm(want.none) && norm(m.part) === norm(want.part)
    && m.deep === (want.deep ?? 0) && JSON.stringify(m.causes) === JSON.stringify(want.causes ?? m.causes)
    && m.uncounted === false;
};
const load = async (bytes: Uint8Array | string, name: string): Promise<{ scene: Scene; warnings: string[] }> => {
  const data = typeof bytes === 'string' ? new TextEncoder().encode(bytes) : bytes;
  const { scene, info } = await loadDrawing(buf(data), name);
  return { scene, warnings: info.warnings };
};
const kindCount = (s: Scene, kinds: number[], pred: (i: number) => boolean): number => {
  let n = 0;
  for (let i = 0; i < s.entities.count; i++) if (kinds.includes(s.entities.kind[i]) && pred(i)) n++;
  return n;
};

// 1. ふつうの図面：何も欠けていない
{
  const { scene, warnings } = await load(makeJww({
    entities: [{ line: [0, 0, 100, 0] }, { dim: [0, 10, 100, 10], value: '100' }, { text: 'A', at: [0, 20] }, { ref: 1, at: [0, 50] }],
    defs: [{ no: 1, entities: [{ line: [0, 0, 10, 10] }] }],
  }), 'normal.jww');
  check('ふつうの図面は欠けた数えを持たず、警告も出さない', scene.missing === undefined && warnings.length === 0, { missing: scene.missing, warnings });
}

// 2. 図形の数の上限（MAX_ENTITIES、1.5.0 から 150 万個）にちょうど当たるが、当たったあとに出さなかった部品が無い → 欠けていない（誤った警告を出さない）
const perDef = 1000;
const placements = MAX_ENTITIES / perDef + 1;
const lineDef = { no: 1, entities: Array.from({ length: perDef }, (_, i) => ({ line: [0, i, 10, i] })) };
{
  const entities = Array.from({ length: placements }, (_, i) => ({ ref: 1, at: [i * 20, 0] }));
  const { scene, warnings } = await load(makeJww({ entities, defs: [lineDef] }), 'cap-exact.jww');
  check('図形の上限に当たっても、欠けた図形が無ければ数えも警告も出さない',
    scene.missing === undefined && !warnings.includes(TRUNCATED_WARNING) && fullLines(scene).linePos.length / 4 === placements * perDef,
    { missing: scene.missing, warnings, segments: fullLines(scene).linePos.length / 4 });
}

// 3. 2 のあとに部品を 5 つ足す → その 5 つは出ない（線・寸法・文字は出続ける）
{
  const entities = [
    ...Array.from({ length: placements + 5 }, (_, i) => ({ ref: 1, at: [i * 20, 0] })),
  ];
  const { scene, warnings } = await load(makeJww({ entities, defs: [lineDef] }), 'cap-blocks.jww');
  check('図形の上限のあとの部品の配置 5 つは「出ていない」と数える（原因は図形の数）',
    same(scene.missing, { none: { block: 5 }, causes: ['entities'] }) && warnings.includes(TRUNCATED_WARNING),
    { missing: scene.missing, warnings });
}

// 4. 線分の上限（MAX_LINE_FLOATS / 4、1.5.0 から 500 万本）：大きな円を並べる。円の線分は 1 つ 720 本
{
  const R = 5000;
  const per = arcSegments(R, Math.PI * 2);
  const cap = MAX_LINE_FLOATS / 4;
  const circles = Math.ceil(cap / per) + 40;
  const full = Math.floor(cap / per);
  const cut = cap % per ? 1 : 0;
  const entities: object[] = [];
  for (let i = 0; i < circles; i++) entities.push({ arc: [i * 100, 0, R, 0, Math.PI * 2, true] });
  for (let i = 0; i < 10; i++) entities.push({ dim: [0, 100 + i * 10, 100, 100 + i * 10], value: '100' });
  for (let i = 0; i < 4; i++) entities.push({ text: `T${i}`, at: [0, -100 - i * 10] });
  for (let i = 0; i < 3; i++) entities.push({ ref: 2, at: [0, 500 + i * 10] });
  const { scene, warnings } = await load(makeJww({ entities, defs: [{ no: 2, entities: [{ line: [0, 0, 5, 0] }] }] }), 'cap-lines.jww');
  // 答えは、描画データそのもの（どの円・寸法に線分が 1 本も無いか）から数えたものと同じ
  const noLine = kindCount(scene, [KIND.circle], (i) => entLineCount(scene, i) === 0);
  const someLine = kindCount(scene, [KIND.circle], (i) => entLineCount(scene, i) > 0 && entLineCount(scene, i) < per);
  const dimNoLine = kindCount(scene, [KIND.dim], (i) => entLineCount(scene, i) === 0);
  check('線分の上限：円の線分の数は上限の値と円の分け方のまま（描画データを変えていない）',
    per === 720 && fullLines(scene).linePos.length / 4 === cap && noLine === circles - full - cut && someLine === cut,
    { per, segments: fullLines(scene).linePos.length / 4, noLine, someLine });
  // 線の出ない寸法の数字には印を付け、出なかった寸法線の位置だけを覚える（寸法 1 つあたり 5 つの数）
  check('寸法線の出ない寸法の数字に印を付け、出なかった寸法線を覚える',
    scene.texts.filter((t) => t.lost).length === 10 && scene.texts.filter((t) => !t.lost).length === 4 && scene.lostDims?.length === 10 * 5,
    { lost: scene.texts.filter((t) => t.lost).length, lostDims: scene.lostDims?.length });
  check('線分の上限：線の出ない円・一部だけの円・寸法線が消えて値だけの寸法・出ない部品を正確に数える（文字は欠けない）',
    same(scene.missing, { none: { arc: circles - full - cut, block: 3 }, part: { arc: cut, dim: 10 }, causes: ['lines'] })
      && dimNoLine === 10 && scene.texts.length === 14 && warnings.includes(TRUNCATED_WARNING),
    { missing: scene.missing, dimNoLine, texts: scene.texts.length, warnings });
}

// 4a. 見えない図形には吸着しない（線の出ない円の中心も）。見えている円・一部だけ出た円は今までどおり吸着する。
//     円どうしが重ならないよう離して並べる
{
  const R = 5000;
  const per = arcSegments(R, Math.PI * 2);
  const cap = MAX_LINE_FLOATS / 4;
  const circles = Math.ceil(cap / per) + 5;
  const full = Math.floor(cap / per);
  const gap = 20000;
  const entities = Array.from({ length: circles }, (_, i) => ({ arc: [i * gap, 0, R, 0, Math.PI * 2, true] }));
  const { scene } = await load(makeJww({ entities }), 'snap.jww');
  const idx = new SnapIndex(scene);
  const hiddenX = (circles - 1) * gap;
  const atHidden = idx.query(hiddenX + 1, 1, 50);
  const nearHidden = idx.query(hiddenX + R + 1, 0, 50);
  const atVisible = idx.query(1, 1, 50);
  const onVisible = idx.query(R + 1, 0, 50);
  const atPart = idx.query(full * gap + 1, 1, 50);
  check('線の出ない円には中心にも円周にも吸着しない',
    atHidden.kind !== 'center' && nearHidden.kind !== 'online' && nearHidden.kind !== 'center', { atHidden, nearHidden });
  check('見えている円の中心・円周、一部だけ出た円の中心には今までどおり吸着する（位置も正確）',
    atVisible.kind === 'center' && atVisible.x === 0 && atVisible.y === 0 && onVisible.kind === 'online'
      && Math.abs(Math.hypot(onVisible.x, onVisible.y) - R) < 1e-6 && atPart.kind === 'center' && atPart.x === full * gap,
    { atVisible, onVisible, atPart });
}

// 5. 部品の展開の上限（入れ子の爆弾）：いちばん外側の配置 1 つが「一部だけ」
{
  const { scene, warnings } = await load(nestedBomb(9, 10), 'bomb.jww');
  check('入れ子の爆弾は、外側の配置 1 つを「一部だけ」と数える',
    same(scene.missing, { part: { block: 1 } }) && warnings.includes(TRUNCATED_WARNING), { missing: scene.missing, warnings });
}

// 6. 部品の入れ子が 16 段を超える：17 段目の配置 1 つを出さない（今までは知らせていなかった）
{
  const depth = 20;
  const defs = [];
  for (let k = 1; k <= depth; k++) {
    const entities: object[] = [{ line: [0, 0, 10, k] }];
    if (k < depth) entities.push({ ref: k + 1, at: [1, 1] });
    defs.push({ no: k, name: `D${k}`, entities });
  }
  const { scene, warnings } = await load(makeJww({ entities: [{ ref: 1 }], defs }), 'deep.jww');
  check('入れ子が深すぎて出さない配置を数え、深さの警告を出す（線は 16 段ぶん出る）',
    same(scene.missing, { part: { block: 1 }, deep: 1, causes: ['depth'] })
      && warnings.includes(DEEP_WARNING) && !warnings.includes(TRUNCATED_WARNING) && fullLines(scene).linePos.length / 4 === 16,
    { missing: scene.missing, warnings, segments: fullLines(scene).linePos.length / 4 });
}

// 7. 自分を参照し返す部品は（もともと出さないので）欠けたと数えない
{
  const { scene } = await load(makeJww({
    entities: [{ ref: 1 }],
    defs: [{ no: 1, entities: [{ line: [0, 0, 10, 0] }, { ref: 1, at: [5, 5] }] }],
  }), 'self.jww');
  check('自分を参照し返す部品は欠けたと数えない', scene.missing === undefined, scene.missing);
}

// 4b. 寸法の列の途中で線分の上限に当たる：累進寸法の列に、欠けた寸法とつながっている所を記す
{
  const per = arcSegments(5000, Math.PI * 2);
  const cap = MAX_LINE_FLOATS / 4;
  const make = (order: number[], keep: number, extra: object[] = []) => {
    // 寸法 1 つは線分 3 本。寸法を keep 個描いたところで上限になるよう、円と短い線で線分を埋める
    const before = cap - keep * 3;
    const circles = Math.floor(before / per);
    const entities: object[] = [];
    for (let i = 0; i < before - circles * per; i++) entities.push({ line: [-1000, -1000 - i, -990, -1000 - i] });
    for (let i = 0; i < circles; i++) entities.push({ arc: [100000 + i * 100, 0, 5000, 0, Math.PI * 2, true] });
    for (const k of order) entities.push({ dim: [k * 1000, 500, (k + 1) * 1000, 500], value: '1000' });
    entities.push(...extra);
    return makeJww({ entities });
  };
  const chainsOf = async (bytes: Uint8Array, name: string) => extractChains((await load(bytes, name)).scene);
  const seq = await chainsOf(make([0, 1, 2, 3, 4, 5, 6, 7, 8, 9], 5), 'chain-seq.jww');
  check('列の途中で欠けた：見えている 5 つの列の終わり（5000）に欠けた所を記す',
    seq.length === 1 && seq[0].spans.length === 5 && JSON.stringify(seq[0].broken) === '[5000]'
      && JSON.stringify(ordinates(seq[0], defaultOrigin(seq[0])).map((o) => o.value)) === '[0,1000,2000,3000,4000,5000]',
    seq.map((c) => ({ spans: c.spans.length, broken: c.broken })));
  const mid = await chainsOf(make([3, 4, 5, 6, 0, 1, 2, 7, 8, 9], 5), 'chain-mid.jww');
  check('真ん中が先に描かれた：列の両端（3000・7000）に欠けた所を記す',
    mid.length === 1 && JSON.stringify(mid[0].broken) === '[3000,7000]', mid.map((c) => ({ spans: c.spans.length, broken: c.broken })));
  // 欠けた寸法と同じ線の上でも、離れた所の完全な列には記さない
  const apart = await chainsOf(make([0, 1, 2, 3, 4, 20, 21], 5), 'chain-apart.jww');
  check('同じ線の上でも、欠けた寸法と離れている列には記さない',
    apart.length === 1 && apart[0].spans.length === 5 && apart[0].broken === undefined, apart.map((c) => ({ stops: c.stops, broken: c.broken })));
}

// 4c. 欠けていない図面の列には何も記さない
{
  const entities = [0, 1, 2].map((k) => ({ dim: [k * 1000, 0, (k + 1) * 1000, 0], value: '1000' }));
  const { scene } = await load(makeJww({ entities }), 'chain-ok.jww');
  const chains = extractChains(scene);
  check('欠けていない図面の列には記さない', chains.length === 1 && chains[0].broken === undefined && scene.lostDims === undefined
    && scene.texts.every((t) => !t.lost), chains.map((c) => c.broken));
}

// ---------- DXF ----------
const dxf = (blocks: string[], entities: string[]): string =>
  ['0', 'SECTION', '2', 'BLOCKS', ...blocks, '0', 'ENDSEC', '0', 'SECTION', '2', 'ENTITIES', ...entities, '0', 'ENDSEC', '0', 'EOF', ''].join('\r\n');
const dxfLine = (x1: number, y1: number, x2: number, y2: number): string[] =>
  ['0', 'LINE', '8', '0', '10', `${x1}`, '20', `${y1}`, '30', '0', '11', `${x2}`, '21', `${y2}`, '31', '0'];
const dxfInsert = (name: string, x: number, y: number): string[] =>
  ['0', 'INSERT', '8', '0', '2', name, '10', `${x}`, '20', `${y}`, '30', '0'];
const dxfBlock = (name: string, body: string[]): string[] =>
  ['0', 'BLOCK', '8', '0', '2', name, '70', '0', '10', '0', '20', '0', '30', '0', '3', name, ...body, '0', 'ENDBLK', '8', '0'];

// 8. DXF：入れ子が 16 段を超える
{
  const blocks: string[] = [];
  for (let k = 1; k <= 20; k++) blocks.push(...dxfBlock(`D${k}`, [...dxfLine(0, 0, 10, k), ...(k < 20 ? dxfInsert(`D${k + 1}`, 1, 1) : [])]));
  const { scene, warnings } = await load(dxf(blocks, dxfInsert('D1', 0, 0)), 'deep.dxf');
  check('DXF：入れ子が深すぎて出さない配置を数える', same(scene.missing, { part: { block: 1 }, deep: 1, causes: ['depth'] }) && warnings.includes(DEEP_WARNING),
    { missing: scene.missing, warnings });
}

// 9. DXF：図形の上限のあとは、どの種類も出さない（DXF は部品以外も止まる）。外側の図形を種類ごとに数える
{
  const body: string[] = [];
  for (let i = 0; i < perDef; i++) body.push(...dxfLine(0, i, 10, i));
  const ents: string[] = [];
  for (let i = 0; i < placements; i++) ents.push(...dxfInsert('L', i * 20, 0));
  for (let i = 0; i < 5; i++) ents.push(...dxfInsert('L', -100, i * 2000));
  for (let i = 0; i < 7; i++) ents.push(...dxfLine(0, -10 - i, 10, -10 - i));
  const { scene, warnings } = await load(dxf(dxfBlock('L', body), ents), 'cap.dxf');
  check('DXF：上限のあとの部品 5 つと線 7 本は「出ていない」、上限に当たった配置 1 つは「一部だけ」',
    same(scene.missing, { none: { block: 5, line: 7 }, part: { block: 1 }, causes: ['entities'] }) && warnings.includes(TRUNCATED_WARNING),
    { missing: scene.missing, warnings });
}

// ---------- 大きい検証図面（あれば。samples/large/ は公開リポジトリに入れない） ----------
// ボルトの 50MB（線 1,020,056 本だけ）：何も欠けておらず、警告も出さない（図形の上限による誤った警告が出ないこと。1.4.1 までの上限 100 万個のころからの確かめ）
{
  const zip = fileURLToPath(new URL('../samples/large/JWW_test_50MB.zip', import.meta.url));
  const jww = fileURLToPath(new URL('../samples/large/JWW_test_50MB.jww', import.meta.url));
  if (existsSync(jww)) {
    const { scene, warnings } = await load(new Uint8Array(readFileSync(jww)), 'JWW_test_50MB.jww');
    check('50MB の検証図面（線 1,020,056 本）：線はすべて出て、欠けも誤った警告も無い',
      scene.missing === undefined && fullLines(scene).linePos.length / 4 === 1_020_056 && !warnings.includes(TRUNCATED_WARNING),
      { missing: scene.missing, segments: fullLines(scene).linePos.length / 4, warnings });
  } else {
    console.log(`SKIP: ${jww} が無いので 50MB の検証図面は確かめていません`);
  }
  if (!existsSync(zip)) console.log(`SKIP: ${zip} が無いので 50MB の ZIP は確かめていません（画面検査 e2e-robust で使う）`);
}

console.log(failures === 0 ? 'すべて合格' : `${failures} 件 不合格`);
process.exit(failures === 0 ? 0 : 1);
