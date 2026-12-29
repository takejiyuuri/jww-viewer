// 累進の起点の操作を、別に作った正解と 1 手ごとに比べる（年末開発強化 作業2）。
// 合成の図面 12 枚 × でたらめな操作の並び 20 通り。操作は、レイヤ・色の表示の切り替え、起点を動かす（端・端の間・列の外）、
// この列／全列を戻す、この列／全列を反転、戻る・進む、累進表示の入・切、計測・属性への切り替え。
// 1 手ごとに見るもの：①見えている寸法からできる列 ②列ごとの起点 ③画面に書かれた累進の値 ④「戻る・進む・戻す」が押せるか
// 正解は、起点の覚え方の決まり（D-207・D-209）をこの検査の中で作り直したもので出す。src/ruishin は使わない。
// 違いが出たら、同じ違いが出る範囲で操作を減らし、いちばん短い手順を出す。
//   node tools/e2e-truth-ruishin.mjs [図面の枚数 12] [並びの数 20] [1 つの並びの手数 14] [種 1]
import { chromium, devices } from 'playwright';
import { startServer } from './serve.mjs';
import { makeJww } from './jww-synth.mjs';
import { rng } from './check-samples.mjs';

const [DRAWINGS = 12, RUNS = 20, STEPS = 14, SEED = 1] = process.argv.slice(2).map(Number);
const LAYERS = [0, 1, 2, 3, 16 + 1]; // 寸法を置くレイヤ（グループ × 16 + レイヤ）
const OTHER = 9;                      // 寸法のないレイヤ（切り替えても何も変わらないはず）
const PENS = [1, 3];

// ---------- 図面（位置は実寸 mm、at は列の向きに沿った位置） ----------
/** 列どうしの値が重ならないよう、横の列は下、縦の列は左、斜めの列は右上に離して置く */
function makeDrawing(seed) {
  const r = rng(seed), int = (n) => Math.floor(r() * n), pick = (l) => l[int(l.length)];
  const scales = [pick([50, 100, 200]), pick([20, 50])];
  const rows = [], dims = [];
  const kinds = ['横', '横', '縦', pick(['横', '縦', '斜め']), '横'];
  kinds.forEach((kind, i) => {
    const group = r() < 0.25 ? 1 : 0, S = scales[group];
    const deg = kind === '横' ? 0 : kind === '縦' ? 90 : pick([30, 45, 60]);
    const base = kind === '横' ? [0, -20 - i * 14] : kind === '縦' ? [-20 - i * 14, 0] : [20, 10];
    const row = rows.push({ deg, base, group }) - 1;
    let a = 0;
    for (let k = 0; k < (kind === '横' ? 2 : 1); k++) {
      const home = pick(LAYERS.filter((l) => (l >> 4) === group)), n = 2 + int(4);
      for (let j = 0; j < n; j++) {
        const b = a + (14 + int(10)) * S;
        // 途中の 1 本を別のレイヤ・別の色にすると、隠したときに列が分かれる
        const layer = r() < 0.3 ? pick(LAYERS.filter((l) => (l >> 4) === group)) : home;
        const color = r() < 0.2 ? 3 : 1;
        const value = r() < 0.1 ? b - a + 10 * (1 + int(9)) : b - a; // ときどき書き換えてある
        dims.push({ row, a, b, layer, color, value });
        // 同じ所に、別のレイヤの寸法が重なっている
        if (r() < 0.12) dims.push({ row, a, b, layer: pick(LAYERS.filter((l) => (l >> 4) === group && l !== layer).concat(layer)), color: 4 - color, value });
        a = b;
      }
      a += 12 * S;
    }
  });
  return { scales, rows, dims: dims.map((d, id) => ({ ...d, id })) };
}
const at = (d, row, a) => {
  const w = d.rows[row], t = (w.deg * Math.PI) / 180, u = a / d.scales[w.group];
  return [w.base[0] + u * Math.cos(t), w.base[1] + u * Math.sin(t)];
};
const toJww = (d) => Buffer.from(makeJww({
  scale: d.scales[0], groupScales: d.scales,
  entities: [
    ...d.dims.map((x) => ({ dim: [...at(d, x.row, x.a), ...at(d, x.row, x.b)], value: String(x.value), size: 2.5, ext: 2, color: x.color, layer: [x.layer >> 4, x.layer & 15] })),
    { line: [0, 5, 100, 5], layer: [0, OTHER] },
  ],
}));

