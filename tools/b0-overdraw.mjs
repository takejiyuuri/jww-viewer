// D-177 の 2-0：線を描いたとき、1 つの画素が何回塗られたか（重なり）を PC で数える（端末によらない数）。
//   node tools/b0-overdraw.mjs [図面のパス ...]
// iPhone 15 Pro Max の画面と同じ大きさ（430×932、画素の比 3 → 1290×2796）で、確かめ用の画面の「全体・4 倍・16 倍」と同じ見え方
// （全体＝画面いっぱい、4・16 倍は図面の 37% の所の線分の端）。色を全部 1/255 にして足し合わせる（縁のぼかしの画素も 1 回）。
// 図面の名前や中身は出さない（数だけ）
import { chromium } from 'playwright';
import path from 'node:path';
import fs from 'node:fs';
import http from 'node:http';
import { startServer } from './serve.mjs';

const files = process.argv.slice(2);
const CSS_W = 430, CSS_H = 932, DPR = 3;
const W = CSS_W * DPR, H = CSS_H * DPR;
const srv = await startServer({ port: 5348, host: false, quiet: true });
const browser = await chromium.launch({ args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--js-flags=--max-old-space-size=8192'] });
const page = await browser.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
const served = new Map();
const fileSrv = http.createServer((req, res) => {
  const f = served.get(decodeURIComponent((req.url ?? '').split('/').pop() ?? ''));
  if (!f) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Access-Control-Allow-Origin': '*', 'Content-Length': fs.statSync(f).size });
  fs.createReadStream(f).pipe(res);
});
await new Promise((r) => fileSrv.listen(0, '127.0.0.1', r));
const fileBase = `http://127.0.0.1:${fileSrv.address().port}/`;
await page.goto(srv.url, { waitUntil: 'networkidle' });

for (const f of files) {
  const key = path.basename(f);
  served.set(key, f);
  const t = Date.now();
  const r = await page.evaluate(async ({ key, W, H, DPR, fileBase }) => {
    const { loadDrawing } = await import('/src/formats/load.ts');
    const { lineTable, buildLimits } = await import('/src/render/builder.ts');
    const { Renderer } = await import('/src/render/renderer.ts');
    const { segsOf } = await import('/src/render/segs.ts');
    const { buildPalette, BACKGROUND_RGB, DEFAULT_DISPLAY } = await import('/src/render/theme.ts');
    localStorage.setItem('jww-viewer:dev-stage5', JSON.stringify({ kDraw: true, mDraw: true }));
    let buf = await (await fetch(`${fileBase}${encodeURIComponent(key)}`)).arrayBuffer();
    lineTable.lazy = true; buildLimits.kPlan = true; buildLimits.kMaxRows = 16384;
    const scene = (await loadDrawing(buf, key)).scene;
    buf = null;
    const canvas = document.createElement('canvas');
    canvas.width = W; canvas.height = H;
    const r = new Renderer(canvas);
    r.swOverride = { kCull: false, motionImage: false };
    r.setBackground(BACKGROUND_RGB.dark);
    r.setPalette(buildPalette(scene.colors, scene.colorGroup, new Set(), DEFAULT_DISPLAY));
    r.setLayerVisibility(new Uint8Array(256).fill(1));
    r.setScene(scene);
    const b = scene.bounds;
    const z = Math.min(W / (b.maxX - b.minX || 1), H / (b.maxY - b.minY || 1)) * 0.94;
    const g = segsOf(scene);
    const p = new Float64Array(2);
    g.pointOf(Math.floor(g.count * 0.37), false, p);
    const out = { segs: g.count, method: r.lineMethod.method, rows: [] };
    for (const m of [1, 4, 16]) {
      const v = m === 1 ? { cx: (b.minX + b.maxX) / 2, cy: (b.minY + b.maxY) / 2, zoom: z } : { cx: p[0], cy: p[1], zoom: z * m };
      out.rows.push({ m, ...r.overdraw(v, DPR) });
    }
    r.clearScene();
    return out;
  }, { key, W, H, DPR, fileBase });
  console.log(`--- 図面（${r.segs.toLocaleString()} 本、描き方 ${r.method}、${Math.round((Date.now() - t) / 1000)} 秒）`);
  for (const x of r.rows) {
    const pct = (n) => `${(n / x.pixels * 100).toFixed(1)}%`;
    const b = x.bins;
    console.log(`  ${x.m === 1 ? '全体' : `${x.m}倍`}：塗った画素 ${pct(x.painted)}、1 画素あたり 平均 ${(x.fragments / x.pixels).toFixed(2)} 回（塗った画素だけなら ${(x.fragments / Math.max(1, x.painted)).toFixed(2)} 回）`
      + `、塗った回数の分布 0回 ${pct(b[0])}・1回 ${pct(b[1])}・2回 ${pct(b[2])}・3〜4回 ${pct(b[3])}・5〜8回 ${pct(b[4])}・9〜16回 ${pct(b[5])}・17〜32回 ${pct(b[6])}・33回以上 ${pct(b[7])}`
      + `（255 回で頭打ち）`);
  }
  served.delete(key);
}
if (errors.length) console.log('ページのエラー', errors.slice(0, 3));
await browser.close();
fileSrv.close();
await srv.close();
