// 大きい図面 段階5-6 第2段階：円・円弧の線分を持たない形（lineTable.lazy）で読んだ図面が、今の形と 1 ビットも違わないかを確かめる。
// 1. JWW（傾いた楕円・円弧・破線・部品の回転・拡大・裏返し）・DXF・SXF の合成図面と、手元の見本・引数の図面を両方の形で読み、
//    全部の線分（位置・色・レイヤ・吸着の印・図形の番号・線種・破線の位置）、区切りごとに作る値、全体の範囲・図形の表などを比べる
// 2. Builder に、図形を閉じないまま次へ進む積み方（範囲の欄を持つ形に切り替わる）と、上限で途中まで切れる円を積み、2 つの形を比べる
// 3. GPU へ送る中身（位置・色・レイヤ・つながり・線種・破線の位置）を、GL の代わりの記録で比べる
// 4. 持たなかった円・線分のまま持った円の数、線分の配列のバイト数
import { readFileSync } from 'node:fs';
import { loadDrawing } from '../src/formats/load.ts';
import {
  Builder, Palette, KIND, lineTable, finishScene, MAX_LINE_FLOATS, IDENTITY, type Scene,
} from '../src/render/builder.ts';
import { emitConic } from '../src/render/prim.ts';
import { segsOf } from '../src/render/segs.ts';
import { Renderer } from '../src/render/renderer.ts';
import { expandEntities } from '../src/render/entities.ts';
import { makeJww } from './jww-synth.mjs';
import { basicDxf } from './dxf-synth.mjs';
import { basicSfc } from './sxf-synth.mjs';
import { listSamples } from './samples.mjs';

let failures = 0;
const check = (msg: string, ok: boolean, info?: unknown): void => {
  if (ok) console.log(`OK  ${msg}`);
  else { failures++; console.log(`NG  ${msg}`, info ?? ''); }
};
const toAb = (u: Uint8Array): ArrayBuffer => u.buffer.slice(u.byteOffset, u.byteOffset + u.byteLength) as ArrayBuffer;

/** 型付き配列をバイトで比べる */
function sameBytes(a: ArrayBufferView | undefined, b: ArrayBufferView | undefined): boolean {
  if (!a || !b) return a === b;
  if (a.byteLength !== b.byteLength) return false;
  const x = new Uint8Array(a.buffer, a.byteOffset, a.byteLength), y = new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
  for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return false;
  return true;
}

async function load(buf: ArrayBuffer, name: string, lazy: boolean): Promise<Scene> {
  lineTable.lazy = lazy;
  try {
    return (await loadDrawing(buf.slice(0), name)).scene;
  } finally {
    lineTable.lazy = false;
  }
}

/** GL の代わり：バッファの中身だけを記録する */
function fakeGl(): { gl: unknown; data: Map<object, Uint8Array>; order: object[] } {
  const data = new Map<object, Uint8Array>();
  const order: object[] = [];
  let bound: object | null = null;
  const noop = (): void => {};
  const gl: Record<string, unknown> = {
    ARRAY_BUFFER: 1, ELEMENT_ARRAY_BUFFER: 2, STATIC_DRAW: 3, FLOAT: 4, UNSIGNED_SHORT: 5, UNSIGNED_BYTE: 6, SHORT: 7,
    createBuffer: () => { const b = {}; order.push(b); return b; },
    deleteBuffer: noop,
    bindBuffer: (_t: number, b: object) => { bound = b; },
    bufferData: (_t: number, d: number | ArrayBufferView) => {
      data.set(bound!, typeof d === 'number' ? new Uint8Array(d) : new Uint8Array(d.buffer, d.byteOffset, d.byteLength).slice());
    },
    bufferSubData: (_t: number, at: number, d: ArrayBufferView) => {
      data.get(bound!)!.set(new Uint8Array(d.buffer, d.byteOffset, d.byteLength), at);
    },
    createVertexArray: () => ({}), deleteVertexArray: noop, bindVertexArray: noop,
    enableVertexAttribArray: noop, vertexAttribPointer: noop, vertexAttribIPointer: noop, vertexAttribDivisor: noop,
  };
  return { gl, data, order };
}

/** シーンを GL の代わりへ送り、線分のバッファの中身（送った順）を返す */
function upload(scene: Scene): Uint8Array[] {
  const { gl, data, order } = fakeGl();
  const r = Object.create(Renderer.prototype) as Record<string, unknown>;
  Object.assign(r, {
    gl, buffers: [], lineVao: null, triVao: null, dotVao: null, lineCount: 0, triCount: 0, dotCount: 0,
    dashes: new Uint32Array(128), lost: false, compact: null, scene: null,
    // I-114 案 A（D-182）の細かく描き直す曲線の入れ物（setScene が空にする）
    fine: { main: { key: '', plan: null, vao: null, bufs: [] }, inset: { key: '', plan: null, vao: null, bufs: [] } },
  });
  Object.defineProperty(r, 'isLost', { get: () => false });
  // エ（送ったあとに詰める）で scene の欄が空になるので、写しで送る
  (r as unknown as Renderer).setScene({ ...scene });
  // 線分の分：角の 4 点のあとの 6 つ（位置・色・レイヤ・つながり・線種・破線の位置）
  return order.slice(1, 7).map((b) => data.get(b)!);
}

