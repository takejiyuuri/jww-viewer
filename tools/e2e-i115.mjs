// I-115（D-187）：B-2 で絵を使うかを決める「正確な 1 こまの時間」の記録に描いた本数も残し、本数が大きく違う表示では本数の比で見積もる（costBySegs）。
// 見ること：
//  1. 前の形（切）：拡大して速いと測ったあと全体で動かすと、最初のこまを正確に描いてしまう（ビルド39 の 7 こま）。入りでは 0 こま
//  2. 全体と拡大を何回行き来しても、前の速い値を全体に使わない（止めるたびに、その表示の時間で記録を作り直す）
//  3. とても速い値なら見積もりでも速いので正確に描く（見積もりで決めつけない）。止めたら正確な絵
//  4. 軽い図面（全部の線を描いても motionMinSegs 未満）では、入りでも絵にしない（切と同じ）
// iPhone の時間はパソコンでは測れないので、止めたあとの記録は iPhone くらいの値に置き換えて流す（拡大 5ms・全体 150ms）。
//   node tools/e2e-i115.mjs <図面.jww>...（引数なしなら samples/d-jitsumu2.jww と samples/b-synth.jww）
// 使い方：node tools/e2e-bmotion-time.mjs <図面.jww>（ソフトウェアの GPU で流すので、画面は小さめ）
import { chromium, devices } from 'playwright';
import path from 'node:path';
import fs from 'node:fs';
import http from 'node:http';
import { startServer } from './serve.mjs';
import { samplesDir } from './samples.mjs';

const files = process.argv.slice(2).length ? process.argv.slice(2) : [path.join(samplesDir, 'd-jitsumu2.jww'), path.join(samplesDir, 'b-synth.jww')];
const W = 540, H = 810, DPR = 1.5;

