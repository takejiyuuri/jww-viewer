// D-187 の 4：新しい方式を全部入れたとき（B-1 の表・B-2 の絵・W-2 の小さな絵・T-1 の拡大鏡の絵・I-115 の見積もり・M-2）の量と安全。
// 見ること：
//  1. 全部を作った状態で、GPU に足して持つ量（数えた量）が予算の中。表の作り直しの途中（古い表と新しい表を同時に持つ最大）も含める
//  2. 画面を回したとき（縦横が入れ替わる）：古い絵（B-2・W-2・T-1）を使わず、作り直しても予算の中
//  3. 図面を閉じた・開き直したとき：足して持つ量が 0 に戻る
//  4. 描画面を取り上げられて戻ったとき：作りかけの小さな絵をやめ、戻ったらまた作れる。拡大鏡の絵も作り直す
//  5. 絵を作れないとき（GPU に場所を取れない）：W-2・T-1 とも今の描き方に戻る（止まらない、絵が同じ）。GL のエラーが出続けるときも（D-195）
//  ※ ここで数えるのは「数えた量」。iPhone の実際のメモリは実機で測る（PC の GPU はソフトの代わりなので実メモリは比べられない）
//   node tools/e2e-d187all.mjs [図面.jww]...（引数なしなら samples/d-jitsumu2.jww）
import { chromium, devices } from 'playwright';
import path from 'node:path';
import fs from 'node:fs';
import http from 'node:http';
import { startServer } from './serve.mjs';
import { samplesDir } from './samples.mjs';

const files = process.argv.slice(2).length ? process.argv.slice(2) : [path.join(samplesDir, 'd-jitsumu2.jww')];
const W = 540, H = 810, DPR = 1.5;
const S = 211;

const srv = await startServer({ port: Number(process.env.ALL_PORT ?? 5373), host: false, quiet: true });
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