interface Stat { lazy: number; kept: number; keptLines: number; phys: number; virt: number; bytesNow: number; bytesLazy: number }
const total: Stat = { lazy: 0, kept: 0, keptLines: 0, phys: 0, virt: 0, bytesNow: 0, bytesLazy: 0 };

const lineBytes = (s: Scene): number => {
  let n = 0;
  for (const k of ['linePos', 'lineColor', 'lineLayer', 'lineSnap', 'lineEntity', 'lineStyle', 'lineDist',
    'segRuns', 'segIndex', 'curveColor', 'curveLayer', 'curveStyle', 'curveSnap', 'curveDist', 'curveBox'] as const) {
    n += (s[k] as ArrayBufferView | undefined)?.byteLength ?? 0;
  }
  return n;
};

function compare(name: string, a: Scene, b: Scene, gpu = true): void {
  const ga = segsOf(a), gb = segsOf(b);
  const n = ga.count;
  check(`${name}: 線分の数が同じ（${n}、持つのは ${b.linePos.length / 4}）`, gb.count === n && !ga.lazy);
  let bad = 0, first = -1;
  for (let i = 0; i < n; i++) {
    if (!Object.is(ga.x1(i), gb.x1(i)) || !Object.is(ga.y1(i), gb.y1(i)) || !Object.is(ga.x2(i), gb.x2(i)) || !Object.is(ga.y2(i), gb.y2(i))
      || ga.color(i) !== gb.color(i) || ga.layer(i) !== gb.layer(i) || ga.snap(i) !== gb.snap(i) || ga.entity(i) !== gb.entity(i)
      || ga.style(i) !== gb.style(i)) { bad++; if (first < 0) first = i; }
  }
  check(`${name}: 全部の線分の位置・色・レイヤ・吸着の印・図形の番号・線種が同じ（順に読む）`, bad === 0, { bad, first });
  // 番号を飛び飛び・逆向きに読む（前の線分の終点を使い回さない読み方）
  let rb = 0;
  for (let i = n - 1; i >= 0; i -= 1 + ((i * 7) % 13)) {
    if (!Object.is(ga.x1(i), gb.x1(i)) || !Object.is(ga.y2(i), gb.y2(i)) || ga.snap(i) !== gb.snap(i) || ga.entity(i) !== gb.entity(i)) rb++;
  }
  check(`${name}: 飛び飛び・逆向きに読んでも同じ`, rb === 0, { rb });
  // でたらめな順に読む（取っておく円の点の置き場が入れ替わる・円の一部の点だけ作ってある読み方）
  let xb = 0, seed = 12345;
  for (let t = 0; t < Math.min(n * 2, 400000); t++) {
    seed = (seed * 1103515245 + 12345) >>> 0;
    const i = seed % n;
    if (!Object.is(ga.x1(i), gb.x1(i)) || !Object.is(ga.y1(i), gb.y1(i)) || !Object.is(ga.x2(i), gb.x2(i)) || !Object.is(ga.y2(i), gb.y2(i))
      || !Object.is(ga.dist2(i, 1.5, -2.25), gb.dist2(i, 1.5, -2.25))) xb++;
  }
  check(`${name}: でたらめな順に読んでも同じ`, xb === 0, { xb });
  // まとめて作る（破線の位置も）：区切りの大きさを変えて
  for (const chunk of [1, 7, 4096, 65536]) {
    let cb = 0;
    const pa = new Float32Array(chunk * 4), pb = new Float32Array(chunk * 4);
    const da = new Float32Array(chunk), db = new Float32Array(chunk);
    const ca = new Uint16Array(chunk), cbb = new Uint16Array(chunk), la = new Uint8Array(chunk), lb = new Uint8Array(chunk);
    const sa = new Uint8Array(chunk), sb = new Uint8Array(chunk);
    const step = chunk === 1 ? Math.max(1, Math.floor(n / 20000)) : chunk;
    for (let from = 0; from < n; from += step) {
      const to = Math.min(n, from + chunk);
      ga.fill(from, to, { pos: pa, dist: da, color: ca, layer: la, style: sa });
      gb.fill(from, to, { pos: pb, dist: db, color: cbb, layer: lb, style: sb });
      const m = to - from;
      if (!sameBytes(pa.subarray(0, m * 4), pb.subarray(0, m * 4)) || !sameBytes(da.subarray(0, m), db.subarray(0, m))
        || !sameBytes(ca.subarray(0, m), cbb.subarray(0, m)) || !sameBytes(la.subarray(0, m), lb.subarray(0, m))
        || !sameBytes(sa.subarray(0, m), sb.subarray(0, m))) cb++;
    }
    check(`${name}: まとめて作った値（位置・破線の位置・色・レイヤ・線種、${chunk} 本ずつ）が同じ`, cb === 0, { cb });
  }
  // 1 本ずつの破線の位置（飛び飛び）
  let dd = 0;
  for (let i = 0; i < n; i += Math.max(1, Math.floor(n / 3000))) if (!Object.is(ga.dist(i), gb.dist(i))) dd++;
  check(`${name}: 1 本ずつ読む破線の位置が同じ`, dd === 0, { dd });
  // 窓と写し
  if (n > 0) {
    const from = Math.floor(n / 3), cnt = Math.min(5000, n - from);
    check(`${name}: 位置の窓と写しが同じ`, sameBytes(ga.posRange(from, cnt), gb.posRange(from, cnt)) && sameBytes(ga.slicePos(from, cnt), gb.slicePos(from, cnt)));
  }
  // 図形の線分の範囲
  let eb = 0, fa = 0, fb = 0;
  for (let e = 0; e <= a.entities.count + 1; e += Math.max(1, Math.floor(a.entities.count / 50000))) {
    if (ga.firstOfEntity(e) !== gb.firstOfEntity(e)) eb++;
    fa = ga.seekEntity(e, fa); fb = gb.seekEntity(e, fb);
    if (fa !== fb) eb++;
  }
  check(`${name}: 図形の線分の範囲（二分探索・飛ばしながら）が同じ`, eb === 0, { eb });
  // 線分以外の Scene の欄
  const keys: (keyof Scene)[] = ['dotPos', 'dotColor', 'dotLayer', 'triPos', 'triColor', 'triLayer', 'triEntity', 'snapPoint',
    'snapPointLayer', 'snapPointColor', 'snapPointEntity', 'scales', 'colors', 'colorGroup', 'layerCounts', 'curves', 'curveLines', 'dashes'];
  const diff = keys.filter((k) => !sameBytes(a[k] as ArrayBufferView, b[k] as ArrayBufferView));
  check(`${name}: 線分以外の配列が同じ`, diff.length === 0, diff);
  const J = JSON.stringify;
  check(`${name}: 範囲・全体の範囲・文字・欠け・部品の数が同じ`,
    J([a.bounds, a.fitBounds, a.paper, a.texts, a.missing, a.placements, a.origin, a.groups, a.blockNames])
      === J([b.bounds, b.fitBounds, b.paper, b.texts, b.missing, b.placements, b.origin, b.groups, b.blockNames]));
  const ea = expandEntities(a), eb2 = expandEntities(b);
  check(`${name}: 図形の表が同じ`, Object.keys(ea).every((k) => {
    const x = (ea as unknown as Record<string, unknown>)[k], y = (eb2 as unknown as Record<string, unknown>)[k];
    return ArrayBuffer.isView(x) ? sameBytes(x, y as ArrayBufferView) : x === y;
  }));
  if (gpu) {
    const ua = upload(a), ub = upload(b);
    const names = ['位置', '色', 'レイヤ', 'つながり', '線種', '破線の位置'];
    const gd = names.filter((_, k) => !sameBytes(ua[k], ub[k]));
    check(`${name}: GPU へ送る中身（${names.join('・')}）が同じ`, gd.length === 0, gd);
  }
  const k = b.curveKeep ?? { lazy: 0, kept: 0, keptLines: 0 };
  const st: Stat = {
    lazy: k.lazy, kept: k.kept, keptLines: k.keptLines, phys: b.linePos.length / 4, virt: n, bytesNow: lineBytes(a), bytesLazy: lineBytes(b),
  };
  for (const key of Object.keys(total) as (keyof Stat)[]) total[key] += st[key];
  console.log(`    円を持たない ${st.lazy}・線分のまま ${st.kept}（線分 ${st.keptLines}）／線分 ${st.virt} → 持つ ${st.phys}／線分の配列 ${(st.bytesNow / 1e6).toFixed(2)} → ${(st.bytesLazy / 1e6).toFixed(2)} MB`);
}

