// D-186 ④（試作）：全体表示での計測（拡大鏡）を速くする。拡大鏡の正確な絵を、拡大鏡の縦横 2〜3 倍の範囲で 1 回描いて取っておき、
// 指がその範囲の中にいる間は 1 画素ずつ写すだけにする（拡大・縮小しない＝近似の絵ではない。写す位置を 1 画素単位に丸めるだけ）。
// 比べること：こまの重さ（全部の線で描くこまの数）・描き直しの回数・追加の GPU の量・拡大鏡の絵が今と同じか（丸めが 0 のとき 1 画素も違わない）。
// MSAA なし（F-3）の描画面で比べる（取っておく絵は MSAA なしの絵のため）。
// MAG_LIGHT=1：100MB 級用。画面全体は描かず（計測中の画面は B-2 の写しなので）拡大鏡だけ、16 こま、画素に合う位置だけで比べる。
//   node tools/e2e-d186-magtile.mjs <図面.jww>...
import { chromium, devices } from 'playwright';
import path from 'node:path';
import fs from 'node:fs';
import http from 'node:http';
import { startServer } from './serve.mjs';

const files = process.argv.slice(2);
if (!files.length) { console.log('図面を渡してください'); process.exit(2); }
const W = 540, H = 810, DPR = 1.5;

const srv = await startServer({ port: Number(process.env.D186_PORT ?? 5363), host: false, quiet: true });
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



const inPage = async ({ key, W, H, DPR, fileBase, light }) => {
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
  const gl = canvas.getContext('webgl2', { antialias: false, alpha: false, depth: false, stencil: false, preserveDrawingBuffer: true });
  const sync = () => gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4));
  const r = new Renderer(canvas);
  r.swOverride = { kCull: true, motionImage: true, magFinish: true };
  r.setBackground(BACKGROUND_RGB.dark);
  r.setPalette(buildPalette(scene.colors, scene.colorGroup, new Set(), DEFAULT_DISPLAY));
  r.setLayerVisibility(new Uint8Array(256).fill(1));
  r.setScene(scene); sync();
  r.setCullIndex(index, scene);
  const b = scene.fitBounds ?? scene.bounds;
  const fit = Math.min(W / (b.maxX - b.minX || 1), H / (b.maxY - b.minY || 1)) * 0.94;
  const S = Math.round(234 * DPR * 0.6), ix = W - S - 10, iy = H - S - 10, MAG = 3.5;
  const v0 = { cx: (b.minX + b.maxX) / 2, cy: (b.minY + b.maxY) / 2, zoom: fit };
  const read = () => { const px = new Uint8Array(S * S * 4); gl.readPixels(ix, iy, S, S, gl.RGBA, gl.UNSIGNED_BYTE, px); return px; };
  // 指の通り道（拡大鏡の中心、図面座標）。1 こまに CSS 画素で step 動かす。snap なら拡大鏡の 1 デバイス画素の整数倍に合わせる
  const path = (step, n, snap) => {
    const out = []; const iz = fit * MAG;
    let x = v0.cx - (W * 0.1) / fit, y = v0.cy;
    for (let k = 0; k < n; k++) {
      x += (step * DPR) / fit * Math.cos(k / 9); y += (step * DPR) / fit * Math.sin(k / 7) * 0.6;
      out.push(snap ? { cx: Math.round(x * iz) / iz, cy: Math.round(y * iz) / iz } : { cx: x, cy: y });
    }
    return out;
  };
  const run = async (tile, pts, compare) => {
    drawTune.magTile = tile;
    r.dropMagTile();
    Object.assign(r.magTStats, { reuse: 0, builds: 0, buildMs: [], maxRound: 0 });
    r.motion = false;
    r.draw(v0, DPR); sync();
    const ms = [], hows = [], imgs = [], built = [];
    for (const p of pts) {
      const b0 = r.magTStats.builds;
      const t0 = performance.now();
      if (!light) r.draw(v0, DPR);
      r.drawInset({ cx: p.cx, cy: p.cy, zoom: fit * MAG }, ix, iy, S, S, DPR);
      sync();
      ms.push(performance.now() - t0);
      hows.push(r.lastInset.how);
      built.push(r.magTStats.builds > b0);
      if (compare) imgs.push(read());
    }
    const st = { ...r.magTStats, bytes: r.magTileBytes };
    return { ms, hows, imgs, st, built };
  };
  const sum = (a) => a.reduce((x, y) => x + y, 0);
  const out = { S, rows: [] };
  const N = light ? 16 : 40;
  for (const [label, step, n] of [['ゆっくり（1 こま 2 CSS 画素）', 2, N], ['ふつう（1 こま 6 CSS 画素）', 6, N]]) {
    for (const snap of (light ? [true] : [true, false])) {
      const pts = path(step, n, snap);
      const base = await run(0, pts, true);
      const row = { label: label + (snap ? '・拡大鏡の画素に合う位置' : '・半端な位置'), base: { avg: sum(base.ms) / n, how: base.hows.join(',').slice(0, 80) } };
      for (const tile of [2, 3]) {
        const t = await run(tile, pts, true);
        let diffFrames = 0, diffPx = 0, diffMax = 0;
        for (let k = 0; k < n; k++) { let d = 0; const a = base.imgs[k], c = t.imgs[k]; for (let i = 0; i < a.length; i += 4) { const m = Math.max(Math.abs(a[i] - c[i]), Math.abs(a[i + 1] - c[i + 1]), Math.abs(a[i + 2] - c[i + 2])); if (m) { d++; diffMax = Math.max(diffMax, m); } } if (d) diffFrames++; diffPx = Math.max(diffPx, d); }
        const bm = t.ms.filter((_, k) => t.built[k]), rm = t.ms.filter((_, k) => !t.built[k]);
        row['t' + tile] = { avg: sum(t.ms) / n, builds: t.st.builds, reuse: t.st.reuse, buildAvg: bm.length ? sum(bm) / bm.length : 0, reuseAvg: rm.length ? sum(rm) / rm.length : 0, diffMax, maxRound: t.st.maxRound, bytes: t.st.bytes, diffFrames, diffPxMaxPct: (100 * diffPx) / (S * S) };
      }
      out.rows.push(row);
    }
  }
  drawTune.magTile = 0;
  r.dropMagTile();
  r.clearScene();
  return out;
};

