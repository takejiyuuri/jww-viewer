// 段階 A-2（D-159）：製品の K（円・円弧を GPU で描く、render/kdraw.ts）を、ブラウザで描いて画素で確かめる。
//   node tools/e2e-kdraw.mjs [図面のパス ...]   （無ければ samples/ の .jww すべて）
// 1. 製品の K（Renderer の中の KLines）と、iPhone で確かめた試作（proto/kpull2.ts の KPull2Drawer）が 1 画素も違わない
//    （全体・曲線のまわりを 4 段階の拡大〈最大はアプリの最大＝画面の幅 0.02mm〉・拡大鏡・レイヤを隠したとき・白背景の単色と色を隠したとき）
// 2. 倍精度の見本（見ている所を原点に移してから単精度にした線分。円は元の式から）と、今の描き方・K の差。K が今の描き方より見本から離れないこと
// 3. 使わないとき（切り替え OFF・円の線分を持つ形・1km 超・シェーダが作れない・GPU のメモリ不足）は、今の描き方と 1 画素も違わず、
//    理由が残り、作りかけのテクスチャを残さない
// 4. 描画面を取り上げられて戻ったとき、K を作り直して同じ絵になる
// 5. アプリで開発用の切り替え（{"kDraw":true}）を入れて図面を開くと、K で描かれ、記録に k-on が残り、切ると今の描き方に戻る
// 図面の名前や中身は結果に出さない（数と時間だけ）
import { chromium, devices } from 'playwright';
import path from 'node:path';
import fs from 'node:fs';
import http from 'node:http';
import { startServer, projectRoot as root } from './serve.mjs';
import { sampleFiles } from './samples.mjs';

const files = sampleFiles();
const W = 720, H = 1080, DPR = 2;

const srv = await startServer({ port: 5341, host: false, quiet: true });
// 100MB 級の図面は、ページの中に 2 つの形（線分を持つ・持たない）を同時に持つので、JS のメモリの上限を上げる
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

// 図面のバイト列は、検査だけの小さな配信（別の口）から渡す（アプリの配信には入れない）。
// Playwright の route で返すと、100MB 級ではブラウザとのやりとりの上限を超えてブラウザが閉じるため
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

/**
 * ページの中で 1 枚の図面を調べる。arg: { key, name, W, H, DPR, fileBase }
 * 返すのは数だけ（画素の差の数・使った描き方・理由）
 */