// ---------- 正解の状態 ----------
class Truth {
  constructor(d) {
    this.d = d;
    this.off = new Set(); this.offPens = new Set();
    this.on = true; this.tool = 'ruishin';
    this.mems = []; this.past = []; this.future = [];
    this.count = 0;
  }
  /** 見えている寸法からできる列。端がつながる 2 本以上（重なりも 1 本と数える） */
  chains() {
    const out = [];
    const seen = this.d.dims.filter((x) => !this.off.has(x.layer) && !this.offPens.has(x.color));
    for (let row = 0; row < this.d.rows.length; row++) {
      let left = seen.filter((x) => x.row === row);
      while (left.length) {
        const team = [left[0]];
        for (let grew = true; grew;) {
          grew = false;
          for (const x of left) if (!team.includes(x) && team.some((y) => x.a <= y.b && y.a <= x.b)) { team.push(x); grew = true; }
        }
        left = left.filter((x) => !team.includes(x));
        if (team.length < 2) continue;
        const stops = [...new Set(team.flatMap((x) => [x.a, x.b]))].sort((p, q) => p - q);
        const real = [0];
        for (let i = 1; i < stops.length; i++) real.push(real[i - 1] + team.find((x) => x.a === stops[i - 1] && x.b === stops[i]).value);
        out.push({ row, ids: team.map((x) => x.id).sort((p, q) => p - q), stops, real });
      }
    }
    return out;
  }
  /** 覚えを当てる列（決まり：同じ寸法を含む列だけ／起点が中にある／同じ寸法が多い／近い／決まらなければ当てない） */
  home(m, chains) {
    const c = chains.filter((x) => x.row === m.row && x.ids.some((i) => m.ids.includes(i)));
    if (c.length < 2) return c[0] ?? null;
    const lo = (x) => x.stops[0], hi = (x) => x.stops.at(-1);
    if (m.at !== null) {
      const inside = c.filter((x) => m.at >= lo(x) && m.at <= hi(x));
      if (inside.length === 1) return inside[0];
    }
    const same = (x) => x.ids.filter((i) => m.ids.includes(i)).length;
    const far = (x) => (m.at === null ? 0 : Math.max(0, lo(x) - m.at, m.at - hi(x)));
    const best = c.filter((x) => c.every((y) => same(x) > same(y) || (same(x) === same(y) && far(x) <= far(y))));
    return best.length === 1 ? best[0] : null;
  }
  /** 列ごとの起点（最初の端からではなく、列の向きに沿った位置） */
  origins(chains = this.chains()) {
    const won = new Map();
    for (const m of this.mems) {
      const c = this.home(m, chains);
      if (c && (!won.has(c) || won.get(c).seq < m.seq)) won.set(c, m);
    }
    return chains.map((c) => won.get(c)?.at ?? c.stops[0]);
  }
  do(list) {
    if (!list.length) return;
    const step = list.map(([c, a]) => ({ row: c.row, ids: c.ids, at: a, seq: ++this.count }));
    this.mems.push(...step); this.past.push(step); this.future = [];
  }
  undo() { const s = this.past.pop(); if (s) { this.mems = this.mems.filter((m) => !s.includes(m)); this.future.push(s); } }
  redo() { const s = this.future.pop(); if (s) { this.mems.push(...s); this.past.push(s); } }
  /** 画面に書かれるはずの値（起点には丸だけで、値を書かない） */
  labels() {
    if (!this.on || this.tool === 'inspect') return [];
    const cs = this.chains(), os = this.origins(cs), out = [];
    cs.forEach((c, i) => {
      const o = os[i], S = this.d.scales[this.d.rows[c.row].group];
      const n = c.stops.length;
      let from;
      if (o <= c.stops[0]) from = o - c.stops[0];
      else if (o >= c.stops[n - 1]) from = c.real[n - 1] + o - c.stops[n - 1];
      else {
        const k = c.stops.findIndex((v) => v >= o);
        from = c.real[k - 1] + (c.real[k] - c.real[k - 1]) * (o - c.stops[k - 1]) / (c.stops[k] - c.stops[k - 1]);
      }
      c.stops.forEach((v, j) => { if (Math.abs(v - o) / S > 1e-3) out.push(Math.abs(c.real[j] - from)); });
    });
    return out.sort((p, q) => p - q);
  }
}

