// 段階 B-2（D-170）：動かす間は直前の正確な絵をずらして見せ、止めたら正確に描く（render/motion.ts）を、ブラウザで確かめる。
//   node tools/e2e-bmotion.mjs [図面のパス ...]   （無ければ samples/ の .jww すべて）
// 1. 同じ表示（止めたまま、計測で指を動かしている間など）は写しをそのまま置き、正確に描いた絵と 1 画素も違わない
// 2. 動かしている間は写しをずらして見せる：ちょうど整数の画素だけずらしたときは、重なる所が正確な絵と同じ・空いた所は背景色。
//    拡大・縮小のときのぼやけ（正確な絵との違い）と、空く所の割合を記録する
// 3. 止めたら（motion を外す）正確な絵に戻る（全部を描いた絵と 1 画素も違わない）
// 4. レイヤ・色・背景・画面の大きさ・図面が変わったら写しを使わない（古い絵を出さない）
// 5. 切り替え OFF・確かめ用の描画面では使わない。描画面を取り上げられたら作り直す
// 6. アプリで指で動かすと、動かす間は絵、離すと正確な絵（文字の画面と計測の札はふだんどおり）
// 図面の名前や中身は結果に出さない（数と時間だけ）
import { chromium, devices } from 'playwright';
import path from 'node:path';
import fs from 'node:fs';
import http from 'node:http';
import { startServer } from './serve.mjs';
import { sampleFiles } from './samples.mjs';

const files = process.argv.slice(2).length ? process.argv.slice(2) : sampleFiles();
const W = 720, H = 1080, DPR = 2;