async function both(name: string, buf: ArrayBuffer): Promise<void> {
  const a = await load(buf, name, false);
  const b = await load(buf, name, true);
  compare(name, a, b);
}

// 1. 合成図面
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
    { arc: [-0, -0, 7, -0, Math.PI * 2, 1] },
    { arc: [50, 300, 20, 0, Math.PI * 2, 1], style: 2 },
    { arc: [150, 300, 20, 0.5, 3, 0], style: 3 },
    { arc: [250, 300, 20, 0, Math.PI * 2, 1, 0.2, 0.5], style: 4 },
    { arc: [1e6 + 0.5, 300, 2.2, 0.1, 1, 0] },
    { ref: 1, at: [500, 0] },
    { ref: 1, at: [700, 0], scale: [2, 0.5], rot: 30 * D },
    { ref: 1, at: [900, 0], scale: [-1, 1], rot: -45 * D },
    { ref: 2, at: [1100, 0], scale: [1.5, 1.5], rot: 10 * D },
    { line: [0, 500, 100, 500], style: 2 },
  ],
  defs: [
    { no: 1, name: 'B', entities: [{ line: [0, 0, 10, 10] }, { arc: [0, 0, 5, 0, Math.PI * 2, 1] }, { arc: [20, 0, 8, 0.2, 2, 0, 0.3, 0.6], style: 2 }] },
    { no: 2, name: 'C', entities: [{ ref: 1, at: [10, 10], rot: 90 * D }, { arc: [0, 0, 3, 0, 1, 0] }] },
  ],
});
await both('合成 JWW', toAb(synth));
await both('合成 DXF', toAb(basicDxf() as Uint8Array));
await both('合成 SXF', toAb(basicSfc() as Uint8Array));