const inPage = async (arg) => {
  const { key, name, W, H, DPR, fileBase } = arg;
  const { loadDrawing } = await import('/src/formats/load.ts');
  const { lineTable } = await import('/src/render/builder.ts');
  const { Renderer } = await import('/src/render/renderer.ts');
  const { KPull2Drawer } = await import('/src/proto/kpull2.ts');
  const { buildPalette, BACKGROUND_RGB, DEFAULT_DISPLAY } = await import('/src/render/theme.ts');
  const { kFarCheck } = await import('/src/render/kdraw.ts');
  const DEV = 'jww-viewer:dev-stage5';
  // 円の細かい描き直し（D-182 案 A）はとても大きく拡大したときの絵を変えるので、K の表と試作の比べでは切る（確かめは e2e-i114）
  const setK = (on) => localStorage.setItem(DEV, JSON.stringify({ kDraw: on, fineCurve: false }));
  let buf = await (await fetch(`${fileBase}${encodeURIComponent(key)}`)).arrayBuffer();
  const load = async (lazy) => {
    lineTable.lazy = lazy;
    try { return (await loadDrawing(buf.slice(0), name)).scene; } finally { lineTable.lazy = true; }
  };
  const on = await load(true);
  const off = await load(false);
  buf = null;
  const out = { name, segs: on.segCount ?? on.linePos.length / 4, far: kFarCheck(on).far, views: [], fallback: {} };

  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  const gl = canvas.getContext('webgl2', { antialias: true, alpha: false, depth: false, stencil: false, powerPreference: 'high-performance', desynchronized: true });
  const one = new Uint8Array(4);
  const sync = () => gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, one);
  let look = { bg: BACKGROUND_RGB.dark, palette: buildPalette(on.colors, on.colorGroup, new Set(), DEFAULT_DISPLAY), layers: new Uint8Array(256).fill(1) };
  const setup = (r) => { r.setBackground(look.bg); r.setPalette(look.palette); r.setLayerVisibility(look.layers); };

  // 製品の K（切り替え ON）・今の描き方（OFF）は、ふだんの描画と同じ Renderer（確かめ用でない）で
  setK(true);
  const rK = new Renderer(canvas);
  setup(rK);
  let t = performance.now();
  rK.setScene(on); sync();
  out.kSendMs = Math.round(performance.now() - t);
  out.method = rK.lineMethod.method;
  out.kFallback = rK.lineMethod.fallback ?? null;
  const st = rK.lineMethod.stats;
  if (st) {
    out.stats = { curves: st.curves, lines: st.lines, anchors: st.anchors, gpuMB: +((st.gpuBytes.order + st.gpuBytes.lines + st.gpuBytes.curves) / 1e6).toFixed(1), nowMB: +(st.nowBytes / 1e6).toFixed(1), allocMB: +(st.allocBytes / 1e6).toFixed(1), tempMB: +(st.tempBytes / 1e6).toFixed(1), buildMs: Math.round(st.buildMs) };
  }
  setK(false);
  const rNow = new Renderer(canvas);
  setup(rNow);
  t = performance.now();
  rNow.setScene(on); sync();
  out.nowSendMs = Math.round(performance.now() - t);
  out.nowMethod = rNow.lineMethod.method + '/' + rNow.lineMethod.fallback;
  // 試作（線分を持つ形から作る。製品と同じ設定：持たない円を全部 K、目印 100mm、小さな円も目印）
  const rP = new Renderer(canvas, { check: true });
  setup(rP);
  const noLines = { ...off, linePos: new Float32Array(0), lineColor: new Uint16Array(0), lineLayer: new Uint8Array(0), lineStyle: new Uint8Array(0), lineDist: new Float32Array(0), lineSnap: new Uint8Array(0), lineEntity: new Uint32Array(0) };
  rP.setScene(noLines);
  const p = new KPull2Drawer(gl, rP, off, { anchorL: 100, smallR: 0, bigRadius: 1e9, minSegs: 1 });
  rP.lineHook = (view, w, h, d, ws, x, y) => p.draw(view, d, ws, [x, y, w, h]);
  // 倍精度の見本（kcheck2 と同じ作り方）
  const rRef = new Renderer(canvas, { check: true });
  setup(rRef);
  const set = p.set;
  const firsts = Array.from(set.first);
  const arcAt = (i) => {
    let lo = 0, hi = firsts.length - 1, f = -1;
    while (lo <= hi) { const mid = (lo + hi) >> 1; if (firsts[mid] <= i) { f = mid; lo = mid + 1; } else hi = mid - 1; }
    return f >= 0 && i < set.first[f] + set.segs[f] ? f : -1;
  };
  const b = on.bounds;
  const maxAbs = Math.max(Math.abs(b.minX), Math.abs(b.maxX), Math.abs(b.minY), Math.abs(b.maxY));
  const selPad = maxAbs * 2 ** -22;
  const refScene = (v) => {
    const hw = (W / v.zoom) * 0.75 + selPad, hh = (H / v.zoom) * 0.75 + selPad;
    const lp = off.linePos, n = off.lineColor.length;
    const keep = [];
    for (let i = 0; i < n; i++) {
      const a0 = lp[i * 4], a1 = lp[i * 4 + 1], a2 = lp[i * 4 + 2], a3 = lp[i * 4 + 3];
      if (Math.max(a0, a2) < v.cx - hw || Math.min(a0, a2) > v.cx + hw || Math.max(a1, a3) < v.cy - hh || Math.min(a1, a3) > v.cy + hh) continue;
      keep.push(i);
    }
    const m = keep.length;
    const pos = new Float32Array(m * 4), col = new Uint16Array(m), lay = new Uint8Array(m), sty = new Uint8Array(m), dis = new Float32Array(m);
    keep.forEach((i, k) => {
      const j = arcAt(i);
      if (j < 0) {
        pos.set([lp[i * 4] - v.cx, lp[i * 4 + 1] - v.cy, lp[i * 4 + 2] - v.cx, lp[i * 4 + 3] - v.cy], k * 4);
      } else {
        const e = set.exact.subarray(j * 8, j * 8 + 8);
        const nn = set.segs[j], s = i - set.first[j];
        const t0 = e[6] + (e[7] * s) / nn, t1 = e[6] + (e[7] * (s + 1)) / nn;
        pos.set([
          e[0] - v.cx + e[2] * Math.cos(t0) + e[4] * Math.sin(t0), e[1] - v.cy + e[3] * Math.cos(t0) + e[5] * Math.sin(t0),
          e[0] - v.cx + e[2] * Math.cos(t1) + e[4] * Math.sin(t1), e[1] - v.cy + e[3] * Math.cos(t1) + e[5] * Math.sin(t1),
        ], k * 4);
      }
      col[k] = off.lineColor[i]; lay[k] = off.lineLayer[i];
      sty[k] = off.lineStyle[i] ?? 0; dis[k] = off.lineDist[i] ?? 0;
    });
    const shift = (src, w) => {
      const o = Float32Array.from(src);
      for (let k = 0; k + 1 < o.length; k += w) { o[k] = src[k] - v.cx; o[k + 1] = src[k + 1] - v.cy; }
      return o;
    };
    return { ...off, linePos: pos, lineColor: col, lineLayer: lay, lineStyle: sty, lineDist: dis, dotPos: shift(off.dotPos, 3), triPos: shift(off.triPos, 2) };
  };

  // 見る所：全体と、曲線（2 つ・いちばん大きい円・楕円・破線・円弧）のまわりを 4 段階（kcheck2 と同じ選び方）
  const fit = Math.min(W / (b.maxX - b.minX || 1), H / (b.maxY - b.minY || 1)) * 0.94;
  const v0 = { cx: (b.minX + b.maxX) / 2, cy: (b.minY + b.maxY) / 2, zoom: fit };
  const views = [{ ...v0, label: '全体' }];
  if (set.count) {
    const picks = [['曲線A', 0], ['曲線B', Math.floor(set.count / 2)]];
    let big = 0, ell = -1, dash = -1, arc = -1;
    const rOf = (j) => Math.max(Math.hypot(set.exact[j * 8 + 2], set.exact[j * 8 + 3]), Math.hypot(set.exact[j * 8 + 4], set.exact[j * 8 + 5]));
    for (let j = 0; j < set.count; j++) {
      if (rOf(j) > rOf(big)) big = j;
      const ru = Math.hypot(set.exact[j * 8 + 2], set.exact[j * 8 + 3]), rv = Math.hypot(set.exact[j * 8 + 4], set.exact[j * 8 + 5]);
      if (ell < 0 && Math.abs(ru - rv) > 0.05 * ru) ell = j;
      if (dash < 0 && set.style[j] > 1) dash = j;
      if (arc < 0 && Math.abs(set.exact[j * 8 + 7]) < 2 * Math.PI - 1e-9) arc = j;
    }
    picks.push(['いちばん大きい円', big]);
    if (ell >= 0) picks.push(['楕円', ell]);
    if (dash >= 0) picks.push(['破線の曲線', dash]);
    if (arc >= 0) picks.push(['円弧', arc]);
    for (const [tag, q] of picks) {
      const e = set.exact.subarray(q * 8, q * 8 + 8);
      const th = e[6] + e[7] * 0.37;
      const cx = e[0] + e[2] * Math.cos(th) + e[4] * Math.sin(th), cy = e[1] + e[3] * Math.cos(th) + e[5] * Math.sin(th);
      const rad = rOf(q);
      views.push({ label: `${tag}・半径の4倍の幅`, cx, cy, zoom: W / Math.max(rad * 4, 0.05) });
      views.push({ label: `${tag}・幅5mm`, cx, cy, zoom: W / 5 });
      views.push({ label: `${tag}・幅0.02mm（最大の拡大）`, cx, cy, zoom: W / 0.02 });
      views.push({ label: `${tag}・拡大鏡`, cx, cy, zoom: W / Math.max(rad * 2, 0.05), inset: true });
    }
  }
  const A = new Uint8Array(W * H * 4), B = new Uint8Array(W * H * 4), C = new Uint8Array(W * H * 4), R = new Uint8Array(W * H * 4);
  const read = (into) => gl.readPixels(0, 0, W, H, gl.RGBA, gl.UNSIGNED_BYTE, into);
  const paint = (r, v) => { if (v.inset) r.drawInset(v, 0, 0, W, H, DPR); else r.draw(v, DPR); };
  const exact = (a, c) => { let d = 0; for (let q = 0; q < a.length; q += 4) if (a[q] !== c[q] || a[q + 1] !== c[q + 1] || a[q + 2] !== c[q + 2]) d++; return d; };
  const diff = (a, c) => {
    const bg = look.bg;
    let lit = 0, d = 0;
    for (let q = 0; q < a.length; q += 4) {
      if (Math.max(Math.abs(a[q] - bg[0]), Math.abs(a[q + 1] - bg[1]), Math.abs(a[q + 2] - bg[2])) > 40
        || Math.max(Math.abs(c[q] - bg[0]), Math.abs(c[q + 1] - bg[1]), Math.abs(c[q + 2] - bg[2])) > 40) lit++;
      if (Math.max(Math.abs(a[q] - c[q]), Math.abs(a[q + 1] - c[q + 1]), Math.abs(a[q + 2] - c[q + 2])) > 48) d++;
    }
    return [lit, d];
  };
  const compare = (v, label) => {
    paint(rK, v); read(A);
    paint(rP, v); read(B);
    paint(rNow, v); read(C);
    rRef.setScene(refScene(v));
    paint(rRef, { ...v, cx: 0, cy: 0 }); read(R);
    rRef.clearScene();
    const [lit, kVsNow] = diff(A, C);
    out.views.push({ label, lit, kVsProto: exact(A, B), kVsNow, kVsRef: diff(R, A)[1], nowVsRef: diff(R, C)[1], protoVsRef: diff(R, B)[1] });
  };
  for (const v of views) compare(v, v.label);
  // レイヤを隠す（偶数のレイヤを隠す）
  look = { ...look, layers: Uint8Array.from({ length: 256 }, (_, i) => (i % 2 ? 1 : 0)) };
  for (const r of [rK, rP, rNow, rRef]) setup(r);
  compare({ ...v0 }, '全体・偶数のレイヤを隠す');
  // 白い背景・単色・色を隠す
  const groups = new Set(Array.from(on.colorGroup).slice(1, 3));
  look = { bg: BACKGROUND_RGB.light, palette: buildPalette(on.colors, on.colorGroup, groups, { background: 'light', mono: true }), layers: new Uint8Array(256).fill(1) };
  for (const r of [rK, rP, rNow, rRef]) setup(r);
  compare({ ...v0 }, '全体・白背景・単色・色を隠す');
  if (views[1]) compare({ ...views[1] }, `${views[1].label}・白背景・単色`);

  // 続けて描く時間（参考。swiftshader なので iPhone の速さではない）
  const frames = (r) => {
    const s = performance.now();
    for (let k = 0; k < 10; k++) r.draw({ ...v0, cx: v0.cx + (k * 12) / v0.zoom, zoom: v0.zoom * (1 + k * 0.05) }, DPR);
    sync();
    return Math.round((performance.now() - s) / 10);
  };
  out.frameMs = { k: frames(rK), now: frames(rNow), proto: frames(rP) };

  // 後片付け
  rP.lineHook = null; p.dispose();
  for (const r of [rK, rNow, rP, rRef]) r.clearScene();
  gl.getExtension('WEBGL_lose_context')?.loseContext();
  return out;
};

