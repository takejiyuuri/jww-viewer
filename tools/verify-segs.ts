// 大きい図面 段階5-6 第1段階：線分を読む窓口（src/render/segs.ts）が、Scene の配列と 1 ビットも違わない値を返すかを確かめる。
// 1. JWW・DXF・SXF の合成図面と手元の見本（samples/）で、全部の線分の位置・色・レイヤ・吸着の印・図形の番号
// 2. 点と線分の距離（吸着で使う式）を、もとの式と比べる（ばらばらの点・線分の端・真ん中・長さのない線分）
// 3. 図形の線分の範囲（二分探索・飛ばしながら探す）を、もとの二分探索と比べる
// 4. 窓口で読む時間が、配列を直に読むのと比べて遅くないか（参考）
import { readFileSync } from 'node:fs';
import { loadDrawing } from '../src/formats/load.ts';
import { lowerBound } from '../src/render/entities.ts';
import { segsOf } from '../src/render/segs.ts';
import type { Scene } from '../src/render/builder.ts';
import { makeJww } from './jww-synth.mjs';
import { basicDxf } from './dxf-synth.mjs';
import { basicSfc } from './sxf-synth.mjs';
import { listSamples } from './samples.mjs';

let failures = 0;
const check = (msg: string, ok: boolean, info?: unknown): void => {
  if (ok) console.log(`OK  ${msg}`);
  else { failures++; console.log(`NG  ${msg}`, info ?? ''); }
};

/** もとの吸着の式（measure/snap.ts にあったもの） */
function segDist2(pos: Float32Array, i: number, x: number, y: number): number {
  const ax = pos[i * 4], ay = pos[i * 4 + 1];
  const bx = pos[i * 4 + 2], by = pos[i * 4 + 3];
  const dx = bx - ax, dy = by - ay;
  const len2 = dx * dx + dy * dy;
  let t = len2 > 1e-12 ? ((x - ax) * dx + (y - ay) * dy) / len2 : 0;
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  const px = ax + dx * t - x;
  const py = ay + dy * t - y;
  return px * px + py * py;
}

const same = (a: number, b: number): boolean => Object.is(a, b);

function verify(name: string, scene: Scene): void {
  const g = segsOf(scene);
  const n = scene.lineColor.length;
  const pos = scene.linePos;
  let bad = 0;
  check(`${name}: 線分の本数（${n}）`, g.count === n && g.count === scene.lineEntity.length && g.count * 4 === pos.length);
  for (let i = 0; i < n; i++) {
    if (!same(g.x1(i), pos[i * 4]) || !same(g.y1(i), pos[i * 4 + 1]) || !same(g.x2(i), pos[i * 4 + 2]) || !same(g.y2(i), pos[i * 4 + 3])
      || g.color(i) !== scene.lineColor[i] || g.layer(i) !== scene.lineLayer[i] || g.snap(i) !== scene.lineSnap[i]
      || g.entity(i) !== scene.lineEntity[i]) bad++;
  }
  check(`${name}: 全部の線分の位置・色・レイヤ・吸着の印・図形の番号が同じ`, bad === 0, { bad });
  // 窓・写し
  if (n > 0) {
    const from = Math.floor(n / 3), cnt = Math.min(500, n - from);
    const w = g.posRange(from, cnt), s = g.slicePos(from, cnt);
    let d = 0;
    for (let k = 0; k < cnt * 4; k++) if (!same(w[k], pos[from * 4 + k]) || !same(s[k], pos[from * 4 + k])) d++;
    check(`${name}: 位置の窓と写しが同じ（写しは別の配列）`, d === 0 && s.buffer !== pos.buffer, { d });
  }
  // 距離
  let seed = 7;
  const rnd = (): number => ((seed = (seed * 1103515245 + 12345) >>> 0) / 4294967296);
  const b = scene.bounds;
  let dd = 0;
  for (let q = 0; q < Math.min(200000, n * 3); q++) {
    const i = Math.floor(rnd() * n);
    const kind = q % 4;
    const x = kind === 0 ? b.minX + rnd() * (b.maxX - b.minX) : kind === 1 ? pos[i * 4] : kind === 2 ? pos[i * 4 + 2] : (pos[i * 4] + pos[i * 4 + 2]) / 2;
    const y = kind === 0 ? b.minY + rnd() * (b.maxY - b.minY) : kind === 1 ? pos[i * 4 + 1] : kind === 2 ? pos[i * 4 + 3] : (pos[i * 4 + 1] + pos[i * 4 + 3]) / 2;
    if (!same(g.dist2(i, x, y), segDist2(pos, i, x, y))) dd++;
  }
  check(`${name}: 点と線分の距離が、もとの式と 1 ビットも同じ`, dd === 0, { dd });
  // 図形の線分の範囲
  const ents = scene.entities.count;
  let rb = 0, from = 0;
  for (let e = 0; e <= ents + 1; e++) {
    const want = lowerBound(scene.lineEntity, e);
    if (g.firstOfEntity(e) !== want) rb++;
    const s = g.seekEntity(e, from);
    if (s !== want) rb++;
    from = s;
  }
  check(`${name}: 図形の線分の範囲（二分探索・飛ばしながら）が、もとの二分探索と同じ`, rb === 0, { rb });
}