for (const f of files) {
  const key = path.basename(f);
  served.set(key, f);
  const t0 = Date.now();
  const o = await page.evaluate(inPage, { key, W, H, DPR, fileBase, light: !!process.env.MAG_LIGHT });
  console.log(`--- ${key.replace(/^.*?_/, '…_')}（${Math.round((Date.now() - t0) / 1000)} 秒、全体表示・拡大鏡 ${o.S}×${o.S}・3.5 倍、MSAA なし）`);
  for (const r of o.rows) {
    console.log(`    ${r.label}：今 1 こま平均 ${r.base.avg.toFixed(0)}ms（${r.base.how}…）`);
    for (const tile of [2, 3]) {
      const x = r['t' + tile];
      console.log(`      使い回し（拡大鏡の ${tile} 倍の範囲、${(x.bytes / 1e6).toFixed(2)}MB）：1 こま平均 ${x.avg.toFixed(0)}ms・描き直し ${x.builds} 回（そのこま平均 ${x.buildAvg.toFixed(0)}ms）・写しただけ ${x.reuse}（平均 ${x.reuseAvg.toFixed(0)}ms）・丸め最大 ${x.maxRound.toFixed(2)} 画素・今と違うこま ${x.diffFrames}（1 こまで最大 ${x.diffPxMaxPct.toFixed(2)}% の画素、色の差 最大 ${x.diffMax}）`);
    }
    const t2 = r.t2, t3 = r.t3;
    check(`${r.label}：使い回しで、全部の線で描くこま（描き直し）がこまの数より少ない`, t2.builds < (process.env.MAG_LIGHT ? 16 : 40) && t3.builds <= t2.builds, { t2: t2.builds, t3: t3.builds });
    check(`${r.label}：1 こま平均が今より軽い`, t2.avg < r.base.avg && t3.avg < r.base.avg, { base: r.base.avg, t2: t2.avg, t3: t3.avg });
    if (/合う位置/.test(r.label)) check(`${r.label}：拡大鏡の絵は今とほぼ同じ（丸め 0、違う画素は 1 こまで 0.1% 未満）`, [t2, t3].every((x) => x.maxRound < 1e-6 && x.diffPxMaxPct < 0.1), { t2: [t2.maxRound, t2.diffPxMaxPct, t2.diffMax], t3: [t3.maxRound, t3.diffPxMaxPct, t3.diffMax] });
    else check(`${r.label}：写す位置の丸めは 0.5 デバイス画素以内`, t2.maxRound <= 0.5 && t3.maxRound <= 0.5, { t2: t2.maxRound, t3: t3.maxRound });
  }
  served.delete(key);
}

check('ページのエラーなし', errors.length === 0, errors.slice(0, 5));
console.log(failures ? `\n${failures} 件 NG` : '\nすべて OK');
await browser.close();
fileSrv.close();
await srv.close();
process.exit(failures ? 1 : 0);
