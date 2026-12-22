// 古い保存形式と、特殊な図形・レイヤが、書いたとおりに読めて描けるかを確かめる（年末開発強化 作業3）。
// 図面はその場で合成する。形・面積・長さの正解は、この検査の中の式で出す（src の計算は、確かめる相手としてだけ使う）。
//   ①同じ図面を 2.30・3.00・3.51・4.20・6.00・7.00 の形式で書いて、描くデータがすべて同じか
//   ②楕円・円弧の塗り（101〜111）・任意色・SXF の線色 ③点・点記号・仮点 ④レイヤ 16×16 と状態 4 種・グループ別の縮尺
//   ⑤長い文字・日本語・Shift_JIS にないバイト ⑥部品の入れ子（16 段まで）⑦線種の模様
// 古い形式の書き方は Jw_cad が公開しているデータ形式の説明を読んだもので、本物の古い版で保存した図面ではない（結果は「合成の図面で確認」と書く）。
//   node tools/verify-truth-forms.ts
import { loadDrawing } from '../src/formats/load.ts';
import type { LoadedInfo } from '../src/formats/info.ts';
import { parseJww } from '../src/jww/parser.ts';
import { entRgb } from '../src/render/entities.ts';
import type { Scene } from '../src/render/geometry.ts';
import { segsOf } from '../src/render/segs.ts';
import { makeJww } from './jww-synth.mjs';
import { rng, sjis } from './check-samples.mjs';

let failures = 0;
const check = (name: string, bad: unknown[], n: number): void => {
  if (n > 0 && bad.length === 0) { console.log(`OK: ${name}（${n} か所）`); return; }
  failures++;
  console.log(`NG: ${name}`, JSON.stringify({ 調べた数: n, 違い: bad.length, 例: bad.slice(0, 4) }));
};
const TAU = Math.PI * 2;
const buffer = (b: Uint8Array): ArrayBuffer => b.slice().buffer as ArrayBuffer;
const load = (doc: object): Promise<{ scene: Scene; info: LoadedInfo }> => loadDrawing(buffer(makeJww(doc)), 'forms.jww');
type Pt = [number, number];

