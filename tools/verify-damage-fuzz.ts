// こわした図面を大量に開いて、固まる・落ちるが無いことを確かめる（年末開発強化 作業4 の試作、ブラウザ不要）。
// 1 枚ごとに別スレッドで、アプリと同じ順（解析 → 描画データ → 吸着の索引 → 累進の列）に、
//   切（今までどおり）・入（こわれた図形を知らせる）・「読めた所だけ見る」の 3 通りを通す。
// こわし方は決まった種から作るので、見つかったものは番号で再現できる（DAMAGE_ONLY=番号）。枚数は DAMAGE_N（既定 1,200）
import { Worker, isMainThread, parentPort } from 'node:worker_threads';
import { loadDrawing, readableCut } from '../src/formats/load.ts';
import { damageReport, lineTable, type Scene } from '../src/render/builder.ts';
import { SnapIndex, snapTable } from '../src/measure/snap.ts';
import { extractChains } from '../src/ruishin/extract.ts';
import { makeJww } from './jww-synth.mjs';

/** 1 枚にかけてよい時間。過ぎたら固まったとみなす */
const HANG_MS = 20_000;
const N = Number(process.env.DAMAGE_N ?? 1200);

interface Result { no: number; how: string; state: '開けた' | '一部欠けで開けた' | '読めた所だけ' | '開けない'; ms: number; bug?: string }

function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const bases = new Map<number, Uint8Array>();
/** こわす前の図面。種類をまぜた図形と、つながった寸法、入れ子の部品 */
function base(k: number): Uint8Array {
  const hit = bases.get(k);
  if (hit) return hit;
  const r = rng(1000 + k);
  const x = (): number => r() * 400, l = (): number => r() * 40;
  const one = (): object => {
    const layer = [Math.floor(r() * 16), Math.floor(r() * 16)];
    const p = x(), q = x();
    switch (Math.floor(r() * 7)) {
      case 0: return { arc: [p, q, l(), r() * 6, r() * 6, r() < 0.5, r(), r() + 0.2], layer };
      case 1: return { solid: [p, q, p + l(), q, p + l(), q + l(), p, q + l()], layer, color: 10, rgb: 77 };
      case 2: return { fill: [p, q, l(), 1, 0, 0, 3, 0], style: 101, layer };
      case 3: return { text: `T${k}`, at: [p, q], angle: 30, size: 3, layer };
      case 4: return { point: [p, q], layer };
      default: return { line: [p, q, p + l(), q + l()], layer };
    }
  };
  const dims = Array.from({ length: 40 }, (_, i) => ({ dim: [i * 10, 0, i * 10 + 10, 0], value: '10' }));
  const defs = [1, 2, 3, 4].map((no) => ({ no, entities: [...Array.from({ length: 15 }, one), ...(no < 4 ? [{ ref: no + 1, at: [5, 5] }] : [])] }));
  const refs = Array.from({ length: 30 }, () => ({ ref: 1 + Math.floor(r() * 4), at: [x(), x()], scale: [r() * 2, r() * 2], rot: r() * 6 }));
  const all = [...Array.from({ length: 250 }, one), ...dims, ...refs];
  for (let i = all.length - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [all[i], all[j]] = [all[j], all[i]]; }
  const b = makeJww({ version: [300, 420, 600, 700][k % 4], entities: all, defs });
  bases.set(k, b);
  return b;
}

function broken(no: number): { bytes: Uint8Array; how: string } {
  const r = rng(no);
  let b = base(no % 8).slice();
  const view = (): DataView => new DataView(b.buffer, b.byteOffset, b.byteLength);
  // 図形の並びより前（ヘッダ）をこわすと開けないだけなので、多くは後ろのほうをこわす
  const at = (): number => Math.floor((r() < 0.1 ? r() * 0.3 : 0.3 + r() * 0.7) * (b.length - 8));
  switch (no % 6) {
    case 0: {
      const n = 1 + Math.floor(r() * 40);
      for (let i = 0; i < n; i++) b[at()] = Math.floor(r() * 256);
      return { bytes: b, how: `でたらめな ${n} バイト` };
    }
    case 1: {
      const v = [NaN, Infinity, -Infinity, 1e300, -1e12, 5e-324][Math.floor(r() * 6)];
      const n = 1 + Math.floor(r() * 10);
      for (let i = 0; i < n; i++) view().setFloat64(at(), v, true);
      return { bytes: b, how: `${v} を ${n} か所` };
    }
    case 2:
      b = b.slice(0, Math.floor(b.length * r()));
      return { bytes: b, how: `先頭の ${b.length} バイトだけ` };
    case 3: {
      const a = at(), n = Math.min(b.length - a, 1 + Math.floor(r() * 5000));
      b.fill(r() < 0.5 ? 0 : 0xff, a, a + n);
      return { bytes: b, how: `${a} から ${n} バイトを埋めた` };
    }
    case 4: {
      const a = at(), n = Math.min(b.length - a, 1 + Math.floor(r() * 500));
      const out = new Uint8Array(b.length - n);
      out.set(b.subarray(0, a));
      out.set(b.subarray(a + n), a);
      return { bytes: out, how: `${a} から ${n} バイトを抜いた` };
    }
    default: {
      const n = 1 + Math.floor(r() * 6);
      for (let i = 0; i < n; i++) view().setUint32(at(), r() < 0.5 ? 0xffffffff : Math.floor(r() * 2 ** 32), true);
      return { bytes: b, how: `大きな整数を ${n} か所` };
    }
  }
}

