// 図面に書いた値が、そのまま読めているかを確かめる。
// 決まった種の乱数で図形を作って .jww に書き、読んだ結果を、書いた値と 1 つずつ比べる（倍精度のまま、差 0）。
// 部品は、描く線の位置まで見る：配置の倍率（縦横別・裏返し）→ 回転 → 移動 の順に、この検査の中の式で計算した位置と比べる。
import { parseJww } from '../src/jww/parser.ts';
import type { JwwCommon } from '../src/jww/types.ts';
import { loadDrawing } from '../src/formats/load.ts';
import { segsOf } from '../src/render/segs.ts';
import { makeJww } from './jww-synth.mjs';
import { rng, sjis } from './check-samples.mjs';

let failures = 0;
const check = (name: string, bad: unknown[], n: number): void => {
  if (n > 0 && bad.length === 0) { console.log(`OK: ${name}（${n} か所）`); return; }
  failures++;
  console.log(`NG: ${name}`, JSON.stringify({ 調べた数: n, 違い: bad.length, 例: bad.slice(0, 3) }));
};
const buffer = (b: Uint8Array): ArrayBuffer => b.slice().buffer as ArrayBuffer;

const r = rng(700);
const num = (span = 1000): number => (r() - 0.5) * span;
const int = (n: number): number => Math.floor(r() * n);
const at = () => ({ color: 1 + int(9), layer: [int(16), int(16)] as [number, number] });

// ---------- 1. 図形の種類ごとの値 ----------
{
  const N = 200;
  const lines = Array.from({ length: N }, () => ({ line: [num(), num(), num(), num()], style: 1 + int(9), ...at() }));
  const arcs = Array.from({ length: N }, () => ({ arc: [num(), num(), r() * 100, num(6), r() * 6, r() < 0.5, num(3), 0.1 + r()] as const, style: 1 + int(9), ...at() }));
  const points = Array.from({ length: N }, () => ({ point: [num(), num()], ...at() }));
  const solids = Array.from({ length: N }, () => ({ solid: Array.from({ length: 8 }, () => num()), ...at() }));
  const names = ['事務室', 'A-1', '図面①', '1,820', 'ﾊﾝｶｸ', '～ー表能ソ'];
  const texts = Array.from({ length: N }, (_, i) => ({ text: sjis(names[i % names.length]), name: names[i % names.length], at: [num(), num()], angle: num(360), size: 1 + r() * 9, ...at() }));
  const dims = Array.from({ length: N }, () => ({ dim: [num(), num(), num(), num()], value: String(1 + int(99999)), size: 1 + r() * 5, textLayer: [int(16), int(16)] as [number, number], ...at() }));
  const refs = Array.from({ length: N }, () => ({ ref: 1 + int(3), at: [num(), num()], scale: [num(4), num(4)], rot: num(6), layer: [int(16), int(16)] as [number, number] }));
  const def = { line: [1, 2, 3, 4], color: 2 };
  const doc = parseJww(buffer(makeJww({
    entities: [...lines, ...arcs, ...points, ...solids, ...texts, ...dims, ...refs],
    defs: [1, 2, 3].map((no) => ({ no, name: sjis(`部品${no}`), entities: [def] })),
  })));
  const e = doc.entities;
  /** 書いたものと読んだものを、項目ごとに比べる */
  const compare = <W, G extends JwwCommon>(name: string, want: W[], got: readonly G[], pick: (w: W, g: G) => Array<[string, unknown, unknown]>): void => {
    const bad: unknown[] = [];
    if (want.length !== got.length) bad.push({ 数: [want.length, got.length] });
    for (let i = 0; i < Math.min(want.length, got.length); i++) {
      for (const [k, a, b] of pick(want[i], got[i])) if (!Object.is(a, b)) bad.push({ i, k, 書いた値: a, 読んだ値: b });
    }
    check(name, bad, want.length);
  };
  const common = (w: { layer: [number, number]; color?: number }, g: JwwCommon): Array<[string, unknown, unknown]> =>
    [['グループ', w.layer[0], g.glayer], ['レイヤ', w.layer[1], g.layer], ...(w.color === undefined ? [] : [['線色', w.color, g.penColor] as [string, unknown, unknown]])];
  compare('線', lines, e.lines, (w, g) => [...common(w, g), ['線種', w.style, g.penStyle], ['x1', w.line[0], g.x1], ['y1', w.line[1], g.y1], ['x2', w.line[2], g.x2], ['y2', w.line[3], g.y2]]);
  compare('円・円弧・楕円', arcs, e.arcs, (w, g) => [...common(w, g), ['線種', w.style, g.penStyle],
    ...(['cx', 'cy', 'radius', 'startAngle', 'arcAngle', 'isCircle', 'tilt', 'flatness'] as const).map((k, j) => [k, w.arc[j], g[k]] as [string, unknown, unknown])]);
  compare('点', points, e.points, (w, g) => [...common(w, g), ['x', w.point[0], g.x], ['y', w.point[1], g.y]]);
  compare('塗り', solids, e.solids, (w, g) => [...common(w, g), ...(['x1', 'y1', 'x2', 'y2', 'x3', 'y3', 'x4', 'y4'] as const).map((k, j) => [k, w.solid[j], g[k]] as [string, unknown, unknown])]);
  compare('文字（日本語）', texts, e.texts, (w, g) => [...common(w, g), ['中身', w.name, g.text], ['x', w.at[0], g.x1], ['y', w.at[1], g.y1], ['角度', w.angle, g.angle], ['高さ', w.size, g.sizeY]]);
  compare('寸法', dims, e.dims, (w, g) => [...common(w, g), ['寸法値', w.value, g.text.text], ['値のグループ', w.textLayer[0], g.text.glayer], ['値のレイヤ', w.textLayer[1], g.text.layer],
    ['x1', w.dim[0], g.line.x1], ['y1', w.dim[1], g.line.y1], ['x2', w.dim[2], g.line.x2], ['y2', w.dim[3], g.line.y2]]);
  compare('部品の配置', refs, e.blocks, (w, g) => [...common(w, g), ['部品の番号', w.ref, g.defNo], ['x', w.at[0], g.x], ['y', w.at[1], g.y], ['横の倍率', w.scale[0], g.scaleX], ['縦の倍率', w.scale[1], g.scaleY], ['回転', w.rot, g.angle]]);
  check('部品の定義', [1, 2, 3].filter((no) => {
    const d = doc.blockDefs.get(no);
    const l = d?.entities.lines[0];
    return d?.name !== `部品${no}` || d.entities.lines.length !== 1 || !l || [l.x1, l.y1, l.x2, l.y2].join() !== def.line.join();
  }), 3);
}

