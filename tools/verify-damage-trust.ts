// 「読めた所だけ」で開いた図面で、計測に使える図形の位置と縮尺が、こわれる前の図面と同じかを確かめる（作業4・D-218、ブラウザ不要）。
// 答えの分かっている図面をいろいろにこわして開き、吸着する線・円・点・累進の寸法が 1 つ残らず元の図面にあるもの（場所も縮尺も同じ）かを見る。
//   1. 途中で切れた・一まとまりがこわれた・抜けた：計測に使える図形はどれも元と同じ（1 つでも違えば NG）
//   2. 縮尺の欄がこわれた：あり得ない値と、寸法の数字に合わない値のグループは使わない
//   3. ぽつんと 1 か所だけ別の値に化けた：跡が残らないので見つけられないことがある。限界として割合を数えて出す
// 種から作るので番号で再現できる（TRUST_ONLY=番号）。枚数は TRUST_N（既定はそれぞれ 60）
import { loadDrawing } from '../src/formats/load.ts';
import { CURVE_STRIDE, damageReport, isDamageCause, lineTable, type Scene } from '../src/render/builder.ts';
import { segsOf } from '../src/render/segs.ts';
import { extractChains } from '../src/ruishin/extract.ts';
import { makeJww } from './jww-synth.mjs';

lineTable.lazy = true;
const N = Number(process.env.TRUST_N ?? 60);
const ONLY = process.env.TRUST_ONLY ? process.env.TRUST_ONLY.split(',').map(Number) : null;
let failures = 0;
const check = (msg: string, ok: boolean, info?: unknown): void => {
  if (ok) { console.log(`OK: ${msg}`); return; }
  failures++;
  console.log(`NG: ${msg}${info === undefined ? '' : ` ${JSON.stringify(info)?.slice(0, 900)}`}`);
};

function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** こわす前の図面。グループ 0〜3 を違う縮尺で使い、どのグループにも寸法を置く */
const SCALES = [50, 100, 20, 200];
function base(k: number): Uint8Array {
  const r = rng(500 + k);
  const x = (): number => r() * 400, l = (): number => 1 + r() * 40;
  const one = (): object => {
    const layer = [Math.floor(r() * 4), Math.floor(r() * 16)];
    const p = x(), q = x();
    switch (Math.floor(r() * 8)) {
      case 0: return { arc: [p, q, l(), r() * 6, r() * 6, r() < 0.5, r(), r() + 0.2], layer };
      case 1: return { solid: [p, q, p + l(), q, p + l(), q + l(), p, q + l()], layer };
      case 2: return { text: `T${k}`, at: [p, q], angle: 30, size: 3, layer };
      case 3: return { point: [p, q], layer };
      default: return { line: [p, q, p + l(), q + l()], layer };
    }
  };
  const dims = Array.from({ length: 160 }, (_, i) => {
    const g = i % 4, n = Math.floor(i / 4);
    return { dim: [n * 10, -20 - g * 10, n * 10 + 10, -20 - g * 10], value: String(10 * SCALES[g]), layer: [g, 1] };
  });
  const defs = Array.from({ length: 12 }, (_, i) => ({ no: i + 1, entities: Array.from({ length: 60 }, one) }));
  const refs = Array.from({ length: 60 }, () => ({ ref: 1 + Math.floor(r() * 12), at: [x(), x()], scale: [1, 1], rot: r() * 6, layer: [Math.floor(r() * 4), 2] }));
  const all = [...Array.from({ length: 1500 }, one), ...dims, ...refs];
  for (let i = all.length - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [all[i], all[j]] = [all[j], all[i]]; }
  return makeJww({ version: [300, 420, 600, 700][k % 4], entities: all, defs, groupScales: SCALES });
}

const open = async (b: Uint8Array): Promise<Scene | null> => {
  damageReport.on = true;
  try {
    const buf = (): ArrayBuffer => b.slice().buffer as ArrayBuffer;
    // アプリと同じ：こわれていなければふつうに開き、こわれていれば「読めた所だけ」で開く
    const full = await loadDrawing(buf(), 'x.jww', 'jww').then((x) => x.scene, () => null);
    if (full && !full.missing?.causes.some(isDamageCause)) return full;
    return await loadDrawing(buf(), 'x.jww', 'jww', true).then((x) => x.scene, () => null);
  } finally {
    damageReport.on = false;
  }
};

/** 計測に使えるもの（吸着する線・円の式・点・累進の寸法）を、場所と縮尺の文にしたもの */
function usable(s: Scene): string[] {
  const out: string[] = [];
  const g = segsOf(s);
  const ok = (e: number): boolean => !s.trust || s.trust.groups[s.entities.group[e]] === 1;
  const at = (e: number, ...v: number[]): void => { if (ok(e)) out.push(`${s.entities.kind[e]} ${s.scales[s.entities.group[e]]} ${v.join()}`); };
  for (let i = 0; i < g.count; i++) if (g.snap(i)) at(g.entity(i), g.snap(i), g.x1(i), g.y1(i), g.x2(i), g.y2(i));
  for (let i = 0; i < s.curves.length; i += CURVE_STRIDE) at(s.curves[i], ...s.curves.slice(i + 1, i + CURVE_STRIDE));
  s.snapPointEntity.forEach((e, i) => at(e, s.snapPoint[i * 2], s.snapPoint[i * 2 + 1]));
  for (const c of extractChains(s, { minSpans: 1 })) {
    for (const sp of c.spans as unknown as { value?: number }[]) out.push(`累進 ${c.scale} ${c.offset.toFixed(6)} ${sp.value}`);
  }
  return out;
}

