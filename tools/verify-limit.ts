// 1.5.0 の表示上限（線分 500 万本・図形 150 万個、D-153）の確かめ（ブラウザ不要）。
// 大きい検証図面のパスを引数で渡す（図面はリポジトリに入れない）。渡さなければ SKIP。
//   node --experimental-strip-types tools/verify-limit.ts <全部出るはずの図面> [<上限を超える図面>]
// 1 つ目の図面：CPU 本命 ON（既定）と OFF（従来の形）の両方で、
//   - 欠けた数え・警告が無いこと、図形の数・線分の数が ON と OFF で同じこと
//   - 1.4.1 までの上限（図形 100 万個・線分 300 万本）より後ろの図形にも吸着・最寄りの線が働くこと
//   - 隠したレイヤの線には吸着しないこと
//   - 累進の列に、100 万個より後ろの寸法も入ること（ON と OFF で同じ列）
// 2 つ目の図面：上限を超えるので、欠けた数えと警告が正しく出ること
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { lines as fullLines } from './full-lines.ts';
import { loadDrawing } from '../src/formats/load.ts';
import { KIND, MAX_ENTITIES, MAX_LINE_FLOATS, TRUNCATED_WARNING, lineTable, type Scene } from '../src/render/builder.ts';
import { SnapIndex, snapTable } from '../src/measure/snap.ts';
import { extractChains } from '../src/ruishin/extract.ts';

let failures = 0;
const check = (msg: string, ok: boolean, info?: unknown): void => {
  if (ok) { console.log(`OK: ${msg}`); return; }
  failures++;
  console.log(`NG: ${msg}${info === undefined ? '' : ` ${JSON.stringify(info)}`}`);
};

const OLD_ENT = 1_000_000, OLD_SEG = 3_000_000;
check('上限の値が D-153 のとおり（線分 500 万本・図形 150 万個）', MAX_LINE_FLOATS / 4 === 5_000_000 && MAX_ENTITIES === 1_500_000,
  { seg: MAX_LINE_FLOATS / 4, ent: MAX_ENTITIES });

const [fullPath, overPath] = process.argv.slice(2);
if (!fullPath) {
  console.log('SKIP: 大きい検証図面のパスが無いので、図面での確かめはしていません');
  process.exit(failures ? 1 : 0);
}

const setMode = (on: boolean): void => {
  lineTable.lazy = on;
  snapTable.levels = on;
  snapTable.curves = on;
};
const open = async (path: string): Promise<{ scene: Scene; warnings: string[]; ms: number }> => {
  const b = readFileSync(path);
  const t = performance.now();
  const { scene, info } = await loadDrawing(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength), basename(path));
  return { scene, warnings: info.warnings, ms: performance.now() - t };
};

interface Summary {
  entities: number; segments: number; chains: string; lateChainDims: number;
  snapEnd: string; nearArc: string; hidden: string;
}