const srv = await startServer({ port: 5344, host: false, quiet: true });
const browser = await chromium.launch({ args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--js-flags=--max-old-space-size=8192'] });
const context = await browser.newContext({ ...devices['iPhone 14 Pro'], hasTouch: true });
const page = await context.newPage();
const errors = [];
page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));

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
  const { key, name, W, H, DPR, fileBase } = arg;
  const { loadDrawing } = await import('/src/formats/load.ts');
  const { lineTable, buildLimits } = await import('/src/render/builder.ts');
  const { Renderer, drawTune } = await import('/src/render/renderer.ts');
  const { segsOf } = await import('/src/render/segs.ts');
  const { buildPalette, BACKGROUND_RGB, DEFAULT_DISPLAY } = await import('/src/render/theme.ts');
  localStorage.setItem('jww-viewer:dev-stage5', JSON.stringify({ kDraw: true, mDraw: true }));
  // 1〜5 は本数で決める形で確かめる（時間で決める形は 6 で確かめる）
  drawTune.motionByTime = false;
  drawTune.motionMinSegs = 0;
  let buf = await (await fetch(`${fileBase}${encodeURIComponent(key)}`)).arrayBuffer();
  lineTable.lazy = true; buildLimits.kPlan = true; buildLimits.kMaxRows = 16384;
  const scene = (await loadDrawing(buf, name)).scene;
  buf = null;
  const out = { name, segs: segsOf(scene).count, r: {} };
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  const gl = canvas.getContext('webgl2', { antialias: true, alpha: false, depth: false, stencil: false, powerPreference: 'high-performance', desynchronized: true });
  let look = { bg: BACKGROUND_RGB.dark, palette: buildPalette(scene.colors, scene.colorGroup, new Set(), DEFAULT_DISPLAY), layers: new Uint8Array(256).fill(1) };
  const setup = (r) => { r.setBackground(look.bg); r.setPalette(look.palette); r.setLayerVisibility(look.layers); };
  const rFull = new Renderer(canvas); rFull.swOverride = { kCull: false, motionImage: false };
  const rM = new Renderer(canvas); rM.swOverride = { kCull: false, motionImage: true };
  setup(rFull); setup(rM);
  rFull.setScene(scene); rM.setScene(scene);
  const A = new Uint8Array(W * H * 4), B = new Uint8Array(W * H * 4);
  const read = (into) => gl.readPixels(0, 0, canvas.width, canvas.height, gl.RGBA, gl.UNSIGNED_BYTE, into);
  const ndiff = (a, c) => { let d = 0; for (let q = 0; q < a.length; q += 4) if (a[q] !== c[q] || a[q + 1] !== c[q + 1] || a[q + 2] !== c[q + 2]) d++; return d; };
  const isBg = (a, q) => a[q] === look.bg[0] && a[q + 1] === look.bg[1] && a[q + 2] === look.bg[2];
  const b = scene.bounds;
  const fit = Math.min(W / (b.maxX - b.minX || 1), H / (b.maxY - b.minY || 1)) * 0.94;
  const v0 = { cx: (b.minX + b.maxX) / 2, cy: (b.minY + b.maxY) / 2, zoom: fit };
  const full = (v) => { rFull.draw(v, DPR); read(A); };
  const mDraw = (v) => { rM.draw(v, DPR); read(B); return rM.lastFrame.how; };

  // 1. 正確に描く → 同じ表示は写しを置く
  full(v0);
  rM.motion = false;
  const h0 = mDraw(v0);
  const h1 = mDraw(v0);
  out.r.same = { first: h0, second: h1, d: ndiff(A, B) };
  // 2. 整数の画素だけずらす（右へ 37・上へ 23 デバイス画素）
  rM.motion = true;
  const dx = 37, dy = 23;
  const vs = { cx: v0.cx - dx / fit, cy: v0.cy - dy / fit, zoom: fit };
  full(vs);
  const h2 = mDraw(vs);
  // 重なる所（写しの中）は同じ、外は背景色。写しは v0 の絵なので、vs では右へ dx・上へ dy ずれて見える
  let inDiff = 0, outNotBg = 0, outN = 0;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const q = (y * W + x) * 4;
    const inside = x >= dx && y >= dy;
    if (inside) { if (A[q] !== B[q] || A[q + 1] !== B[q + 1] || A[q + 2] !== B[q + 2]) inDiff++; }
    else { outN++; if (!isBg(B, q)) outNotBg++; }
  }
  out.r.shift = { how: h2, inDiff, outNotBg, outN, outFrac: +(outN / (W * H) * 100).toFixed(1) };
  // 拡大（1.5 倍）・縮小（0.7 倍）：ぼやけ（正確な絵と色が 48 より離れた画素）と空く所
  const blur = (k, shift) => {
    const v = { cx: v0.cx + shift / fit, cy: v0.cy, zoom: fit * k };
    full(v);
    const how = mDraw(v);
    let lit = 0, far = 0, blank = 0;
    for (let q = 0; q < A.length; q += 4) {
      const litA = !isBg(A, q);
      if (litA) lit++;
      if (Math.max(Math.abs(A[q] - B[q]), Math.abs(A[q + 1] - B[q + 1]), Math.abs(A[q + 2] - B[q + 2])) > 48) far++;
    }
    // 空く所（写しの外）：縮小すると周り、移動すると片側
    const kk = 1 / k;
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const sx = (x - W / 2) * kk + W / 2 + shift, sy = (y - H / 2) * kk + H / 2;
      if (sx < 0 || sy < 0 || sx > W || sy > H) blank++;
    }
    return { how, k, litPct: +(lit / (W * H) * 100).toFixed(2), farPct: +(far / (W * H) * 100).toFixed(2), blankPct: +(blank / (W * H) * 100).toFixed(1) };
  };
  out.r.zoomIn = blur(1.5, 0);
  out.r.zoomOut = blur(0.7, 0);
  out.r.pan = blur(1, 120);
  // 3. 止めた → 正確な絵
  rM.motion = false;
  const vEnd = { cx: v0.cx + 120 / fit, cy: v0.cy, zoom: fit };
  full(vEnd);
  out.r.settle = { how: mDraw(vEnd), d: ndiff(A, B) };
  // 4. 状態が変わったら写しを使わない
  const changed = (label, change) => {
    change();
    full(vEnd);
    const how = mDraw(vEnd);
    return { label, how, d: ndiff(A, B) };
  };
  out.r.changes = [
    changed('レイヤ', () => { look.layers = new Uint8Array(256).map((_, i) => (i % 2)); setup(rFull); setup(rM); }),
    changed('色', () => { look.palette = buildPalette(scene.colors, scene.colorGroup, new Set([scene.lineColor?.[0] ?? 1]), DEFAULT_DISPLAY); setup(rFull); setup(rM); }),
    changed('背景', () => { look = { bg: BACKGROUND_RGB.light, palette: buildPalette(scene.colors, scene.colorGroup, new Set(), { ...DEFAULT_DISPLAY, background: 'light' }), layers: new Uint8Array(256).fill(1) }; setup(rFull); setup(rM); }),
    changed('画素の比', () => { rM.draw(vEnd, 3); rFull.draw(vEnd, 3); }),
  ];
  // 画面の大きさが変わった（向き）：同じ表示でも写しを使わない
  canvas.width = H; canvas.height = W;
  rM.resize(H / DPR, W / DPR, DPR);
  const A2 = new Uint8Array(W * H * 4), B2 = new Uint8Array(W * H * 4);
  rFull.draw(vEnd, DPR); gl.readPixels(0, 0, H, W, gl.RGBA, gl.UNSIGNED_BYTE, A2);
  rM.draw(vEnd, DPR); gl.readPixels(0, 0, H, W, gl.RGBA, gl.UNSIGNED_BYTE, B2);
  out.r.resize = { how: rM.lastFrame.how, d: ndiff(A2, B2) };
  canvas.width = W; canvas.height = H; rM.resize(W / DPR, H / DPR, DPR);
  // 動かしている間でも、表示が速く描ける（線分が少ない）ときは正確に描く
  drawTune.motionMinSegs = out.segs + 1;
  rM.motion = true;
  rM.draw(v0, DPR);
  const vFast = { cx: v0.cx + 50 / fit, cy: v0.cy, zoom: fit };
  out.r.fastExact = rM.draw(vFast, DPR) ?? rM.lastFrame.how;
  out.r.fastExact = rM.lastFrame.how;
  drawTune.motionMinSegs = 0;
  rM.motion = false;
  // 量
  const mi = rM.motionInfo;
  out.r.mem = { gpuMB: mi.img ? +(mi.img.gpuBytes / 1e6).toFixed(2) : 0, stats: mi.img?.stats ?? null, off: mi.off };
  // 5. 切り替え OFF・確かめ用の描画面
  rM.swOverride = { kCull: false, motionImage: false };
  rM.motion = true;
  rM.draw(v0, DPR); rM.draw(vs, DPR);
  out.r.off = { how: rM.lastFrame.how, off: rM.motionInfo.off };
  const rC = new Renderer(canvas, { check: true }); rC.swOverride = { kCull: false, motionImage: true };
  setup(rC); rC.setScene(scene); rC.motion = true; rC.draw(v0, DPR); rC.draw(vs, DPR);
  out.r.check = { how: rC.lastFrame.how, off: rC.motionInfo.off };
  rC.clearScene();
  // 描画面を取り上げられて戻る
  rM.swOverride = { kCull: false, motionImage: true };
  rM.motion = false;
  rM.draw(v0, DPR);
  const ext = gl.getExtension('WEBGL_lose_context');
  if (ext) {
    ext.loseContext();
    await new Promise((r) => setTimeout(r, 50));
    out.r.lostDrop = rM.motionInfo.img === null;
    out.r.lostCost = rM.exactCostInfo === null;
    ext.restoreContext();
    await new Promise((r) => setTimeout(r, 300));
    setup(rFull); setup(rM);
    full(v0);
    const ha = mDraw(v0), hb = mDraw(v0);
    out.r.restored = { first: ha, second: hb, d: ndiff(A, B) };
  }
  // 6. D-176：動かす間に絵を使うかを、正確な 1 こまを GPU が描き終えるまでの時間で決める
  {
    const T = { ...drawTune };
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    // 測りかけが終わるのを待ってから描き、その 1 こまの時間が残るまで待つ
    const measure = async (v) => {
      for (let i = 0; i < 600 && rM['costProbe']; i++) await sleep(10);
      const prev = rM['exactCost'];
      rM.draw(v, DPR);
      for (let i = 0; i < 600 && rM['exactCost'] === prev; i++) await sleep(10);
      return rM['exactCost'] === prev ? null : rM.exactCostInfo;
    };
    const at = (px) => ({ cx: v0.cx + px / fit, cy: v0.cy, zoom: fit });
    drawTune.motionByTime = true;
    // (a) 本数の決めなら「正確に描く」でも、時間が遅ければ絵を使う
    drawTune.motionMinSegs = out.segs + 1; drawTune.motionSlowMs = 0; drawTune.motionFastMs = -1;
    rM.motion = false;
    const c1 = await measure(at(11));
    rM.motion = true; rM.draw(at(31), DPR);
    const slowHow = rM.lastFrame.how;
    // (b) 本数の決めなら「絵」でも、時間が速ければ正確に描く
    drawTune.motionMinSegs = 0; drawTune.motionSlowMs = 1e9; drawTune.motionFastMs = 1e9;
    rM.motion = false;
    // 前の値と別に、初めて測った値で決める形にする（同じ状態のまま変えるには 2 回続く必要があるため。それは (c) で確かめる）
    rM['exactCost'] = null;
    const c2 = await measure(at(53));
    rM.motion = true; rM.draw(at(71), DPR);
    const fastHow = rM.lastFrame.how;
    // (c) 行ったり来たりしない：24ms 以上で絵、16ms 以下でだけ戻す
    drawTune.motionSlowMs = 24; drawTune.motionFastMs = 16;
    const key = rM['costKey'](W, H, DPR);
    // 1 回だけの揺れでは変えない（D-177）：反対側の値が 2 回続いたときだけ変える
    rM['exactCost'] = null;
    const seq = [30, 20, 10, 20, 30, 17, 10, 10].map((ms) => { rM['noteExactCost'](key, ms); return rM.exactCostInfo.slow; });
    rM['exactCost'] = null;
    const seqFast = [10, 30, 10, 30, 30, 20, 12].map((ms) => { rM['noteExactCost'](key, ms); return rM.exactCostInfo.slow; });
    // ゆらぎ（12〜28ms の乱れ）：速い・遅いどちらから始めても、2 回続かなければ変わらない
    let rs = 7; const rnd = () => { rs = (rs * 1103515245 + 12345) & 0x7fffffff; return rs / 0x7fffffff; };
    const jitter = (startMs) => { rM['exactCost'] = null; rM['noteExactCost'](key, startMs); const first = rM.exactCostInfo.slow; let flips = 0, prev = first;
      for (let i = 0; i < 200; i++) { const ms = 20 + (rnd() - 0.5) * 6; rM['noteExactCost'](key, i % 37 === 5 ? (first ? 12 : 30) : ms); const now = rM.exactCostInfo.slow; if (now !== prev) flips++; prev = now; }
      return flips; };
    const jitterFlips = [jitter(10), jitter(40)];
    // (d) 状態や画面の大きさが変わったら、前の時間は使わず本数で決める
    rM['noteExactCost'](key, 500);
    drawTune.motionMinSegs = out.segs + 1;
    const before = rM['motionWanted'](out.segs, W, H, DPR);
    rM.setBackground(look.bg);
    const afterSerial = rM['motionWanted'](out.segs, W, H, DPR);
    const k2 = rM['costKey'](W, H, DPR);
    rM['noteExactCost'](k2, 500);
    const afterResize = rM['motionWanted'](out.segs, H, W, DPR);
    const afterDpr = rM['motionWanted'](out.segs, W, H, DPR + 1);
    // (e) D-177：測れないとき（GPU の印を置けない・2 秒たっても描き終わりが分からない）は値を残さず、本数の決めのまま
    for (let i = 0; i < 600 && rM['costProbe']; i++) await sleep(10);
    const glx = rM.context;
    const keepFence = glx.fenceSync, keepParam = glx.getSyncParameter;
    rM['exactCost'] = null;
    const fails0 = rM.costFails;
    glx.fenceSync = () => null;
    rM.motion = false; rM.draw(at(91), DPR);
    glx.fenceSync = keepFence;
    const noFence = { cost: rM['exactCost'], fails: rM.costFails - fails0, probe: rM['costProbe'] };
    glx.getSyncParameter = function (sy, pn) { return pn === glx.SYNC_STATUS ? glx.UNSIGNALED : keepParam.call(glx, sy, pn); };
    rM.draw(at(97), DPR);
    for (let i = 0; i < 400 && rM['costProbe']; i++) await sleep(10);
    glx.getSyncParameter = keepParam;
    const timeout = { cost: rM['exactCost'], fails: rM.costFails - fails0, probe: rM['costProbe'] };
    drawTune.motionMinSegs = out.segs + 1;
    const unmeasuredBySegs = [rM['motionWanted'](out.segs, W, H, DPR), rM['motionWanted'](out.segs + 1, W, H, DPR)];
    // (f) 別の図面に替えたら（同じ図面を積み直しても）前の時間は使わない
    rM['noteExactCost'](rM['costKey'](W, H, DPR), 500);
    const beforeScene = rM['motionWanted'](out.segs, W, H, DPR);
    rM.clearScene(); rM.setScene(scene);
    const afterScene = rM['motionWanted'](out.segs, W, H, DPR);
    // (g) 小さい図面：測る前は本数（100 万本未満なら正確）、速く描けると測れたら正確のまま
    drawTune.motionMinSegs = 1_000_000;
    rM['exactCost'] = null;
    const small = [rM['motionWanted'](50000, W, H, DPR)];
    rM['noteExactCost'](rM['costKey'](W, H, DPR), 3);
    small.push(rM['motionWanted'](50000, W, H, DPR));
    for (const ms of [3, 4, 30, 3, 5]) rM['noteExactCost'](rM['costKey'](W, H, DPR), ms);
    small.push(rM['motionWanted'](50000, W, H, DPR));
    Object.assign(drawTune, T);
    drawTune.motionByTime = false;
    rM.motion = false;
    out.r.byTime = { c1, slowHow, c2, fastHow, seq, seqFast, jitterFlips, before, afterSerial, afterResize, afterDpr, noFence, timeout, unmeasuredBySegs, beforeScene, afterScene, small };
  }
  rFull.clearScene(); rM.clearScene();
  return out;
};

