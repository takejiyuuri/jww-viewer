// 上限に当たって実際に表示しなかった図形の数え（Scene.missing）の検査（ブラウザ不要）。
// 答えの分かっている合成の図面を読み、欠けた図形の種類・数・原因が正確か、
// 上限に当たっても何も欠けていなければ警告も数えも出ないか（誤った警告をなくす）を確かめる。
// 描画データそのものは変えていないことも、上限の値と円の分け方から計算した線分の数で確かめる
import { loadDrawing } from '../src/formats/load.ts';
import {
  DEEP_WARNING, KIND, MAX_ENTITIES, MAX_LINE_FLOATS, TRUNCATED_WARNING, arcSegments, type MissingReport, type Scene,
} from '../src/render/builder.ts';
import { makeJww, nestedBomb } from './jww-synth.mjs';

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

// 2. 図形の数の上限（100 万個）にちょうど当たるが、当たったあとに出さなかった部品が無い → 欠けていない（誤った警告を出さない）
const perDef = 1000;
const placements = MAX_ENTITIES / perDef + 1;
const lineDef = { no: 1, entities: Array.from({ length: perDef }, (_, i) => ({ line: [0, i, 10, i] })) };
{
  const entities = Array.from({ length: placements }, (_, i) => ({ ref: 1, at: [i * 20, 0] }));
  const { scene, warnings } = await load(makeJww({ entities, defs: [lineDef] }), 'cap-exact.jww');
  check('図形の上限に当たっても、欠けた図形が無ければ数えも警告も出さない',
    scene.missing === undefined && !warnings.includes(TRUNCATED_WARNING) && scene.linePos.length / 4 === placements * perDef,
    { missing: scene.missing, warnings, segments: scene.linePos.length / 4 });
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

// 4. 線分の上限（300 万本）：大きな円を並べる。円の線分は 1 つ 720 本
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
  const noLine = kindCount(scene, [KIND.circle], (i) => scene.entities.lineCount[i] === 0);
  const someLine = kindCount(scene, [KIND.circle], (i) => scene.entities.lineCount[i] > 0 && scene.entities.lineCount[i] < per);
  const dimNoLine = kindCount(scene, [KIND.dim], (i) => scene.entities.lineCount[i] === 0);
  check('線分の上限：円の線分の数は上限の値と円の分け方のまま（描画データを変えていない）',
    per === 720 && scene.linePos.length / 4 === cap && noLine === circles - full - cut && someLine === cut,
    { per, segments: scene.linePos.length / 4, noLine, someLine });
  check('線分の上限：線の出ない円・一部だけの円・寸法線が消えて値だけの寸法・出ない部品を正確に数える（文字は欠けない）',
    same(scene.missing, { none: { arc: circles - full - cut, block: 3 }, part: { arc: cut, dim: 10 }, causes: ['lines'] })
      && dimNoLine === 10 && scene.texts.length === 14 && warnings.includes(TRUNCATED_WARNING),
    { missing: scene.missing, dimNoLine, texts: scene.texts.length, warnings });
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
      && warnings.includes(DEEP_WARNING) && !warnings.includes(TRUNCATED_WARNING) && scene.linePos.length / 4 === 16,
    { missing: scene.missing, warnings, segments: scene.linePos.length / 4 });
}

// 7. 自分を参照し返す部品は（もともと出さないので）欠けたと数えない
{
  const { scene } = await load(makeJww({
    entities: [{ ref: 1 }],
    defs: [{ no: 1, entities: [{ line: [0, 0, 10, 0] }, { ref: 1, at: [5, 5] }] }],
  }), 'self.jww');
  check('自分を参照し返す部品は欠けたと数えない', scene.missing === undefined, scene.missing);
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

console.log(failures === 0 ? 'すべて合格' : `${failures} 件 不合格`);
process.exit(failures === 0 ? 0 : 1);