/** 使わないとき・失敗したとき・描画面が戻ったとき（小さな図面で） */
const fallbackInPage = async (arg) => {
  const { key, name, W, H, DPR, fileBase } = arg;
  const { loadDrawing } = await import('/src/formats/load.ts');
  const { lineTable } = await import('/src/render/builder.ts');
  const { Renderer } = await import('/src/render/renderer.ts');
  const { buildPalette, BACKGROUND_RGB, DEFAULT_DISPLAY } = await import('/src/render/theme.ts');
  const DEV = 'jww-viewer:dev-stage5';
  // 円の細かい描き直し（D-182 案 A）はとても大きく拡大したときの絵を変えるので、K の表と試作の比べでは切る（確かめは e2e-i114）
  const setK = (on) => localStorage.setItem(DEV, JSON.stringify({ kDraw: on, fineCurve: false }));
  const buf = await (await fetch(`${fileBase}${encodeURIComponent(key)}`)).arrayBuffer();
  const load = async (lazy) => {
    lineTable.lazy = lazy;
    try { return (await loadDrawing(buf.slice(0), name)).scene; } finally { lineTable.lazy = true; }
  };
  const on = await load(true);
  const off = await load(false);
  const res = {};
  const mk = () => {
    const c = document.createElement('canvas'); c.width = W; c.height = H;
    const r = new Renderer(c);
    r.setBackground(BACKGROUND_RGB.dark);
    r.setPalette(buildPalette(on.colors, on.colorGroup, new Set(), DEFAULT_DISPLAY));
    r.setLayerVisibility(new Uint8Array(256).fill(1));
    return { c, r, gl: c.getContext('webgl2') };
  };
  const b = on.bounds;
  const v0 = { cx: (b.minX + b.maxX) / 2, cy: (b.minY + b.maxY) / 2, zoom: Math.min(W / (b.maxX - b.minX || 1), H / (b.maxY - b.minY || 1)) * 0.94 };
  const shot = (x) => { x.r.draw(v0, DPR); const a = new Uint8Array(W * H * 4); x.gl.readPixels(0, 0, W, H, x.gl.RGBA, x.gl.UNSIGNED_BYTE, a); return a; };
  const exact = (a, c) => { let d = 0; for (let q = 0; q < a.length; q += 4) if (a[q] !== c[q] || a[q + 1] !== c[q + 1] || a[q + 2] !== c[q + 2]) d++; return d; };
  /** 今の描き方の絵（基準） */
  setK(false);
  const base = mk(); base.r.setScene(on); const nowPx = shot(base);
  res.offReason = base.r.lineMethod.fallback;
  base.gl.getExtension('WEBGL_lose_context')?.loseContext();
  /** テクスチャを作った数と消した数を数えながら、K を入れて開く */
  const tryWith = (scene, patch) => {
    setK(true);
    const x = mk();
    const P = WebGL2RenderingContext.prototype;
    const orig = { createTexture: P.createTexture, deleteTexture: P.deleteTexture };
    let made = 0, freed = 0;
    P.createTexture = function () { made++; return orig.createTexture.call(this); };
    P.deleteTexture = function (tx) { if (tx) freed++; return orig.deleteTexture.call(this, tx); };
    const undo = patch?.(P) ?? (() => {});
    try { x.r.setScene(scene); } finally { undo(); P.createTexture = orig.createTexture; P.deleteTexture = orig.deleteTexture; }
    const px = shot(x);
    // パレットのテクスチャ（Renderer が持つ 1 枚）は数えない：K の作りかけだけを見る
    const r = { method: x.r.lineMethod.method, fallback: x.r.lineMethod.fallback ?? null, diffNow: exact(px, nowPx), made, freed };
    x.gl.getExtension('WEBGL_lose_context')?.loseContext();
    setK(false);
    return r;
  };
  res.k = tryWith(on);
  res.notLazy = tryWith(off);
  // 1km 超：座標の大きさだけを 1km の外にする（暫定の決まりは Scene.bounds で決める）
  res.far = tryWith({ ...on, bounds: { ...on.bounds, maxX: 1_000_001 } });
  // シェーダが作れない（つなぐのに失敗する）
  res.shader = tryWith(on, (P) => {
    const o = P.getProgramParameter;
    P.getProgramParameter = function (prog, pname) { return pname === this.LINK_STATUS ? false : o.call(this, prog, pname); };
    return () => { P.getProgramParameter = o; };
  });
  // GPU のメモリが足りない（作る途中で OUT_OF_MEMORY）
  res.oom = tryWith(on, (P) => {
    const o = P.getError;
    P.getError = function () { return this.OUT_OF_MEMORY; };
    return () => { P.getError = o; };
  });
  // 描画面を取り上げられて戻る：K を作り直して同じ絵
  setK(true);
  const x = mk();
  x.r.setScene(on);
  const before = shot(x);
  const ext = x.gl.getExtension('WEBGL_lose_context');
  const lostOk = await new Promise((done) => {
    x.c.addEventListener('webglcontextlost', () => done(true), { once: true });
    ext.loseContext();
    setTimeout(() => done(false), 3000);
  });
  // 失われた知らせを受け取り終えてから戻す（e2e-robust と同じ間）
  await new Promise((r) => setTimeout(r, 300));
  const restored = await new Promise((done) => {
    x.c.addEventListener('webglcontextrestored', () => setTimeout(() => done(true), 50), { once: true });
    ext.restoreContext();
    setTimeout(() => done(false), 5000);
  });
  const after = shot(x);
  res.restore = { lostOk, restored, method: x.r.lineMethod.method, diff: exact(before, after) };
  x.gl.getExtension('WEBGL_lose_context')?.loseContext();
  setK(false);
  return res;
};