// ---------- 1. 保存形式 ----------
const VERSIONS = [230, 300, 351, 420, 600, 700];
{
  const r = rng(35), num = (w = 200): number => (r() - 0.5) * w, int = (n: number): number => Math.floor(r() * n);
  const at = (): object => ({ color: 1 + int(9), layer: [int(16), int(16)] });
  const words = ['事務室', '3,640', '図面①②', 'ﾊﾝｶｸ', 'A^u2^d3', '縦の長い文字列'.repeat(30)];
  const entities: object[] = [];
  for (let i = 0; i < 60; i++) {
    entities.push({ line: [num(), num(), num(), num()], style: 1 + int(9), ...at() });
    entities.push({ arc: [num(), num(), 1 + r() * 20, num(6), r() * 6, r() < 0.5, num(3), 0.2 + r() * 0.8], style: 1 + int(9), ...at() });
    entities.push({ point: [num(), num()], ...at() }, { point: [num(), num()], code: 1 + int(8), angle: num(6), scale: 1 + r(), ...at() });
    entities.push({ solid: Array.from({ length: 8 }, () => num()), ...at() }, { solid: Array.from({ length: 8 }, () => num()), color: 10, rgb: int(0x1000000), layer: [int(16), int(16)] });
    entities.push({ fill: [num(), num(), 5 + r() * 9, 0.4 + r() * 0.6, num(3), num(6), 0.5 + r() * 2, [-1, 0, 5, 100][int(4)]], style: 101, ...at() });
    entities.push({ text: sjis(words[i % words.length]), at: [num(), num()], angle: num(360), size: 2 + r() * 4, ...at() });
    entities.push({ dim: [num(), 0, num(), 0].map((v, k) => (k % 2 ? i : v)), value: String(100 + int(9000)), textLayer: [int(16), int(16)], ...at() });
    entities.push({ ref: 1 + (i % 2), at: [num(), num()], scale: [r() < 0.5 ? 1 : -1, 0.5 + r()], rot: num(6), layer: [int(16), int(16)] });
  }
  const defs = [
    { no: 1, name: sjis('柱'), entities: [{ line: [0, 0, 5, 1], color: 2 }, { arc: [2, 2, 3, 0, 4, false], color: 3 }, { text: sjis('柱芯'), at: [1, 1], color: 4 }] },
    { no: 2, name: sjis('柱の組'), entities: [{ ref: 1, at: [3, 4], rot: 1 }, { ref: 1, at: [-3, 4], scale: [-1, 1] }] },
  ];
  const doc = {
    entities, defs, groupScales: Array.from({ length: 16 }, (_, g) => [1, 20, 50, 100, 200, 500][g % 6]), memo: sjis('検査用'),
    layerNames: Object.fromEntries(Array.from({ length: 256 }, (_, k) => [k, sjis(`層${k}`)])), groupNames: Array.from({ length: 16 }, (_, g) => sjis(`組${g}`)),
    layerStates: Object.fromEntries(Array.from({ length: 256 }, (_, k) => [k, k === 0 ? 3 : (k * 7) % 3])),
    penColors: [0, 0xffff00, 0xffffff, 0xff00, 0xffff, 0xff00ff, 0xff0000, 0x808000, 0xff, 0xff8080], lineTypes: { 2: [0xf0f0f0f0, 8, 2], 5: [0xff00ff00, 16, 1], 17: [0xffff0000, 32, 3] },
  };
  /** 描くデータと図面の情報を、中身ごと比べられる形に。4.20 からの寸法の補助線・SXF の線色は別に見る */
  const flat = async (version: number): Promise<Record<string, string>> => {
    const { scene, info } = await load({ ...doc, version });
    const s = scene as unknown as Record<string, unknown>, out: Record<string, string> = {};
    for (const [k, v] of Object.entries(s)) out[k] = JSON.stringify(ArrayBuffer.isView(v) ? Array.from(v as Float64Array) : v, (_, x) => (ArrayBuffer.isView(x) ? Array.from(x as Float64Array) : x));
    const { parseMs, steps, version: _v, formatLabel, ...rest } = info as unknown as Record<string, unknown>;
    void parseMs; void steps; void _v;
    out['図面の情報'] = JSON.stringify(rest); out['版の表示'] = String(formatLabel);
    return out;
  };
  const base = await flat(700), old = await flat(351);
  for (const v of VERSIONS) {
    const got = await flat(v), want = v >= 420 ? base : old;
    check(`${(v / 100).toFixed(2)} の形式：描くデータと図面の情報が ${v >= 420 ? '7.00' : '3.51'} と同じ`, Object.keys(want).filter((k) => k !== '版の表示' && got[k] !== want[k]), Object.keys(want).length);
    check(`${(v / 100).toFixed(2)} の形式：版の表示`, got['版の表示'] === `Jw_cad ${(v / 100).toFixed(2)}` ? [] : [got['版の表示']], 1);
  }
  // 4.20 より前の寸法には補助線がない。ほかの図形は 1 つも変わらない
  const strip = (version: number): string => {
    const e = parseJww(buffer(makeJww({ ...doc, version }))).entities;
    return JSON.stringify({ ...e, dims: e.dims.map((d) => ({ line: d.line, text: d.text, layer: d.layer, glayer: d.glayer })) });
  };
  const wantAll = strip(700);
  for (const v of VERSIONS) check(`${(v / 100).toFixed(2)} の形式：図形の値が 7.00 と 1 つも違わない`, strip(v) === wantAll ? [] : ['違う'], entities.length);
}

/** 図形ごとの三角形の面積の合計と、線の長さの合計 */
function areaOf(s: Scene, entity: number): number {
  let a = 0;
  for (let i = 0; i < s.triEntity.length; i++) if (s.triEntity[i] === entity) {
    const [x1, y1, x2, y2, x3, y3] = s.triPos.subarray(i * 6, i * 6 + 6);
    a += Math.abs((x2 - x1) * (y3 - y1) - (x3 - x1) * (y2 - y1)) / 2;
  }
  return a;
}
const lengthOf = (s: Scene, entity: number): number => {
  const g = segsOf(s);
  let n = 0;
  for (let i = 0; i < g.count; i++) if (g.entity(i) === entity) n += Math.hypot(g.x2(i) - g.x1(i), g.y2(i) - g.y1(i));
  return n;
};

