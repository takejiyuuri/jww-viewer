// D-186 ⑤（試作）：動かす間（B-2）に、直前の絵の外に出る所を空白でなく「全体の小さな絵」で埋める。
// 比べること：空白がどれだけ埋まるか（埋めた所が正確な絵とどれだけ似ているか）・追加の GPU の量・動かす間の 1 こまの重さ・
// 小さな絵を作る時間・止めたあとの正確な絵が今と 1 画素も違わないこと。計測・吸着は絵を使わないので変わらない（既存の検査で確かめる）。
//   node tools/e2e-d186-overview.mjs <図面.jww>...
import { chromium, devices } from 'playwright';
import path from 'node:path';
import fs from 'node:fs';
import http from 'node:http';
import { startServer } from './serve.mjs';

const files = process.argv.slice(2);
if (!files.length) { console.log('図面を渡してください'); process.exit(2); }
const W = 540, H = 810, DPR = 1.5;

const srv = await startServer({ port: Number(process.env.D186_PORT ?? 5362), host: false, quiet: true });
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

// 比べる形：[画面の何倍の大きさ, 0＝図面全体／2・4＝止めた所のまわり]
const VARIANTS = [[0, 0], [0.5, 0], [0.5, 2], [1, 2]];
const vname = ([s, a]) => (s === 0 ? '今（空白）' : a === 0 ? `図面全体の小さな絵（画面の ${s} 倍）` : `止めた所のまわり ${a}×${a} 倍の範囲の絵（画面の ${s} 倍）`);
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


const inPage = async ({ key, W, H, DPR, fileBase, VARIANTS }) => {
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
  const gl = canvas.getContext('webgl2', { antialias: true, alpha: false, depth: false, stencil: false, powerPreference: 'high-performance', preserveDrawingBuffer: true });
  const sync = () => gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4));
  const read = () => { const px = new Uint8Array(W * H * 4); gl.readPixels(0, 0, W, H, gl.RGBA, gl.UNSIGNED_BYTE, px); return px; };
  const r = new Renderer(canvas);
  r.swOverride = { kCull: true, motionImage: true };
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
  const exact = (v) => { r.motion = false; r.draw(v, DPR); sync(); for (let k = 0; k < 100000 && r.cullInfo.main?.pending; k++) r.cullInfo.main.step(4); r.draw({ ...v }, DPR); sync(); return read(); };
  // 正確な絵（比べる相手）。絵を使わない Renderer で同じ表示を描く
  const ink = (px, mask) => { let s = 0, c = 0; for (let i = 0; i < W * H; i++) { if (!mask[i]) continue; c++; const q = i * 4; s += Math.max(Math.abs(px[q] - bgc[0]), Math.abs(px[q + 1] - bgc[1]), Math.abs(px[q + 2] - bgc[2])); } return c ? s / c : 0; };
  // 8×8 画素ずつの平均の明るさで似ているか（小さな絵はぼやけるので、細かい所ではなく「何があるか」を見る）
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
  const cases = [
    ['16倍で横に半画面動かす', { cx, cy, zoom: fit * 16 }, (v) => ({ ...v, cx: v.cx + (W / 2) / v.zoom })],
    ['4倍で斜めに 1/3 画面動かす', { cx, cy, zoom: fit * 4 }, (v) => ({ ...v, cx: v.cx - (W / 3) / v.zoom, cy: v.cy + (H / 3) / v.zoom })],
    ['2倍から縮小（1.3 倍）', { cx, cy, zoom: fit * 2 }, (v) => ({ ...v, zoom: v.zoom / 1.3 })],
    ['全体で縮小（1.5 倍）', { cx: (b.minX + b.maxX) / 2, cy: (b.minY + b.maxY) / 2, zoom: fit }, (v) => ({ ...v, zoom: v.zoom / 1.5 })],
  ];
  const out = { cases: [], builds: [], bytes: 0, screenBytes: W * H * 4 };
  for (const [label, v0, move] of cases) {
    const v1 = move(v0);
    const ref = exact(v1);
    // 絵の外になる所（v1 の画素が v0 の画面の外）
    const mask = new Uint8Array(W * H); let outside = 0;
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const wx = v1.cx + (x + 0.5 - W / 2) / v1.zoom, wy = v1.cy + (y + 0.5 - H / 2) / v1.zoom;
      const px = (wx - v0.cx) * v0.zoom + W / 2, py = (wy - v0.cy) * v0.zoom + H / 2;
      if (px < 0 || py < 0 || px > W || py > H) { mask[y * W + x] = 1; outside++; }
    }
    const res = { label, outsidePct: Math.round((1000 * outside) / (W * H)) / 10, refInk: ink(ref, mask) };
    for (const [scale, around] of VARIANTS) {
      drawTune.overviewScale = scale; drawTune.overviewAround = around;
      r.motionInfo.img?.dropOverview();
      exact(v0);
      r['ovAt'] = { ...v0 };
      if (scale > 0) {
        const ok = r.buildOverview(DPR);
        // 小さな絵の中身（線がある＝背景と違う画素の割合）
        const mi = r.motionInfo.img, ow = Math.round(W * scale), oh = Math.round(H * scale);
        gl.bindFramebuffer(gl.FRAMEBUFFER, mi.overviewTarget(ow, oh));
        const op = new Uint8Array(ow * oh * 4); gl.readPixels(0, 0, ow, oh, gl.RGBA, gl.UNSIGNED_BYTE, op);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        let lit = 0; for (let i = 0; i < op.length; i += 4) if (Math.abs(op[i] - bgc[0]) > 32) lit++;
        out.builds.push({ scale, around, ok, ms: mi.ovBuilds.at(-1), bytes: mi.overviewBytes, litPct: Math.round(1000 * lit / (ow * oh)) / 10, first: [...op.slice(0, 4)] });
      }
      // 動かす間（絵を使う形にする）
      r['exactCost'] = { key: r['costKey'](W, H, DPR), ms: 100, slow: true, n: 3, streak: 0, segs: 1 };
      r.motion = true;
      const t0 = performance.now();
      for (let k = 0; k < 10; k++) { r.draw(v1, DPR); sync(); }
      const frameMs = (performance.now() - t0) / 10;
      const how = r.lastFrame.how;
      const px = read();
      r.motion = false;
      // 止めたら正確な絵（今と 1 画素も違わない）
      r.draw(v1, DPR); sync();
      const after = read();
      let diff = 0; for (let i = 0; i < after.length; i++) if (after[i] !== ref[i]) { diff++; }
      res[`s${scale}a${around}`] = { how, frameMs: Math.round(frameMs * 10) / 10, ink: Math.round(ink(px, mask) * 10) / 10, err: Math.round(coarseErr(px, ref, mask) * 10) / 10, blankErr: Math.round(coarseErr(px.map((v, i) => (i % 4 === 3 ? 255 : bgc[i % 4])), ref, mask) * 10) / 10, afterDiff: diff, afterHow: r.lastFrame.how };
    }
    res.refInk = Math.round(res.refInk * 10) / 10;
    out.cases.push(res);
  }
  drawTune.overviewScale = 0; drawTune.overviewAround = 0;
  r.clearScene();
  return out;
};