// 1. 合成図面
const synth = makeJww({
  entities: [
    { line: [0, 0, 100, 0] }, { line: [0, 0, 0, 0] }, { arc: [50, 50, 30, 0, Math.PI * 2, 1] },
    { arc: [200, 50, 40, 0.3, 2, 0] }, { arc: [300, 50, 40, 0, Math.PI * 2, 1, 0.5, 0.4] }, { ref: 1, at: [500, 0] },
  ],
  defs: [{ no: 1, name: 'B', entities: [{ line: [0, 0, 10, 10] }, { arc: [0, 0, 5, 0, Math.PI * 2, 1] }] }],
});
const toAb = (u: Uint8Array): ArrayBuffer => u.buffer.slice(u.byteOffset, u.byteOffset + u.byteLength) as ArrayBuffer;
verify('合成 JWW', (await loadDrawing(toAb(synth), 'synth.jww')).scene);
verify('合成 DXF', (await loadDrawing(toAb(basicDxf() as Uint8Array), 'basic.dxf')).scene);
verify('合成 SXF', (await loadDrawing(toAb(basicSfc() as Uint8Array), 'basic.sfc')).scene);

// 2. 引数の図面と手元の見本
const files = process.argv.slice(2).length ? process.argv.slice(2) : listSamples();
for (const f of files) {
  const b = readFileSync(f);
  const name = f.split('/').pop()!;
  verify(name, (await loadDrawing(toAb(b), name)).scene);
}

// 3. 速さ（参考）：窓口で読むのと、配列を直に読むのと
{
  const files2 = files.length ? files : [];
  for (const f of files2.slice(0, 2)) {
    const b = readFileSync(f);
    const sc = (await loadDrawing(toAb(b), f)).scene;
    const g = segsOf(sc), pos = sc.linePos, n = g.count;
    let s1 = 0, s2 = 0;
    let t = performance.now();
    for (let r = 0; r < 5; r++) for (let i = 0; i < n; i++) s1 += pos[i * 4] + pos[i * 4 + 3] + sc.lineEntity[i];
    const direct = performance.now() - t;
    t = performance.now();
    for (let r = 0; r < 5; r++) for (let i = 0; i < n; i++) s2 += g.x1(i) + g.y2(i) + g.entity(i);
    const via = performance.now() - t;
    check(`${f.split('/').pop()}: 窓口で読んでも同じ合計（直に ${direct.toFixed(0)}ms・窓口 ${via.toFixed(0)}ms、参考）`, s1 === s2);
  }
}

console.log(failures ? `\n不合格 ${failures} 件` : '\nすべて合格');
process.exit(failures ? 1 : 0);