// ---------- 2. 楕円・円弧の塗り・色 ----------
{
  const r = rng(101), N = 300;
  const arcs = Array.from({ length: N }, (_, i) => [i * 3, 7, 3 + r() * 60, r() * TAU, (r() - 0.3) * TAU * 0.9, false, r() * TAU, 0.05 + r() * 1.5] as const);
  const { scene } = await load({ entities: arcs.map((arc) => ({ arc })) });
  const g = segsOf(scene), bad: unknown[] = [];
  const seen = new Set<number>();
  for (let i = 0; i < g.count; i++) {
    const e = g.entity(i), [cx, cy, R, st, sw, , tilt, flat] = arcs[e];
    // 描いた線の端が、式の楕円の上にあって、開き角の中にあるか
    for (const [x, y] of [[g.x1(i), g.y1(i)], [g.x2(i), g.y2(i)]] as Pt[]) {
      const u = (x - cx) * Math.cos(tilt) + (y - cy) * Math.sin(tilt), v = (-(x - cx) * Math.sin(tilt) + (y - cy) * Math.cos(tilt)) / flat;
      const th = (((Math.atan2(v, u) - st) * Math.sign(sw)) % TAU + TAU) % TAU;
      if (Math.abs(Math.hypot(u, v) - R) > 1e-3 / Math.min(1, flat) || (th > Math.abs(sw) + 1e-3 && th < TAU - 1e-3)) bad.push({ e, R, flat, th, sw });
    }
    seen.add(e);
  }
  check('扁平で傾いた楕円の弧を、式どおりの場所に描く', seen.size === N ? bad : [{ 描いた数: seen.size }], N);
}
{
  const r = rng(102), n = 40;
  // 種別ごとの面積（扁平率はそのまま掛かる）。傾きと始めの角では変わらない
  const cases: Array<{ style: number; fill: number[]; want: number; name: string }> = [];
  for (let i = 0; i < n; i++) {
    const R = 3 + r() * 30, flat = 0.3 + r() * 0.7, tilt = r() * TAU, st = r() * TAU, sw = 0.3 + r() * 2.4, inner = R * (0.3 + r() * 0.5), p = [i * 80, 0, R, flat, tilt, st];
    cases.push(
      { name: '扇', style: 101, fill: [...p, sw, 0], want: (sw / 2) * R * R * flat },
      { name: '弓', style: 101, fill: [...p, sw, 5], want: ((sw - Math.sin(sw)) / 2) * R * R * flat },
      { name: '外側の円弧', style: 101, fill: [...p, sw, -1], want: (Math.tan(sw / 2) - sw / 2) * R * R * flat },
      { name: '全円', style: 101, fill: [...p, sw, 100], want: Math.PI * R * R * flat },
      { name: '円環', style: 105, fill: [...p, sw, inner], want: (sw / 2) * (R * R - inner * inner) * flat },
      { name: '円環 2（同じ幅）', style: 106, fill: [i * 80, 0, R, 0.8, tilt, 0, TAU / 4, R * 0.7], want: (TAU / 8) * (R * R * 0.8 - R * 0.7 * (R * 0.8 - R * 0.3)) },
    );
  }
  const { scene } = await load({ entities: cases.map((c) => ({ fill: c.fill, style: c.style })) });
  for (const name of new Set(cases.map((c) => c.name))) {
    const bad: unknown[] = [];
    let k = 0;
    cases.forEach((c, i) => {
      if (c.name !== name) return;
      k++;
      // 円を短い線に折るときのずれ（0.02mm）× 弧の長さ までは許す
      const got = areaOf(scene, i), allow = 0.02 * c.fill[2] * TAU * 1.2 + 1e-3;
      if (Math.abs(got - c.want) > allow) bad.push({ 正解: c.want, アプリ: got, fill: c.fill });
    });
    check(`円の塗り「${name}」の面積`, bad, k);
  }
}
{
  const R = 12, sw = 2, rings = [[0, 0, R, 1, 0, 0.3, sw, 0], [40, 0, R, 1, 0, 0, sw, 100]];
  const { scene } = await load({ entities: rings.map((fill) => ({ fill, style: 111 })) });
  const got = [lengthOf(scene, 0), lengthOf(scene, 1)], want = [R * sw, R * TAU];
  check('円周ソリッド（111）は、塗らずに円周の線で描く', got.flatMap((v, i) => (Math.abs(v - want[i]) > 0.05 || areaOf(scene, i) > 0 ? [{ 正解: want[i], アプリ: v }] : [])), 2);
}
{
  const r = rng(103), solids = Array.from({ length: 50 }, (_, i) => ({ solid: [i * 9, 0, i * 9 + 5, 1, i * 9 + 6, 7, i * 9 + 1, 6], color: 10, rgb: Math.floor(r() * 0x1000000) }));
  const { scene } = await load({ entities: solids });
  const bad: unknown[] = [];
  solids.forEach((s, i) => {
    const t = scene.triEntity.indexOf(i), c = scene.triColor[t * 3], want = [s.rgb & 255, (s.rgb >> 8) & 255, (s.rgb >> 16) & 255], got = [...scene.colors.subarray(c * 3, c * 3 + 3)];
    if (want.join() !== got.join() || entRgb(scene.entities, i) !== s.rgb) bad.push({ want, got });
  });
  check('塗りの任意色が、書いた色のまま', bad, solids.length);
  const colors = Object.fromEntries(Array.from({ length: 257 }, (_, n) => [n, { rgb: (n * 65793 + 0x102030) & 0xffffff, name: `C${n}` }]));
  const lines = Array.from({ length: 257 }, (_, n) => ({ line: [0, n, 9, n], color: 100 + n }));
  const s2 = (await load({ entities: lines, sxfColors: colors })).scene, g = segsOf(s2);
  const wrong = lines.flatMap((_, n) => {
    const c = g.color(n), w = colors[n].rgb, got = [...s2.colors.subarray(c * 3, c * 3 + 3)].join(), label = s2.groups[s2.colorGroup[c]].label;
    return got === [w & 255, (w >> 8) & 255, (w >> 16) & 255].join() && label === `SXF C${n}` ? [] : [{ n, got, label }];
  });
  check('SXF の線色 257 色が、書いた色と名前のまま', wrong, lines.length);
}

