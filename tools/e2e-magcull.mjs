// 拡大鏡を速くする M-1・M-2・M-3（D-177）を、ブラウザで描いて確かめる。
//   node tools/e2e-magcull.mjs [図面のパス ...]   （無ければ samples/ の .jww すべて）
// 計測中と同じ形（画面の図面は止めたまま、拡大鏡だけ指に合わせて動かす）で、方式ごと・速さごとに描く。
// 1. 画素：拡大鏡の中が、全部を描いた拡大鏡と 1 画素も違わない（どの方式・どのこまも。表が古い・作りかけ・画面用の表を借りた・
//    そのこまで作り終えた・広い範囲が多すぎて小さい範囲に替えたこまも）。レイヤ・色・背景を変えても、拡大鏡の大きさを変えても
// 2. 数：拡大鏡を自分の表で描いた・画面用の表で描いた（M-3）・そのこまで作り終えた（M-2）・全部を描いたこまの数、
//    表の作り始め・作り終え・取りやめ・小さい範囲に替えた回数、M-2 の作る時間（上限 20ms を守れるか）、表づくり 1 回の最大の超過
// 3. 量：拡大鏡用・画面用の表の GPU の最大（作りかけと使っている表の両方、取り直しの途中も）・本体の量
// 4. 安全：作りかけで裏へ回る・図面を外す／積み直す・描画面を取り上げられる・切り替え OFF
// PC（ソフトウェアの GPU）の時間は iPhone の速さではない（参考）。図面の名前や中身は出さない（数と時間だけ）
// MAG_LIGHT=1：100MB 級を流すときの軽い形（画面を小さく、画素の比べは 3 こまに 1 回。数と時間は全部のこま）
import { chromium, devices } from 'playwright';
import path from 'node:path';
import fs from 'node:fs';
import http from 'node:http';
import { startServer } from './serve.mjs';
import { sampleFiles } from './samples.mjs';

const files = process.argv.slice(2).length ? process.argv.slice(2) : sampleFiles();
const LIGHT = process.env.MAG_LIGHT === '1';
// MAG_RUNS_ONLY=1：方式ごとの数と時間だけ（2〜4 の安全の検査を省く。100MB 級は PC で全部を描く 1 こまが数秒かかるため）
// MAG_FRAMES=n：1 つの動きのこま数
const RUNS_ONLY = process.env.MAG_RUNS_ONLY === '1';
// MAG_PROBE=1：拡大鏡の表を 1 回作る時間（印を付ける・数える・詰める）を、全体・4・16 倍で測るだけ
const PROBE = process.env.MAG_PROBE === '1';
// MAG_VIEWS=16：16 倍だけ（全体は 100MB 級では拡大鏡の表が上限を超えて作れないので、PC の時間を省く）
const VIEWS = process.env.MAG_VIEWS ?? '';
const FRAMES = process.env.MAG_FRAMES ? Math.max(8, Math.min(60, Number(process.env.MAG_FRAMES))) : 0;
const W = LIGHT ? 540 : 720, H = LIGHT ? 810 : 1080, DPR = LIGHT ? 1.5 : 2;
const ONLY = process.env.MAG_ONLY ? process.env.MAG_ONLY.split(',') : null;

const srv = await startServer({ port: 5347, host: false, quiet: true });
const browser = await chromium.launch({ args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--js-flags=--max-old-space-size=8192'] });
const context = await browser.newContext({ ...devices['iPhone 14 Pro'], hasTouch: true });
const page = await context.newPage();
const errors = [];
page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); else if (m.text().startsWith('[mag]')) console.log(m.text()); });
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

// 方式（M-1 の余白・先回りの比べを含む）
const CONFIGS = [
  { key: 'base', label: 'B-1 のまま（拡大鏡の表の余白 25%）' },
  { key: 'm1-100', label: 'M-1 余白 100%', wide: true, pad: 1.0 },
  { key: 'm1-150', label: 'M-1 余白 150%', wide: true, pad: 1.5 },
  { key: 'm1-200', label: 'M-1 余白 200%', wide: true, pad: 2.0 },
  { key: 'm1-150-lead', label: 'M-1 余白 150%・先回り 0.6', wide: true, pad: 1.5, lead: 0.6 },
  { key: 'm2', label: 'M-2 だけ', finish: true },
  { key: 'm3', label: 'M-3 だけ', share: true },
  { key: 'all', label: 'M-1（150%・先回り 0.6）＋M-2＋M-3', wide: true, pad: 1.5, lead: 0.6, finish: true, share: true },
].filter((c) => !ONLY || ONLY.includes(c.key));

