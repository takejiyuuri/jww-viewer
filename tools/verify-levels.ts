// 大きい図面 段階5-6 第3段階 3-1：吸着の索引を「何段かの升目」（snapTable.levels）にしても、吸着・図形を拾う答えが今と同じかを確かめる。
// 3-2：円の線分を持たない形では、持たない円を 1 件で入れた索引（snapTable.curves）も同じく比べる。
// 図面ごとに、円の線分を持つ形・持たない形（第2段階の切り替え）の両方で読み、次を比べる。
// 1. 今の索引と何段かの索引で、指の近くの線分（近い順・最大 400 本、吸着先にしない線を含む／含まない）、吸着の答え、
//    いちばん近い線、近くの線の一覧が同じか
// 2. 索引を使わずに全部の線分を調べる別の求め方（距離・同じなら番号の小さい順）と、何段かの索引の答えが同じか
// 3. 答えに同じ線分が 2 回入っていないか（重複）、同じ距離の線分が番号の順に並んでいるか
// 4. どの線分もどこかの段に入ったか（入れた数の合計＝線分の数）、いちばん上の段（図面全体が 1 升）に入った数
// 指の位置：図面全体にばらまいた点・線分の端や中点のすぐ近く・升の境目ちょうど・線分がいちばん混んだ升の中。
// 半径：1 段目の升の 1/4・1・4・16 倍と、図面の大きさの 1/10。色・レイヤを一部隠したときも調べる。
// node --experimental-strip-types tools/verify-levels.ts [図面...]（BRUTE=本数 で、全部調べる比べを図面ごとに何回するか）
import { readFileSync } from 'node:fs';
import { loadDrawing } from '../src/formats/load.ts';
import { lineTable, type Scene } from '../src/render/builder.ts';
import { segsOf } from '../src/render/segs.ts';
import { SnapIndex, snapTable } from '../src/measure/snap.ts';
import { makeJww } from './jww-synth.mjs';
import { basicDxf } from './dxf-synth.mjs';
import { basicSfc } from './sxf-synth.mjs';

let failures = 0;
let total = 0, totalBrute = 0;
const check = (msg: string, ok: boolean, info?: unknown): void => {
  if (ok) console.log(`OK  ${msg}`);
  else { failures++; console.log(`NG  ${msg}`, info === undefined ? '' : JSON.stringify(info).slice(0, 600)); }
};
const toAb = (u: Uint8Array): ArrayBuffer => u.buffer.slice(u.byteOffset, u.byteOffset + u.byteLength) as ArrayBuffer;
const BRUTE = Number(process.env.BRUTE ?? 200);

async function load(buf: ArrayBuffer, name: string, lazy: boolean): Promise<Scene> {
  lineTable.lazy = lazy;
  try {
    return (await loadDrawing(buf.slice(0), name)).scene;
  } finally {
    lineTable.lazy = false;
  }
}

function build(scene: Scene, levels: boolean, curves = false): SnapIndex {
  snapTable.levels = levels;
  snapTable.curves = curves;
  try {
    return new SnapIndex(scene);
  } finally {
    snapTable.levels = false;
    snapTable.curves = false;
  }
}

type Priv = {
  nearbySegments(x: number, y: number, r: number, limit: number, pickable?: boolean): number[];
  cell: number; minX: number; minY: number; gw: number; gh: number; offsets: Int32Array;
};
const priv = (i: SnapIndex): Priv => i as unknown as Priv;

/** 索引を使わずに、全部の線分を調べて近い順に limit 本（距離が同じなら番号の小さい順） */
function brute(scene: Scene, idx: SnapIndex, x: number, y: number, r: number, limit: number, pickable: boolean): number[] {
  const g = segsOf(scene);
  const r2 = r * r;
  const hit: [number, number][] = [];
  for (let i = 0; i < g.count; i++) {
    if (!pickable && !g.snap(i)) continue;
    if (!idx.lineVisible(i)) continue;
    const d2 = g.dist2(i, x, y);
    if (d2 > r2) continue;
    hit.push([d2, i]);
  }
  hit.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  return hit.slice(0, limit).map((h) => h[1]);
}

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/** 線分がいちばん混んだ升（今の索引の 1 段目で数える）の中の点 */
function densePoints(idx: SnapIndex, n: number, rnd: () => number): [number, number][] {
  const p = priv(idx);
  const cells = p.gw * p.gh;
  let best = 0, bc = 0;
  for (let c = 0; c < cells; c++) { const k = p.offsets[c + 1] - p.offsets[c]; if (k > best) { best = k; bc = c; } }
  const gx = bc % p.gw, gy = Math.floor(bc / p.gw);
  return Array.from({ length: n }, () => [p.minX + (gx + rnd()) * p.cell, p.minY + (gy + rnd()) * p.cell] as [number, number]);
}

interface Stat { 比べた回数: number; 全部調べた回数: number; 段ごと: number[]; いちばん上の段: number; 今の毎回調べる長い線: number }

