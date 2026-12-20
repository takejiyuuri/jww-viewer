// 段階 B-1（D-170）：K 版の詰めた番号表（render/kcull.ts）を、ブラウザで描いて画素で確かめる。
//   node tools/e2e-bcull.mjs [図面のパス ...]   （無ければ samples/ の .jww すべて）
// 1. 表を使って描いた絵が、全部を描いた絵（今の K）と 1 画素も違わない：全体・2/4/8/16/64 倍 × 線のある所 6 か所、拡大鏡、
//    レイヤを隠したとき・色を隠したとき（表は作り直さない）、背景を白にしたとき、画面の向きを変えたとき
// 2. 動かしている間（16 倍・4 倍で続けて移動、続けて拡大縮小）は、こまごとに全部を描いた絵と 1 画素も違わない
//    （表が古い・作りかけのこまも欠けない）。表を使えたこま・使えずに全部を描いたこま
// 3. 表を作る 1 こまの時間（平均・95%・最大、目標 4ms）、作り直し 1 回の合計、表の本数、GPU・本体の量（作りかけと使っている表の 2 つ）
// 4. 切り替え OFF・小さい図面・索引が無い・図面を替えた・描画面を取り上げられたときは作らない／捨てる
// 図面の名前や中身は結果に出さない（数と時間だけ）
import { chromium, devices } from 'playwright';
import path from 'node:path';
import fs from 'node:fs';
import http from 'node:http';
import { startServer } from './serve.mjs';
import { sampleFiles } from './samples.mjs';

const files = process.argv.slice(2).length ? process.argv.slice(2) : sampleFiles();
// BCULL_LIGHT=1：100MB 級をソフトウェアの GPU（SwiftShader）で流すときの軽い形（画面を小さく・見る所とこまを減らす。確かめる中身は同じ）
const LIGHT = process.env.BCULL_LIGHT === '1';
const W = LIGHT ? 540 : 720, H = LIGHT ? 810 : 1080, DPR = LIGHT ? 1.5 : 2;

const srv = await startServer({ port: 5343, host: false, quiet: true });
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