// ---------- 2. 部品の線を描く位置（倍率・裏返し・回転・入れ子） ----------
{
  type Pt = [number, number];
  const place = ([x, y]: Pt, p: { at: number[]; scale: number[]; rot: number }): Pt => {
    const sx = x * p.scale[0], sy = y * p.scale[1];
    return [p.at[0] + sx * Math.cos(p.rot) - sy * Math.sin(p.rot), p.at[1] + sx * Math.sin(p.rot) + sy * Math.cos(p.rot)];
  };
  // 向きを取り違えたら必ず位置が変わるよう、縦横で違う形にする
  const L: Array<[Pt, Pt]> = [[[1, 2], [9, 3]], [[9, 3], [4, 11]]];
  const inner = { at: [5, -3], scale: [1.5, -0.5], rot: 0.7 };
  const cases = [
    [1, 1, 0], [-1, 1, 0], [1, -1, 0], [-1, -1, 0], [2, 0.5, 0], [1, 1, Math.PI / 2], [-1, 1, Math.PI / 2], [-2, 0.5, 1.1], [0.5, -3, -2.3], [1, 1, Math.PI],
  ].map(([sx, sy, rot], i) => ({ at: [i * 40, i * 7], scale: [sx, sy], rot }));
  const line = ([[x1, y1], [x2, y2]]: [Pt, Pt]) => ({ line: [x1, y1, x2, y2] });
  for (const nested of [false, true]) {
    const { scene } = await loadDrawing(buffer(makeJww({
      entities: cases.map((c) => ({ ref: nested ? 2 : 1, at: c.at, scale: c.scale, rot: c.rot })),
      defs: [{ no: 1, entities: L.map(line) }, { no: 2, entities: [{ ref: 1, at: inner.at, scale: inner.scale, rot: inner.rot }] }],
    })), 'blocks.jww');
    const g = segsOf(scene);
    const bad: unknown[] = [];
    if (g.count !== cases.length * L.length) bad.push({ 線の数: g.count });
    cases.forEach((c, i) => L.forEach((l, j) => {
      const k = i * L.length + j;
      const want = l.flatMap((p) => place(nested ? place(p, inner) : p, c));
      const got = [g.x1(k), g.y1(k), g.x2(k), g.y2(k)];
      // 描く位置は単精度で持つので、その丸めの分（400mm で約 0.00002mm）だけ許す
      if (want.some((v, q) => !(Math.abs(v - got[q]) <= 5e-5))) bad.push({ 倍率: c.scale, 回転: c.rot, want, got });
    }));
    check(nested ? '部品の中の部品の線を描く位置' : '部品の線を描く位置（縦横別の倍率・裏返し・回転）', bad, cases.length * L.length);
  }
}

console.log(failures ? `\n${failures} 件 NG` : '\nすべて OK');
process.exit(failures ? 1 : 0);