const inPage = async (arg) => {
  const { key, name, W, H, DPR, fileBase, LIGHT, CONFIGS, RUNS_ONLY, FRAMES, PROBE, VIEWS } = arg;
  const { loadDrawing } = await import('/src/formats/load.ts');
  const { lineTable, buildLimits } = await import('/src/render/builder.ts');
  const { Renderer, drawTune } = await import('/src/render/renderer.ts');
  const { SnapIndex, snapTable } = await import('/src/measure/snap.ts');
  const { segsOf } = await import('/src/render/segs.ts');
  const { timeStats } = await import('/src/render/kcull.ts');
  const { buildPalette, BACKGROUND_RGB, DEFAULT_DISPLAY } = await import('/src/render/theme.ts');
  localStorage.setItem('jww-viewer:dev-stage5', JSON.stringify({ kDraw: true, mDraw: true }));
  const T0 = { ...drawTune };
  // 小さい図面でも表を作る（作り方の確かめのため。ふだんは 30 万本未満では作らない）
  drawTune.cullMinSegs = 0;
  let buf = await (await fetch(`${fileBase}${encodeURIComponent(key)}`)).arrayBuffer();
  lineTable.lazy = true; buildLimits.kPlan = true; buildLimits.kMaxRows = 16384;
  const scene = (await loadDrawing(buf, name)).scene;
  buf = null;
  snapTable.levels = true; snapTable.curves = true;
  const index = new SnapIndex(scene);
  const out = { name, segs: segsOf(scene).count, runs: [], misc: {} };

  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  const gl = canvas.getContext('webgl2', { antialias: true, alpha: false, depth: false, stencil: false, powerPreference: 'high-performance', desynchronized: true });
  const one = new Uint8Array(4);
  const sync = () => gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, one);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  let look = { bg: BACKGROUND_RGB.dark, palette: buildPalette(scene.colors, scene.colorGroup, new Set(), DEFAULT_DISPLAY), layers: new Uint8Array(256).fill(1) };
  const setup = (r) => { r.setBackground(look.bg); r.setPalette(look.palette); r.setLayerVisibility(look.layers); };
  const rFull = new Renderer(canvas);
  rFull.swOverride = { kCull: false, motionImage: false };
  const rMag = new Renderer(canvas);
  rMag.swOverride = { kCull: true, motionImage: true };
  setup(rFull); setup(rMag);
  rFull.setScene(scene); rMag.setScene(scene); sync();
  rMag.setCullIndex(index, scene);
  out.method = rMag.lineMethod.method;
  if (out.method !== 'k') return out;
  rMag.draw({ cx: 0, cy: 0, zoom: 1 }, DPR);
  if (!rMag.cullInfo.main) { out.noCull = rMag.cullOff; return out; }

  // 拡大鏡の大きさはアプリと同じ（画面の短い辺の 0.572 倍）
  let S = Math.round(Math.min(W, H) * 0.572);
  const insetXY = () => [W - S - 8, H - S - 8];
  const A = new Uint8Array(S * S * 4 * 4), B = new Uint8Array(S * S * 4 * 4);
  const readInset = (into) => { const [x, y] = insetXY(); gl.readPixels(x, y, S, S, gl.RGBA, gl.UNSIGNED_BYTE, into); };
  const ndiff = (a, c) => { let d = 0; for (let q = 0; q < S * S * 4; q += 4) if (a[q] !== c[q] || a[q + 1] !== c[q + 1] || a[q + 2] !== c[q + 2]) d++; return d; };
  const litOf = (a) => { const bg = look.bg; let n = 0; for (let q = 0; q < S * S * 4; q += 4) if (a[q] !== bg[0] || a[q + 1] !== bg[1] || a[q + 2] !== bg[2]) n++; return n; };

  const b = scene.bounds;
  const fit = Math.min(W / (b.maxX - b.minX || 1), H / (b.maxY - b.minY || 1)) * 0.94;
  const g = segsOf(scene);
  const p2 = new Float64Array(2);
  g.pointOf(Math.floor(g.count * 0.37), false, p2);
  const v0 = { cx: (b.minX + b.maxX) / 2, cy: (b.minY + b.maxY) / 2, zoom: fit };
  const v16 = { cx: p2[0], cy: p2[1], zoom: fit * 16 };
  const MAG = 3.5;
  // 指の道：画面の中ほどから右下へ、途中で向きを変えて戻り、最後に横へ（急な方向転換）。step はこまごとのデバイスピクセル
  const fingerPath = (mainV, step, frames) => {
    const vs = [];
    let fx = -W * 0.1, fy = H * 0.05;
    for (let k = 0; k < frames; k++) {
      const ph = k / frames;
      const [dx, dy] = ph < 0.45 ? [1, -0.6] : ph < 0.8 ? [-1, 0.6] : [0.2, 1];
      fx += dx * step; fy += dy * step;
      vs.push({ cx: mainV.cx + fx / mainV.zoom, cy: mainV.cy + fy / mainV.zoom, zoom: mainV.zoom * MAG });
    }
    return vs;
  };
  const applyCfg = (c) => {
    drawTune.magPad = c.pad ?? T0.magPad;
    drawTune.magLead = c.lead ?? 0;
    rMag.swOverride = { kCull: true, motionImage: true, magWide: !!c.wide, magFinish: !!c.finish, magShare: !!c.share };
  };
  // 画面の図面を正確に描き、画面用の表を作り終えておく（計測中は画面は止まっている）
  const settleMain = async (mainV) => {
    rMag.motion = false;
    rMag.draw(mainV, DPR);
    const m = rMag.cullInfo.main;
    for (let k = 0; k < 100000 && m && m.pending; k++) m.step(4);
    rMag.draw(mainV, DPR); sync();
    await sleep(20);
  };
  const runOne = async (c, zl, mainV, speed, frames, cmpEvery) => {
    applyCfg(c);
    rMag.setCullIndex(index, scene); // 表を作り直し、どの方式も同じ所から始める
    await settleMain(mainV);
    rMag.resetMagStats();
    const vs = fingerPath(mainV, speed, frames);
    const t = [], how = { own: 0, share: 0, finish: 0, full: 0, off: 0 };
    let bad = 0, worst = 0, lit = 0, compared = 0;
    const ins0 = rMag.cullInfo.inset ? { ...rMag.cullInfo.inset.stats } : null;
    for (let k = 0; k < vs.length; k++) {
      const [x, y] = insetXY();
      const t0 = performance.now();
      rMag.draw(mainV, DPR);
      rMag.drawInset(vs[k], x, y, S, S, DPR);
      sync();
      t.push(performance.now() - t0);
      how[rMag.lastInset.how]++;
      if (cmpEvery && k % cmpEvery === 0) {
        readInset(B);
        rFull.draw(mainV, DPR); rFull.drawInset(vs[k], x, y, S, S, DPR); readInset(A);
        const d = ndiff(A, B);
        compared++;
        if (d) { bad++; worst = Math.max(worst, d); }
        lit = Math.max(lit, litOf(A));
      }
      await sleep(6); // GPU の印（時間を測る）を見に行く間
    }
    const ins = rMag.cullInfo.inset;
    const st = ins ? ins.stats : null;
    const fm = timeStats(rMag.magStats.finishMs);
    const ts = timeStats(t);
    out.runs.push({
      cfg: c.key, zl, speed, frames: vs.length, compared, bad, worst, lit, how,
      time: ts, over33: t.filter((x) => x > 33).length, over100: t.filter((x) => x > 100).length,
      starts: st ? st.starts - (ins0?.starts ?? 0) : 0, done: st ? st.done - (ins0?.done ?? 0) : 0, cancels: st ? st.cancels - (ins0?.cancels ?? 0) : 0,
      fallbacks: st ? st.fallbacks : 0, wideSkips: st ? st.wideSkips : 0, maxOver: st ? +st.maxOver.toFixed(2) : 0,
      finish: { tries: rMag.magStats.finishTries, miss: rMag.magStats.finishMiss, skipUnknown: rMag.magStats.finishSkipUnknown, skipSlow: rMag.magStats.finishSkipSlow, ms: fm },
      insetPeakMB: ins ? +(ins.peakGpuBytes / 1e6).toFixed(2) : 0, insetCpuMB: ins ? +(ins.cpuBytes / 1e6).toFixed(2) : 0, insetCap: ins?.cap ?? 0,
      mainPeakMB: rMag.cullInfo.main ? +(rMag.cullInfo.main.peakGpuBytes / 1e6).toFixed(2) : 0,
      insetCost: rMag.insetCostInfo, jobs: st ? timeStats(st.jobs) : null,
    });
    const x = out.runs[out.runs.length - 1];
    console.log(`[mag] ${c.key} ${zl} 速さ${speed}：PC 平均 ${ts.avg}・95% ${ts.p95}・最大 ${ts.max}ms（33超 ${x.over33}・100超 ${x.over100}）、自分 ${how.own}・画面用 ${how.share}・作り終え ${how.finish}・全部 ${how.full}、比べ ${compared}（違う ${bad}）、`
      + `表 始め ${x.starts}・終え ${x.done}・やめ ${x.cancels}・替え ${x.fallbacks}・初めから小 ${x.wideSkips}、M-2 試 ${x.finish.tries}/間に合わず ${x.finish.miss} 最大 ${fm.max}ms・見送り 不明 ${x.finish.skipUnknown}・遅い見込み ${x.finish.skipSlow}、`
      + `GPU 拡大鏡 ${x.insetPeakMB}MB・画面 ${x.mainPeakMB}MB・本体 ${x.insetCpuMB}MB、超過 ${x.maxOver}ms、全部の時間 ${x.insetCost ? Math.round(x.insetCost.ms) : '-'}ms、表 1 回の時間 平均 ${x.jobs ? x.jobs.avg : '-'}・最大 ${x.jobs ? x.jobs.max : '-'}ms（${x.jobs ? x.jobs.n : 0} 回）`);
  };

  if (PROBE) {
    // 拡大鏡の表を 1 回作る：ふだんの余白 25%・150%・200%。印・数え・詰めの時間（1ms ずつ進めて段階を見る）
    out.probe = [];
    for (const m of [1, 4, 16]) {
      const mv = m === 1 ? v0 : { cx: p2[0], cy: p2[1], zoom: fit * m };
      const iv = { cx: mv.cx, cy: mv.cy, zoom: mv.zoom * MAG };
      applyCfg({ key: 'base' });
      rMag.setCullIndex(index, scene);
      const [x, y] = insetXY();
      rMag.drawInset(iv, x, y, S, S, DPR); sync();
      const c = rMag.cullInfo.inset;
      if (!c) { out.probe.push({ m, none: rMag.cullOff ?? rMag.lastInset.how }); continue; }
      const hw = S / 2 / iv.zoom;
      for (const pad of [0.25, 1.5, 2.0]) {
        c.reset(true);
        const nw = 2 * hw, r = [iv.cx - hw - nw * pad, iv.cy - hw - nw * pad, iv.cx + hw + nw * pad, iv.cy + hw + nw * pad];
        c.request(r, iv.zoom);
        const ph = { mark: 0, count: 0, emit: 0 };
        let steps = 0;
        const t0 = performance.now();
        while (c.pending && steps < 100000) {
          const p = c['job'].phase, a = performance.now();
          c.step(1); steps++;
          ph[p] += performance.now() - a;
        }
        const cur = c.current;
        out.probe.push({ m, pad, ms: +(performance.now() - t0).toFixed(1), mark: +ph.mark.toFixed(1), count: +ph.count.toFixed(1), emit: +ph.emit.toFixed(1), steps, segs: cur ? cur.count : 0, tooBig: c.stats.tooBig, cap: c['cap'] });
        console.log(`[mag] probe ${m}倍 余白 ${pad * 100}%：${JSON.stringify(out.probe[out.probe.length - 1])}`);
      }
    }
    // こまごとの様子（全体、ふだんの余白、指ふつう）
    applyCfg({ key: 'base' });
    rMag.setCullIndex(index, scene);
    await settleMain(v0);
    const vs = fingerPath(v0, 8 * DPR, 12);
    for (let k = 0; k < vs.length; k++) {
      const [x, y] = insetXY();
      const t0 = performance.now();
      rMag.draw(v0, DPR);
      const t1 = performance.now();
      rMag.drawInset(vs[k], x, y, S, S, DPR);
      const t2 = performance.now();
      sync();
      const c = rMag.cullInfo.inset, j = c ? c['job'] : null;
      console.log(`[mag] probe こま ${k}：${rMag.lastInset.how}、画面 ${(t1 - t0).toFixed(1)}ms・拡大鏡 ${(t2 - t1).toFixed(1)}ms・待ち ${(performance.now() - t2).toFixed(0)}ms、作りかけ ${j ? `${j.phase} ${j.ms.toFixed(1)}ms ${j.frames}回` : 'なし'}、始め ${c?.stats.starts}・終え ${c?.stats.done}・やめ ${c?.stats.cancels}・全部 ${c?.stats.fullFrames}`);
      await sleep(6);
    }
    return out;
  }
  const FR = FRAMES || (LIGHT ? 24 : 30);
  const speeds = [['ゆっくり', 2 * DPR], ['ふつう', 8 * DPR], ['速い', 24 * DPR]];
  const views = VIEWS === '16' ? [['16倍', v16]] : [['全体', v0], ['16倍', v16]];
  // 1. 方式ごと × 全体・16 倍 × 指の速さ 3 通り
  for (const c of CONFIGS) {
    for (const [zl, mv] of views) {
      for (const [sl, sp] of speeds) {
        // M-2 の作る時間は時計で測るので、パソコンが混んでいると、作る手順の途中でこのページが待たされた分まで入る（2026-12-25 に、
        // 混んだ状態を作って 23.7ms を再現。空いていれば超過は 1ms まで）。上限を超えたら同じ条件を 2 回までやり直し、3 回とも超えたら NG。
        // 上限で必ずやめることは、下の 1b で、混み具合に左右されない時計を使って確かめる
        const cmp = LIGHT ? (c.key === 'all' || c.key === 'm3' ? 3 : 0) : 1;
        const over = [];
        for (let k = 0; ; k++) {
          await runOne(c, zl, mv, sp, FR, cmp);
          const ms = out.runs[out.runs.length - 1].finish.ms.max;
          if (!(ms > 21)) break;
          over.push(ms);
          if (k === 2) break;
          // 絵が違ったこまがあれば、やり直しで消さずに残す
          if (out.runs[out.runs.length - 1].bad) break;
          out.runs.pop();
        }
        out.runs[out.runs.length - 1].over = over;
        out.runs[out.runs.length - 1].sl = sl;
      }
    }
  }
  const all = CONFIGS.find((c) => c.key === 'all') ?? CONFIGS[CONFIGS.length - 1];
  // 1b. M-2 は上限の時間で必ずやめる：時計を「見るたびに決まった分だけ進む時計」に替えて、混み具合に関係なく同じ結果になるように確かめる。
  //     まず、ほとんど進まない時計で作り終えるまでに時計を何回見るかを数える（ふだんの 1 こま分 4ms のうちに作り終わる）。次に、
  //     作り終えるまでに上限の 7 割かかる進み方（4ms では終わらず M-2 が作り終える）と、2 倍かかる進み方（上限が途中で来る）で同じことをする
  {
    const wallNow = performance.now;
    const once = (inc) => {
      rMag.setCullIndex(index, scene);
      rMag.draw(v0, DPR);
      const [x, y] = insetXY(), v = fingerPath(v0, 8 * DPR, 1)[0];
      rMag.resetMagStats();
      rMag.drawInset(v, x, y, S, S, DPR); // 拡大鏡の表の置き場ができる（全部を描く時間が分からないので、ここでは作り終えない）
      rMag.cullInfo.inset.reset(true);
      rMag['insetCost'] = { key: rMag['insetKey'](v), ms: 1e6 };
      rMag.resetMagStats();
      let clock = 1e6, n = 0;
      performance.now = () => { n++; clock += inc; return clock; };
      try { rMag.drawInset(v, x, y, S, S, DPR); } finally { performance.now = wallNow; }
      const m = rMag.magStats, r = { n, how: rMag.lastInset.how, tries: m.finishTries, miss: m.finishMiss, ms: m.finishMs[m.finishMs.length - 1] ?? null };
      readInset(B);
      rFull.draw(v0, DPR); rFull.drawInset(v, x, y, S, S, DPR); readInset(A);
      return { ...r, bad: ndiff(A, B), lit: litOf(A) };
    };
    applyCfg({ key: 'm2', finish: true });
    await settleMain(v0);
    const n = once(1e-6).n;
    const inc = (2 * drawTune.magFinishMs) / n;
    out.misc.limit = { n, free: once((0.7 * drawTune.magFinishMs) / n), inc, cut: once(inc), max: drawTune.magFinishMs };
  }
  if (RUNS_ONLY) return out;
  // 2. 広い範囲が多すぎて小さい範囲に替える（拡大鏡の表の上限を小さくして起こす）
  {
    const keep = drawTune.cullMaxSegs;
    // 拡大鏡の表の上限を作れる最小（65,536 本）にし、全体表示でとても広い余白（600%）を頼む
    // → 図面のほぼ全部が入って上限を超え、ふだんの余白の範囲に替えて作る（16 倍では 600% でも本数が少なすぎて起きない）
    // 小さい方の範囲も上限を超える倍率では表を作らず全部を描く（それも絵は同じであること）。全体→2→4→8 倍と寄せて、
    // 「広い方は超えるが小さい方は収まる」倍率を探す
    drawTune.cullMaxSegs = 4 * 65536;
    out.misc.fallbackTries = [];
    for (const m of [1, 2, 4, 8]) {
      const v = m === 1 ? v0 : { cx: p2[0], cy: p2[1], zoom: fit * m };
      await runOne({ ...all, pad: 6.0 }, `${m === 1 ? '全体' : m + '倍'}`, v, 8 * DPR, LIGHT ? 12 : 20, LIGHT ? 2 : 1);
      const x = out.runs.pop();
      out.misc.fallbackTries.push(x);
      out.misc.fallback = x;
      if (x.fallbacks > 0 && x.how.own > 0) break;
    }
    drawTune.cullMaxSegs = keep;
  }
  // 3. 表示を変えても（表は作り直さず）同じ絵：レイヤを半分隠す・色を 1 つ隠す・白背景。拡大鏡の大きさを変える
  {
    applyCfg(all);
    rMag.setCullIndex(index, scene);
    await settleMain(v16);
    const vs = fingerPath(v16, 8 * DPR, 6);
    const frameCmp = () => {
      const [x, y] = insetXY();
      let worstD = 0;
      for (const v of vs) {
        rMag.draw(v16, DPR); rMag.drawInset(v, x, y, S, S, DPR); readInset(B);
        rFull.draw(v16, DPR); rFull.drawInset(v, x, y, S, S, DPR); readInset(A);
        worstD = Math.max(worstD, ndiff(A, B));
      }
      return { d: worstD, how: rMag.lastInset.how };
    };
    frameCmp();
    look.layers = new Uint8Array(256).map((_, i) => (i % 2 ? 1 : 0)); setup(rFull); setup(rMag);
    out.misc.layers = frameCmp();
    const hidden = new Set([scene.lineColor?.[0] ?? 1]);
    look.palette = buildPalette(scene.colors, scene.colorGroup, hidden, DEFAULT_DISPLAY); setup(rFull); setup(rMag);
    out.misc.color = frameCmp();
    look = { bg: BACKGROUND_RGB.light, palette: buildPalette(scene.colors, scene.colorGroup, new Set(), { ...DEFAULT_DISPLAY, background: 'light' }), layers: new Uint8Array(256).fill(1) };
    setup(rFull); setup(rMag);
    out.misc.light = frameCmp();
    look = { bg: BACKGROUND_RGB.dark, palette: buildPalette(scene.colors, scene.colorGroup, new Set(), DEFAULT_DISPLAY), layers: new Uint8Array(256).fill(1) };
    setup(rFull); setup(rMag);
    // 拡大鏡の大きさを変える（前の大きさで測った時間は使わない）
    const keyBefore = rMag['insetKey'](v16);
    S = Math.round(Math.min(W, H) * 0.572 * 2 / 3);
    out.misc.size = frameCmp();
    out.misc.sizeKeyChanged = rMag['insetKey'](v16) !== keyBefore;
    S = Math.round(Math.min(W, H) * 0.572);
  }
  // 4. 安全：作りかけで裏へ回る・図面を外して積み直す・描画面を取り上げられる・切り替え OFF
  {
    applyCfg(all);
    rMag.setCullIndex(index, scene);
    await settleMain(v16);
    const [x, y] = insetXY();
    const vs = fingerPath(v16, 24 * DPR, 4);
    rMag.drawInset(vs[0], x, y, S, S, DPR);
    rMag.pauseWork();
    out.misc.pauseStops = !rMag.cullInfo.inset?.pending;
    rMag.draw(v16, DPR); rMag.drawInset(vs[1], x, y, S, S, DPR); readInset(B);
    rFull.draw(v16, DPR); rFull.drawInset(vs[1], x, y, S, S, DPR); readInset(A);
    out.misc.afterPause = ndiff(A, B);
    // 図面を外す → 表・拡大鏡の時間を捨てる。積み直して索引を渡し直すまで表は作らない
    rMag.clearScene();
    out.misc.clearDrops = rMag.cullInfo.inset === null && rMag.cullInfo.main === null;
    rMag.setScene(scene);
    rMag.draw(v16, DPR); rMag.drawInset(vs[2], x, y, S, S, DPR);
    out.misc.noIndexNoCull = rMag.cullInfo.inset === null && rMag.lastInset.how !== 'share';
    out.misc.reloadKeyChanged = rMag.insetCostInfo === null || rMag['insetCost'].key !== rMag['insetKey'](v16);
    rMag.setCullIndex(index, scene);
    // 切り替え OFF：拡大鏡の M は何もしない（今の B-1 のまま）
    rMag.swOverride = { kCull: true, motionImage: true };
    rMag.resetMagStats();
    rMag.draw(v16, DPR); rMag.drawInset(vs[3], x, y, S, S, DPR);
    const ms = rMag.magStats;
    out.misc.offNoMag = ms.own + ms.share + ms.finish + ms.full === 0 && rMag.lastInset.how !== 'share';
    applyCfg(all);
    // 描画面を取り上げられたら表と測った時間を捨て、戻ったら同じ絵
    rMag.draw(v16, DPR); rMag.drawInset(vs[0], x, y, S, S, DPR);
    const ext = gl.getExtension('WEBGL_lose_context');
    if (ext) {
      ext.loseContext();
      await sleep(50);
      out.misc.lostDrops = rMag.cullInfo.inset === null && rMag.insetCostInfo === null;
      ext.restoreContext();
      await sleep(300);
      setup(rFull); setup(rMag);
      await settleMain(v16);
      let worstD = 0;
      for (const v of fingerPath(v16, 8 * DPR, 6)) {
        rMag.draw(v16, DPR); rMag.drawInset(v, x, y, S, S, DPR); readInset(B);
        rFull.draw(v16, DPR); rFull.drawInset(v, x, y, S, S, DPR); readInset(A);
        worstD = Math.max(worstD, ndiff(A, B));
        await sleep(6);
      }
      out.misc.restored = worstD;
    }
  }
  Object.assign(drawTune, T0);
  rFull.clearScene(); rMag.clearScene();
  return out;
};