const srv = await startServer({ port: Number(process.env.I115_PORT ?? 5370), host: false, quiet: true });
const browser = await chromium.launch({ args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--js-flags=--max-old-space-size=8192'] });
const context = await browser.newContext({ ...devices['iPhone 14 Pro'], hasTouch: true });
const page = await context.newPage();
const errors = [];
page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
page.on('crash', () => console.log('NG  ページが落ちた（メモリ不足の疑い）'));

let failures = 0;
const check = (msg, ok, info) => {
  if (ok) console.log(`OK  ${msg}`);
  else { failures++; console.log(`NG  ${msg}`, info === undefined ? '' : JSON.stringify(info)); }
};

const served = new Map();
const fileSrv = http.createServer((req, res) => {
  const key = decodeURIComponent((req.url ?? '').split('/').pop() ?? '');
  const f = served.get(key);
  if (!f) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Access-Control-Allow-Origin': '*', 'Content-Length': fs.statSync(f).size });
  fs.createReadStream(f).pipe(res);
});
await new Promise((r) => fileSrv.listen(0, '127.0.0.1', r));
const fileBase = `http://127.0.0.1:${fileSrv.address().port}/`;

await page.goto(srv.url, { waitUntil: 'networkidle' });

const inPage = async ({ key, W, H, DPR, fileBase }) => {
  const { loadDrawing } = await import('/src/formats/load.ts');
  const { lineTable, buildLimits } = await import('/src/render/builder.ts');
  const { Renderer, drawTune } = await import('/src/render/renderer.ts');
  const { SnapIndex, snapTable } = await import('/src/measure/snap.ts');
  const { buildPalette, BACKGROUND_RGB, DEFAULT_DISPLAY } = await import('/src/render/theme.ts');
  localStorage.setItem('jww-viewer:dev-stage5', JSON.stringify({ kDraw: true, mDraw: true }));
  let buf = await (await fetch(`${fileBase}${encodeURIComponent(key)}`)).arrayBuffer();
  lineTable.lazy = true; buildLimits.kPlan = true; buildLimits.kMaxRows = 16384;
  const scene = (await loadDrawing(buf, key)).scene;
  buf = null;
  snapTable.levels = true; snapTable.curves = true;
  const index = new SnapIndex(scene);
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  const gl = canvas.getContext('webgl2', { antialias: true, alpha: false, depth: false, stencil: false, powerPreference: 'high-performance', desynchronized: true });
  const one = new Uint8Array(4);
  const sync = () => gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, one);
  const r = new Renderer(canvas);
  r.swOverride = { kCull: true, motionImage: true, costBySegs: false };
  r.setBackground(BACKGROUND_RGB.dark);
  r.setPalette(buildPalette(scene.colors, scene.colorGroup, new Set(), DEFAULT_DISPLAY));
  r.setLayerVisibility(new Uint8Array(256).fill(1));
  r.setScene(scene); sync();
  r.setCullIndex(index, scene);
  const b = scene.bounds;
  const fit = Math.min(W / (b.maxX - b.minX || 1), H / (b.maxY - b.minY || 1)) * 0.94;
  const cx = b.minX + (b.maxX - b.minX) * 0.45, cy = b.minY + (b.maxY - b.minY) * 0.55;
  const mx = (b.minX + b.maxX) / 2, my = (b.minY + b.maxY) / 2;
  const out = { method: r.lineMethod.method, all: r['segsFor']({ cx: mx, cy: my, zoom: fit }, W, H, DPR), minSegs: drawTune.motionMinSegs, runs: {} };
  const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
  const key0 = () => r['costKey'](W, H, DPR);
  const waitProbe = async () => { for (let i = 0; i < 600 && r['costProbe']; i++) await sleep(5); };
  // 止めて正確に 1 こま描き、測り終えたら、記録を iPhone くらいの値に置き換える（その表示の本数で）
  const stopAt = async (v, ms) => {
    r.motion = false;
    r.draw(v, DPR); sync();
    for (let k = 0; k < 100000 && r.cullInfo.main?.pending; k++) r.cullInfo.main.step(4);
    r.draw({ ...v, cx: v.cx + 1 / v.zoom }, DPR); sync();
    await waitProbe();
    const segs = r.lastFrame.segs;
    r['exactCost'] = null;
    r['noteExactCost'](key0(), ms, segs);
    return { segs, culled: r.lastFrame.culled };
  };
  const pan = async (v, n) => {
    r.motion = true;
    const hows = [];
    for (let k = 0; k < n; k++) {
      r.draw({ ...v, cx: v.cx + (k * 12) / v.zoom }, DPR); sync();
      hows.push(r.lastFrame.how);
      await waitProbe();
    }
    r.motion = false;
    return hows;
  };
  const z16 = { cx, cy, zoom: fit * 16 }, zAll = { cx: mx, cy: my, zoom: fit };
  const once = async (on, fast16) => {
    r.swOverride = { kCull: true, motionImage: true, costBySegs: on };
    r['exactCost'] = null;
    const e0 = { ...r.costEst };
    const s16 = await stopAt(z16, fast16);
    const hows = await pan(zAll, 6);
    r.draw({ ...zAll, cx: zAll.cx + 80 / fit }, DPR); sync();
    const after = r.lastFrame.how;
    return { s16, hows: hows.join(','), exact: hows.filter((h) => h === 'exact').length, after, est: { slow: r.costEst.slow - e0.slow, fast: r.costEst.fast - e0.fast, light: r.costEst.light - e0.light } };
  };
  out.runs.off = await once(false, 5);
  out.runs.on = await once(true, 5);
  out.runs.tiny = await once(true, 0.001);
  // 行き来：拡大で止める（速い記録）→ 全体で動かす → 全体で止める（遅い記録）→ 拡大で動かす → … を 3 回
  r.swOverride = { kCull: true, motionImage: true, costBySegs: true };
  r['exactCost'] = null;
  const cyc0 = { ...r.costEst };
  const cycles = [];
  for (let c = 0; c < 3; c++) {
    await stopAt(z16, 5);
    const full = await pan(zAll, 4);
    await stopAt(zAll, 150);
    const zoomed = await pan(z16, 4);
    cycles.push({ full: full.join(','), zoomed: zoomed.join(',') });
  }
  out.cycles = cycles;
  out.cycEst = { slow: r.costEst.slow - cyc0.slow, fast: r.costEst.fast - cyc0.fast, light: r.costEst.light - cyc0.light };
  r.clearScene();
  return out;
};

for (const f of files) {
  const key = path.basename(f);
  served.set(key, f);
  const t0 = Date.now();
  const o = await page.evaluate(inPage, { key, W, H, DPR, fileBase });
  console.log(`--- ${key.replace(/^.*?_/, '…_')}（${Math.round((Date.now() - t0) / 1000)} 秒、描き方 ${o.method}、全体で描く線分 ${o.all.toLocaleString()} 本、少ない本数の目安 ${o.minSegs.toLocaleString()} 本）`);
  for (const [lab, x] of [['切（前の形）', o.runs.off], ['入', o.runs.on], ['入・とても速い値', o.runs.tiny]]) {
    console.log(`    ${lab}：16 倍で止めた ${x.s16.segs.toLocaleString()} 本（表 ${x.s16.culled ? 'あり' : 'なし'}）→ 全体で動かす 6 こま：${x.hows}（正確 ${x.exact}）・止めたら ${x.after}・見積もり 絵 ${x.est.slow}/正確 ${x.est.fast}/少ない本数 ${x.est.light}`);
  }
  for (const [i, c] of o.cycles.entries()) console.log(`    行き来 ${i + 1} 回目：全体で動かす ${c.full}／拡大で動かす ${c.zoomed}`);
  const { off, on, tiny } = o.runs;
  const heavy = o.all >= o.minSegs && on.s16.culled && on.s16.segs * 1.5 < o.all;
  if (heavy) {
    check('切（前の形）：拡大の速い値のまま、全体で動かした最初のこまを正確に描く（ビルド39 の 7 こまと同じ形）', off.hows.startsWith('exact'), off.hows);
    check('入：全体で動かした最初のこまから絵（正確に描いたこま 0）', on.exact === 0 && on.est.slow > 0, on);
    check('入：止めたら正確な絵', on.after === 'exact', on.after);
    check('入・とても速い値：見積もりも速いので最初は正確に描く（見積もりで決めつけない）', tiny.hows.startsWith('exact') && tiny.est.fast > 0, tiny);
    check('入：全体と拡大を 3 回行き来しても、全体で動かすこまはいつも絵（前の速い値を使わない）', o.cycles.every((c) => !c.full.includes('exact')), o.cycles);
    // 全体で遅いと測ったあとに拡大して動かすときは、今までどおり絵（本数が減る向きは見積もらない。拡大で止めて測り直せば正確に戻る）
    check('入：全体で遅いと測ったあとの拡大の動きは今までと同じ決め（絵）', o.cycles.every((c) => c.zoomed.split(',').every((h) => h === 'motion')), o.cycles);
  } else {
    // パソコンの GPU は遅いので、測った本当の時間で絵になるこまはある（切でも同じ）。見るのは「見積もりで絵にしていない」こと
    check('軽い図面（全体でも少ない本数）：入でも切と同じこま、見積もりで絵にしたこま 0', on.hows === off.hows && on.est.slow === 0 && tiny.est.slow === 0, { off: off.hows, on: on.hows, est: on.est });
    check('軽い図面：行き来しても見積もりで絵にしたこま 0', o.cycEst.slow === 0, o.cycEst);
  }
  served.delete(key);
}

check('ページのエラーなし', errors.length === 0, errors.slice(0, 5));
console.log(failures ? `\n${failures} 件 NG` : '\nすべて OK');
await browser.close();
fileSrv.close();
await srv.close();
process.exit(failures ? 1 : 0);