// ---------- 操作 ----------
/** 次の操作を 1 つ選ぶ。列は「番号 ÷ 列の数」で決める（手順を減らしても、同じ書き方のまま実行できるように） */
function randomOp(r) {
  const q = r(), u = r(), v = r();
  if (q < 0.28) return { op: 'レイヤ', layer: [...LAYERS, OTHER][Math.floor(u * 6)] };
  if (q < 0.36) return { op: '色', pen: PENS[Math.floor(u * 2)] };
  if (q < 0.62) return { op: '起点', chain: u, to: v < 0.7 ? 'end' : v < 0.85 ? 'mid' : 'out', pos: r() };
  if (q < 0.67) return { op: 'この列を戻す', chain: u };
  if (q < 0.70) return { op: '全列を戻す' };
  if (q < 0.76) return { op: 'この列を反転', chain: u };
  if (q < 0.80) return { op: '全列を反転' };
  if (q < 0.90) return { op: '戻る' };
  if (q < 0.96) return { op: '進む' };
  if (q < 0.98) return { op: '累進表示' };
  return { op: '道具', tool: u < 0.5 ? 'inspect' : 'measure' };
}

const srv = await startServer({ port: 5355, host: false, quiet: true });
const browser = await chromium.launch({
  ...(process.env.PW_CHROMIUM ? { executablePath: process.env.PW_CHROMIUM } : {}),
  args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
});
const errors = [];
let canFlip = false; // 反転のボタンがあるか（1.6.0 から）
async function newPage() {
  const page = await (await browser.newContext({ ...devices['iPhone 14 Pro'], hasTouch: true })).newPage();
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  await page.addInitScript(() => {
    const orig = CanvasRenderingContext2D.prototype.fillText;
    CanvasRenderingContext2D.prototype.fillText = function (text, ...rest) {
      if (window.__texts && this.canvas === window.__jww?.overlay?.canvas) window.__texts.push(String(text));
      return orig.call(this, text, ...rest);
    };
  });
  await page.goto(srv.url, { waitUntil: 'networkidle' });
  canFlip = await page.evaluate(() => !!document.getElementById('btn-ruishin-flip'));
  return page;
}

let opened = 0;
async function open(page, d) {
  const name = `truth${++opened}.jww`;
  // 起点は端末に残り、同じ図面を開くと戻る（e2e-recstore.mjs の「起点とDXF」）。ここでは毎回、残したもののない所から始める
  await page.evaluate(async () => {
    const r = window.__jww.recStore;
    if (!r) return;
    const id = r.id;
    await r.idle();
    r.leave();
    if (id) await r.drop(id);
  });
  await page.setInputFiles('#file', { name, mimeType: 'application/octet-stream', buffer: toJww(d) });
  await page.waitForFunction((n) => document.getElementById('title')?.textContent === n && !window.__jww.active, name, { timeout: 60000 });
  await page.evaluate(() => {
    const a = window.__jww;
    // 図面ごとに覚えた表示が残っていても、全部表示から始める
    for (let k = 0; k < 256; k++) if (a.layerMask[k] !== 1) a.toggleLayer(k);
    if (a.hiddenGroups.size) { a.hiddenGroups.clear(); a.afterVisibilityChange(); }
    document.getElementById('btn-tool-ruishin').click();
    if (!a.ruishinOn) document.getElementById('btn-ruishin-on').click();
  });
}