const fmt = (t) => `平均 ${t.avg}・95% ${t.p95}・最大 ${t.max}ms`;
for (const f of files) {
  const key = path.basename(f);
  served.set(key, f);
  const t = Date.now();
  const r = await page.evaluate(inPage, { key, name: key, W, H, DPR, fileBase, LIGHT, CONFIGS, RUNS_ONLY, FRAMES, PROBE, VIEWS });
  const label = `${r.segs.toLocaleString()} 本`;
  console.log(`--- 図面（${label}、描き方 ${r.method}、${Math.round((Date.now() - t) / 1000)} 秒）`);
  if (r.method !== 'k') { console.log('    K で描いていないので飛ばす'); continue; }
  if (r.noCull) { console.log(`    表を作らない図面（${r.noCull}）なので飛ばす`); continue; }
  for (const c of CONFIGS) {
    console.log(`  [${c.label}]`);
    for (const x of r.runs.filter((q) => q.cfg === c.key)) {
      const h = x.how;
      console.log(`    ${x.zl}・指${x.sl}：PC ${fmt(x.time)}（33ms超 ${x.over33}・100ms超 ${x.over100}）、自分の表 ${h.own}・画面用の表 ${h.share}・作り終えた ${h.finish}・全部 ${h.full}`
        + `、作り始め ${x.starts}・作り終え ${x.done}・取りやめ ${x.cancels}${x.fallbacks ? `・小さい範囲に替えた ${x.fallbacks}` : ''}${x.wideSkips ? `・初めから小さい範囲 ${x.wideSkips}` : ''}`
        + `${x.finish.tries || x.finish.skipUnknown || x.finish.skipSlow ? `、M-2 試した ${x.finish.tries}（間に合わず ${x.finish.miss}、時間 ${fmt(x.finish.ms)}）・見送り（時間が分からない ${x.finish.skipUnknown}・作る方が遅い見込み ${x.finish.skipSlow}）` : ''}`
        + `、表づくりの超過 最大 ${x.maxOver}ms、拡大鏡の表 GPU 最大 ${x.insetPeakMB}MB・本体 ${x.insetCpuMB}MB、画面用の表 GPU 最大 ${x.mainPeakMB}MB`
        + `${x.compared ? `、比べた ${x.compared} こま` : ''}`);
      if (x.compared) check(`${label} ${c.label} ${x.zl}・指${x.sl}：拡大鏡の中が全部を描いた絵と 1 画素も違わない`, x.bad === 0 && x.lit > 0, { bad: x.bad, worst: x.worst, lit: x.lit });
      if (x.finish.tries) check(`${label} ${c.label} ${x.zl}・指${x.sl}：M-2 の作る時間が上限 20ms（＋1ms のゆとり）を超えない`, x.finish.ms.max <= 21, { ...x.finish.ms, over: x.over });
      if (x.over?.length) console.log(`    （上限を超えたので同じ条件をやり直した：${x.over.join('・')}ms）`);
    }
  }
  {
    const q = r.misc.limit;
    console.log(`  [上限で必ずやめる] 決まった分だけ進む時計：作り終えるまで時計を見る回数 ${q.n}、上限の 7 割で終わる進み方では ${q.free.ms?.toFixed(2)}ms で ${q.free.how}、上限が半ばに来る進み方（1 回 ${q.inc.toFixed(3)}ms）では ${q.cut.ms?.toFixed(2)}ms でやめて ${q.cut.how}`);
    check(`${label} M-2 は時間があれば作り終え、絵は全部を描いたものと同じ`, q.free.how === 'finish' && q.free.tries === 1 && q.free.miss === 0 && q.free.bad === 0 && q.free.lit > 0, q.free);
    check(`${label} M-2 は上限の時間が来たら必ずやめて全部を描く（来てから時計を見るのは 6 回まで）、絵は同じ`, q.n >= 20 && q.cut.how === 'full' && q.cut.miss === 1 && q.cut.ms >= q.max && q.cut.ms <= q.max + 6 * q.inc && q.cut.bad === 0, q);
  }
  if (!RUNS_ONLY) {
  const fb = r.misc.fallback;
  console.log(`  [広すぎる範囲を小さく替える] 小さい範囲に替えた ${fb.fallbacks}、自分の表 ${fb.how.own}・全部 ${fb.how.full}`);
  for (const x of r.misc.fallbackTries) console.log(`    ${x.zl}：小さい範囲に替えた ${x.fallbacks}・初めから小さい範囲 ${x.wideSkips}、自分の表 ${x.how.own}・全部 ${x.how.full}、比べ ${x.compared}（違う ${x.bad}）`);
  check(`${label} 広い範囲が上限を超えたら小さい範囲で作り直し、絵は同じ（${fb.zl}）`, fb.fallbacks > 0 && fb.bad === 0 && fb.how.own > 0, fb);
  check(`${label} 一度広すぎた倍率では、広い方を試さず初めから小さい範囲で作る（印の付け直しの無駄を省く）`, fb.fallbacks <= 2 && fb.wideSkips > 0, fb);
  check(`${label} 小さい範囲でも多すぎる倍率は全部を描き、絵は同じ`, r.misc.fallbackTries.every((x) => x.bad === 0 && x.compared > 0), r.misc.fallbackTries.map((x) => [x.zl, x.bad]));
  check(`${label} レイヤを隠しても拡大鏡は同じ絵`, r.misc.layers.d === 0, r.misc.layers);
  check(`${label} 色を隠しても拡大鏡は同じ絵`, r.misc.color.d === 0, r.misc.color);
  check(`${label} 白背景でも拡大鏡は同じ絵`, r.misc.light.d === 0, r.misc.light);
  check(`${label} 拡大鏡の大きさを変えても同じ絵・前の大きさの時間は使わない`, r.misc.size.d === 0 && r.misc.sizeKeyChanged, r.misc);
  check(`${label} 作りかけで裏へ回ったら作るのをやめ、戻っても同じ絵`, r.misc.pauseStops && r.misc.afterPause === 0, r.misc);
  check(`${label} 図面を外すと表を捨てる`, r.misc.clearDrops);
  check(`${label} 積み直して索引を渡すまで拡大鏡の表は作らない・画面用の表も借りない`, r.misc.noIndexNoCull);
  check(`${label} 積み直したら前の拡大鏡の時間は使わない`, r.misc.reloadKeyChanged);
  check(`${label} 切り替え OFF なら M-1〜M-3 は何もしない`, r.misc.offNoMag);
  if (r.misc.restored !== undefined) {
    check(`${label} 描画面を取り上げられたら表と拡大鏡の時間を捨てる`, r.misc.lostDrops);
    check(`${label} 描画面が戻ったら同じ絵`, r.misc.restored === 0, r.misc.restored);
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