const inPage = async ({ key, W, H, DPR, S, fileBase }) => {
  const { loadDrawing } = await import('/src/formats/load.ts');
  const { lineTable, buildLimits } = await import('/src/render/builder.ts');
  const { Renderer } = await import('/src/render/renderer.ts');
  const { SnapIndex, snapTable } = await import('/src/measure/snap.ts');
  const { buildPalette, BACKGROUND_RGB, DEFAULT_DISPLAY } = await import('/src/render/theme.ts');
  localStorage.setItem('jww-viewer:dev-stage5', JSON.stringify({ kDraw: true, mDraw: true, noMsaa: true }));
  let buf = await (await fetch(`${fileBase}${encodeURIComponent(key)}`)).arrayBuffer();
  lineTable.lazy = true; buildLimits.kPlan = true; buildLimits.kMaxRows = 16384;
  const scene = (await loadDrawing(buf, key)).scene;
  buf = null;
  snapTable.levels = true; snapTable.curves = true;
  const index = new SnapIndex(scene);
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  const r = new Renderer(canvas);
  const gl = r.context;
  const sync = () => gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4));
  const all = { kCull: true, motionImage: true, magFinish: true, fineCurve: true, costBySegs: true, magTile: true, aroundImage: true };
  r.swOverride = all;
  const bgName = 'dark';
  r.setBackground(BACKGROUND_RGB[bgName]);
  r.setPalette(buildPalette(scene.colors, scene.colorGroup, new Set(), DEFAULT_DISPLAY));
  r.setLayerVisibility(new Uint8Array(256).fill(1));
  r.setScene(scene); sync();
  r.setCullIndex(index, scene);
  const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
  const b = scene.fitBounds ?? scene.bounds;
  const fit = Math.min(W / (b.maxX - b.minX || 1), H / (b.maxY - b.minY || 1)) * 0.94;
  const cx = b.minX + (b.maxX - b.minX) * 0.45, cy = b.minY + (b.maxY - b.minY) * 0.55;
  const img = () => r.motionInfo.img;
  // 止めて正確に描く（表も作り終える）
  const exact = (v) => { r.motion = false; r.draw(v, DPR); sync(); for (let k = 0; k < 200000 && r.cullInfo.main?.pending; k++) r.cullInfo.main.step(4); r.draw({ ...v }, DPR); sync(); };
  const waitAround = async () => { for (let i = 0; i < 12000 && r['aroundJob']; i++) await sleep(5); return !!img()?.aroundView?.ready; };
  const ix = Math.round(W * 0.1), iy = Math.round(H * 0.6);
  const inset = (v) => {
    const mv = { ...v, zoom: v.zoom * 3.5 };
    r.drawInset(mv, ix, iy, S, S, DPR);
    for (let k = 0; k < 200000 && r.cullInfo.inset?.pending; k++) r.cullInfo.inset.step(4);
    r.drawInset({ ...mv, cx: mv.cx + 1 / mv.zoom }, ix, iy, S, S, DPR);
    sync();
    return r.lastInset?.tile ?? null;
  };
  const bytes = () => {
    const e = r.extraBytes;
    return { ...e, sum: e.cull + e.motion + e.around + e.tile, peakSum: e.cullPeak + e.motion + e.around + e.tile };
  };
  const out = { key };
  // 1. 全部を作る：16 倍で止める→表・B-2 の絵・W-2 の小さな絵、拡大鏡→T-1 の絵。動かして止めるを数回（表の作り直しも起こす）
  const v16 = { cx, cy, zoom: fit * 16 };
  let peak = { peakSum: 0 };
  const track = () => { const x = bytes(); if (x.peakSum > peak.peakSum) peak = x; return x; };
  for (let k = 0; k < 4; k++) {
    const v = { ...v16, cx: v16.cx + (k * W * 0.6) / v16.zoom };
    exact(v);
    track();
    out.tile1 = inset(v);
    track();
    out.ready1 = await waitAround();
    track();
    // 動かす（B-2 の絵と W-2 の小さな絵で見せる）
    r.motion = true;
    r.draw({ ...v, cx: v.cx + (W * 0.3) / v.zoom }, DPR); sync();
    out.moveHow = r.lastFrame.how;
    r.motion = false;
    track();
  }
  out.all = { now: bytes(), peak, aroundFrames: img()?.around.frames ?? 0, stripMs: img()?.around.stripMs.slice(-8) ?? [], buildMs: img()?.around.buildMs.slice(-4) ?? [], tileStats: { ...r.magTStats, buildMs: undefined, reuseMs: undefined } };
  // 2. 画面を回す（縦横を入れ替える）
  const f0 = img()?.around.frames ?? 0;
  r.resize(H / DPR, W / DPR, DPR);
  r.motion = true;
  r.draw({ ...v16, cx: v16.cx + 20 / v16.zoom }, DPR); sync();
  const rotMoveHow = r.lastFrame.how;
  r.motion = false;
  const usedAfterRotate = (img()?.around.frames ?? 0) - f0;
  const vR = { ...v16, cx: v16.cx + 40 / v16.zoom };
  exact(vR);
  const tileR = inset(vR);
  const readyR = await waitAround();
  out.rotate = { usedAfterRotate, rotMoveHow, tile: tileR, ready: readyR, bytes: bytes(), size: [canvas.width, canvas.height] };
  r.resize(W / DPR, H / DPR, DPR);
  exact(v16);
  inset(v16);
  await waitAround();
  // 3. 描画面を取り上げられて戻る（小さな絵を作っている途中で）
  const lose = gl.getExtension('WEBGL_lose_context');
  out.lost = null;
  if (lose) {
    exact({ ...v16, cx: v16.cx + 60 / v16.zoom });
    for (let i = 0; i < 2000 && !(r['aroundJob'] && r['aroundJob'].strip >= 1); i++) await sleep(2);
    const began = r['aroundJob']?.strip ?? 0;
    lose.loseContext();
    await sleep(80);
    const during = { job: !!r['aroundJob'], tile: r.magTileBytes };
    lose.restoreContext();
    for (let i = 0; i < 200 && r.isLost; i++) await sleep(20);
    r.setCullIndex(index, scene);
    exact(v16);
    const tile = inset(v16);
    const ready = await waitAround();
    out.lost = { began, during, restored: !r.isLost, tile, ready, bytes: bytes() };
  }
  // 4. 絵を作れない（GPU に場所を取れない）：texStorage2D を 1 回だけ何もしないようにする（PC の GPU で実際に起きた形と同じ「足りない絵」）
  const keepTS = gl.texStorage2D.bind(gl);
  let failNext = 0;
  gl.texStorage2D = (...a) => { if (failNext > 0) { failNext--; return; } return keepTS(...a); };
  r.dropMagTile();
  failNext = 1;
  const vF = { ...v16, cx: v16.cx + 80 / v16.zoom };
  exact(vF);
  const mvF = { ...vF, zoom: vF.zoom * 3.5 };
  r.drawInset(mvF, ix, iy, S, S, DPR); sync();
  const tileFail = { tile: r.lastInset?.tile ?? null, how: r.lastInset?.how, shown: r.insetShown, fails: r.magTStats.fails, why: r.magTStats.skipWhy, bytes: r.magTileBytes };
  // 次のこまではまた作れる
  r.drawInset({ ...mvF, cx: mvF.cx + 1 / mvF.zoom }, ix, iy, S, S, DPR); sync();
  tileFail.next = r.lastInset?.tile ?? null;
  // 小さな絵：作り始め（beginAround）で場所を取れない
  img().dropAround();
  failNext = 1;
  const fa0 = img().around.failed;
  exact({ ...vF, cx: vF.cx + 3 / vF.zoom });
  const aroundOk = await waitAround();
  const aroundFail = { ready: aroundOk, failed: img().around.failed, before: fa0, job: !!r['aroundJob'], bytes: img().aroundBytes };
  // 動かしても止まらない（小さな絵なしで B-2 の絵だけ）
  r.motion = true;
  r.draw({ ...vF, cx: vF.cx + 30 / vF.zoom }, DPR); sync();
  aroundFail.moveHow = r.lastFrame.how;
  r.motion = false;
  gl.texStorage2D = keepTS;
  // 4b. GL のエラーが出続ける（getError がいつも OUT_OF_MEMORY）：D-195 で見つけた。前の誤りを読み捨てる繰り返しに上限が無く、
  // T-1・W-2 の絵を作り始める所でページが止まっていた（e2e-mdraw の「描画面が戻って K が作れない」で再現）。直す前はここから戻らない
  const keepGE = gl.getError.bind(gl);
  gl.getError = () => gl.OUT_OF_MEMORY;
  r.dropMagTile();
  img().dropAround();
  const te0 = performance.now();
  r.drawInset({ ...mvF, cx: mvF.cx + 2 / mvF.zoom }, ix, iy, S, S, DPR); sync();
  exact({ ...vF, cx: vF.cx + 5 / vF.zoom });
  const errAround = await waitAround();
  const errLoop = { ms: Math.round(performance.now() - te0), tile: r.lastInset?.tile ?? null, why: r.magTStats.skipWhy, around: errAround, failed: img().around.failed, job: !!r['aroundJob'] };
  gl.getError = keepGE;
  for (let i = 0; i < 8 && gl.getError() !== gl.NO_ERROR; i++) { /* 読み捨て */ }
  out.allocFail = { tile: tileFail, around: aroundFail, errLoop };
  // 5. 図面を閉じる：足して持つ量が 0 に
  r.clearScene(); sync();
  out.closed = bytes();
  return out;
};