// ---------- 3. 点 ----------
{
  const entities = [{ point: [1, 2] }, { point: [3, 4], temporary: true }, ...Array.from({ length: 8 }, (_, k) => ({ point: [10 + k, 5], code: k + 1, angle: 1, scale: 2 })), { line: [0, 0, 30, 30] }];
  const { scene } = await load({ entities });
  const dots = Array.from({ length: scene.dotPos.length / 3 }, (_, i) => `${scene.dotPos[i * 3]},${scene.dotPos[i * 3 + 1]}`);
  check('実点を描き、仮点は描かない', dots.includes('1,2') && !dots.includes('3,4') ? [] : [dots], 2);
  check('点記号の後ろの図形も、ずれずに読める', segsOf(scene).count === 1 && segsOf(scene).x2(0) === 30 ? [] : ['ずれた'], 8);
  // 形（矢印など）は描かず小さな丸になる。変わったら気づけるように、今の動きとして残す
  check('点記号 8 種は、場所だけを小さな丸で描く（形は描かない）', Array.from({ length: 8 }, (_, k) => `${10 + k},5`).filter((p) => !dots.includes(p)), 8);
}

{
  // 寸法図形は、両端の印（実点か矢印）の欄を持っている。今は描いていない（実際の図面 3 枚の寸法 550 個では、端の場所が入っていない使われない欄だった。
  // 端の●は別の図形として入っている）。変わったら気づけるように残す
  const { scene, info } = await load({ entities: [{ dim: [0, 0, 50, 0], value: '50' }] });
  check('寸法図形の両端の印は描いていない（今の動き）', scene.dotPos.length === 0 && info.warnings.length === 0 && !scene.missing ? [] : [{ dots: scene.dotPos.length, 知らせ: info.warnings }], 1);
}

// ---------- 4. レイヤ ----------
{
  const scales = Array.from({ length: 16 }, (_, g) => [1, 2, 5, 10, 20, 30, 50, 100, 200, 300, 500, 1000, 0.5, 0.1, 2500, 1][g]);
  const entities = Array.from({ length: 256 }, (_, k) => ({ line: [k, 0, k, 10], layer: [k >> 4, k & 15] }));
  const states = Object.fromEntries(Array.from({ length: 256 }, (_, k) => [k, k % 4])), groupStates = Array.from({ length: 16 }, (_, g) => g % 4);
  const { scene, info } = await load({ entities, groupScales: scales, layerStates: states, groupStates });
  const g = segsOf(scene);
  check('16 グループ × 16 レイヤの線が、書いたレイヤに乗る', entities.flatMap((_, k) => (g.layer(k) === k && scene.layerCounts[k] === 1 ? [] : [k])), 256);
  check('グループごとの縮尺', scales.flatMap((s, k) => (scene.scales[k] === s && info.groups[k].scale === s ? [] : [{ k, s, got: scene.scales[k] }])), 16);
  check('レイヤの状態 4 種（非表示・表示のみ・編集可・書込）', Object.entries(states).flatMap(([k, s]) => (info.groups[+k >> 4].layers[+k & 15].state === s ? [] : [k])), 256);
  check('グループの状態 4 種', groupStates.flatMap((s, k) => (info.groups[k].state === s ? [] : [k])), 16);
}