async function check(no: number): Promise<Result> {
  lineTable.lazy = snapTable.levels = snapTable.curves = true;
  const { bytes, how } = broken(no);
  const t0 = performance.now();
  const buf = (): ArrayBuffer => bytes.slice().buffer as ArrayBuffer;
  /** 計測と累進の準備まで通す。開けない理由（Error）は文で返す */
  const run = async (on: boolean, partial: boolean): Promise<Scene | string> => {
    damageReport.on = on;
    let scene: Scene;
    try {
      ({ scene } = await loadDrawing(buf(), 'x.jww', 'jww', partial));
    } catch (e) {
      if (!(e instanceof Error) || e.constructor !== Error) throw e;
      return e.message;
    }
    new SnapIndex(scene);
    extractChains(scene);
    return scene;
  };
  const res = (state: Result['state'], bug?: string): Result => ({ no, how, state, ms: performance.now() - t0, bug });
  try {
    const off = await run(false, false);
    const on = await run(true, false);
    if (typeof off === 'string') {
      if (on !== off) return res('開けない', `入のときだけ結果が違う: ${off} / ${typeof on === 'string' ? on : '開けた'}`);
      if (!readableCut(buf())) return res('開けない');
      const part = await run(true, true);
      return typeof part === 'string' ? res('開けない', `読めると言ったのに開けない: ${part}`) : res('読めた所だけ', part.missing?.cut ? undefined : '途中までだと知らせていない');
    }
    if (typeof on === 'string') return res('開けない', `入のときだけ開けない: ${on}`);
    const same = on.linePos.length === off.linePos.length && on.triPos.length === off.triPos.length
      && on.texts.length === off.texts.length && on.entities.count === off.entities.count && on.dotPos.length === off.dotPos.length;
    return res(on.missing ? '一部欠けで開けた' : '開けた', same ? undefined : '入のときだけ描くものが違う');
  } catch (e) {
    return res('開けない', `実装の不具合らしい例外: ${e instanceof Error ? e.stack?.split('\n').slice(0, 3).join(' ') : String(e)}`);
  }
}

if (!isMainThread) {
  parentPort!.on('message', (no: number) => void check(no).then((r) => parentPort!.postMessage(r)));
} else {
  const only = process.env.DAMAGE_ONLY;
  const todo = only ? only.split(',').map(Number) : Array.from({ length: N }, (_, i) => i + 1);
  const bugs: string[] = [];
  const states = new Map<string, number>();
  let slow = { no: 0, ms: 0 };
  let next = 0;
  const lane = async (): Promise<void> => {
    let w: Worker | null = null;
    while (next < todo.length) {
      const no = todo[next++];
      const cur: Worker = (w ??= new Worker(new URL(import.meta.url)));
      const r = await new Promise<Result | string>((resolve) => {
        const onError = (e: Error): void => end(`スレッドが落ちた（${e.message}）`);
        const end = (v: Result | string): void => {
          clearTimeout(timer);
          cur.off('message', end);
          cur.off('error', onError);
          resolve(v);
        };
        const timer = setTimeout(() => end(`${HANG_MS}ms たっても終わらない`), HANG_MS);
        cur.on('message', end);
        cur.on('error', onError);
        cur.postMessage(no);
      });
      if (typeof r === 'string') { bugs.push(`#${no} ${broken(no).how}: ${r}`); w = null; void cur.terminate(); continue; }
      states.set(r.state, (states.get(r.state) ?? 0) + 1);
      if (r.bug) bugs.push(`#${no} ${r.how}: ${r.bug}`);
      if (r.ms > slow.ms) slow = { no, ms: r.ms };
    }
    await w?.terminate();
  };
  await Promise.all([lane(), lane()]);
  console.log(`こわした図面 ${todo.length} 枚：${[...states].sort().map(([k, v]) => `${k} ${v}`).join('、')}`);
  console.log(`いちばん時間がかかったもの #${slow.no}（3 通り合わせて ${slow.ms.toFixed(0)}ms）`);
  const ok = bugs.length === 0;
  console.log(`${ok ? 'OK' : 'NG'}: こわした図面で、固まる・落ちる・切と入で描くものが違うが 0 件${ok ? '' : `（${bugs.length} 件）`}`);
  for (const b of bugs.slice(0, 20)) console.log(`   ${b}`);
  process.exit(ok ? 0 : 1);
}
