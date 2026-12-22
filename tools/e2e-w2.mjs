// W-2（D-187）：動かす間、直前の絵の外を「止めた場所のまわりの小さな絵」で埋める（aroundImage）。
// 見ること：
//  1. 空白が埋まる：止めた場所から動かしたとき、絵の外の所が正確な絵にどれだけ近いか（8×8 画素ずつの明るさの差。空白のまま＝背景）
//  2. 止めたら今と同じ正確な絵（入り・切りで 1 画素も違わない）。小さな絵は動かす間だけ
//  3. 小さな絵は止めて 0.15 秒後に 16 回に分けて作る（D-194。前は 0.4 秒後に 8 回。K の図面は線分の番号の範囲で分ける＝1 回に頂点も画素も約 1/16。K でない図面は横の帯）。
//     GPU が描き終えるのを待たない（1 回の処理の時間が、1 回分を GPU が描き終えるまでよりずっと短い）。分けて描いた絵は 1 回で描いた絵と同じ
//  4. 指が触れた・動かし始めたら作るのをやめ、作りかけの絵は使わない
//  5. 作っている途中に動かし始めたときの最初のこまの遅れ（GPU に頼み済みの 1 回分まで）を測る
//  6. 量：画面の 1/4（数えた量）。予算の中。画面の大きさ・図面が変わったら古い絵を使わない。描画面を取り上げられても止まらない
//  7. GPU の描き終わりを確かめられない（WAIT_FAILED）ときは作るのをやめ、作りかけの絵を使わない（D-188）
//   node tools/e2e-w2.mjs [図面.jww]...（引数なしなら samples/d-jitsumu2.jww）
import { chromium, devices } from 'playwright';
import path from 'node:path';
import fs from 'node:fs';
import http from 'node:http';
import { startServer } from './serve.mjs';
import { samplesDir } from './samples.mjs';

const files = process.argv.slice(2).length ? process.argv.slice(2) : [path.join(samplesDir, 'd-jitsumu2.jww')];
const W = 540, H = 810, DPR = 1.5;