// ---------- 5. 文字 ----------
{
  const words = ['', 'A', 'あ'.repeat(100), 'x'.repeat(254), 'x'.repeat(255), 'あ'.repeat(200), 'x'.repeat(60000), '①②③㎡㎏№℡㈱', 'ｱｲｳｴｵｶﾞ', '～－∥￠￡￢', '髙﨑', 'タブ\tと\\記号', '表示能力ソ十'];
  const known = words.map((w) => { try { return sjis(w); } catch { return null; } });
  const list = words.flatMap((w, i) => (known[i] ? [{ w, bytes: known[i]! }] : []));
  const doc = parseJww(buffer(makeJww({ entities: list.map((x) => ({ text: x.bytes, at: [1, 2], size: 3 })) })));
  check('長い文字（6 万字まで）・日本語・機種依存の文字が、書いたまま', list.flatMap((x, i) => (doc.entities.texts[i].text === x.w ? [] : [{ 書いた: x.w.slice(0, 20), 読んだ: doc.entities.texts[i].text.slice(0, 20) }])), list.length);
  const code = parseJww(buffer(makeJww({ entities: [{ text: '\\U+9AD9\\U+01B0', at: [0, 0], size: 3 }] }))).entities.texts[0].text;
  check('Shift_JIS にない字の書き方（\\U+9AD9）を、その字に直す', code === '髙ư' ? [] : [code], 1);
  // Jw_cad の図面でまず無い長さだが、決まりの上では書ける（長さを 4 バイトで書く）
  let huge = '読めた';
  try { if (parseJww(buffer(makeJww({ entities: [{ text: 'x'.repeat(70000), at: [1, 2], size: 3 }] }))).entities.texts[0].text.length !== 70000) huge = '長さが違う'; } catch (e) { huge = String((e as Error).message); }
  check('65,534 バイト以上の文字がある図面を開ける', huge === '読めた' ? [] : [huge], 1);
  // 文字列を UTF-16 で書いた図面（実際の Ver.4.20 の図面で見つかった）。文字だけでなく、ヘッダの名前・書体・部品の名前も、うしろの図形もずれない
  const wideBad: unknown[] = [];
  for (const version of [420, 600, 700]) {
    const names = { 0: '電灯', 17: '寸法' };
    const list2 = [...words.filter((w) => w !== ''), 'x'.repeat(65533), 'あ'.repeat(70000), '𠮷野家'];
    try {
      const d = parseJww(buffer(makeJww({
        version, wide: true, layerNames: names, groupNames: ['一階'],
        defs: [{ no: 1, name: '器具', entities: [{ line: [0, 0, 1, 0] }] }],
        entities: [...list2.map((text) => ({ text, at: [1, 2], size: 3, font: 'ＭＳ ゴシック' })), { dim: [0, 0, 100, 0], value: '3,640' }, { ref: 1, at: [5, 5] }, { line: [0, 0, 7, 0] }],
      })));
      const t = d.entities.texts;
      list2.forEach((w, i) => { if (t[i]?.text !== w || t[i]?.fontName !== 'ＭＳ ゴシック') wideBad.push({ version, 書いた: w.slice(0, 10), 読んだ: t[i]?.text.slice(0, 10) }); });
      if (d.entities.dims[0]?.text.text !== '3,640' || d.entities.lines[0]?.x2 !== 7 || d.blockDefs.get(1)?.name !== '器具') wideBad.push({ version, 図形: 'ずれた' });
      if (d.header.groups[1].layers[1].name !== '寸法' || d.header.groups[0].name !== '一階') wideBad.push({ version, 名前: 'ずれた' });
    } catch (e) { wideBad.push({ version, 開けない: String((e as Error).message) }); }
  }
  check('文字を UTF-16 で書いた図面（4.20・6.00・7.00）を、書いたまま読む', wideBad, 3);
  // Shift_JIS にないバイト（こわれた文字）があっても、止まらず、後ろの図形がずれない
  const broken = [[0xff, 0xfe, 0x41], [0x81], [0x81, 0x20, 0x42], [0xa0, 0xfd], [0, 65, 0]].map((b) => Uint8Array.from(b));
  const s = (await load({ entities: [...broken.map((text) => ({ text, at: [0, 0], size: 3 })), { line: [0, 0, 7, 0] }] })).scene;
  check('Shift_JIS にないバイトがあっても読めて、後ろの図形がずれない', s.texts.length === broken.length && segsOf(s).x2(0) === 7 ? [] : [s.texts.length], broken.length);
  const styled = [{ fontType: 10001 }, { fontType: 20001 }, { font: sjis('@ＭＳ 明朝') }, { spacing: 2 }].map((x, i) => ({ text: sjis('縦の字'), at: [0, i * 10], size: 3, ...x }));
  const s3 = (await load({ entities: styled })).scene;
  check('斜体・太字・縦字の書体・字の間隔が付いた文字も、書いた場所に出る', styled.flatMap((x, i) => (s3.texts[i]?.y === x.at[1] && s3.texts[i].text === '縦の字' ? [] : [i])), styled.length);
}

