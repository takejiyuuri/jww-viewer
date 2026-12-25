// S-1（D-182）：指を離さず止めたときの「止めた」の判定と、ふだんの操作の記録を、アプリの画面で確かめる。
//   node tools/e2e-settle.mjs [図面のパス]   （無ければ samples/ でいちばん小さい .jww）
// 1. 止めて小さく揺らす（±1 CSS ピクセル）：S-1 入りでは最後に動いてから約 120ms で「止めた」になり正確に描く。
//    切りでは揺れているあいだ「止めた」にならない（今まで：指を離すか、揺れが 200ms 止むまで）
// 2. 図面の動き（座標）は S-1 の入り・切りで同じ（同じ指の動きで、表示の中心と倍率が 1 ビットも違わない）
// 3. ゆっくり動かす（毎秒 40 CSS ピクセル）：止めたと誤って判定しない。
//    とてもゆっくり（毎秒 6 ピクセル。1.5 ピクセル／120ms＝毎秒 12.5 ピクセルより遅い）のときの描き直しの回数も出す
//    （座標は変えないので、多くても正確な絵が増えるだけ）
// 4. 2 本指で止めて揺らす：同じく約 120ms で止めたになる
// 5. ふだんの操作の記録：拡大鏡（長押しで動かす）のこま・画面の縦横を変えたときの描き直し・止めた時の待ち
// 6. 拡大鏡を出したまま指を止めた間（描く頼みが無い間）は、こまの間隔に入れない（D-194。前は次のこまに止めていた時間が全部入っていた）
// 7. 止めたあと少し動かして同じ位置に戻して止める：取ってある正確な絵を出したこま（same）でも止めた記録をつける（I-120）
// 図面の名前や中身は出さない
import { chromium, devices } from 'playwright';
import { startServer } from './serve.mjs';
import { defaultSample } from './samples.mjs';

const file = process.argv[2] ?? defaultSample();
// 指の動きのこまの間隔を 16ms に保つため、既定は軽い図面（重い図面では描くあいだ指の動きが止まり、判定の確かめにならない）
const srv = await startServer({ port: Number(process.env.SETTLE_PORT ?? 5349), host: false, quiet: true });
const browser = await chromium.launch({ args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });

let failures = 0;
const check = (msg, ok, info) => {
  if (ok) console.log(`OK  ${msg}`);
  else { failures++; console.log(`NG  ${msg}`, info === undefined ? '' : JSON.stringify(info)); }
};