const t0 = Date.now();
let firstSmall = null;
for (const f of files) {
  const key = String(served.size);
  served.set(key, f);
  const name = path.basename(f);
  const r = await page.evaluate(inPage, { key, name, W, H, DPR, fileBase });
  const tag = name;
  if (r.far) {
    check(`${tag}：1km を超える図面は K を使わない（理由 far）`, r.method === 'lines' && r.kFallback === 'far', r);
  } else if (r.method !== 'k') {
    check(`${tag}：K を使わない理由が「円の線分を持つ形」か「円が無い」`, ['not-lazy', 'no-curves'].includes(r.kFallback), r);
  } else {
    if (!firstSmall || fs.statSync(f).size < fs.statSync(firstSmall).size) firstSmall = f;
    check(`${tag}：K で描いた（曲線 ${r.stats.curves.toLocaleString()} 件・GPU 今 ${r.stats.nowMB}MB → K ${r.stats.gpuMB}MB〈確保 ${r.stats.allocMB}MB〉・作る一時 ${r.stats.tempMB}MB・表 ${r.stats.buildMs}ms）`, true);
  }
  check(`${tag}：切り替え OFF の描画は今の描き方（理由 off）`, r.nowMethod === 'lines/off', r.nowMethod);
  if (r.method === 'k') {
    const bad = r.views.filter((v) => v.kVsProto !== 0);
    check(`${tag}：製品の K と試作が 1 画素も違わない（${r.views.length} 通り）`, bad.length === 0, bad.map((v) => [v.label, v.kVsProto]));
    const worse = r.views.filter((v) => v.kVsRef > v.nowVsRef);
    const sumK = r.views.reduce((s, v) => s + v.kVsRef, 0), sumNow = r.views.reduce((s, v) => s + v.nowVsRef, 0);
    check(`${tag}：見本との差 K ${sumK.toLocaleString()} 画素・今 ${sumNow.toLocaleString()} 画素（K のほうが離れた見え方 ${worse.length}/${r.views.length}）`,
      sumK <= sumNow, worse.map((v) => [v.label, v.kVsRef, v.nowVsRef]));
  }
  console.log(`--  ${tag}：線分 ${r.segs.toLocaleString()}・送る K ${r.kSendMs}ms/今 ${r.nowSendMs}ms・1 枚 K ${r.frameMs.k}ms/今 ${r.frameMs.now}ms/試作 ${r.frameMs.proto}ms（swiftshader）`);
  for (const v of r.views) console.log(`      ${v.label}：光った画素 ${v.lit}・K−試作 ${v.kVsProto}・K−今 ${v.kVsNow}・見本との差 K ${v.kVsRef}/今 ${v.nowVsRef}/試作 ${v.protoVsRef}`);
}

