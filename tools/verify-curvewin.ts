// 大きい図面 段階5-6 第3段階 3-2：円を 1 件にした索引の「角度の窓」（curveWindow）が、半径以内の線分を 1 本も取りこぼさないかを確かめる。
// 楕円・つぶれた楕円・傾いた楕円・半径 1m〜100m・原点から遠い座標（1km・10km・900km）・円弧の端・逆向きの円弧で、
// 円の線分を持たない形で読み、円ごとに指の位置（円の上・内側・外側・中心・弧の端・箱の中のでたらめな点）と半径を変えて、
// 「全部の線分を 1 本ずつ測って半径以内だったもの」がすべて窓に入っているかを見る。あわせて円の箱（curveBox）が線分の端をすべて含むかも見る。
// node --experimental-strip-types tools/verify-curvewin.ts
import { loadDrawing } from '../src/formats/load.ts';
import { lineTable, CURVE_STRIDE } from '../src/render/builder.ts';
import { segsOf } from '../src/render/segs.ts';
import { curveWindow, curveBox } from '../src/measure/snap.ts';
import { makeJww } from './jww-synth.mjs';

let seed = 99;
const rnd = (): number => ((seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) / 4294967296);
const ents: object[] = [];
const origins = [[0, 0], [1e6, 3e5], [-1e7, 1e7], [9e8, -2e8]];
const radii = [1000, 5000, 20000, 100000, 3, 250];
for (const [ox, oy] of origins) {
  for (const R of radii) {
    for (let q = 0; q < 18; q++) {
      const cx = ox + rnd() * 1e5, cy = oy + rnd() * 1e5;
      const full = q % 3 === 0;
      const st = rnd() * 7 - 1;
      const sw = full ? Math.PI * 2 : (rnd() < 0.5 ? -1 : 1) * (0.05 + rnd() * 6);
      const tilt = q % 6 < 2 ? 0 : rnd() * Math.PI;
      const flat = [1, 0.5, 0.05, 1, 0.2, 0.9][q % 6];
      ents.push({ arc: [cx, cy, R, st, sw, full, tilt, flat] });
    }
  }
}
const buf = makeJww({ entities: ents, defs: [] }) as Uint8Array;
lineTable.lazy = true;
const scene = (await loadDrawing(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer, 'w.jww')).scene;
lineTable.lazy = false;
const g = segsOf(scene);
const cv = scene.curves, cl = scene.curveLines!;
let curves = 0, checks = 0, miss = 0, boxMiss = 0, saved = 0, total = 0;
const firstMiss: unknown[] = [];
const win: number[] = [];
const box = new Float64Array(4);
g.eachRun(0, g.count, (lo, hi, k) => {
  if (k < 0 || cl[k * 2] !== lo || cl[k * 2 + 1] !== hi - lo) return;
  curves++;
  const n = hi - lo, o = k * CURVE_STRIDE;
  const cx = cv[o + 1], cy = cv[o + 2], ux = cv[o + 3], uy = cv[o + 4], vx = cv[o + 5], vy = cv[o + 6], st = cv[o + 7], sw = cv[o + 8];
  const R = Math.max(Math.hypot(ux, uy), Math.hypot(vx, vy));
  const P = (t: number): [number, number] => [cx + ux * Math.cos(t) + vx * Math.sin(t), cy + uy * Math.cos(t) + vy * Math.sin(t)];
  curveBox(cv, k, box);
  for (let s = lo; s < hi; s++) {
    for (const [x, y] of [[g.x1(s), g.y1(s)], [g.x2(s), g.y2(s)]]) {
      if (x < box[0] || x > box[1] || y < box[2] || y > box[3]) boxMiss++;
    }
  }
  const pts: [number, number][] = [[cx, cy]];
  for (let q = 0; q < 30; q++) {
    const t = st + sw * rnd();
    const [px, py] = P(t);
    const f = [1, 1 + 1e-7, 1 - 1e-7, 0.9, 1.1, 0.5, 2][q % 7];
    pts.push([cx + (px - cx) * f, cy + (py - cy) * f]);
  }
  for (const t of [st, st + sw]) {
    const [px, py] = P(t);
    pts.push([px, py], [px + R * 0.01, py - R * 0.01]);
  }
  for (let q = 0; q < 10; q++) pts.push([box[0] + rnd() * (box[1] - box[0]), box[2] + rnd() * (box[3] - box[2])]);
  for (const [x, y] of pts) {
    for (const r of [R * 1e-4, R * 0.003, R * 0.05, R * 0.3, R * 0.7, R * 2, 0.01]) {
      checks++;
      const m = curveWindow(cv, k, n, x, y, r, win);
      const inWin = new Uint8Array(n);
      for (let q = 0; q < m; q++) for (let s = win[q * 2]; s <= win[q * 2 + 1]; s++) inWin[s] = 1;
      let w = 0;
      for (let s = 0; s < n; s++) {
        w += inWin[s];
        if (g.dist2(lo + s, x, y) <= r * r && !inWin[s]) {
          miss++;
          if (firstMiss.length < 5) firstMiss.push({ k, s, n, x, y, r, R });
        }
      }
      total += n; saved += n - w;
    }
  }
});
console.log(JSON.stringify({ 円: curves, 比べた回数: checks, 取りこぼし: miss, 箱の外の線分の端: boxMiss, 窓で調べずに済んだ線分の割合: +(saved / total).toFixed(3), firstMiss }));
const ok = curves > 400 && miss === 0 && boxMiss === 0;
console.log(ok ? 'すべて OK' : 'NG');
process.exit(ok ? 0 : 1);