const srv = await startServer({ port: Number(process.env.W2_PORT ?? 5372), host: false, quiet: true });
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
  const r = new Renderer(canvas);
  const gl = r.context;
  const sync = () => gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4));
  const read = () => { const px = new Uint8Array(W * H * 4); gl.readPixels(0, 0, W, H, gl.RGBA, gl.UNSIGNED_BYTE, px); return px; };
  const swOn = { kCull: true, motionImage: true, aroundImage: true };
  const swOff = { ...swOn, aroundImage: false };
  r.swOverride = swOn;
  const bgName = 'dark';
  r.setBackground(BACKGROUND_RGB[bgName]);
  r.setPalette(buildPalette(scene.colors, scene.colorGroup, new Set(), DEFAULT_DISPLAY));
  r.setLayerVisibility(new Uint8Array(256).fill(1));
  r.setScene(scene); sync();
  r.setCullIndex(index, scene);
  const bgc = BACKGROUND_RGB[bgName];
  const b = scene.fitBounds ?? scene.bounds;
  const fit = Math.min(W / (b.maxX - b.minX || 1), H / (b.maxY - b.minY || 1)) * 0.94;
  const cx = b.minX + (b.maxX - b.minX) * 0.45, cy = b.minY + (b.maxY - b.minY) * 0.55;
  const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
  const img = () => r.motionInfo.img;
  // 止めて正確に描く（表も作り終える）
  const exact = (v) => { r.motion = false; r.draw(v, DPR); sync(); for (let k = 0; k < 100000 && r.cullInfo.main?.pending; k++) r.cullInfo.main.step(4); r.draw({ ...v }, DPR); sync(); return read(); };
  // 小さな絵ができるまで待つ（作っている間は画面の処理を止めないので、こまの合間に待つ）
  const waitAround = async () => { for (let i = 0; i < 2000 && r['aroundJob']; i++) await sleep(5); return !!img()?.aroundView?.ready; };
  const coarseErr = (pa, pb, mask) => {
    let e = 0, n = 0;
    for (let by = 0; by + 8 <= H; by += 8) for (let bx = 0; bx + 8 <= W; bx += 8) {
      let inside = true, sa = 0, sb = 0;
      for (let y = by; y < by + 8 && inside; y++) for (let x = bx; x < bx + 8; x++) { const i = y * W + x; if (!mask[i]) { inside = false; break; } const q = i * 4; sa += pa[q] + pa[q + 1] + pa[q + 2]; sb += pb[q] + pb[q + 1] + pb[q + 2]; }
      if (!inside) continue;
      e += Math.abs(sa - sb) / (64 * 3); n++;
    }
    return n ? e / n : 0;
  };
  const slowRec = () => { r['exactCost'] = { key: r['costKey'](W, H, DPR), ms: 100, slow: true, n: 3, streak: 0, segs: 1 }; };
  const cases = [
    ['16倍で横に半画面動かす', { cx, cy, zoom: fit * 16 }, (v) => ({ ...v, cx: v.cx + (W / 2) / v.zoom })],
    ['4倍で斜めに 1/3 画面動かす', { cx, cy, zoom: fit * 4 }, (v) => ({ ...v, cx: v.cx - (W / 3) / v.zoom, cy: v.cy + (H / 3) / v.zoom })],
    ['2倍から縮小（1.3 倍）', { cx, cy, zoom: fit * 2 }, (v) => ({ ...v, zoom: v.zoom / 1.3 })],
  ];
  const out = { cases: [] };
  for (const [label, v0, move] of cases) {
    const v1 = move(v0);
    r.swOverride = swOff;
    const ref = exact(v1);
    const mask = new Uint8Array(W * H);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const wx = v1.cx + (x + 0.5 - W / 2) / v1.zoom, wy = v1.cy + (y + 0.5 - H / 2) / v1.zoom;
      const px = (wx - v0.cx) * v0.zoom + W / 2, py = (wy - v0.cy) * v0.zoom + H / 2;
      if (px < 0 || py < 0 || px > W || py > H) mask[y * W + x] = 1;
    }
    const res = { label };
    for (const on of [false, true]) {
      r.swOverride = on ? swOn : swOff;
      exact(v0);
      const ready = on ? await waitAround() : false;
      slowRec();
      r.motion = true;
      r.draw(v1, DPR); sync();
      const how = r.lastFrame.how;
      const px = read();
      r.motion = false;
      r.draw(v1, DPR); sync();
      const after = read();
      let diff = 0; for (let i = 0; i < after.length; i++) if (after[i] !== ref[i]) diff++;
      res[on ? 'on' : 'off'] = { ready, how, err: Math.round(coarseErr(px, ref, mask) * 10) / 10, afterDiff: diff, afterHow: r.lastFrame.how };
    }
    out.cases.push(res);
  }
  r.swOverride = swOn;
  // 3・5：作るときの 1 回の処理の時間、帯 1 つを GPU が描き終えるまで、作っている途中で動かし始めたときの最初のこま
  const v0 = { cx, cy, zoom: fit * 4 };
  exact(v0);
  await waitAround();
  const a = img().around;
  out.stripMs = a.stripMs.slice(-drawTune.aroundStrips);
  // 処理の時間：stepAround を包んで測る
  const keepStep = r['stepAround'].bind(r);
  const stepMs = [];
  r['stepAround'] = (gen) => { const t = performance.now(); keepStep(gen); stepMs.push(performance.now() - t); };
  exact({ ...v0, cx: v0.cx + 5 / v0.zoom });
  await waitAround();
  out.stepMs = { max: Math.max(...stepMs), n: stepMs.length };
  // 途中で動かし始める：帯 1 つを頼んだ直後に動かす
  exact({ ...v0, cx: v0.cx + 10 / v0.zoom });
  for (let i = 0; i < 400 && !(r['aroundJob'] && r['aroundJob'].strip >= 1); i++) await sleep(2);
  const began = r['aroundJob']?.strip ?? 0;
  const ab0 = a.aborted;
  slowRec();
  r.motion = true;
  let t = performance.now();
  r.draw({ ...v0, cx: v0.cx + 40 / v0.zoom }, DPR); sync();
  const firstMs = performance.now() - t;
  const firstHow = r.lastFrame.how;
  const usedPartial = a.frames;
  r.draw({ ...v0, cx: v0.cx + 60 / v0.zoom }, DPR); sync();
  out.cancel = { began, job: !!r['aroundJob'], aborted: a.aborted - ab0, ready: img().aroundView?.ready ?? false, firstMs, firstHow, framesUsedWhileAborted: a.frames - usedPartial };
  // 比べ：頼み済みの帯が無いときの動かすこま
  t = performance.now();
  r.draw({ ...v0, cx: v0.cx + 80 / v0.zoom }, DPR); sync();
  out.cancel.plainMs = performance.now() - t;
  r.stepAround = keepStep;
  r['stepAround'] = keepStep;
  r.motion = false;
  r.cancelAround();
  // 7（D-188）：GPU の描き終わりを確かめられない（clientWaitSync が WAIT_FAILED）とき：やめて、作りかけの絵を使わない
  {
    const keepWait = gl.clientWaitSync.bind(gl);
    let failOnce = true;
    gl.clientWaitSync = (s, f, t) => { const st = keepWait(s, f, t); if (failOnce && st !== gl.TIMEOUT_EXPIRED) { failOnce = false; return gl.WAIT_FAILED; } return st; };
    const vW = { ...v0, cx: v0.cx + 120 / v0.zoom };
    const wf0 = a.waitFailed, ab0w = a.aborted;
    exact(vW);
    for (let i = 0; i < 2000 && r['aroundJob']; i++) await sleep(5);
    gl.clientWaitSync = keepWait;
    const wf = { waitFailed: a.waitFailed - wf0, aborted: a.aborted - ab0w, job: !!r['aroundJob'], ready: img().aroundView?.ready ?? false, failed: a.failed };
    // 動かす：小さな絵は使わない（B-2 の絵だけ）。止めたら正確な絵（切りと 1 画素も違わない）
    const vM = { ...vW, cx: vW.cx + (W / 2) / vW.zoom };
    const f0w = a.frames;
    slowRec();
    r.motion = true;
    r.draw(vM, DPR); sync();
    wf.moveHow = r.lastFrame.how;
    wf.usedAround = a.frames - f0w;
    r.motion = false;
    r.draw(vM, DPR); sync();
    const afterW = read();
    r.cancelAround();
    r.swOverride = swOff;
    const refW = exact(vM);
    r.swOverride = swOn;
    let dW = 0; for (let i = 0; i < refW.length; i++) if (afterW[i] !== refW[i]) dW++;
    wf.afterDiff = dW;
    // 次に止めたときは、ふつうに作れる
    exact({ ...vW, cx: vW.cx + 3 / vW.zoom });
    wf.nextReady = await waitAround();
    out.waitFailed = wf;
  }
  // 6：量と予算、画面の大きさ・図面が変わったとき
  exact(v0);
  await waitAround();
  out.bytes = { around: img().aroundBytes, screen: W * H * 4, extra: r.extraBytes };
  // 分けて描いた小さな絵が、1 回で描いた小さな絵と同じか（線分を番号の範囲で分けて順に描いている）
  const readAround = () => {
    const aw = Math.max(1, Math.round(W * 0.5)), ah = Math.max(1, Math.round(H * 0.5));
    gl.bindFramebuffer(gl.FRAMEBUFFER, img().aroundTarget);
    const px = new Uint8Array(aw * ah * 4);
    gl.readPixels(0, 0, aw, ah, gl.RGBA, gl.UNSIGNED_BYTE, px);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    return px;
  };
  const split = readAround();
  const keepN = drawTune.aroundStrips;
  out.split = { n: keepN, k: !!r['kLines'] };
  drawTune.aroundStrips = 1;
  img().dropAround();
  exact(v0);
  await waitAround();
  const whole = readAround();
  drawTune.aroundStrips = keepN;
  let sd = 0; for (let i = 0; i < whole.length; i++) if (whole[i] !== split[i]) sd++;
  out.split.diff = sd; out.split.len = whole.length;
  out.split.ink = (() => { let n = 0; for (let i = 0; i < whole.length; i += 4) if (whole[i] !== bgc[0] || whole[i + 1] !== bgc[1] || whole[i + 2] !== bgc[2]) n++; return n; })();
  r.resize(W / DPR, (H - 3) / DPR, DPR);
  slowRec();
  r.motion = true;
  const f0 = img()?.around.frames ?? 0;
  r.draw({ ...v0, cx: v0.cx + 30 / v0.zoom }, DPR); sync();
  out.resize = { how: r.lastFrame.how, used: (img()?.around.frames ?? 0) - f0 };
  r.motion = false;
  r.resize(W / DPR, H / DPR, DPR);
  exact(v0);
  await waitAround();
  r.setScene(scene); sync();
  r.setCullIndex(index, scene);
  out.scene = { around: img()?.aroundBytes ?? 0, job: !!r['aroundJob'] };
  // 描画面を取り上げられる（作っている途中）
  exact(v0);
  for (let i = 0; i < 400 && !(r['aroundJob'] && r['aroundJob'].strip >= 1); i++) await sleep(2);
  const lose = gl.getExtension('WEBGL_lose_context');
  out.lost = null;
  if (lose) {
    lose.loseContext();
    await sleep(60);
    const jobAfterLost = !!r['aroundJob'];
    lose.restoreContext();
    for (let i = 0; i < 100 && r.isLost; i++) await sleep(20);
    r.setCullIndex(index, scene);
    exact(v0);
    const ok = await waitAround();
    out.lost = { jobAfterLost, restored: !r.isLost, ready: ok };
  }
  r.clearScene();
  return out;
};