async function verify(name: string, buf: ArrayBuffer): Promise<void> {
  for (const lazy of [false, true]) {
    const scene = await load(buf, name, lazy);
    const flat = build(scene, false);
    const kinds: [string, SnapIndex][] = [['何段かの升目', build(scene, true)]];
    if (lazy) kinds.push(['何段かの升目＋円を 1 件', build(scene, true, true)]);
    for (const [kind, lv] of kinds) await verifyOne(name, scene, lazy, flat, lv, kind);
  }
}

async function verifyOne(name: string, scene: Scene, lazy: boolean, flat: SnapIndex, lv: SnapIndex, kind: string): Promise<void> {
  {
    const g = segsOf(scene);
    const n = g.count;
    const tag = `${name}（${lazy ? '円の線分を持たない形' : '今の形'}・${kind}）`;
    const sum = lv.levelCounts.reduce((a, b) => a + b, 0) - lv.curveCount + lv.curveSegs;
    check(`${tag}：どの線分もどこかの段に入った（${sum} / ${n}、段 ${lv.levels}、1 件にした円 ${lv.curveCount}（線分 ${lv.curveSegs}））`, sum === n, lv.levelCounts);
    if (kind.includes('円')) {
      // 持たない円（区切りの表で円になっていて、円の線分の範囲と合うもの）の数と、1 件にした数が同じか
      let lazyCurves = 0;
      const cl = scene.curveLines;
      g.eachRun(0, n, (lo, hi, k) => { if (k >= 0 && cl && cl[k * 2] === lo && cl[k * 2 + 1] === hi - lo) lazyCurves++; });
      check(`${tag}：持たない円がすべて 1 件になった（${lv.curveCount} / ${lazyCurves}）`, (lv.curveItems || !g.lazy) && lv.curveCount === lazyCurves, { c: lv.curveCount, lazyCurves });
    }
    const P = priv(flat);
    const b = scene.bounds;
    const span = Math.max(b.maxX - b.minX, b.maxY - b.minY, 1e-6);
    let seed = 12345;
    const rnd = (): number => ((seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) / 4294967296);
    const pts: [number, number][] = [];
    for (let k = 0; k < 120; k++) pts.push([b.minX + rnd() * (b.maxX - b.minX), b.minY + rnd() * (b.maxY - b.minY)]);
    for (let k = 0; k < 120 && n > 0; k++) {
      const i = Math.floor(rnd() * n);
      const e = 1e-9 * span * (rnd() - 0.5);
      pts.push([g.x1(i) + e, g.y1(i) - e], [(g.x1(i) + g.x2(i)) / 2, (g.y1(i) + g.y2(i)) / 2]);
    }
    for (let k = 0; k < 40; k++) {
      const gx = Math.floor(rnd() * (P.gw + 1)), gy = Math.floor(rnd() * (P.gh + 1));
      pts.push([P.minX + gx * P.cell, P.minY + gy * P.cell]);
    }
    if (n > 0) pts.push(...densePoints(flat, 60, rnd));
    const radii = [P.cell / 4, P.cell, P.cell * 4, P.cell * 16, span / 10];
    const hidden = [null, 'some'] as const;
    let compared = 0, bruted = 0, diff = 0, dup = 0, order = 0, bdiff = 0;
    const firstDiff: unknown[] = [];
    const bruteEvery = Math.max(1, Math.floor((pts.length * radii.length * 2) / BRUTE));
    let q = 0;
    for (const h of hidden) {
      for (const idx of [flat, lv]) {
        if (h) {
          const col = new Uint8Array(256).fill(1), lay = new Uint8Array(256).fill(1);
          for (let c = 0; c < 256; c += 3) col[c] = 0;
          for (let l = 1; l < 256; l += 4) lay[l] = 0;
          idx.setVisibleColors(col); idx.setVisibleLayers(lay);
        } else { idx.setVisibleColors(null); idx.setVisibleLayers(null); }
      }
      for (const [x, y] of pts) {
        for (const r of radii) {
          for (const pick of [false, true]) {
            const a = priv(flat).nearbySegments(x, y, r, 400, pick);
            const c = priv(lv).nearbySegments(x, y, r, 400, pick);
            compared++;
            if (!same(a, c)) { diff++; if (firstDiff.length < 3) firstDiff.push({ x, y, r, pick, a: a.slice(0, 8), c: c.slice(0, 8) }); }
            if (new Set(c).size !== c.length) dup++;
            for (let k = 1; k < c.length; k++) {
              const d0 = g.dist2(c[k - 1], x, y), d1 = g.dist2(c[k], x, y);
              if (d0 > d1 || (d0 === d1 && c[k - 1] > c[k])) { order++; break; }
            }
            if (q++ % bruteEvery === 0) {
              bruted++;
              const bb = brute(scene, lv, x, y, r, 400, pick);
              if (!same(bb, c)) { bdiff++; if (firstDiff.length < 6) firstDiff.push({ brute: true, x, y, r, pick, b: bb.slice(0, 8), c: c.slice(0, 8) }); }
            }
          }
          const s0 = flat.query(x, y, r), s1 = lv.query(x, y, r);
          if (!same(s0, s1)) { diff++; if (firstDiff.length < 6) firstDiff.push({ query: true, x, y, r, s0, s1 }); }
          if (!same(flat.nearestLine(x, y, r), lv.nearestLine(x, y, r))) diff++;
          if (!same(flat.linesNear(x, y, r), lv.linesNear(x, y, r))) diff++;
        }
      }
    }
    const st: Stat = { 比べた回数: compared, 全部調べた回数: bruted, 段ごと: lv.levelCounts, いちばん上の段: lv.levelCounts[lv.levelCounts.length - 1], 今の毎回調べる長い線: flat.levelCounts[1] };
    total += compared; totalBrute += bruted;
    check(`${tag}：今の索引と答えが同じ（指の近くの線分・吸着の答え・いちばん近い線・近くの線）`, diff === 0, { diff, firstDiff });
    check(`${tag}：全部の線分を調べる別の求め方と同じ`, bdiff === 0, { bdiff, firstDiff });
    check(`${tag}：重複なし・同じ距離は番号の順`, dup === 0 && order === 0, { dup, order });
    console.log(`    ${JSON.stringify(st)}`);
  }
}