// 2. Builder に直接積む（図形を閉じないまま次へ進む・上限で途中まで切れる円・図形の途中から始まる弧）
function build(lazy: boolean, cap: boolean): Scene {
  lineTable.lazy = lazy;
  const b = new Builder(new Palette({ base: () => [0, 0, 0], label: () => '' }), { arcTolerance: 0.02, pointRadius: () => 0 });
  lineTable.lazy = false;
  const conic = (cx: number, r: number, st: number, sw: number) => ({ cx, cy: 0, ux: r, uy: 0, vx: 0, vy: r, start: st, sweep: sw });
  for (let e = 0; e < 40; e++) {
    b.begin(e % 3 === 0 ? KIND.polyline : KIND.arc, 1, e % 5, (e * 7) & 255, b.palette.entry(e % 4), -1);
    if (e % 3 === 0) b.addSegment(e, 0, e + 1, 1, 0, (e * 7) & 255, true);
    emitConic(b, conic(e * 10, 1 + e, 0.1 * e, 1 + 0.1 * e), IDENTITY, 0, (e * 7) & 255, e % 2 === 0, true);
    if (e % 3 === 0) b.addSegment(e + 1, 1, e + 2, 3, 0, (e * 7) & 255, true);
    if (e % 3 === 0) emitConic(b, conic(e * 10 + 5, 2, 0, -2), IDENTITY, 0, (e * 7) & 255, true, true);
    // 13 番目は閉じないまま次へ（範囲の欄を持つ形に切り替わる）
    if (e !== 13) b.end(1 + e);
  }
  if (cap) {
    // 上限の手前まで線分を積み、途中で切れる円を足す
    b.begin(KIND.line, 1, 1, 0, 0, -1);
    const left = MAX_LINE_FLOATS / 4 - b.virtualLines - 100;
    for (let i = 0; i < left; i++) b.addSegment(i, 0, i + 1, 0, 0, 0, true);
    b.end(1);
    for (let k = 0; k < 3; k++) {
      b.begin(KIND.circle, 1, 1, 0, 0, -1);
      emitConic(b, conic(5, 300, 0, Math.PI * 2), IDENTITY, 0, 0, false, true);
      b.end(300);
    }
  }
  return finishScene(b, { paper: null, dashes: new Uint32Array(128), scales: new Float64Array(16).fill(1) });
}
compare('Builder（閉じない図形・途中から始まる弧）', build(false, false), build(true, false));
{
  const a = build(false, true), b = build(true, true);
  compare('Builder（上限で途中まで切れる円）', a, b, false);
  check('上限で途中まで切れた円は線分のまま持つ', (b.curveKeep?.kept ?? 0) >= 1 && JSON.stringify(a.missing) === JSON.stringify(b.missing), b.curveKeep);
}

// 3. 手元の見本と引数の図面
const files = process.argv.slice(2).length ? process.argv.slice(2) : listSamples();
for (const f of files) {
  const buf = readFileSync(f);
  await both(f.split('/').pop()!, toAb(buf));
}

console.log(`\n合計：円を持たない ${total.lazy}・線分のまま ${total.kept}（線分 ${total.keptLines}）／線分 ${total.virt} → 持つ ${total.phys}／線分の配列 ${(total.bytesNow / 1e6).toFixed(1)} → ${(total.bytesLazy / 1e6).toFixed(1)} MB`);
console.log(failures ? `\n不合格 ${failures} 件` : '\nすべて合格');
process.exit(failures ? 1 : 0);