for (const f of files) {
  const key = path.basename(f);
  served.set(key, f);
  const r = await page.evaluate(inPage, { key, name: key, W, H, DPR, fileBase });
  const label = `${r.segs.toLocaleString()} 本`;
  const x = r.r;
  console.log(`--- 図面（${label}）`);
  check(`${label} 同じ表示は写しを置き、正確な絵と 1 画素も違わない`, x.same.first === 'exact' && x.same.second === 'same' && x.same.d === 0, x.same);
  check(`${label} 整数の画素だけ動かすと、重なる所は正確な絵とほぼ同じ（違う画素 ${x.shift.inDiff}＝単精度の丸め分、0.1% 以内）・空いた所は背景色（空き ${x.shift.outFrac}%）`, x.shift.how === 'motion' && x.shift.inDiff <= (W - 37) * (H - 23) * 0.001 && x.shift.outNotBg === 0, x.shift);
  for (const [lab, v] of [['拡大 1.5 倍', x.zoomIn], ['縮小 0.7 倍', x.zoomOut], ['120 画素の移動', x.pan]]) {
    console.log(`    ${lab}：写しをずらして見せた（${v.how}）、正確な絵と大きく違う画素 ${v.farPct}%（線のある画素 ${v.litPct}%）、空く所 ${v.blankPct}%`);
    check(`${label} ${lab}：動かす間は写しを使う`, v.how === 'motion', v);
  }
  check(`${label} 止めたら正確な絵（全部を描いた絵と 1 画素も違わない）`, x.settle.how === 'exact' && x.settle.d === 0, x.settle);
  for (const c of x.changes) check(`${label} ${c.label}を変えたら写しを使わず正確に描く`, c.how === 'exact' && c.d === 0, c);
  check(`${label} 画面の大きさが変わったら写しを使わない`, x.resize.how === 'exact' && x.resize.d === 0, x.resize);
  check(`${label} 速く描ける表示では、動かす間も正確に描く`, x.fastExact === 'exact', x.fastExact);
  console.log(`    量：写しの絵 GPU ${x.mem.gpuMB}MB、${JSON.stringify(x.mem.stats)}`);
  check(`${label} 切り替え OFF なら使わない`, x.off.how === 'exact' && x.off.off === 'off', x.off);
  check(`${label} 確かめ用の描画面では使わない`, x.check.how === 'exact', x.check);
  {
    const t = x.byTime;
    console.log(`    時間で決める：正確な 1 こま ${t.c1 ? Math.round(t.c1.ms) : '?'}ms／${t.c2 ? Math.round(t.c2.ms) : '?'}ms を測った、行ったり来たり ${t.seq.join(',')}`);
    check(`${label} 時間で決める：正確な 1 こまの時間を、描き終わりを待たずに測れる`, !!t.c1 && !!t.c2 && t.c1.ms > 0 && t.c2.ms > 0, t);
    check(`${label} 時間で決める：本数が少なくても、正確に描くのが遅ければ動かす間は絵`, t.slowHow === 'motion', t);
    check(`${label} 時間で決める：本数が多くても、正確に描くのが速ければ動かす間も正確に描く`, t.fastHow === 'exact', t);
    check(`${label} 時間で決める：24ms 以上で絵、16ms 以下でだけ正確に戻す（あいだは前の決めのまま、反対側が 2 回続いたときだけ変える）`, JSON.stringify(t.seq) === JSON.stringify([true, true, true, true, true, true, true, false]), t.seq);
    check(`${label} 時間で決める：速い側からも、遅い値が 2 回続いたときだけ絵に変える`, JSON.stringify(t.seqFast) === JSON.stringify([false, false, false, false, true, true, true]), t.seqFast);
    check(`${label} 時間で決める：測った値の揺れ（17〜23ms・ときどき 1 回だけ反対側）では切り替わらない`, t.jitterFlips[0] === 0 && t.jitterFlips[1] === 0, t.jitterFlips);
    check(`${label} 時間で決める：GPU の印を置けないときは値を残さない（本数の決めのまま）`, t.noFence.cost === null && t.noFence.fails === 1 && t.noFence.probe === null, t.noFence);
    check(`${label} 時間で決める：2 秒たっても描き終わりが分からないときは値を残さない`, t.timeout.cost === null && t.timeout.fails === 2 && t.timeout.probe === null, t.timeout);
    check(`${label} 時間で決める：測れていなければ本数で決める（100 万本などの線を境に）`, t.unmeasuredBySegs[0] === false && t.unmeasuredBySegs[1] === true, t.unmeasuredBySegs);
    check(`${label} 時間で決める：図面を替えたら（積み直しても）前の時間は使わない`, t.beforeScene === true && t.afterScene === false, t);
    check(`${label} 時間で決める：小さい図面は測る前も、速いと測れた後も（1 回だけ遅くても）動かす間は正確に描く`, t.small.every((x) => x === false), t.small);
    check(`${label} 時間で決める：レイヤ・色・背景などが変わったら前の時間は使わない`, t.before === true && t.afterSerial === false, t);
    check(`${label} 時間で決める：画面の大きさ・画素の比が変わったら前の時間は使わない`, t.afterResize === false && t.afterDpr === false, t);
  }
  if (x.restored) {
    check(`${label} 描画面を取り上げられたら写しを捨てる`, x.lostDrop);
    check(`${label} 描画面を取り上げられたら、測った時間も捨てる`, x.lostCost, x.lostCost);
    check(`${label} 戻ったら正確に描いてから写しを使う`, x.restored.first === 'exact' && x.restored.second === 'same' && x.restored.d === 0, x.restored);
  }
  served.delete(key);
}