const inPage = async (arg) => {
  const { key, name, W, H, DPR, fileBase, LIGHT } = arg;
  const { loadDrawing } = await import('/src/formats/load.ts');
  const { lineTable, buildLimits } = await import('/src/render/builder.ts');
  const { Renderer, drawTune } = await import('/src/render/renderer.ts');
  const { SnapIndex, snapTable } = await import('/src/measure/snap.ts');
  const { segsOf } = await import('/src/render/segs.ts');
  const { timeStats } = await import('/src/render/kcull.ts');
  const { buildPalette, BACKGROUND_RGB, DEFAULT_DISPLAY } = await import('/src/render/theme.ts');
  localStorage.setItem('jww-viewer:dev-stage5', JSON.stringify({ kDraw: true, mDraw: true }));
  // 小さい図面でも表を作る（作り方の確かめのため。ふだんは 30 万本未満では作らない）
  drawTune.cullMinSegs = 0;
  let buf = await (await fetch(`${fileBase}${encodeURIComponent(key)}`)).arrayBuffer();
  lineTable.lazy = true; buildLimits.kPlan = true; buildLimits.kMaxRows = 16384;
  const scene = (await loadDrawing(buf, name)).scene;
  buf = null;
  snapTable.levels = true; snapTable.curves = true;
  const t0 = performance.now();
  const index = new SnapIndex(scene);
  const out = { name, segs: segsOf(scene).count, indexMs: Math.round(performance.now() - t0), views: [], moves: [], misc: {} };

  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  const gl = canvas.getContext('webgl2', { antialias: true, alpha: false, depth: false, stencil: false, powerPreference: 'high-performance', desynchronized: true });
  const one = new Uint8Array(4);
  const sync = () => gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, one);
  const hidden = new Set();
  let look = { bg: BACKGROUND_RGB.dark, palette: buildPalette(scene.colors, scene.colorGroup, hidden, DEFAULT_DISPLAY), layers: new Uint8Array(256).fill(1) };
  const setup = (r) => { r.setBackground(look.bg); r.setPalette(look.palette); r.setLayerVisibility(look.layers); };
  const rFull = new Renderer(canvas);
  rFull.swOverride = { kCull: false, motionImage: false };
  const rCull = new Renderer(canvas);
  rCull.swOverride = { kCull: true, motionImage: false };
  setup(rFull); setup(rCull);
  rFull.setScene(scene); rCull.setScene(scene); sync();
  rCull.setCullIndex(index, scene);
  out.method = rCull.lineMethod.method;
  if (out.method !== 'k') return out;
  out.kAllocMB = +(rCull.lineMethod.stats.allocBytes / 1e6).toFixed(1);
  rCull.draw({ cx: 0, cy: 0, zoom: 1 }, DPR);
  if (!rCull.cullInfo.main) { out.noCull = rCull.cullOff; return out; }

  const A = new Uint8Array(W * H * 4), B = new Uint8Array(W * H * 4);
  const read = (into) => gl.readPixels(0, 0, W, H, gl.RGBA, gl.UNSIGNED_BYTE, into);
  const ndiff = (a, c) => { let d = 0; for (let q = 0; q < a.length; q += 4) if (a[q] !== c[q] || a[q + 1] !== c[q + 1] || a[q + 2] !== c[q + 2]) d++; return d; };
  let lit = 0;
  const litOf = (a) => { const bg = look.bg; let n = 0; for (let q = 0; q < a.length; q += 4) if (a[q] !== bg[0] || a[q + 1] !== bg[1] || a[q + 2] !== bg[2]) n++; return n; };
  // 1 こま：全部を描いた絵（A）と、表で描いた絵（B）を比べる。settle なら表が出来上がるまで描き直してから比べる
  const frame = (v, opt = {}) => {
    const paint = (r) => { r.draw(v, DPR); if (opt.inset) r.drawInset(opt.inset, opt.inset.x, opt.inset.y, opt.inset.s, opt.inset.s, DPR); };
    paint(rFull); read(A);
    let k = 0;
    paint(rCull);
    if (opt.settle) {
      const c = rCull.cullInfo;
      // 表づくりは描くこまと関係なく進むので、待つ間は描かずに作るだけ進める（大きい図面で全部を何百回も描かない）。
      // 作り終えたら 1 こま描き、そこで新しい作り直しが始まったらもう一度（最大 8 回）
      for (let round = 0; round < 8 && ((c.main && c.main.pending) || (c.inset && c.inset.pending)); round++) {
        while (k < 100000 && ((c.main && c.main.pending) || (c.inset && c.inset.pending))) {
          if (c.main?.pending) c.main.step(4);
          if (c.inset?.pending) c.inset.step(4);
          k++;
        }
        paint(rCull);
      }
    }
    const culled = rCull.lastFrame.culled, segs = rCull.lastFrame.segs;
    read(B);
    lit = litOf(A);
    return { d: ndiff(A, B), culled, segs, lit, k };
  };

  // 見る所：線分の端から決まった間隔で 6 か所
  const g = segsOf(scene);
  const p2 = new Float64Array(2);
  const b = scene.bounds;
  const fit = Math.min(W / (b.maxX - b.minX || 1), H / (b.maxY - b.minY || 1)) * 0.94;
  const centers = [];
  for (let k = 0; k < 6; k++) { g.pointOf(Math.floor(g.count * (k + 0.5) / 6), false, p2); centers.push([p2[0], p2[1]]); }
  const zooms = LIGHT ? [1, 4, 8, 16, 64] : [1, 2, 4, 8, 16, 64];
  for (const z of zooms) {
    for (let k = 0; k < (z === 1 ? 1 : LIGHT ? 3 : centers.length); k++) {
      const v = z === 1 ? { cx: (b.minX + b.maxX) / 2, cy: (b.minY + b.maxY) / 2, zoom: fit } : { cx: centers[k][0], cy: centers[k][1], zoom: fit * z };
      const r = frame(v, { settle: true });
      out.views.push({ z, k, ...r });
    }
  }
  // 拡大鏡（16 倍・4 倍・全体で、画面の右上に 1/3 の大きさ）
  const insets = [];
  for (const z of [1, 4, 16]) {
    const v = z === 1 ? { cx: (b.minX + b.maxX) / 2, cy: (b.minY + b.maxY) / 2, zoom: fit } : { cx: centers[1][0], cy: centers[1][1], zoom: fit * z };
    const s = Math.round(W / 3);
    const iv = { cx: centers[2][0], cy: centers[2][1], zoom: v.zoom * 3.5, x: W - s - 10, y: H - s - 10, s };
    if (z !== 1) { iv.cx = v.cx + 30 / v.zoom; iv.cy = v.cy - 20 / v.zoom; }
    const r = frame(v, { settle: true, inset: iv });
    insets.push({ z, ...r, insetCulled: !!rCull.cullInfo.inset?.current });
  }
  out.insets = insets;
  // 表示を変えても作り直さずに同じ絵：レイヤを半分隠す・色を 1 つ隠す・白背景
  const v16 = { cx: centers[3][0], cy: centers[3][1], zoom: fit * 16 };
  frame(v16, { settle: true });
  const startsBefore = rCull.cullInfo.main.stats.starts;
  look.layers = new Uint8Array(256).map((_, i) => (i % 2 ? 1 : 0)); setup(rFull); setup(rCull);
  out.misc.layers = frame(v16);
  hidden.add(scene.lineColor?.[0] ?? 1);
  look.palette = buildPalette(scene.colors, scene.colorGroup, hidden, DEFAULT_DISPLAY); setup(rFull); setup(rCull);
  out.misc.color = frame(v16);
  look = { bg: BACKGROUND_RGB.light, palette: buildPalette(scene.colors, scene.colorGroup, new Set(), { ...DEFAULT_DISPLAY, background: 'light' }), layers: new Uint8Array(256).fill(1) };
  setup(rFull); setup(rCull);
  out.misc.light = frame(v16);
  out.misc.rebuiltForLook = rCull.cullInfo.main.stats.starts - startsBefore;
  look = { bg: BACKGROUND_RGB.dark, palette: buildPalette(scene.colors, scene.colorGroup, new Set(), DEFAULT_DISPLAY), layers: new Uint8Array(256).fill(1) };
  setup(rFull); setup(rCull);

  // 動かしている間：こまごとに比べる（作りかけ・古い表のこまも）
  const moveSeq = (label, views) => {
    const before = { ...rCull.cullInfo.main.stats };
    let bad = 0, culledFrames = 0, fullFrames = 0, worst = 0;
    for (const v of views) {
      const r = frame(v);
      if (r.d) { bad++; worst = Math.max(worst, r.d); }
      if (r.culled) culledFrames++; else fullFrames++;
    }
    const st = rCull.cullInfo.main.stats;
    out.moves.push({ label, frames: views.length, bad, worst, culledFrames, fullFrames, starts: st.starts - before.starts, done: st.done - before.done, cancels: st.cancels - before.cancels });
  };
  const FR = LIGHT ? 12 : 40;
  const [px, py] = centers[1];
  for (const z of [16, 8, 4]) {
    moveSeq(`${z}倍で続けて移動`, Array.from({ length: FR }, (_, k) => ({ cx: px + (W * 1.5 * k / FR) / (fit * z), cy: py + (H * 0.4 * k / FR) / (fit * z), zoom: fit * z })));
  }
  moveSeq('続けて拡大縮小（4〜32倍）', Array.from({ length: FR }, (_, k) => ({ cx: px, cy: py, zoom: fit * 4 * Math.pow(8, 0.5 - 0.5 * Math.cos((k / (FR - 1)) * Math.PI * 4)) })));
  moveSeq('16倍で方向を変えて移動', Array.from({ length: FR }, (_, k) => { const a = (k / FR) * Math.PI * 2; return { cx: px + Math.cos(a) * W * 0.6 / (fit * 16), cy: py + Math.sin(a) * H * 0.6 / (fit * 16), zoom: fit * 16 }; }));
  // 画面の向きを変える（横向き）
  canvas.width = H; canvas.height = W;
  const A2 = new Uint8Array(W * H * 4), B2 = new Uint8Array(W * H * 4);
  rFull.draw(v16, DPR); gl.readPixels(0, 0, H, W, gl.RGBA, gl.UNSIGNED_BYTE, A2);
  rCull.draw(v16, DPR);
  for (let k = 0; k < 100000 && rCull.cullInfo.main.pending; k++) rCull.cullInfo.main.step(4); /* 作り終えるまで（描かずに作るだけ進める） */
  rCull.draw(v16, DPR); gl.readPixels(0, 0, H, W, gl.RGBA, gl.UNSIGNED_BYTE, B2);
  out.misc.rotate = { d: ndiff(A2, B2), culled: rCull.lastFrame.culled };
  canvas.width = W; canvas.height = H;

  const m = rCull.cullInfo.main, ins = rCull.cullInfo.inset;
  out.time = { steps: timeStats(m.stats.steps), jobs: timeStats(m.stats.jobs), insetSteps: ins ? timeStats(ins.stats.steps) : null };
  out.mem = { mainGpuMB: +(m.gpuBytes / 1e6).toFixed(2), mainCpuMB: +(m.cpuBytes / 1e6).toFixed(2), insetGpuMB: ins ? +(ins.gpuBytes / 1e6).toFixed(2) : 0, insetCpuMB: ins ? +(ins.cpuBytes / 1e6).toFixed(2) : 0, cap: m.cap, insetCap: ins?.cap ?? 0 };
  out.counts = { starts: m.stats.starts, done: m.stats.done, cancels: m.stats.cancels, tooBig: m.stats.tooBig, used: m.stats.usedFrames, full: m.stats.fullFrames };

  // 使わないとき：図面を外すと表も消える・索引を渡し直さないと作らない
  rCull.clearScene();
  out.misc.clearDrops = rCull.cullInfo.main === null;
  rCull.setScene(scene);
  rCull.draw(v16, DPR);
  out.misc.noIndexNoCull = rCull.cullInfo.main === null && !rCull.lastFrame.culled;
  rCull.setCullIndex(index, null);
  rCull.draw(v16, DPR);
  out.misc.wrongSceneNoCull = rCull.cullInfo.main === null;
  rCull.swOverride = { kCull: false, motionImage: false };
  rCull.setCullIndex(index, scene);
  rCull.draw(v16, DPR);
  out.misc.offNoCull = rCull.cullInfo.main === null && rCull.cullOff === 'off';
  // 描画面を取り上げられたら表を捨て、戻ったら作り直して同じ絵
  rCull.swOverride = { kCull: true, motionImage: false };
  rCull.draw(v16, DPR);
  const ext = gl.getExtension('WEBGL_lose_context');
  if (ext) {
    ext.loseContext();
    await new Promise((r) => setTimeout(r, 50));
    out.misc.lostDrops = rCull.cullInfo.main === null;
    ext.restoreContext();
    await new Promise((r) => setTimeout(r, 300));
    setup(rFull); setup(rCull);
    out.misc.restored = frame(v16, { settle: true });
  }
  rFull.clearScene(); rCull.clearScene();
  return out;
};

