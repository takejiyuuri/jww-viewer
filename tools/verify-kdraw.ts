// 段階 A-2（D-159）：製品の K（render/kdraw.ts）が作る表が、iPhone で確かめた試作（proto/kpull2.ts の packPull）の表と
// 描くものとして 1 つも違わないことを確かめる（ブラウザ不要）。
//   node --experimental-transform-types tools/verify-kdraw.ts [図面のパス ...]
// 1. シェーダの元が試作と同じ（kVertexSource と kPullVertexSource）
// 2. 合成 JWW（傾いた楕円・円弧・破線・部品の回転・拡大・裏返し）・DXF・SXF と、引数の図面を、
//    製品（円の線分を持たない形から直接作る）と試作（線分を持つ形から作る。分割数の少ない円も K にする設定）で作り、
//    線分の番号（gl_InstanceID）ごとに、シェーダが読む値（線：位置・色/レイヤ/線種・つながり・破線の位置、
//    曲線：曲線の表の 16 個・何本目か・使う目印の点）をすべて比べる
// 3. 目次が、どの番号でも正しい区切りを指すこと（シェーダと同じ探し方で、区切りの表を頭から探した答えと比べる）
// 4. 1km の暫定の決まり（999.999m は使う・1000m ちょうどは使う・1000.001m は使わない・負の座標も）と、使わない理由
// 5. 量：GPU の表のバイト数（今の描き方との比べ）・作る時間
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { loadDrawing } from '../src/formats/load.ts';
import { lineTable, type Scene } from '../src/render/builder.ts';
import { packPull, kPullVertexSource } from '../src/proto/kpull2.ts';
import { K_FAR_LIMIT, K_TEX_W, kFarCheck, kPrecheck, kTables, kVertexSource } from '../src/render/kdraw.ts';
import { makeJww } from './jww-synth.mjs';
import { basicDxf } from './dxf-synth.mjs';
import { basicSfc } from './sxf-synth.mjs';

let failures = 0;
const check = (msg: string, ok: boolean, info?: unknown): void => {
  if (ok) console.log(`OK  ${msg}`);
  else { failures++; console.log(`NG  ${msg}`, info === undefined ? '' : JSON.stringify(info)); }
};
const toAb = (u: Uint8Array): ArrayBuffer => u.buffer.slice(u.byteOffset, u.byteOffset + u.byteLength) as ArrayBuffer;

async function load(buf: ArrayBuffer, name: string, lazy: boolean): Promise<Scene> {
  lineTable.lazy = lazy;
  try {
    return (await loadDrawing(buf.slice(0), name)).scene;
  } finally {
    lineTable.lazy = true;
  }
}

check('シェーダの元が試作と同じ', kVertexSource() === kPullVertexSource());

/** 区切りの表 runs から、番号 i の区切りを頭からの二分探索で探す（目次を使わない答え） */
function runOf(runs: Uint32Array, nRuns: number, i: number): number {
  let lo = 0, hi = nRuns - 1;
  while (lo < hi) {
    const m = (lo + hi + 1) >>> 1;
    if (runs[m * 2] <= i) lo = m; else hi = m - 1;
  }
  return lo;
}
/** シェーダと同じ探し方（64 本ごとの目次で絞ってから二分探索） */
function runByBlock(runs: Uint32Array, block: Uint32Array, i: number): number {
  const b = i >>> 6;
  let lo = block[b], hi = block[b + 1];
  while (lo < hi) {
    const m = (lo + hi + 1) >> 1;
    if (runs[m * 2] <= i) lo = m; else hi = m - 1;
  }
  return lo;
}

interface Side {
  runs: Uint32Array; nRuns: number; block: Uint32Array;
  pos: Float32Array; attr: Uint32Array; dist: Float32Array;
  A: Float32Array; B: Float32Array; C: Float32Array; D: Uint32Array; E: Float32Array;
}