// 6. アプリで指で動かす（切り替えを入れて図面を開き、ドラッグする）。
//    いちばん小さい図面で行う（ソフトウェアの GPU では 100MB 級の 1 こまに数秒かかり、指の動きが長押し扱いになるため。
//    大きい図面での動きは上の 1〜5 で描く側を確かめている）
{
  const f = [...files].sort((a, b) => fs.statSync(a).size - fs.statSync(b).size)[0];
  const key = path.basename(f);
  served.set(key, f);
  await page.evaluate(() => localStorage.setItem('jww-viewer:dev-stage5', JSON.stringify({ kDraw: true, mDraw: true, kCull: true, motionImage: true })));
  await page.reload({ waitUntil: 'networkidle' });
  await page.evaluate(async () => { const { drawTune } = await import('/src/render/renderer.ts'); drawTune.motionMinSegs = 0; drawTune.motionByTime = false; });
  await page.setInputFiles('#file', f);
  const opened = await page.evaluate(async () => {
    const app = window.__jww;
    if (!app) return { error: 'アプリが見つからない' };
    for (let i = 0; i < 600 && !app.scene; i++) await new Promise((r) => setTimeout(r, 100));
    await new Promise((r) => setTimeout(r, 500));
    return { ok: !!app.scene, method: app.renderer.lineMethod.method };
  });
  if (opened.error || !opened.ok) {
    console.log('    アプリの確かめは飛ばした（アプリの受け口が見つからない）', JSON.stringify(opened));
  } else {
    const vp = page.viewportSize();
    const cx = Math.round(vp.width / 2), cy = Math.round(vp.height / 2);
    // パソコンが混んで指の動きの間が空くと、アプリは「指を止めた」と見て正確な絵に戻す（S-1：120ms。決めたとおりの動き）。
    // 動きが届いた時刻をアプリの画面の側で控え、止めたと見なす時間を超えて空いた回だけ、2 回までやり直す。空いていないのに正確な絵が出たら NG
    const SETTLE_MS = 120;
    await page.evaluate(() => {
      window.__moves = [];
      document.getElementById('stage').addEventListener('pointermove', () => window.__moves.push(performance.now()), true);
    });
    const drag = async (n, sign) => {
      for (let tries = 1; ; tries++) {
        const seen = [];
        await page.evaluate(() => { window.__moves.length = 0; });
        await page.mouse.move(cx, cy);
        await page.mouse.down();
        for (let k = 1; k <= n; k++) {
          // 1 回目で 8 画素を超えて動かす（長押しにしない）
          await page.mouse.move(cx + sign * k * 12, cy + sign * k * 8);
          await page.waitForTimeout(40);
          seen.push(await page.evaluate(() => {
            const m = window.__moves, now = performance.now();
            const near = [...m.slice(-2), now];
            return { how: window.__jww.renderer.lastFrame.how, gap: Math.round(Math.max(...near.slice(1).map((t, i) => t - near[i]))) };
          }));
        }
        await page.mouse.up();
        await page.waitForTimeout(250);
        const off = seen.slice(1).filter((x) => x.how !== 'motion');
        if (tries < 3 && off.length && off.every((x) => x.how === 'exact' && x.gap >= SETTLE_MS)) {
          console.log(`    指の動きの間が空いた（${off.map((x) => `${x.gap}ms`).join('、')}）ので、やり直す`);
          continue;
        }
        return seen.map((x) => x.how);
      }
    };
    const hows = await drag(8, 1);
    const after = await page.evaluate(() => (window.__jww).renderer.lastFrame.how);
    console.log(`    アプリでドラッグ：動かす間 ${hows.join(',')}、離したあと ${after}`);
    check('アプリ：指で動かす間は写しをずらして見せる', hows.slice(1).every((h) => h === 'motion'), hows);
    check('アプリ：指を離したら正確な絵', after === 'exact', after);

    // 6b. D-176：アプリでも時間で決める（本数の決めなら正確に描く設定で、時間が遅いと決まれば絵を使う）
    {
      await page.evaluate(async () => { const { drawTune } = await import('/src/render/renderer.ts'); drawTune.motionByTime = true; drawTune.motionMinSegs = 1e12; drawTune.motionSlowMs = 0; drawTune.motionFastMs = -1; });
      await page.mouse.move(cx, cy); await page.mouse.down(); await page.mouse.move(cx + 14, cy + 9); await page.mouse.up();
      await page.waitForTimeout(400);
      const hows2 = await drag(5, -1);
      const after2 = await page.evaluate(() => ({ how: (window.__jww).renderer.lastFrame.how, cost: (window.__jww).renderer.exactCostInfo }));
      console.log(`    アプリ（時間で決める）：動かす間 ${hows2.join(',')}、離したあと ${after2.how}、正確な 1 こま ${after2.cost ? Math.round(after2.cost.ms) + 'ms' : '?'}`);
      check('アプリ（時間で決める）：正確に描くのが遅いと決まれば、本数が少なくても動かす間は絵', hows2.slice(1).every((h) => h === 'motion') && !!after2.cost, hows2);
      check('アプリ（時間で決める）：指を離したら正確な絵', after2.how === 'exact', after2);
      await page.evaluate(async () => { const { drawTune } = await import('/src/render/renderer.ts'); drawTune.motionByTime = false; drawTune.motionMinSegs = 0; drawTune.motionSlowMs = 24; drawTune.motionFastMs = 16; });
    }

    // 7. D-173：動かす間の絵（近似）が出ている間に、計測・吸着・属性・レイヤ選択をしない（動かした直後にすぐタップしたときも）。
    //    指の操作は 1 回の evaluate の中で続けて送る（間にこまを挟まない＝いちばん速いタップ）。
    //    点を置く・選ぶ・吸着先を出す関数が呼ばれた瞬間に、画面に出ているのがどちらの絵かを書き留める
    await page.evaluate(() => {
      const app = window.__jww;
      const r = app.renderer;
      window.__acts = [];
      for (const fn of ['addPoint', 'movePoint', 'select', 'pickLayerAt', 'setOrigin', 'updateHold']) {
        const orig = app[fn].bind(app);
        app[fn] = (...a) => { window.__acts.push({ fn, how: r.lastFrame.how, motion: r.motion }); return orig(...a); };
      }
    });
    const quick = async (mode, scenario, x0, y0, tx, ty) => {
      await page.waitForTimeout(350);
      return page.evaluate(async ({ scenario, x0, y0, tx, ty }) => {
        const app = window.__jww;
        const r = app.renderer;
        const stage = document.getElementById('stage');
        const frame = () => new Promise((res) => requestAnimationFrame(() => requestAnimationFrame(res)));
        const ev = (type, x, y) => stage.dispatchEvent(new PointerEvent(type, { pointerId: 41, isPrimary: true, pointerType: 'touch', clientX: x, clientY: y, bubbles: true, cancelable: true }));
        window.__acts.length = 0;
        const n0 = app.points.length;
        let before = '';
        let atDown = '';
        let expect = null;
        if (scenario === 'drag') {
          // 動かして（1 回目で 8 画素を超える）、近似の絵が出ている所で指を離し、すぐ別の所をタップする
          ev('pointerdown', x0, y0);
          for (let k = 1; k <= 4; k++) { ev('pointermove', x0 + k * 12, y0 + k * 8); await frame(); }
          before = r.lastFrame.how;
          ev('pointerup', x0 + 48, y0 + 32);
          ev('pointerdown', tx, ty);
          atDown = r.lastFrame.how;
          expect = app.snapFor(tx, ty, null);
          ev('pointerup', tx, ty);
        } else if (scenario === 'wheel') {
          // ホイールで拡大して、近似の絵が出ている所ですぐタップする
          stage.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, clientX: x0, clientY: y0, bubbles: true, cancelable: true }));
          await frame();
          before = r.lastFrame.how;
          ev('pointerdown', tx, ty);
          atDown = r.lastFrame.how;
          expect = app.snapFor(tx, ty, null);
          ev('pointerup', tx, ty);
        } else {
          // 指を少しずつ（8 画素以内）動かし続け、近似の絵が出ている間に長押しになる。そのまま離す
          ev('pointerdown', x0, y0);
          let k = 0;
          // 1 画素ずつ 6 回まで（合わせて 8 画素以内なので長押しは消えない）
          while (k < 6 && !app.holding) { k++; ev('pointermove', x0 + k, y0); await frame(); if (!app.holding) before = r.lastFrame.how; await new Promise((res) => setTimeout(res, 30)); }
          for (let i = 0; i < 40 && !app.holding; i++) await new Promise((res) => setTimeout(res, 10));
          atDown = app.holding ? 'holding' : 'not-holding';
          await frame();
          const holdFrame = r.lastFrame.how;
          ev('pointerup', x0 + k, y0);
          atDown += '/' + holdFrame;
        }
        await frame();
        const acts = window.__acts.slice();
        let pointOk = null;
        if (app.points.length > n0 && scenario !== 'hold') {
          const p = app.points[app.points.length - 1];
          const q = expect;
          pointOk = !!q && Math.abs(p.x - q.x) < 1e-9 * Math.max(1, Math.abs(q.x)) && Math.abs(p.y - q.y) < 1e-9 * Math.max(1, Math.abs(q.y));
        }
        return { before, atDown, acts, added: app.points.length - n0, pointOk, after: r.lastFrame.how };
      }, { scenario, x0, y0, tx, ty });
    };
    const want = { measure: ['addPoint'], inspect: ['select'], layer: ['pickLayerAt'] };
    const modes = [['measure', '#btn-tool-measure', '計測'], ['inspect', '#btn-tool-inspect', '属性'], ['layer', '#btn-layers', 'レイヤ選択']];
    let spot = 0;
    for (const [mode, btn, jp] of modes) {
      await page.click(btn);
      await page.waitForTimeout(300);
      for (const [scenario, sj] of [['drag', '動かしてすぐタップ'], ['wheel', 'ホイールで拡大してすぐタップ'], ['hold', '少し動かしながら長押し']]) {
        spot++;
        const x0 = Math.round(vp.width * (0.3 + 0.05 * (spot % 4))), y0 = Math.round(vp.height * 0.25);
        const tx = Math.round(vp.width * (0.25 + 0.04 * spot)), ty = Math.round(vp.height * (0.2 + 0.02 * (spot % 5)));
        const v = await quick(mode, scenario, x0, y0, tx, ty);
        const acts = v.acts.map((a) => `${a.fn}:${a.how}`).join(' ');
        console.log(`    ${jp}・${sj}：前 ${v.before}、触れた瞬間 ${v.atDown}、呼ばれた操作 [${acts}]、点 +${v.added}${v.pointOk === null ? '' : v.pointOk ? '（吸着先と同じ）' : '（吸着先と違う）'}`);
        check(`アプリ ${jp}・${sj}：前提として近似の絵が出ていた`, v.before === 'motion', v.before);
        check(`アプリ ${jp}・${sj}：近似の絵の間に操作が行われない`, v.acts.every((a) => a.how !== 'motion' && !a.motion), v.acts);
        if (scenario !== 'hold') {
          // same は、前に正確に描いた絵をそのまま置いたもの（正確な絵）
          check(`アプリ ${jp}・${sj}：触れた瞬間に正確な絵になっている`, v.atDown === 'exact' || v.atDown === 'same', v.atDown);
          const did = v.acts.some((a) => want[mode].includes(a.fn));
          check(`アプリ ${jp}・${sj}：タップの操作そのものは行われる`, did || (mode === 'measure' && v.added === 0), v.acts);
        } else {
          check(`アプリ ${jp}・${sj}：長押しになり、そのとき正確な絵`, v.atDown === 'holding/exact' || v.atDown === 'holding/same', v.atDown);
          check(`アプリ ${jp}・${sj}：長押しの吸着先・選びは正確な絵のときに出す`, v.acts.some((a) => a.fn === 'updateHold'), v.acts);
        }
        if (v.pointOk !== null) check(`アプリ ${jp}・${sj}：置いた点は正確な吸着先と同じ`, v.pointOk, v);
      }
      if (mode === 'layer') await page.click(btn);
    }
  }
  served.delete(key);
}

check('ページのエラーなし', errors.length === 0, errors.slice(0, 5));
console.log(failures ? `\n${failures} 件 NG` : '\nすべて OK');
await browser.close();
fileSrv.close();
await srv.close();
process.exit(failures ? 1 : 0);
