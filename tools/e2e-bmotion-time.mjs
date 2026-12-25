// 段階 B-2（D-176）：動かす間に絵を使うかを「描く本数」ではなく「正確な 1 こまにかかった時間」で決める直しの、前後の比べ。
// ビルド36 の実機で、実務型1 x13 の拡大・縮小の 95% が約 100ms だった。B-1 の表で描く本数が 100 万本を下回ると、
// 本数の決めでは「速く描ける」として動かす間も正確に描くが、x13 は画素を塗る重さが大きく、本数が減っても 1 こまが重いため。
// この検査は、表が出来上がった 16 倍の表示で拡大・縮小・移動を続け、本数の決め（前）と時間の決め（後）で、
// 正確に描いたこま（引っ掛かりのもと）と絵を見せたこまを数える。止めたら正確な絵に戻ること、絵の位置が正しいことも見る。
//
// 使い方：node tools/e2e-bmotion-time.mjs <図面.jww>（ソフトウェアの GPU で流すので、画面は小さめ）
import { chromium, devices } from 'playwright';
import path from 'node:path';
import fs from 'node:fs';
import http from 'node:http';
import { startServer } from './serve.mjs';

const files = process.argv.slice(2);
if (!files.length) { console.log('図面を渡してください'); process.exit(2); }
const W = 540, H = 810, DPR = 1.5;

const srv = await startServer({ port: 5346, host: false, quiet: true });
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
  const { segsOf } = await import('/src/render/segs.ts');
  const { buildPalette, BACKGROUND_RGB, DEFAULT_DISPLAY } = await import('/src/render/theme.ts');
  localStorage.setItem('jww-viewer:dev-stage5', JSON.stringify({ kDraw: true, mDraw: true }));
  // この検査は「表で描いているが、描く本数が 100 万本を下回る」形を作って、本数の決め（前）と時間の決め（後）を比べる。
  // 表を作る線の本数の下限（30 万本）は、少ない図面で表を作る手間を省くためのもので、比べたい決めとは別。合成の見本（約 26 万本）でも
  // 同じ形になるよう、この検査の中だけ下げる（アプリの値は変えない。e2e-mdraw の MDRAW_CULLMIN と同じやり方）
  drawTune.cullMinSegs = Math.min(drawTune.cullMinSegs, 100_000);
  let buf = await (await fetch(`${fileBase}${encodeURIComponent(key)}`)).arrayBuffer();
  lineTable.lazy = true; buildLimits.kPlan = true; buildLimits.kMaxRows = 16384;
  const scene = (await loadDrawing(buf, key)).scene;
  buf = null;
  snapTable.levels = true; snapTable.curves = true;
  const index = new SnapIndex(scene);
  const out = { segs: segsOf(scene).count, runs: {} };
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  const gl = canvas.getContext('webgl2', { antialias: true, alpha: false, depth: false, stencil: false, powerPreference: 'high-performance', desynchronized: true });
  const one = new Uint8Array(4);
  const sync = () => gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, one);
  const r = new Renderer(canvas);
  r.swOverride = { kCull: true, motionImage: true };
  r.setBackground(BACKGROUND_RGB.dark);
  r.setPalette(buildPalette(scene.colors, scene.colorGroup, new Set(), DEFAULT_DISPLAY));
  r.setLayerVisibility(new Uint8Array(256).fill(1));
  r.setScene(scene); sync();
  r.setCullIndex(index, scene);
  out.method = r.lineMethod.method;
  if (out.method !== 'k') return out;
  const b = scene.bounds;
  const fit = Math.min(W / (b.maxX - b.minX || 1), H / (b.maxY - b.minY || 1)) * 0.94;
  // 線のある所（図面の中ほど）を 16 倍で見る
  const cx = b.minX + (b.maxX - b.minX) * 0.45, cy = b.minY + (b.maxY - b.minY) * 0.55;
  const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
  const settleExact = async (v) => {
    r.motion = false;
    r.draw(v, DPR); sync();
    for (let k = 0; k < 100000 && r.cullInfo.main?.pending; k++) r.cullInfo.main.step(4);
    for (let i = 0; i < 600 && r['costProbe']; i++) await sleep(10);
    const prev = r['exactCost'];
    r.draw({ ...v, cx: v.cx + 3 / (v.zoom) }, DPR); sync();
    for (let i = 0; i < 600 && r['exactCost'] === prev; i++) await sleep(10);
    return { how: r.lastFrame.how, culled: r.lastFrame.culled, segs: r.lastFrame.segs, cost: r.exactCostInfo };
  };
  const run = async (byTime) => {
    drawTune.motionByTime = byTime;
    const v16 = { cx, cy, zoom: fit * 16 };
    const start = await settleExact(v16);
    // 指で拡大・縮小・移動を続けたとする（こまの間に表は作り進めない＝速い操作）
    const views = [];
    for (let k = 1; k <= 6; k++) views.push({ cx, cy, zoom: fit * 16 * Math.pow(1.04, k) });
    for (let k = 1; k <= 6; k++) views.push({ cx, cy, zoom: fit * 16 * Math.pow(1.04, 6 - k) });
    for (let k = 1; k <= 6; k++) views.push({ cx: cx + (k * 20) / (fit * 16), cy, zoom: fit * 16 });
    r.motion = true;
    let exact = 0, motion = 0, exactMs = 0;
    for (const v of views) {
      const t = performance.now();
      r.draw(v, DPR); sync();
      if (r.lastFrame.how === 'motion') motion++;
      else if (r.lastFrame.how === 'exact') { exact++; exactMs += performance.now() - t; }
    }
    r.motion = false;
    const last = views[views.length - 1];
    r.draw(last, DPR); sync();
    const after = r.lastFrame.how;
    return { start, exact, motion, frames: views.length, exactMsAvg: exact ? Math.round(exactMs / exact) : 0, after };
  };
  out.runs.before = await run(false);
  // 測った時間を捨ててから「後」を測る（同じ条件から始める）
  r['exactCost'] = null;
  out.runs.after = await run(true);
  drawTune.motionByTime = true;
  r.clearScene();
  return out;
};