async function compare(name: string, buf: ArrayBuffer): Promise<void> {
  const off = await load(buf, name, false);
  const on = await load(buf, name, true);
  const n = on.segCount ?? on.linePos.length / 4;
  if (!on.segRuns) {
    console.log(`--  ${name}：線分を持たない円が無い（K は使わない：${kPrecheck(on)}）`);
    check(`${name}：使わない理由は「円を持つ形」`, kPrecheck(on) === 'not-lazy');
    return;
  }
  const t0 = performance.now();
  const k = kTables(on, on.lineStyle, on.lineDist);
  const ms = performance.now() - t0;
  // 試作：線分を持つ形から、分割数・半径で絞らず（製品は持たない円を全部 K にする）、目印 100mm・小さな円も目印
  const d = packPull(off, { bigRadius: 1e9, minSegs: 1, anchorL: 100, smallR: 0 });
  check(`${name}：線分の数が同じ（${n.toLocaleString()} 本）`, d.nSeg === n && k.segments === n, { proto: d.nSeg, prod: k.segments });
  const prod: Side = {
    runs: k.runs, nRuns: k.runs.length >> 1, block: k.block, pos: on.linePos, attr: k.lineAttr, dist: on.lineDist,
    A: k.A, B: k.B, C: k.C, D: k.D, E: k.E,
  };
  const proto: Side = {
    runs: d.runTex, nRuns: d.nRuns, block: d.block, pos: d.lp, attr: d.la, dist: d.ld,
    A: d.A, B: d.B, C: d.C, D: d.D, E: d.E,
  };
  // 3. 目次
  let blockBad = 0;
  for (const s of [prod, proto]) {
    for (let i = 0; i < n; i += i < 5000 ? 1 : 7) {
      if (runByBlock(s.runs, s.block, i) !== runOf(s.runs, s.nRuns, i)) blockBad++;
    }
    if (runByBlock(s.runs, s.block, n - 1) !== runOf(s.runs, s.nRuns, n - 1)) blockBad++;
  }
  check(`${name}：目次がどの番号でも正しい区切りを指す`, blockBad === 0, { blockBad });
  // 2. 番号ごとにシェーダが読む値
  let lineBad = 0, curveBad = 0, kindBad = 0, linesP = 0, curvesP = 0, firstBad = -1;
  const f32 = new Float32Array(1), u32 = new Uint32Array(f32.buffer);
  const bits = (x: number): number => { f32[0] = x; return u32[0]; };
  for (let i = 0; i < n; i++) {
    const rp = runByBlock(prod.runs, prod.block, i), rq = runByBlock(proto.runs, proto.block, i);
    const cp = prod.runs[rp * 2 + 1], cq = proto.runs[rq * 2 + 1];
    if ((cp & 1) !== (cq & 1)) { kindBad++; if (firstBad < 0) firstBad = i; continue; }
    if (!(cp & 1)) {
      linesP++;
      const a = (cp >>> 1) + (i - prod.runs[rp * 2]), b = (cq >>> 1) + (i - proto.runs[rq * 2]);
      let same = true;
      for (let c = 0; c < 4; c++) if (bits(prod.pos[a * 4 + c]) !== bits(proto.pos[b * 4 + c])) same = false;
      if (prod.attr[a * 2] !== proto.attr[b * 2] || prod.attr[a * 2 + 1] !== proto.attr[b * 2 + 1]) same = false;
      if (bits(prod.dist[a] ?? 0) !== bits(proto.dist[b])) same = false;
      if (!same) { lineBad++; if (firstBad < 0) firstBad = i; }
    } else {
      curvesP++;
      const a = cp >>> 1, b = cq >>> 1;
      const segI = i - prod.runs[rp * 2];
      let same = segI === i - proto.runs[rq * 2];
      for (let c = 0; c < 4 && same; c++) {
        if (bits(prod.A[a * 4 + c]) !== bits(proto.A[b * 4 + c])) same = false;
        if (bits(prod.B[a * 4 + c]) !== bits(proto.B[b * 4 + c])) same = false;
        if (bits(prod.C[a * 4 + c]) !== bits(proto.C[b * 4 + c])) same = false;
        // D.z（目印の点の始まり）は表の中の番号なので、中身（使う目印の点）で比べる
        if (c !== 2 && prod.D[a * 4 + c] !== proto.D[b * 4 + c]) same = false;
      }
      const kk = prod.D[a * 4 + 3] >>> 16;
      if (same && kk > 0) {
        const m = Math.floor(segI / kk), ea = prod.D[a * 4 + 2] + m, eb = proto.D[b * 4 + 2] + m;
        for (let c = 0; c < 4; c++) if (bits(prod.E[ea * 4 + c]) !== bits(proto.E[eb * 4 + c])) same = false;
      }
      if (!same) { curveBad++; if (firstBad < 0) firstBad = i; }
    }
  }
  check(`${name}：番号ごとに線か曲線かが同じ`, kindBad === 0, { kindBad, firstBad, protoCurves: d.n, prodCurves: k.curves, partial: d.partialKept });
  check(`${name}：線の値（位置・色/レイヤ/線種・つながり・破線の位置）が 1 ビットも違わない（${linesP.toLocaleString()} 本）`, lineBad === 0, { lineBad, firstBad });
  check(`${name}：曲線の値（表の 16 個・目印の点）が 1 ビットも違わない（${curvesP.toLocaleString()} 本・${k.curves.toLocaleString()} 件）`, curveBad === 0, { curveBad, firstBad });
  const gpuK = (k.runs.length >> 1) * 8 + (Math.ceil(n / 64) + 1) * 4 + k.lines * 28 + k.curves * 64 + k.anchors * 16;
  console.log(`--  ${name}：線分 ${n.toLocaleString()}・実の線分 ${k.lines.toLocaleString()}・曲線 ${k.curves.toLocaleString()}・目印 ${k.anchors.toLocaleString()}・`
    + `GPU 今 ${(n * 28 / 1e6).toFixed(1)}MB → K ${(gpuK / 1e6).toFixed(1)}MB・表を作る ${Math.round(ms)}ms（線の表の 2 つ目をまとめて作る分を含む）・`
    + `1km：${kFarCheck(on).far ? '超える（使わない）' : '以内'}・テクスチャ 1 行 ${K_TEX_W}`);
}