/** 正解とアプリの両方に、同じ操作をする。できない操作（列がないなど）は何もしない */
async function apply(page, t, o) {
  const cs = t.chains(), os = t.origins(cs);
  const S = (c) => t.d.scales[t.d.rows[c.row].group];
  const c = o.chain === undefined ? null : cs[Math.min(cs.length - 1, Math.floor(o.chain * cs.length))];
  if (o.chain !== undefined && !c) return null;
  const usable = t.on && t.tool === 'ruishin';
  const send = { op: o.op, point: c ? at(t.d, c.row, c.stops[0]) : null };
  if (o.op === 'レイヤ') { t.off.has(o.layer) ? t.off.delete(o.layer) : t.off.add(o.layer); send.layer = o.layer; }
  else if (o.op === '色') { t.offPens.has(o.pen) ? t.offPens.delete(o.pen) : t.offPens.add(o.pen); send.pen = o.pen; }
  else if (o.op === '累進表示') { if (t.tool !== 'ruishin') return null; t.on = !t.on; }
  else if (o.op === '道具') { t.tool = t.tool === 'ruishin' ? o.tool : 'ruishin'; send.tool = t.tool; }
  else if (!usable) return null; // 累進のパネルが出ていないあいだは、起点の操作はできない
  else if (o.op === '戻る') t.undo();
  else if (o.op === '進む') t.redo();
  else if (o.op === '起点') {
    const lo = c.stops[0], hi = c.stops.at(-1), span = hi - lo;
    const a = o.to === 'end' ? c.stops[Math.floor(o.pos * c.stops.length)] : o.to === 'mid' ? lo + o.pos * span : o.pos < 0.5 ? lo - (0.05 + o.pos) * span : hi + (o.pos - 0.45) * span;
    send.to = at(t.d, c.row, a);
    if (Math.abs(a - os[cs.indexOf(c)]) / S(c) < 1e-3) return null; // いまの起点と同じ所（置き直しても見た目は変わらない）
    t.do([[c, a]]);
  } else {
    if (o.op.endsWith('反転') && !canFlip) return null;
    const mine = c ? [c] : cs;
    t.do(mine.flatMap((x) => {
      const now = os[cs.indexOf(x)], lo = x.stops[0], hi = x.stops.at(-1);
      let to = null; // 最初の端
      if (o.op.endsWith('反転') && !((now - (lo + hi) / 2) / S(x) > 1e-3)) to = hi;
      return Math.abs((to ?? lo) - now) / S(x) > 1e-3 ? [[x, to]] : [];
    }));
  }
  await page.evaluate((s) => {
    const a = window.__jww, click = (id) => document.getElementById(id).click();
    /** 正解の列と同じ列（最初の端の点がいちばん近い列） */
    const chainAt = ([x, y]) => a.chains.map((q) => ({ q, d: Math.hypot(q.ux * q.stops[0] + q.nx * q.offset - x, q.uy * q.stops[0] + q.ny * q.offset - y) })).sort((p, q) => p.d - q.d)[0];
    a.activeChain = -1;
    let id = -1;
    if (s.point) {
      const f = chainAt(s.point);
      if (!f || f.d > 0.01) throw new Error('正解の列がアプリに無い');
      id = f.q.id;
      if (s.op !== '起点') a.activeChain = id;
    }
    a.updateRuishinPanel();
    if (s.op === 'レイヤ') a.toggleLayer(s.layer);
    else if (s.op === '色') {
      const g = a.scene.groups.findIndex((q) => q.penColor === s.pen);
      if (a.hiddenGroups.has(g)) a.hiddenGroups.delete(g); else a.hiddenGroups.add(g);
      a.afterVisibilityChange();
    } else if (s.op === '起点') a.setOrigin(id, { x: s.to[0], y: s.to[1] });
    else if (s.op === '累進表示') click('btn-ruishin-on');
    else if (s.op === '道具') click(`btn-tool-${s.tool}`);
    else click({ 戻る: 'btn-ruishin-undo', 進む: 'btn-ruishin-redo' }[s.op] ?? (s.op.endsWith('反転') ? 'btn-ruishin-flip' : 'btn-ruishin-reset'));
  }, send);
  return o;
}

/** 正解とアプリの今の状態を比べる。違いの説明（同じなら空） */
async function compare(page, t) {
  const got = await page.evaluate(async () => {
    const a = window.__jww;
    a.activeChain = -1; a.updateRuishinPanel();
    window.__texts = [];
    a.requestDraw(true);
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const labels = window.__texts; window.__texts = null;
    const off = (id) => document.getElementById(id).disabled;
    return {
      labels,
      chains: a.chains.map((c) => ({ group: c.group, stops: c.stops.map((v) => [c.ux * v + c.nx * c.offset, c.uy * v + c.ny * c.offset]), origin: a.origins.get(c.id) })),
      off: { undo: off('btn-ruishin-undo'), redo: off('btn-ruishin-redo'), reset: off('btn-ruishin-reset') },
    };
  });
  const cs = t.chains(), os = t.origins(cs), bad = [];
  const near = (p, q) => Math.hypot(p[0] - q[0], p[1] - q[1]) < 0.001;
  if (got.chains.length !== cs.length) bad.push(`列の数：正解 ${cs.length}・アプリ ${got.chains.length}`);
  cs.forEach((c, i) => {
    const pts = c.stops.map((a) => at(t.d, c.row, a));
    const g = got.chains.find((q) => q.group === t.d.rows[c.row].group && q.stops.length === pts.length && q.stops.every((s, k) => near(s, pts[k])));
    const name = `列 ${c.row + 1}（${c.stops[0]}〜${c.stops.at(-1)}）`;
    if (!g) { bad.push(`${name} が無い`); return; }
    const want = at(t.d, c.row, os[i]);
    if (!near(want, [g.origin.x, g.origin.y])) {
      const w = t.d.rows[c.row], u = (w.deg * Math.PI) / 180;
      const a = ((g.origin.x - w.base[0]) * Math.cos(u) + (g.origin.y - w.base[1]) * Math.sin(u)) * t.d.scales[w.group];
      bad.push(`${name} の起点：正解 ${Math.round(os[i])}・アプリ ${Math.round(a)}`);
    }
  });
  const labels = got.labels.map((s) => Number(s.replaceAll(',', ''))).sort((p, q) => p - q), want = t.labels();
  // 起点を端の間に置いたときの値は端数になり、整数で書く
  if (labels.length !== want.length || labels.some((v, i) => !(Math.abs(v - want[i]) <= 0.55))) bad.push(`書かれた値：正解 ${want.map(Math.round).join(' ')}・アプリ ${labels.join(' ')}`);
  if (t.on && t.tool === 'ruishin') {
    const S = (c) => t.d.scales[t.d.rows[c.row].group];
    const wantOff = { undo: !t.past.length, redo: !t.future.length, reset: !cs.some((c, i) => Math.abs(os[i] - c.stops[0]) / S(c) > 1e-3) };
    for (const k of Object.keys(wantOff)) if (wantOff[k] !== got.off[k]) bad.push(`ボタン（${{ undo: '戻る', redo: '進む', reset: '全列を戻す' }[k]}）：正解は${wantOff[k] ? '押せない' : '押せる'}`);
  }
  return bad;
}