async function runFull(on: boolean): Promise<Summary> {
  setMode(on);
  const tag = on ? 'ON（CPU 本命）' : 'OFF（従来の形）';
  const { scene, warnings, ms } = await open(fullPath);
  const L = fullLines(scene);
  const nEnt = scene.entities.count, nSeg = L.linePos.length / 4;
  console.log(`INFO ${tag}: 図形 ${nEnt.toLocaleString()} 個・線分 ${nSeg.toLocaleString()} 本・読み込み ${Math.round(ms)}ms`
    + `${scene.curveKeep ? `・持たない円 ${scene.curveKeep.lazy.toLocaleString()}` : ''}`);
  check(`${tag}: 欠けた数えが無く、「一部未表示」の警告も出ない`, scene.missing === undefined && !warnings.includes(TRUNCATED_WARNING),
    { missing: scene.missing, warnings });
  check(`${tag}: 1.4.1 までの上限（図形 100 万個・線分 300 万本）を超える量がすべて入っている`, nEnt > OLD_ENT && nSeg > OLD_SEG, { nEnt, nSeg });

  const snap = new SnapIndex(scene);
  // 100 万個より後ろの「線」の図形の線分を 1 本選び、その端点に吸着するか
  let li = -1, ai = -1;
  for (let i = nSeg - 1; i >= 0 && (li < 0 || ai < 0); i--) {
    const e = L.lineEntity[i];
    if (e < OLD_ENT) break;
    const k = scene.entities.kind[e];
    if (li < 0 && k === KIND.line && L.lineSnap[i] !== 0) li = i;
    if (ai < 0 && (k === KIND.arc || k === KIND.circle)) ai = i;
  }
  let snapEnd = 'なし';
  if (li >= 0) {
    const x = L.linePos[li * 4], y = L.linePos[li * 4 + 1];
    const x2 = L.linePos[li * 4 + 2], y2 = L.linePos[li * 4 + 3];
    const len = Math.hypot(x2 - x, y2 - y);
    const r = Math.max(len * 0.05, 0.5);
    const got = snap.query(x + r * 0.3, y + r * 0.3, r);
    const err = Math.hypot(got.x - x, got.y - y);
    snapEnd = `${got.kind}:${err.toExponential(1)}`;
    check(`${tag}: 100 万個より後ろの線（図形 ${L.lineEntity[li].toLocaleString()}）の端点に吸着する`,
      got.kind !== 'free' && err < 1e-6, { kind: got.kind, err, r });
    // 計測：その端点 2 つの距離（吸着した点どうし）は線の長さと同じ
    const g2 = snap.query(x2 + r * 0.3, y2 + r * 0.3, r);
    const d = Math.hypot(g2.x - got.x, g2.y - got.y);
    check(`${tag}: その線の両端に吸着して測った長さが線の長さと同じ`, g2.kind !== 'free' && Math.abs(d - len) < 1e-6, { d, len });
  } else {
    check(`${tag}: 100 万個より後ろに吸着できる線がある`, false);
  }
  let nearArc = 'なし';
  if (ai >= 0) {
    const mx = (L.linePos[ai * 4] + L.linePos[ai * 4 + 2]) / 2, my = (L.linePos[ai * 4 + 1] + L.linePos[ai * 4 + 3]) / 2;
    const n = snap.nearestLine(mx, my, 1);
    const ent = n.index >= 0 ? L.lineEntity[n.index] : -1;
    nearArc = `${ent}:${n.dist.toExponential(1)}`;
    check(`${tag}: 100 万個より後ろの円・円弧（図形 ${L.lineEntity[ai].toLocaleString()}）の上で、最寄りの線がその円・円弧になる`,
      n.index >= 0 && n.dist < 1e-3 && scene.entities.kind[ent] === scene.entities.kind[L.lineEntity[ai]], { n, ent });
    // 隠したレイヤには吸着しない
    const layer = L.lineLayer[ai];
    const vis = new Uint8Array(256).fill(1);
    vis[layer] = 0;
    snap.setVisibleLayers(vis);
    const h = snap.nearestLine(mx, my, 1);
    const hiddenHit = h.index >= 0 && L.lineLayer[h.index] === layer;
    nearArc += `/layer${layer}`;
    check(`${tag}: そのレイヤを隠すと、その円・円弧にも同じレイヤの線にも吸着しない`, !hiddenHit, { h });
    snap.setVisibleLayers(null);
  } else {
    console.log(`INFO ${tag}: 100 万個より後ろに円・円弧が無いので、円の確かめは省いた`);
  }
  // 累進の列
  const chains = extractChains(scene);
  const late = chains.reduce((n, c) => n + c.spans.filter((s) => s.entity >= OLD_ENT).length, 0);
  const sig = JSON.stringify(chains.map((c) => [c.spans.length, c.spans.map((s) => s.entity).join(','), c.broken ?? null]));
  console.log(`INFO ${tag}: 累進の列 ${chains.length} 列、そのうち 100 万個より後ろの寸法 ${late} 個`);
  return { entities: nEnt, segments: nSeg, chains: sig, lateChainDims: late, snapEnd, nearArc, hidden: '' };
}

const a = await runFull(true);
const b = await runFull(false);
check('ON と OFF で図形の数・線分の数・累進の列が同じ', a.entities === b.entities && a.segments === b.segments && a.chains === b.chains,
  { on: [a.entities, a.segments], off: [b.entities, b.segments], chainsSame: a.chains === b.chains });

if (overPath) {
  for (const on of [true, false]) {
    setMode(on);
    const tag = on ? 'ON' : 'OFF';
    const { scene, warnings } = await open(overPath);
    const nSeg = fullLines(scene).linePos.length / 4;
    console.log(`INFO 上限を超える図面 ${tag}: 図形 ${scene.entities.count.toLocaleString()}・線分 ${nSeg.toLocaleString()}・原因 ${JSON.stringify(scene.missing?.causes)}`);
    check(`上限を超える図面 ${tag}: 欠けた数えと「一部未表示」の警告が出る`,
      scene.missing !== undefined && warnings.includes(TRUNCATED_WARNING) && (scene.missing.causes ?? []).length > 0, { missing: scene.missing });
    check(`上限を超える図面 ${tag}: 上限まで描く（図形 150 万個か線分 500 万本のどちらかに達している）`,
      scene.entities.count >= MAX_ENTITIES - 1 || nSeg >= MAX_LINE_FLOATS / 4 - 1000, { ent: scene.entities.count, nSeg });
  }
}

console.log(failures ? `NG: ${failures} 件` : 'すべて OK');
process.exit(failures ? 1 : 0);
