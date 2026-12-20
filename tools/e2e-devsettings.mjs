// D-195（I-117）：正式版（App Store・Web に出す版）は、端末に残っている開発用の設定（localStorage の jww-viewer:dev-stage5）を読まない。
//   npm run build のあと  node tools/e2e-devsettings.mjs
// 1. 正式版の形（本番の build を preview で出す）：開発用の設定が無いとき、既定どおり（MSAA なしの描画面＝F-3 が既定 ON）
// 2. 正式版の形で、開発用の設定に「MSAA 入り」などを残しておいても、既定どおり（読まない）
// 3. 開発用の設定の記録そのもの、ほかの設定・保存した図面の一覧・計測の記録の記録は消さず、書き換えない
// 4. 開発中（npm run dev の形）は今までどおり読む（自動検査・確認用の比べに使うため）
import { chromium, devices } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';
import { startServer, projectRoot as root } from './serve.mjs';

if (!fs.existsSync(path.join(root, 'dist', 'index.html'))) { console.log('NG  先に npm run build が要る'); process.exit(1); }
const browser = await chromium.launch({ args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
let failures = 0;
const check = (msg, ok, info) => {
  if (ok) console.log(`OK  ${msg}`);
  else { failures++; console.log(`NG  ${msg}`, info === undefined ? '' : JSON.stringify(info)); }
};
const DEV = { noMsaa: false, quickSettle: false, kDraw: false, mDraw: false, aroundImage: false, magTile: false };
// ほかの記録の代わり（中身は何でもよい。消えない・変わらないことだけを見る）
const OTHERS = { 'jww-viewer:e2e-other-setting': '{"a":1}', 'jww-viewer:e2e-other-records': '[{"no":1,"value":"123"}]' };

const look = async (url, dev) => {
  const ctx = await browser.newContext({ ...devices['iPhone 14 Pro'], hasTouch: true, serviceWorkers: 'block' });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  // 描画面を作るときに頼んだ形（MSAA を頼んだか）を控える（PC の GPU の代わりは MSAA を使わないことがあるので、頼んだ形で見る）
  await page.addInitScript(() => {
    const orig = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (type, opts) {
      if (type === 'webgl2' && this.id === 'gl') { window.__askedAA = opts?.antialias; (window.__askedAll ??= []).push(opts?.antialias); }
      return orig.call(this, type, opts);
    };
  });
  await page.addInitScript(({ dev, others }) => {
    if (sessionStorage.getItem('e2e-seeded')) return;
    sessionStorage.setItem('e2e-seeded', '1');
    if (dev) localStorage.setItem('jww-viewer:dev-stage5', JSON.stringify(dev));
    for (const [k, v] of Object.entries(others)) localStorage.setItem(k, v);
  }, { dev, others: OTHERS });
  await page.goto(url, { waitUntil: 'networkidle' });
  await page.waitForTimeout(800);
  const out = await page.evaluate((keys) => {
    const kept = {};
    for (const k of keys) kept[k] = localStorage.getItem(k);
    return { all: window.__askedAll, antialias: window.__askedAA ?? null, dev: localStorage.getItem('jww-viewer:dev-stage5'), kept };
  }, Object.keys(OTHERS));
  out.errors = errors;
  await ctx.close();
  return out;
};

// 開発中の形を先に見る（vite の preview は NODE_ENV を production にするので、後から開発サーバーを立てると開発中の形にならない）
const dev = await startServer({ port: Number(process.env.DEVSET_PORT2 ?? 5397), host: false, quiet: true });
const d1 = await look(dev.url, DEV);
await dev.close?.();
const prod = await startServer({ port: Number(process.env.DEVSET_PORT ?? 5396), preview: true, host: false, quiet: true });
const p0 = await look(prod.url, null);
const p1 = await look(prod.url, DEV);
await prod.close?.();
console.log(JSON.stringify({ p0, p1, d1 }));
check(`正式版の形・開発用の設定なし：既定どおり MSAA なしの描画面を頼む（antialias ${p0.antialias}）`, p0.antialias === false, p0);
check(`正式版の形・開発用の設定に「MSAA 入り」などを残しても読まない（antialias ${p1.antialias}）`, p1.antialias === false, p1);
check('正式版の形：開発用の設定の記録は消さず、書き換えない', p1.dev === JSON.stringify(DEV), p1.dev);
check('正式版の形：ほかの設定・記録は消さず、書き換えない', JSON.stringify(p1.kept) === JSON.stringify(OTHERS) && JSON.stringify(p0.kept) === JSON.stringify(OTHERS), { p0: p0.kept, p1: p1.kept });
check(`開発中の形では今までどおり読む（「MSAA 入り」で antialias ${d1.antialias}）`, d1.antialias === true, d1);
check('ページのエラーなし', ![...p0.errors, ...p1.errors, ...d1.errors].length, [...p0.errors, ...p1.errors, ...d1.errors].slice(0, 5));
console.log(failures ? `\n${failures} 件 NG` : '\nすべて OK');
await browser.close();
process.exit(failures ? 1 : 0);