// 合成図面（verify-lazy と同じもの）
const DEG = Math.PI / 180;
const synth = makeJww({
  entities: [
    { line: [0, 0, 100, 0] }, { line: [0, 0, 0, 0] },
    { arc: [50, 50, 30, 0, Math.PI * 2, 1] },
    { arc: [200, 50, 40, 0.3, 2, 0] },
    { arc: [300, 50, 40, 0, Math.PI * 2, 1, 0.5, 0.4] },
    { arc: [400, 50, 40, 1, 4, 0, -0.7, 0.3] },
    { arc: [500, 50, 0.01, 0, 3, 0] },
    { arc: [600, 50, 5000, 0.1, 0.2, 0] },
    { arc: [-0, -0, 7, -0, Math.PI * 2, 1] },
    { arc: [50, 300, 20, 0, Math.PI * 2, 1], style: 2 },
    { arc: [150, 300, 20, 0.5, 3, 0], style: 3 },
    { arc: [250, 300, 20, 0, Math.PI * 2, 1, 0.2, 0.5], style: 4 },
    { arc: [1e6 + 0.5, 300, 2.2, 0.1, 1, 0] },
    { ref: 1, at: [500, 0] },
    { ref: 1, at: [700, 0], scale: [2, 0.5], rot: 30 * DEG },
    { ref: 1, at: [900, 0], scale: [-1, 1], rot: -45 * DEG },
    { ref: 2, at: [1100, 0], scale: [1.5, 1.5], rot: 10 * DEG },
    { line: [0, 500, 100, 500], style: 2 },
    // 線と円がつながる所（区切りの境目のつながり）
    { line: [700, 500, 730, 500] }, { arc: [700, 520, 20, -Math.PI / 2, Math.PI, 0] }, { line: [700, 540, 650, 540] },
  ],
  defs: [
    { no: 1, name: 'B', entities: [{ line: [0, 0, 10, 10] }, { arc: [0, 0, 5, 0, Math.PI * 2, 1] }, { arc: [20, 0, 8, 0.2, 2, 0, 0.3, 0.6], style: 2 }] },
    { no: 2, name: 'C', entities: [{ ref: 1, at: [10, 10], rot: 90 * DEG }, { arc: [0, 0, 3, 0, 1, 0] }] },
  ],
});
await compare('合成 JWW', toAb(synth));
await compare('合成 DXF', toAb(basicDxf() as Uint8Array));
await compare('合成 SXF', toAb(basicSfc() as Uint8Array));

// 4. 1km の暫定の決まり（Scene.bounds の座標の大きさで決める）
{
  const sc = (minX: number, maxX: number, minY = 0, maxY = 10): Pick<Scene, 'bounds'> => ({ bounds: { minX, maxX, minY, maxY } as Scene['bounds'] });
  check('1km：999.999m は使う', !kFarCheck(sc(0, 999_999)).far);
  check('1km：1000m ちょうどは使う', !kFarCheck(sc(0, K_FAR_LIMIT)).far);
  check('1km：1000.001m は使わない', kFarCheck(sc(0, 1_000_001)).far);
  check('1km：負の座標 -1000.001m も使わない', kFarCheck(sc(-1_000_001, 0)).far);
  check('1km：縦が 1km を超えても使わない', kFarCheck(sc(0, 10, 0, 1_000_001)).far);
  check('1km：座標が数でない（NaN）なら使わない', kFarCheck(sc(0, NaN)).far);
}

// 引数の図面
for (const p of process.argv.slice(2)) {
  const b = readFileSync(p);
  await compare(basename(p), toAb(b));
}

console.log(failures ? `\n${failures} 件の NG` : '\nすべて OK');
process.exit(failures ? 1 : 0);