if (firstSmall) {
  const key = String(served.size);
  served.set(key, firstSmall);
  const f = await page.evaluate(fallbackInPage, { key, name: path.basename(firstSmall), W: 360, H: 540, DPR: 2, fileBase });
  check('使う：K で描き、作ったテクスチャはまだ持っている', f.k.method === 'k' && f.k.made > 0, f.k);
  check('切り替え OFF：理由 off', f.offReason === 'off', f.offReason);
  for (const [label, r, reason] of [['円の線分を持つ形', f.notLazy, 'not-lazy'], ['1km 超', f.far, 'far'], ['シェーダが作れない', f.shader, 'shader'], ['GPU のメモリ不足', f.oom, 'gl-memory']]) {
    check(`${label}：今の描き方に戻り（理由 ${reason}）、絵は今の描き方と 1 画素も違わない`, r.method === 'lines' && r.fallback === reason && r.diffNow === 0, r);
  }
  // 作りかけ：シェーダの失敗は表を作る前、メモリ不足は作ったものを全部消す（パレットの 1 枚は Renderer のもの）
  check('GPU のメモリ不足：作りかけのテクスチャを全部消した', f.oom.made - f.oom.freed <= 1, f.oom);
  check('描画面を取り上げられて戻ると、K を作り直して同じ絵', f.restore.lostOk && f.restore.restored && f.restore.method === 'k' && f.restore.diff === 0, f.restore);
}