const run = async (quick) => {
  const ctx = await browser.newContext({ ...devices['iPhone 14 Pro'], hasTouch: true });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.addInitScript((v) => localStorage.setItem('jww-viewer:dev-stage5', v), JSON.stringify({ motionImage: true, quickSettle: quick }));
  await page.goto(srv.url, { waitUntil: 'networkidle' });
  await page.setInputFiles('#file', file);
  await page.waitForFunction(() => document.getElementById('title')?.textContent?.match(/\.(jww|jwc|dxf)$/i), null, { timeout: 120000 });
  await page.waitForTimeout(800);
  const out = await page.evaluate(async () => {
    const a = window.__jww;
    const stage = document.getElementById('stage');
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const ev = (type, id, x, y) => stage.dispatchEvent(new PointerEvent(type, { pointerId: id, pointerType: 'touch', isPrimary: id === 1, bubbles: true, clientX: x, clientY: y }));
    const res = {};
    // 1. 動かしてから止めて揺らす
    const v0 = { ...a.view };
    let x = 120, y = 300;
    ev('pointerdown', 1, x, y);
    // 時間は、最後に動かしたときから数える（混んで sleep が延びると、そのあとから数えた時間は短く出る）
    let tStop = 0;
    for (let k = 0; k < 20; k++) { x += 4; y += 2; tStop = performance.now(); ev('pointermove', 1, x, y); await sleep(16); }
    let settledAt = null;
    for (let k = 0; k < 40; k++) {
      ev('pointermove', 1, x + (k % 2 ? 1 : -1), y + (k % 3 === 0 ? 1 : 0));
      await sleep(16);
      if (settledAt === null && !a.renderer.motion) settledAt = performance.now() - tStop;
    }
    // 揺れの最後に、揺れ始める前の位置へ戻す（揺れの分の動きも図面の座標に入っている）
    ev('pointermove', 1, x, y);
    await sleep(30);
    ev('pointerup', 1, x, y);
    await sleep(300);
    res.jitter = { settledAt, stats: { ...a.motionStats }, view: { dx: a.view.cx - v0.cx, dy: a.view.cy - v0.cy, zoom: a.view.zoom } };
    // 3. ゆっくり動かす
    // 速さ（CSS ピクセル／秒）で動かす。こまの間隔は環境で変わるので、かかった時間から動かす量を決める
    const slow = async (speed, ms) => {
      const s0 = a.motionStats.settles;
      let xx = 100, yy = 400;
      ev('pointerdown', 1, xx, yy);
      for (let k = 0; k < 16; k++) { xx += 3; ev('pointermove', 1, xx, yy); await sleep(16); }
      const t0 = performance.now();
      let last = t0, gaps = 0;
      while (performance.now() - t0 < ms) {
        await sleep(16);
        const now = performance.now();
        gaps = Math.max(gaps, now - last);
        xx += (speed * (now - last)) / 1000;
        last = now;
        ev('pointermove', 1, xx, yy);
      }
      ev('pointerup', 1, xx, yy);
      await sleep(250);
      return { settles: a.motionStats.settles - s0, maxGap: Math.round(gaps) };
    };
    res.slow40 = await slow(40, 1200);
    res.slow6 = await slow(6, 1200);
    // 4. 2 本指で止めて揺らす
    ev('pointerdown', 1, 150, 300); ev('pointerdown', 2, 250, 500);
    for (let k = 0; k < 10; k++) { ev('pointermove', 2, 250 + k * 3, 500 + k * 3); await sleep(16); }
    const t2 = performance.now();
    let settled2 = null;
    for (let k = 0; k < 30; k++) {
      ev('pointermove', 2, 277 + (k % 2 ? 1 : 0), 527);
      await sleep(16);
      if (settled2 === null && !a.renderer.motion) settled2 = performance.now() - t2;
    }
    ev('pointerup', 2, 277, 527); ev('pointerup', 1, 150, 300);
    await sleep(300);
    res.pinch = settled2;
    // 5. 拡大鏡：長押しして指を動かす
    ev('pointerdown', 1, 200, 450);
    await sleep(700);
    for (let k = 0; k < 20; k++) { ev('pointermove', 1, 200 + k * 2, 450 + k); await sleep(20); }
    ev('pointerup', 1, 240, 470);
    await sleep(300);
    a.points.length = 0;
    res.mag = { frames: a.opLog.mag.frames.length, holds: a.opLog.mag.holds, how: { ...a.opLog.mag.how } };
    // 6（D-194）：長押しで拡大鏡を出して動かし、指を 1.2 秒止めてから、また動かす。止めていた間はこまの間隔に入れない
    {
      const f0 = a.opLog.mag.frames.length, i0 = (a.opLog.mag.idle ?? []).length;
      ev('pointerdown', 1, 150, 380);
      await sleep(700);
      for (let k = 0; k < 10; k++) { ev('pointermove', 1, 150 + k * 3, 380 + k); await sleep(20); }
      await sleep(1200);
      for (let k = 0; k < 10; k++) { ev('pointermove', 1, 180 + k * 3, 390 + k); await sleep(20); }
      ev('pointerup', 1, 210, 400);
      await sleep(300);
      a.points.length = 0;
      const fr = a.opLog.mag.frames.slice(f0);
      res.idleHold = { frames: fr.length, max: Math.max(...fr), idle: (a.opLog.mag.idle ?? []).slice(i0) };
    }
    // 7（I-120）：止めて正確に描いたあと、指を少し動かして同じ位置に戻して止める。取ってある正確な絵をそのまま出したこま（same）も
    // 「正確に描き始めた」と数え、指を離す前に約 120ms で記録する（前は次に描き直すまで延びた）
    {
      const w0 = a.opLog.settle.waits.length;
      let px = 160, py = 520;
      ev('pointerdown', 1, px, py);
      for (let k = 0; k < 6; k++) { px += 3; ev('pointermove', 1, px, py); await sleep(16); }
      await sleep(400); // 止めて正確に描き、その絵を取っておく
      const w1 = a.opLog.settle.waits.length;
      for (let k = 0; k < 4; k++) { ev('pointermove', 1, px + (k + 1) * 4, py); await sleep(16); }
      for (let k = 3; k >= 0; k--) { ev('pointermove', 1, px + k * 4, py); await sleep(16); }
      const tBack = performance.now();
      let how = null;
      while (performance.now() - tBack < 500) { await sleep(16); if (a.renderer.lastFrame.how !== 'motion' && how === null) how = a.renderer.lastFrame.how; }
      const w2 = a.opLog.settle.waits.length;
      ev('pointerup', 1, px, py);
      await sleep(300);
      res.back = { first: w1 - w0, back: w2 - w1, how, wait: a.opLog.settle.waits[w2 - 1] ?? null };
    }
    res.settleLog = { waits: a.opLog.settle.waits.slice(0, 5), draws: a.opLog.settle.draws.length };
    return res;
  });
  // 5. 画面の縦横
  const r0 = await page.evaluate(() => ({ ...window.__jww.opLog.rotate }));
  await page.setViewportSize({ width: 852, height: 393 });
  await page.waitForTimeout(800);
  await page.setViewportSize({ width: 393, height: 852 });
  await page.waitForTimeout(800);
  out.rotate = await page.evaluate(() => ({ changes: window.__jww.opLog.rotate.changes, redraws: window.__jww.opLog.rotate.redraws, ms: window.__jww.opLog.rotate.ms.slice() }));
  out.rotate0 = r0;
  out.errors = errors;
  await ctx.close();
  return out;
};