for (const f of files) {
  const key = path.basename(f);
  served.set(key, f);
  const t0 = Date.now();
  const o = await page.evaluate(inPage, { key, W, H, DPR, fileBase });
  console.log(`--- ${key.replace(/^.*?_/, '…_')}（${Math.round((Date.now() - t0) / 1000)} 秒）`);
  for (const c of o.cases) {
    console.log(`    ${c.label}：絵の外と正確な絵の差 空白のまま ${c.off.err} → W-2 ${c.on.err}（${c.on.how}）・止めたあと 入り ${c.on.afterDiff} / 切り ${c.off.afterDiff} 画素違う`);
    check(`${c.label}：W-2 で絵の外が正確な絵に近くなる`, c.on.ready && c.on.how === 'motion' && c.on.err < c.off.err, c);
    check(`${c.label}：止めたら今と同じ正確な絵（1 画素も違わない）`, c.on.afterDiff === 0 && c.off.afterDiff === 0 && c.on.afterHow === 'exact', c);
  }
  console.log(`    帯 1 つを GPU が描き終えるまで：${o.stripMs.map((x) => Math.round(x)).join('・')}ms／1 回の処理（頼むだけ）最大 ${o.stepMs.max.toFixed(1)}ms（${o.stepMs.n} 回）`);
  check('作るときに GPU を待たない（1 回の処理は帯 1 つの描き終わりよりずっと短い）', o.stepMs.max < Math.max(...o.stripMs) / 2 || o.stepMs.max < 8, o);
  const cn = o.cancel;
  console.log(`    作っている途中（帯 ${cn.began} つ頼んだ）で動かした：やめた ${cn.aborted}・最初のこま ${cn.firstMs.toFixed(0)}ms（${cn.firstHow}）・頼み済みの無いこま ${cn.plainMs.toFixed(0)}ms`);
  check('動かし始めたら作るのをやめ、作りかけの絵は使わない', cn.began >= 1 && !cn.job && cn.aborted === 1 && !cn.ready && cn.framesUsedWhileAborted === 0, cn);
  const bt = o.bytes;
  console.log(`    量（数えた量）：小さな絵 ${(bt.around / 1e6).toFixed(2)}MB（画面 1 枚 ${(bt.screen / 1e6).toFixed(2)}MB の ${(bt.around / bt.screen).toFixed(2)}）・B-2 ${(bt.extra.motion / 1e6).toFixed(2)}・表 最大 ${(bt.extra.cullPeak / 1e6).toFixed(1)}・予算の残り ${(bt.extra.budget / 1e6).toFixed(1)}MB`);
  const wf = o.waitFailed;
  console.log(`    描き終わりを確かめられない（WAIT_FAILED）：やめた ${wf.waitFailed}・作りかけ ${wf.job ? '残る' : 'なし'}・使える ${wf.ready}・動かしたこま ${wf.moveHow}（小さな絵を使ったこま ${wf.usedAround}）・止めたあと 切りとの違い ${wf.afterDiff} 画素・次に止めたら ${wf.nextReady ? '作れた' : '作れない'}（${wf.failed}）`);
  check('WAIT_FAILED のときは作るのをやめ、作りかけの絵を使わず、止めたら今と同じ正確な絵。次はまた作れる', wf.waitFailed === 1 && !wf.job && !wf.ready && wf.usedAround === 0 && wf.moveHow === 'motion' && wf.afterDiff === 0 && wf.nextReady && /WAIT_FAILED/.test(wf.failed ?? ''), wf);
  const sp = o.split;
  console.log(`    小さな絵を ${sp.n} 回に分けて描く（${sp.k ? '線分の番号で分ける' : '横の帯で分ける'}）：1 回で描いた絵との違い ${sp.diff} / ${sp.len}（線のある画素 ${sp.ink}）`);
  check('分けて描いた小さな絵は 1 回で描いた絵と同じ', sp.diff === 0 && sp.ink > 0, sp);
  check('小さな絵は画面の 1/4 の量で、予算の中', Math.abs(bt.around / bt.screen - 0.25) < 0.01 && bt.around + bt.extra.motion + bt.extra.cullPeak + bt.extra.tile <= bt.extra.budget, bt);
  check('画面の大きさが変わったら古い小さな絵を使わない', o.resize.used === 0, o.resize);
  check('図面を開き直したら小さな絵を捨てる', o.scene.around === 0 && !o.scene.job, o.scene);
  if (o.lost) check('作っている途中で描画面を取り上げられても止まらず、戻ったらまた作れる', !o.lost.jobAfterLost && o.lost.restored && o.lost.ready, o.lost);
  served.delete(key);
}

check('ページのエラーなし', errors.length === 0, errors.slice(0, 5));
console.log(failures ? `\n${failures} 件 NG` : '\nすべて OK');
await browser.close();
fileSrv.close();
await srv.close();
process.exit(failures ? 1 : 0);