// アプリの経路：開発用の切り替えを入れて開くと K、切ると今の描き方
{
  const sample = firstSmall ?? files[0];
  const opened = (n) => page.waitForFunction((x) => document.getElementById('title')?.textContent === x && !window.__jww.active, n, { timeout: 120000 });
  const viaApp = async (on) => {
    await page.evaluate((x) => {
      // true・false：開発用の切り替えで入れる・切る。null：切り替えなし（既定）
      if (x === null) localStorage.removeItem('jww-viewer:dev-stage5');
      else localStorage.setItem('jww-viewer:dev-stage5', JSON.stringify({ kDraw: x }));
    }, on);
    await page.reload({ waitUntil: 'networkidle' });
    await page.setInputFiles('#file', sample);
    await opened(path.basename(sample));
    await page.waitForTimeout(500);
    return page.evaluate(async () => {
      const lg = await import('/src/stagelog.ts');
      const es = lg.stageEntries();
      const last = [...es].reverse().find((e) => e.s === 'k-on' || e.s === 'k-skip');
      return { method: window.__jww.renderer.lineMethod.method, fallback: window.__jww.renderer.lineMethod.fallback ?? null, rec: last ? `${last.s}:${last.a ?? ''}` : null };
    });
  };
  const a = await viaApp(true);
  check('アプリ：開発用の切り替え {"kDraw":true} で開くと K で描き、処理の段階の記録に k-on が残る', a.method === 'k' && /^k-on/.test(a.rec ?? ''), a);
  const shotOn = await page.locator('canvas').first().screenshot();
  const b = await viaApp(false);
  check('アプリ：開発用の切り替え {"kDraw":false} で開くと今の描き方（理由 off）', b.method === 'lines' && b.fallback === 'off', b.method + '/' + b.fallback);
  const shotOff = await page.locator('canvas').first().screenshot();
  // 1.5.2 の正式版（D-195）から K は既定 ON。自動検査で VITE_KDRAW=off を付けたときだけ既定 OFF
  const c = await viaApp(null);
  const kDefault = process.env.VITE_KDRAW !== 'off';
  check(`アプリ：切り替えが無ければ（既定）${kDefault ? 'K で描く' : '今の描き方（理由 off）'}`, kDefault ? c.method === 'k' : (c.method === 'lines' && c.fallback === 'off'), c.method + '/' + c.fallback);
  check('アプリ：どちらも画面に何か描かれている', shotOn.length > 2000 && shotOff.length > 2000);
  await page.evaluate(() => localStorage.removeItem('jww-viewer:dev-stage5'));
}

check('ページのエラーなし', errors.length === 0, errors.slice(0, 5));
console.log(`\n${Math.round((Date.now() - t0) / 1000)} 秒`);
console.log(failures ? `${failures} 件の NG` : 'すべて OK');
await browser.close();
await srv.close?.();
fileSrv.close();
process.exit(failures ? 1 : 0);