const bases = Array.from({ length: 4 }, (_, k) => base(k));
const truth = await Promise.all(bases.map(async (b) => new Set(usable((await open(b))!))));
const total = truth.reduce((n, t) => n + t.size, 0) / truth.length;
console.log(`こわす前の図面 ${bases.length} 枚、計測に使えるもの 1 枚あたり約 ${Math.round(total).toLocaleString()} 個`);

type Break = (b: Uint8Array, r: () => number, body: number) => Uint8Array;
const span = (b: Uint8Array, r: () => number, body: number, max: number): [number, number] => {
  const n = 64 + Math.floor(r() * (max - 64));
  return [body + Math.floor(r() * (b.length - body - n)), n];
};
const WAYS: Record<string, Break> = {
  '途中で切れた': (b, r, body) => b.slice(0, body + Math.floor(r() * (b.length - body))),
  'ひと続きが 0 で埋まった': (b, r, body) => { const [a, n] = span(b, r, body, 8192); return b.fill(0, a, a + n); },
  '後ろが全部 0 で埋まった': (b, r, body) => b.fill(0, body + Math.floor(r() * (b.length - body))),
  'ひと続きが FF で埋まった': (b, r, body) => { const [a, n] = span(b, r, body, 8192); return b.fill(0xff, a, a + n); },
  'ひと続きがでたらめになった': (b, r, body) => { const [a, n] = span(b, r, body, 8192); for (let i = a; i < a + n; i++) b[i] = Math.floor(r() * 256); return b; },
  'ひと続きが抜けた': (b, r, body) => { const [a, n] = span(b, r, body, 8192); const o = new Uint8Array(b.length - n); o.set(b.subarray(0, a)); o.set(b.subarray(a + n), a); return o; },
  'ひと続きが、同じ図面の別の所の中身になった': (b, r, body) => { const [a, n] = span(b, r, body, 8192); const from = body + Math.floor(r() * (b.length - body - n)); b.copyWithin(a, from, from + n); return b; },
};
const BODY = bases.map((b, k) => {
  // 図形の並びの始まり：最初の図形のクラス名の少し手前
  const s = new TextDecoder('latin1').decode(b.subarray(0, 200_000));
  const p = s.indexOf('CData');
  if (p < 0) throw new Error(`図形の並びが見つかりません ${k}`);
  return p + 40;
});

/** no 番のこわれた図面で、元の図面に無いものが計測に使えてしまった数など */
async function run(how: Break, no: number): Promise<{ wrong: string[]; use: number; state: 'ふつう' | '読めた所だけ' | '開けない' }> {
  const k = no % bases.length;
  const s = await open(how(bases[k].slice(), rng(no * 7919), BODY[k]));
  if (!s) return { wrong: [], use: 0, state: '開けない' };
  const got = usable(s);
  return { wrong: got.filter((v) => !truth[k].has(v)), use: got.length / truth[k].size, state: s.trust ? '読めた所だけ' : 'ふつう' };
}
const list = ONLY ?? Array.from({ length: N }, (_, i) => i + 1);
const pct = (v: number): string => `${(v * 100).toFixed(0)}%`;
for (const [name, how] of Object.entries(WAYS)) {
  const bad: unknown[] = [];
  const states: Record<string, number> = {};
  let use = 0, parts = 0;
  for (const no of list) {
    const r = await run(how, no);
    states[r.state] = (states[r.state] ?? 0) + 1;
    if (r.state === '読めた所だけ') { use += r.use; parts++; }
    if (r.wrong.length) bad.push([no, r.state, r.wrong.length, r.wrong[0]]);
  }
  check(`${name}（${list.length} 通り。${Object.entries(states).map(([s, n]) => `${s} ${n}`).join('・')}、計測に使えるもの平均 ${pct(use / Math.max(1, parts))}）：元の図面と違うものは測れない`, bad.length === 0, bad.slice(0, 4).concat(bad.length));
}

// 2. 縮尺の欄。版の番号・メモ・用紙・書込グループの後ろに、グループごとに 状態・書込レイヤ・縮尺・プロテクト・レイヤ 16 枚
{
  const start = 8 + 4 + 1 + 4 + 4;
  const step = 4 + 4 + 8 + 4 + 16 * 8;
  const cut = Math.floor(bases[3].length * 0.6);
  const bad: unknown[] = [];
  for (const v of [NaN, Infinity, 0, -50, 1e-300, 1e200, 25, 51, 500]) {
    const b = bases[3].slice(0, cut);
    new DataView(b.buffer).setFloat64(start + step + 8, v, true); // グループ 1（1/100）
    const s = (await open(b))!;
    if (s.trust?.groups[1] !== 0 || [0, 2, 3].some((g) => s.trust!.groups[g] !== 1)) bad.push([String(v), s.trust && Array.from(s.trust.groups).join('')]);
    if (usable(s).some((x) => !truth[3].has(x))) bad.push([String(v), '違うものが測れる']);
  }
  check('縮尺の欄があり得ない値・寸法の数字に合わない値（9 通り）：そのグループだけ使わない', bad.length === 0, bad);
}

// 3. 限界の数え
{
  let leak = 0, quiet = 0, n = 0;
  for (const no of list) {
    const r = await run((b, q, body) => { b[body + Math.floor(q() * (b.length - body))] ^= 1 << Math.floor(q() * 8); return b; }, no);
    n++;
    if (r.wrong.length) { leak++; if (r.state === 'ふつう') quiet++; }
  }
  console.log(`限界：1 ビットだけ化けた図面 ${n} 通りのうち ${leak} 通りは、別の値になった図形に気づけない（うち ${quiet} 通りは図面として正しく読めるので、案内も出ない。今の版も同じ）`);
}
console.log(failures ? `${failures} 件 NG` : 'すべて OK');
process.exit(failures ? 1 : 0);