for (const f of files) {
  const key = path.basename(f);
  served.set(key, f);
  const t0 = Date.now();
  const o = await page.evaluate(inPage, { key, W, H, DPR, S, fileBase });
  const mb = (x) => (x / 1e6).toFixed(2);
  console.log(`--- ${key.replace(/^.*?_/, '…_')}（${Math.round((Date.now() - t0) / 1000)} 秒）`);
  const a = o.all.peak;
  console.log(`    全部入り（数えた量、いちばん多かったとき）：表 ${mb(a.cull)}（作り直し中の最大 ${mb(a.cullPeak)}）・B-2 ${mb(a.motion)}・W-2 ${mb(a.around)}・T-1 ${mb(a.tile)} → 合計 ${mb(a.peakSum)}MB／予算 ${mb(a.budget)}MB（先に取る量 ${mb(a.reserved)}）`);
  console.log(`    T-1：最初 ${o.all.tileStats.first}・描き直し ${o.all.tileStats.rebuild}・写しただけ ${o.all.tileStats.reuse}・使えない ${o.all.tileStats.skipped}（${o.all.tileStats.skipWhy || 'なし'}）／W-2 で見せたこま ${o.all.aroundFrames}・1 回分 ${o.all.stripMs.map(Math.round).join('・')}ms・作り終えるまで ${o.all.buildMs.map(Math.round).join('・')}ms`);
  check('全部入りで、作り直しの途中も含めて予算の中', a.peakSum <= a.budget && o.all.now.peakSum <= o.all.now.budget, o.all);
  check('全部入りで W-2・T-1 とも働く', o.ready1 && o.all.tileStats.reuse > 0 && o.all.aroundFrames > 0, { ready: o.ready1, tile: o.all.tileStats, frames: o.all.aroundFrames });
  const rt = o.rotate;
  console.log(`    画面を回した（${rt.size.join('×')}）：回した直後に小さな絵を使ったこま ${rt.usedAfterRotate}（${rt.rotMoveHow}）・作り直し T-1 ${rt.tile}・W-2 ${rt.ready ? 'できた' : 'できない'}・合計 ${mb(rt.bytes.peakSum)}MB`);
  check('画面を回したら古い絵を使わず、作り直しても予算の中', rt.usedAfterRotate === 0 && rt.rotMoveHow !== 'motion' && rt.ready && (rt.tile === 'first' || rt.tile === 'rebuild' || rt.tile === 'reuse') && rt.bytes.peakSum <= rt.bytes.budget, rt);
  if (o.lost) {
    const l = o.lost;
    console.log(`    描画面を取り上げられた（小さな絵の帯 ${l.began} つ目）：取り上げ中 作りかけ ${l.during.job ? '残る' : 'やめた'}・戻ったあと T-1 ${l.tile}・W-2 ${l.ready ? 'できた' : 'できない'}`);
    check('描画面を取り上げられたら作りかけをやめ、戻ったらまた作れる', l.began >= 1 && !l.during.job && l.restored && l.ready && (l.tile === 'first' || l.tile === 'rebuild' || l.tile === 'reuse') && l.bytes.peakSum <= l.bytes.budget, l);
  }
  const tf = o.allocFail.tile, af = o.allocFail.around;
  console.log(`    T-1 の絵を作れない：${tf.how}（${tf.why}）・持つ量 ${tf.bytes}・次のこま ${tf.next}`);
  check('T-1 の絵を作れなければ今の描き方で描き、次のこまでまた作れる', tf.tile === null && tf.shown === null && tf.how !== 'reuse' && tf.bytes === 0 && tf.next === 'first', tf);
  console.log(`    W-2 の小さな絵を作れない：${af.failed}・作りかけ ${af.job ? '残る' : 'なし'}・動かしたこま ${af.moveHow}`);
  check('W-2 の小さな絵を作れなければ使わず、動かしても止まらない', !af.ready && !!af.failed && !af.job && af.bytes === 0 && af.moveHow === 'motion', af);
  const el = o.allocFail.errLoop;
  console.log(`    GL のエラーが出続ける：戻るまで ${el.ms}ms・T-1 ${el.tile}（${el.why}）・W-2 ${el.failed}`);
  check('GL のエラーが出続けても止まらず、T-1・W-2 とも絵を使わず今の描き方に戻る（D-195）', el.tile === null && !el.around && !!el.failed && !el.job, el);
  check('図面を閉じたら足して持つ量が 0', o.closed.sum === 0, o.closed);
  served.delete(key);
}

check('ページのエラーなし', errors.length === 0, errors.slice(0, 5));
console.log(failures ? `\n${failures} 件 NG` : '\nすべて OK');
await browser.close();
fileSrv.close();
await srv.close();
process.exit(failures ? 1 : 0);