for (const f of files) {
  const key = path.basename(f);
  served.set(key, f);
  const t = Date.now();
  const r = await page.evaluate(inPage, { key, name: key, W, H, DPR, fileBase, LIGHT });
  const label = `${r.segs.toLocaleString()} 本`;
  console.log(`--- 図面（${label}、描き方 ${r.method}${r.kAllocMB ? `、K ${r.kAllocMB}MB` : ''}、索引 ${r.indexMs}ms、${Math.round((Date.now() - t) / 1000)} 秒）`);
  if (r.method !== 'k') { console.log('    K で描いていないので飛ばす'); continue; }
  if (r.noCull) { console.log(`    表を作らない図面（${r.noCull}）なので飛ばす`); continue; }
  const byZ = new Map();
  for (const v of r.views) { const e = byZ.get(v.z) ?? { n: 0, bad: 0, culled: 0, segs: [] }; e.n++; if (v.d) e.bad++; if (v.culled) e.culled++; e.segs.push(v.segs); byZ.set(v.z, e); }
  for (const [z, e] of byZ) {
    console.log(`    ${z === 1 ? '全体' : `${z}倍`}：${e.n} か所、表を使った ${e.culled}、描いた本数 ${e.segs.map((s) => (s / r.segs * 100).toFixed(1) + '%').join(' ')}`);
    check(`${label} ${z === 1 ? '全体' : `${z}倍`}：表で描いた絵が全部を描いた絵と 1 画素も違わない`, e.bad === 0, r.views.filter((v) => v.z === z && v.d).map((v) => v.d));
  }
  for (const v of r.insets) check(`${label} 拡大鏡（${v.z === 1 ? '全体' : v.z + '倍'}）：同じ絵（拡大鏡の表 ${v.insetCulled ? 'あり' : 'なし'}）`, v.d === 0, v);
  check(`${label} レイヤを隠しても同じ絵`, r.misc.layers.d === 0, r.misc.layers);
  check(`${label} 色を隠しても同じ絵`, r.misc.color.d === 0, r.misc.color);
  check(`${label} 白背景でも同じ絵`, r.misc.light.d === 0, r.misc.light);
  check(`${label} 表示（レイヤ・色・背景）を変えても表は作り直さない`, r.misc.rebuiltForLook === 0, r.misc.rebuiltForLook);
  check(`${label} 画面の向きを変えても同じ絵`, r.misc.rotate.d === 0, r.misc.rotate);
  for (const mv of r.moves) {
    console.log(`    ${mv.label}：${mv.frames} こま、表を使った ${mv.culledFrames}・全部を描いた ${mv.fullFrames}、作り始め ${mv.starts}・作り終え ${mv.done}・取りやめ ${mv.cancels}`);
    check(`${label} ${mv.label}：どのこまも全部を描いた絵と 1 画素も違わない（表が古い・作りかけのこまも）`, mv.bad === 0, mv);
  }
  console.log(`    表を作る 1 こまの時間：平均 ${r.time.steps.avg}ms・95% ${r.time.steps.p95}ms・最大 ${r.time.steps.max}ms（${r.time.steps.n} 回）`);
  console.log(`    作り直し 1 回の合計：平均 ${r.time.jobs.avg}ms・95% ${r.time.jobs.p95}ms・最大 ${r.time.jobs.max}ms（${r.time.jobs.n} 回）`);
  console.log(`    量：画面用 GPU ${r.mem.mainGpuMB}MB・本体 ${r.mem.mainCpuMB}MB（上限 ${r.mem.cap.toLocaleString()} 本）、拡大鏡用 GPU ${r.mem.insetGpuMB}MB・本体 ${r.mem.insetCpuMB}MB`);
  console.log(`    回数：${JSON.stringify(r.counts)}`);
  check(`${label} 表を作る 1 こまの時間の 95% が 6ms 以内（目標 4ms、PC の目安）`, r.time.steps.p95 <= 6, r.time.steps);
  check(`${label} 図面を外すと表を捨てる`, r.misc.clearDrops);
  check(`${label} 索引を渡されなければ作らない`, r.misc.noIndexNoCull);
  check(`${label} ほかの図面の索引は使わない`, r.misc.wrongSceneNoCull);
  check(`${label} 切り替え OFF なら作らない`, r.misc.offNoCull);
  if (r.misc.restored) {
    check(`${label} 描画面を取り上げられたら表を捨てる`, r.misc.lostDrops);
    check(`${label} 描画面が戻ったら作り直して同じ絵`, r.misc.restored.d === 0, r.misc.restored);
  }
  served.delete(key);
}

check('ページのエラーなし', errors.length === 0, errors.slice(0, 5));
console.log(failures ? `\n${failures} 件 NG` : '\nすべて OK');
await browser.close();
fileSrv.close();
await srv.close();
process.exit(failures ? 1 : 0);