for (const f of files) {
  const key = path.basename(f);
  served.set(key, f);
  const t0 = Date.now();
  const o = await page.evaluate(inPage, { key, W, H, DPR, fileBase, VARIANTS });
  console.log(`--- ${key.replace(/^.*?_/, '…_')}（${Math.round((Date.now() - t0) / 1000)} 秒、画面 ${W}×${H}・1 枚 ${(o.screenBytes / 1e6).toFixed(2)}MB）`);
  for (const bd of o.builds.slice(0, VARIANTS.length - 1)) console.log(`    ${vname([bd.scale, bd.around])}：${(bd.bytes / 1e6).toFixed(2)}MB、作る ${bd.ms}ms、線のある画素 ${bd.litPct}%、左下 ${bd.first}`);
  for (const c of o.cases) {
    console.log(`    ${c.label}：絵の外 ${c.outsidePct}%（正確な絵の線の濃さ ${c.refInk}）`);
    for (const vv of VARIANTS) {
      const x = c[`s${vv[0]}a${vv[1]}`];
      console.log(`      ${vname(vv)}：1 こま ${x.frameMs}ms・絵の外の線の濃さ ${x.ink}・正確な絵との差（8 画素ごと）${x.err}・止めたら ${x.afterHow} 違う画素 ${x.afterDiff}`);
    }
    const xs = VARIANTS.map((vv) => c[`s${vv[0]}a${vv[1]}`]);
    check(`${c.label}：動かす間は絵（正確に描かない）`, xs.every((x) => x.how === 'motion'), c);
    check(`${c.label}：どの形でも、絵の外が空白より悪くならない（8 画素ごとの差）`, xs.every((x) => x.err <= xs[0].err + 0.5), xs.map((x) => x.err));
    check(`${c.label}：止めたら正確な絵で、どの形でも 1 画素も違わない`, xs.every((x) => x.afterHow === 'exact' && x.afterDiff === 0), c);
  }
  served.delete(key);
}

check('ページのエラーなし', errors.length === 0, errors.slice(0, 5));
console.log(failures ? `\n${failures} 件 NG` : '\nすべて OK');
await browser.close();
fileSrv.close();
await srv.close();
process.exit(failures ? 1 : 0);