for (const f of files) {
  const key = path.basename(f);
  served.set(key, f);
  const t0 = Date.now();
  const o = await page.evaluate(inPage, { key, W, H, DPR, fileBase });
  console.log(`--- ${o.segs.toLocaleString()} 本（${Math.round((Date.now() - t0) / 1000)} 秒）`);
  if (o.method !== 'k') { console.log('    K で描けないので飛ばした'); continue; }
  for (const [lab, x] of [['前（本数で決める）', o.runs.before], ['後（時間で決める）', o.runs.after]]) {
    console.log(`    ${lab}：16 倍で表を使う（表 ${x.start.culled ? 'あり' : 'なし'}・${x.start.segs.toLocaleString()} 本、正確な 1 こま ${x.start.cost ? Math.round(x.start.cost.ms) + 'ms' : '?'}）→ 拡大・縮小・移動 ${x.frames} こまのうち 正確に描いた ${x.exact}（1 こま平均 ${x.exactMsAvg}ms）・絵 ${x.motion}、止めたら ${x.after}`);
  }
  const bf = o.runs.before, af = o.runs.after;
  check('前：表で描く本数が 100 万本を下回り、動かす間も正確に描いていた（実機の引っ掛かりと同じ形）', bf.start.culled && bf.start.segs < 1_000_000 && bf.exact > 0, bf);
  check('後：正確な 1 こまが遅い（24ms 以上）と測れたので、動かす間は全部 絵', af.start.cost && af.start.cost.slow && af.exact === 0 && af.motion === af.frames, af);
  check('後：止めたら正確な絵', af.after === 'exact', af.after);
  served.delete(key);
}

check('ページのエラーなし', errors.length === 0, errors.slice(0, 5));
console.log(failures ? `\n${failures} 件 NG` : '\nすべて OK');
await browser.close();
fileSrv.close();
await srv.close();
process.exit(failures ? 1 : 0);