// 1. 合成図面（傾いた楕円・円弧・破線・部品の回転・拡大・裏返し・原点から遠い円弧）と DXF・SXF
const D = Math.PI / 180;
const synth = makeJww({
  entities: [
    { line: [0, 0, 100, 0] }, { line: [0, 0, 0, 0] },
    { arc: [50, 50, 30, 0, Math.PI * 2, 1] },
    { arc: [200, 50, 40, 0.3, 2, 0] },
    { arc: [300, 50, 40, 0, Math.PI * 2, 1, 0.5, 0.4] },
    { arc: [400, 50, 40, 1, 4, 0, -0.7, 0.3] },
    { arc: [500, 50, 0.01, 0, 3, 0] },
    { arc: [600, 50, 5000, 0.1, 0.2, 0] },
    { arc: [50, 300, 20, 0, Math.PI * 2, 1], style: 2 },
    { arc: [1e6 + 0.5, 300, 2.2, 0.1, 1, 0] },
    { ref: 1, at: [500, 0] },
    { ref: 1, at: [700, 0], scale: [2, 0.5], rot: 30 * D },
    { ref: 2, at: [1100, 0], scale: [1.5, 1.5], rot: 10 * D },
    // 図面全体にかかる長い線（今の作りでは毎回ぜんぶ調べる線）
    { line: [-1000, -1000, 1e6 + 10, 400] }, { line: [0, -1000, 0, 2000] },
  ],
  defs: [
    { no: 1, name: 'B', entities: [{ line: [0, 0, 10, 10] }, { arc: [0, 0, 5, 0, Math.PI * 2, 1] }] },
    { no: 2, name: 'C', entities: [{ ref: 1, at: [10, 10], rot: 90 * D }, { arc: [0, 0, 3, 0, 1, 0] }] },
  ],
});
await verify('合成 JWW', toAb(synth));
await verify('合成 DXF', toAb(basicDxf() as Uint8Array));
await verify('合成 SXF', toAb(basicSfc() as Uint8Array));

// 2. 同じ距離の線分がたくさんある図面：一点を通る放射状の線、同じ位置の重なった線、同心円、升の境目に沿った線
const ties: object[] = [];
for (let k = 0; k < 72; k++) { const a = (k * 5) * D; ties.push({ line: [100, 100, 100 + 80 * Math.cos(a), 100 + 80 * Math.sin(a)] }); }
for (let k = 0; k < 20; k++) ties.push({ line: [0, 50, 200, 50] }, { line: [200, 150, 0, 150] });
for (let k = 1; k <= 20; k++) ties.push({ arc: [100, 100, k * 4, 0, Math.PI * 2, 1] });
for (let k = 0; k <= 40; k++) ties.push({ line: [k * 5, 0, k * 5, 200] }, { line: [0, k * 5, 200, k * 5] });
ties.push({ line: [-5000, -5000, 5000, 5000] }, { line: [-5000, 5000, 5000, -5000] });
await verify('同じ距離の多い合成図面', toAb(makeJww({ entities: ties, defs: [] })));

// 3. 引数の図面
for (const f of process.argv.slice(2)) {
  const b = readFileSync(f);
  await verify(f.split('/').pop()!, toAb(b));
}

console.log(`比べた回数の合計 ${total}（全部調べる比べ ${totalBrute}）`);
console.log(failures ? `\n${failures} 件 NG` : '\nすべて OK');
process.exit(failures ? 1 : 0);
