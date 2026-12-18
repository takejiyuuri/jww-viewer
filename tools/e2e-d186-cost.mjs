// D-186 ①（試作）：倍率を変える前に測った「速い 1 こま」を、全体表示で使ってしまう件の再現と直しの比べ。
// 正確な 1 こまの時間は「状態の番号と画面の大きさ」だけで覚えていて、倍率は区別しない。16 倍で表を使って速く描けた（16ms 以下が 2 回）
// あとに全体で動かすと、全体は全部の線を描くので遅いのに、最初の何こまかは正確に描いてしまう（ビルド39 の MSAA なしの 1 回目、7 こま）。
// 試作：測った 1 こまより今の表示の本数が 1.5 倍を超えて多ければ、本数の比で時間を見積もって決める（drawTune.costSegRatio）。
// 以下は元の検査の説明：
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

const srv = await startServer({ port: Number(process.env.D186_PORT ?? 5360), host: false, quiet: true });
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
  r.swOverride = { kCull: true, motionImage: true };
  r.setBackground(BACKGROUND_RGB.dark);
  r.setPalette(buildPalette(scene.colors, scene.colorGroup, new Set(), DEFAULT_DISPLAY));
  r.setLayerVisibility(new Uint8Array(256).fill(1));
  r.setScene(scene); sync();
  r.setCullIndex(index, scene);
  const out = { method: r.lineMethod.method, runs: {} };
  if (out.method !== 'k') return out;
  const b = scene.bounds;
  const fit = Math.min(W / (b.maxX - b.minX || 1), H / (b.maxY - b.minY || 1)) * 0.94;
  const cx = b.minX + (b.maxX - b.minX) * 0.45, cy = b.minY + (b.maxY - b.minY) * 0.55;
  const mx = (b.minX + b.maxX) / 2, my = (b.minY + b.maxY) / 2;
  const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
  // 16 倍で表を作り終えて、正確に 1 こま描く（表で描いた本数を見る）
  const at16 = async () => {
    const v = { cx, cy, zoom: fit * 16 };
    r.motion = false;
    r.draw(v, DPR); sync();
    for (let k = 0; k < 100000 && r.cullInfo.main?.pending; k++) r.cullInfo.main.step(4);
    for (let i = 0; i < 600 && r['costProbe']; i++) await sleep(10);
    r.draw({ ...v, cx: v.cx + 2 / v.zoom }, DPR); sync();
    for (let i = 0; i < 600 && r['costProbe']; i++) await sleep(10);
    return { segs: r.lastFrame.segs, culled: r.lastFrame.culled };
  };
  const run = async (ratio, fastMs) => {
    drawTune.costSegRatio = ratio;
    const s16 = await at16();
    // 実機の 16 倍（MSAA なし）では正確な 1 こまが 2〜6ms。PC のソフトの GPU は遅いので、その値を置いて「16 倍で速いと決めた」形にする
    r['exactCost'] = { key: r['costKey'](W, H, DPR), ms: fastMs, slow: false, n: 3, streak: 0, segs: s16.segs };
    const scaled0 = r.costScaled;
    // 全体で動かす（こまの合間に、測りかけの 1 こまの結果が返るのを待つ＝実機のこまの間隔の代わり）
    r.motion = true;
    const hows = [];
    let exactMs = 0;
    for (let k = 0; k < 10; k++) {
      const t = performance.now();
      r.draw({ cx: mx + (k * 12) / fit, cy: my, zoom: fit }, DPR); sync();
      hows.push(r.lastFrame.how);
      if (r.lastFrame.how === 'exact') exactMs += performance.now() - t;
      for (let i = 0; i < 300 && r['costProbe']; i++) await sleep(5);
    }
    r.motion = false;
    r.draw({ cx: mx + 120 / fit, cy: my, zoom: fit }, DPR); sync();
    const after = r.lastFrame.how;
    const exact = hows.filter((h) => h === 'exact').length;
    return { s16, hows: hows.join(','), exact, exactMsAvg: exact ? Math.round(exactMs / exact) : 0, after, scaled: r.costScaled - scaled0, cost: r.exactCostInfo };
  };
  out.runs.before = await run(0, 5);
  r['exactCost'] = null;
  out.runs.after = await run(1.5, 5);
  r['exactCost'] = null;
  // 本数が多くても、測った 1 こまがとても速ければ（見積もりが 24ms 未満）正確に描くまま
  out.runs.tiny = await run(1.5, 0.001);
  drawTune.costSegRatio = 1.5;
  out.all = r['segsFor']({ cx: mx, cy: my, zoom: fit }, W, H, DPR);
  r.clearScene();
  return out;
};

for (const f of files) {
  const key = path.basename(f);
  served.set(key, f);
  const t0 = Date.now();
  const o = await page.evaluate(inPage, { key, W, H, DPR, fileBase });
  console.log(`--- ${key.replace(/^.*?_/, '…_')}（${Math.round((Date.now() - t0) / 1000)} 秒）`);
  if (o.method !== 'k') { console.log('    K で描けないので飛ばした'); continue; }
  for (const [lab, x] of [['前（今のビルド39）', o.runs.before], ['試作（本数の比で見積もる）', o.runs.after], ['試作・とても速い値', o.runs.tiny]]) {
    console.log(`    ${lab}：16 倍の表 ${x.s16.culled ? 'あり' : 'なし'} ${x.s16.segs.toLocaleString()} 本 → 全体 ${o.all.toLocaleString()} 本で動かす 10 こま：${x.hows}（正確 ${x.exact}、1 こま平均 ${x.exactMsAvg}ms、見積もり ${x.scaled} 回）、止めたら ${x.after}`);
  }
  const bf = o.runs.before, af = o.runs.after, tn = o.runs.tiny;
  check('前：16 倍の速い値のまま、全体で動かした最初のこまを正確に描いてしまう（ビルド39 の 7 こまと同じ形）', bf.s16.culled && bf.exact >= 1 && bf.hows.startsWith('exact'), bf);
  check('前：何こまか測ると遅いと分かり、絵に切り替わる', bf.hows.endsWith('motion'), bf.hows);
  check('試作：最初のこまから絵（正確に描いたこま 0）', af.exact === 0, af);
  check('試作：止めたら正確な絵', af.after === 'exact', af.after);
  check('試作：測った値がとても速ければ、見積もりでも速いので最初は正確に描く（そのあと本当の時間を測って決める）', tn.hows.startsWith('exact') && tn.scaled > 0, tn);
  served.delete(key);
}

check('ページのエラーなし', errors.length === 0, errors.slice(0, 5));
console.log(failures ? `\n${failures} 件 NG` : '\nすべて OK');
await browser.close();
fileSrv.close();
await srv.close();
process.exit(failures ? 1 : 0);