/** 図面を開き直して手順を流し、最初に違った手と違いを返す */
async function play(page, d, ops, count) {
  await open(page, d);
  const t = new Truth(d);
  const first = await compare(page, t);
  if (first.length) return { step: 0, bad: first };
  for (let i = 0; i < ops.length; i++) {
    let did;
    try { did = await apply(page, t, ops[i]); } catch (e) { return { step: i + 1, bad: [String(e.message).split('\n')[0]] }; }
    if (did === null) continue;
    if (count) { count.steps++; count.ops[ops[i].op] = (count.ops[ops[i].op] ?? 0) + 1; }
    const bad = await compare(page, t);
    if (bad.length) return { step: i + 1, bad };
  }
  return null;
}
const write = (o) => [o.op, o.layer !== undefined ? `${o.layer >> 4}-${o.layer & 15}` : '', o.pen ?? '', o.tool ?? '', o.chain !== undefined ? `列の ${o.chain.toFixed(2)}` : '', o.to ? `${o.to} ${o.pos.toFixed(2)}` : ''].filter((x) => x !== '').join(' ');

const count = { steps: 0, runs: 0, ops: {} };
let failures = 0, shrunk = 0;
// 3 枚ずつ同時に。1 枚の図面は 1 つのページで
let nextDrawing = 0;
await Promise.all([0, 1, 2].map(async () => {
  const page = await newPage();
  for (let k; (k = nextDrawing++) < DRAWINGS;) {
    const d = makeDrawing(SEED * 1000 + k);
    let wrong = 0;
    for (let run = 0; run < RUNS; run++) {
      const r = rng(SEED * 1e6 + k * 1000 + run);
      let ops = Array.from({ length: STEPS }, () => randomOp(r));
      let res = await play(page, d, ops, count);
      count.runs++;
      if (!res) continue;
      wrong++;
      if (++shrunk > 3) continue; // 手順を短くするのは最初の 3 つだけ
      ops = ops.slice(0, res.step);
      for (let i = 0; i < ops.length;) {
        const less = ops.filter((_, j) => j !== i);
        const again = await play(page, d, less);
        if (again) { res = again; ops = less.slice(0, again.step); } else i++;
      }
      console.log(`いちばん短い手順（図面 ${k + 1}）：${ops.map(write).join(' → ') || '開いただけ'}\n    ${res.bad.join('\n    ')}`);
    }
    failures += wrong;
    console.log(`${wrong ? 'NG' : 'OK'}: 図面 ${k + 1}（列の元 ${d.rows.length} 本・寸法 ${d.dims.length} 本）で、操作の並び ${RUNS} 通りとも 1 手ごとに正解と同じ${wrong ? ` ${JSON.stringify({ 違った並び: wrong })}` : ''}`);
  }
}));
console.log(`${errors.length ? 'NG' : 'OK'}: 画面のエラーなし${errors.length ? ` ${JSON.stringify(errors.slice(0, 3))}` : ''}`);
console.log(`確かめた手 ${count.steps}（並び ${count.runs}）：${Object.entries(count.ops).map(([a, n]) => `${a} ${n}`).join('、')}`);
await browser.close();
await srv.close?.();
process.exit(failures || errors.length ? 1 : 0);
