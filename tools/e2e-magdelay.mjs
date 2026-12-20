// D-195：拡大鏡のこまの記録で「指を止めていた間」を除く直し（D-194）が、本当の遅れまで除いていないかを確かめる。
//   node tools/e2e-magdelay.mjs [図面のパス]   （無ければ samples/ でいちばん小さい .jww）
// 本物の指の動き（ブラウザに送る入力）で、長押しして拡大鏡を出し、少し動かして 1.2 秒止める。
// 1. そのまま動かす：止めていた間は除く（こまの間隔は短い、止めていた間は 1.1 秒以上として別に数える）
// 2. 止めたあと、画面の処理を 400ms ふさいでいる間に指を動かす：指の動きの処理が 400ms 遅れて始まる。
//    この 400ms は本当の遅れなので、こまの間隔に入る（除かない）こと
import { chromium, devices } from 'playwright';
import { startServer } from './serve.mjs';
import { defaultSample } from './samples.mjs';

const file = process.argv[2] ?? defaultSample();
const srv = await startServer({ port: Number(process.env.MAGDELAY_PORT ?? 5351), host: false, quiet: true });
const browser = await chromium.launch({ args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
let failures = 0;
const check = (msg, ok, info) => {
  if (ok) console.log(`OK  ${msg}`);
  else { failures++; console.log(`NG  ${msg}`, info === undefined ? '' : JSON.stringify(info)); }
};
const ctx = await browser.newContext({ ...devices['iPhone 14 Pro'], hasTouch: true });
const page = await ctx.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
await page.goto(srv.url, { waitUntil: 'networkidle' });
await page.setInputFiles('#file', file);
await page.waitForFunction(() => document.getElementById('title')?.textContent?.match(/\.(jww|jwc|dxf)$/i), null, { timeout: 120000 });
await page.waitForTimeout(800);
const cdp = await ctx.newCDPSession(page);
const touch = (type, x, y) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x, y, id: 1 }] });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const mag = () => page.evaluate(() => ({ frames: window.__jww.opLog.mag.frames.slice(), idle: window.__jww.opLog.mag.idle.slice(), holds: window.__jww.opLog.mag.holds }));

const hold = async (blockMs) => {
  const m0 = await mag();
  let x = 150, y = 380;
  await touch('touchStart', x, y);
  await sleep(800);
  for (let k = 0; k < 8; k++) { x += 3; y += 1; await touch('touchMove', x, y); await sleep(30); }
  await sleep(1200);
  let blockAt = 0;
  if (blockMs) {
    // 画面の処理を blockMs ふさぐ（ほかの重い処理の代わり）。ふさいでいる間に指を動かす
    await page.evaluate((ms) => { setTimeout(() => { const t = performance.now(); while (performance.now() - t < ms) { /* ふさぐ */ } }, 30); }, blockMs);
    await sleep(80);
    blockAt = Date.now();
  }
  const sent = touch('touchMove', x + 3, y + 1);
  await sent;
  const lag = blockAt ? Date.now() - blockAt : 0;
  await sleep(100);
  for (let k = 0; k < 6; k++) { x += 3; await touch('touchMove', x + 3, y + 1); await sleep(30); }
  await touch('touchEnd', x, y);
  await sleep(400);
  const m1 = await mag();
  return { holds: m1.holds - m0.holds, frames: m1.frames.slice(m0.frames.length), idle: m1.idle.slice(m0.idle.length), lag };
};
const a = await hold(0);
const b = await hold(400);
console.log('止めたあとそのまま動かす', JSON.stringify(a));
console.log('止めたあと、ふさいでいる間に動かす', JSON.stringify(b));
check(`長押しで拡大鏡が出た（${a.holds}・${b.holds} 回）`, a.holds === 1 && b.holds === 1, { a: a.holds, b: b.holds });
check(`止めていた間は除く（こまの最大 ${Math.max(...a.frames)}ms、止めていた間 ${JSON.stringify(a.idle)}）`, a.frames.length >= 8 && Math.max(...a.frames) < 300 && a.idle.some((v) => v >= 1100), a);
const maxB = Math.max(...b.frames);
check(`ふさいでいた 400ms は除かずにこまの間隔に入る（こまの最大 ${maxB}ms）`, maxB >= 330 && maxB < 1100 && b.idle.some((v) => v >= 900), b);
check('ページのエラーなし', !errors.length, errors.slice(0, 5));
console.log(failures ? `\n${failures} 件 NG` : '\nすべて OK');
await browser.close();
await srv.close?.();
process.exit(failures ? 1 : 0);