const off = await run(false);
const on = await run(true);
console.log('S-1 切り', JSON.stringify(off));
console.log('S-1 入り', JSON.stringify(on));
check(`止めて揺らす：入りは最後に動いてから約 120ms で止めたになる（${on.jitter.settledAt?.toFixed(0)}ms）`, on.jitter.settledAt !== null && on.jitter.settledAt >= 100 && on.jitter.settledAt <= 260, on.jitter);
check(`止めて揺らす：切りは揺れているあいだ止めたにならない（${off.jitter.settledAt}）`, off.jitter.settledAt === null, off.jitter);
check('入りでは揺れを数えた（小さな揺れとして判定を進めた回数 > 0、揺れの最大 ≦ 1.5 ピクセル）', on.jitter.stats.jitters > 0 && on.jitter.stats.maxJitterPx <= 1.5, on.jitter.stats);
check('図面の動き（中心と倍率）は入り・切りで同じ', on.jitter.view.dx === off.jitter.view.dx && on.jitter.view.dy === off.jitter.view.dy && on.jitter.view.zoom === off.jitter.view.zoom, { on: on.jitter.view, off: off.jitter.view });
check(`ゆっくり動かす（毎秒 40 CSS ピクセル、1.2 秒）：止めたと誤って判定しない（入り ${on.slow40.settles} 回、指の動きの間隔 最大 ${on.slow40.maxGap}ms）`, on.slow40.settles === 0, on.slow40);
console.log(`    とてもゆっくり（毎秒 6 ピクセル、1.2 秒）：止まって正確に描いた回数 入り ${on.slow6.settles} 回・切り ${off.slow6.settles} 回（毎秒 12.5 ピクセルより遅いと止めたと見なす）`);
check(`2 本指で止めて揺らす：入りは約 120ms で止めたになる（${on.pinch?.toFixed(0)}ms）、切りはならない（${off.pinch}）`, on.pinch !== null && on.pinch <= 260 && off.pinch === null, { on: on.pinch, off: off.pinch });
check(`止めた時の記録：待ち ${JSON.stringify(on.settleLog.waits)}ms・正確な 1 こま ${on.settleLog.draws} 回`, on.settleLog.waits.length > 0 && on.settleLog.waits.every((w) => w >= 100 && w < 400), on.settleLog);
check(`拡大鏡の記録：長押し ${on.mag.holds} 回・こま ${on.mag.frames}（${JSON.stringify(on.mag.how)}）`, on.mag.holds >= 1 && on.mag.frames >= 5, on.mag);
check(`縦横の記録：変わった ${on.rotate.changes} 回・正確に描き直した ${on.rotate.redraws} 回・時間 ${JSON.stringify(on.rotate.ms)}`, on.rotate.changes >= 2 && on.rotate.redraws === on.rotate.changes && on.rotate.ms.length === on.rotate.redraws, on.rotate);
check(`指を 1.2 秒止めた間はこまの間隔に入れない（こま ${on.idleHold.frames}・最大 ${on.idleHold.max}ms・止めていた間 ${JSON.stringify(on.idleHold.idle)}ms）`, on.idleHold.frames >= 10 && on.idleHold.max < 600 && on.idleHold.idle.some((x) => x >= 1100), on.idleHold);
check(`I-120：同じ位置に戻して止めたとき、取ってある正確な絵を出したこま（${on.back.how}）でも、指を離す前に記録する（待ち ${on.back.wait}ms）`, on.back.first === 1 && on.back.back === 1 && on.back.wait !== null && on.back.wait >= 100 && on.back.wait < 400, on.back);
check('ページのエラーなし', !on.errors.length && !off.errors.length, [...on.errors, ...off.errors].slice(0, 5));
console.log(failures ? `\n${failures} 件 NG` : '\nすべて OK');
await browser.close();
await srv.close?.();
process.exit(failures ? 1 : 0);