// ---------- 6. 入れ子の部品 ----------
{
  for (const depth of [1, 5, 15, 16, 17, 20]) {
    // k 段目：右へ 1、30° 回す。いちばん内側に線 1 本
    const rot = 0.3, defs = Array.from({ length: depth }, (_, k) => ({ no: k + 1, entities: k === 0 ? [{ line: [0, 0, 2, 1] }] : [{ ref: k, at: [1, 0.5], rot }] }));
    const { scene, info } = await load({ entities: [{ ref: depth, at: [1, 0.5], rot }, { line: [50, 50, 60, 60] }], defs });
    let p: Pt = [0, 0], q: Pt = [2, 1];
    const step = ([x, y]: Pt): Pt => [1 + x * Math.cos(rot) - y * Math.sin(rot), 0.5 + x * Math.sin(rot) + y * Math.cos(rot)];
    for (let k = 0; k < depth; k++) { p = step(p); q = step(q); }
    const g = segsOf(scene), found = Array.from({ length: g.count }, (_, i) => i).some((i) => Math.hypot(g.x1(i) - p[0], g.y1(i) - p[1], g.x2(i) - q[0], g.y2(i) - q[1]) < 1e-4);
    const told = JSON.stringify([scene.missing ?? null, info.warnings]);
    if (depth <= 16) check(`部品の中の部品 ${depth} 段を、式どおりの場所に描く`, found ? [] : [{ 線: g.count, told }], 1);
    else check(`${depth} 段は深すぎるので描かず、描いていないことを知らせる`, !found && !!scene.missing ? [] : [{ found, told }], 1);
  }
}

// ---------- 7. 線種 ----------
{
  const lineTypes = { 2: [0xf0f0f0f0, 8, 2], 3: [0xff00ff00, 16, 1], 9: [0xaaaaaaaa, 2, 4], 16: [0xfffff000, 32, 2], 30: [0xcccccccc, 4, 1], 62: [0xf0000000, 16, 3] };
  const { scene } = await load({ entities: Array.from({ length: 62 }, (_, k) => ({ line: [0, k, 9, k], style: k + 1 })), lineTypes });
  const g = segsOf(scene), bad: unknown[] = [];
  for (let k = 1; k <= 62; k++) {
    const t = (lineTypes as Record<number, number[]>)[k], got = [scene.dashes[k * 2], scene.dashes[k * 2 + 1]], want = t ? [t[0] >>> 0, t[1] | (t[2] << 8)] : [0, 0];
    if (got.join() !== want.join() || g.style(k - 1) !== k) bad.push({ 線種: k, got, want, style: g.style(k - 1) });
  }
  check('線種 1〜62 の番号と模様（ランダム線は実線）', bad, 62);
}
console.log(failures ? `\n${failures} 件 NG` : '\nすべて OK');
process.exit(failures ? 1 : 0);
