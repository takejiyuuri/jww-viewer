// D-186 ⑥：確かめ用の画面の切り替え（MSAA・止めた判定 S-1）が、読み込み直しや別の切り替えで勝手に変わらないかを確かめる。
// ビルド39 の実機で、MSAA を切った回の速さの記録に「止めた判定 S-1 切」と出ていた（その前の x13 の記録では「入」）。
//   node tools/e2e-d186-keep.mjs   （samples/ の小さい図面で。確かめ用の欄は ?check で出す）
// 1. 開発用の記録が無い（既定のまま）とき：MSAA を切って読み込み直しても、S-1 は既定のまま
// 2. S-1 を入れた・切ったあとに MSAA を切って読み込み直す、戻す：S-1 は押したとおりのまま、MSAA だけが替わる
// 3. 欄の文字（いまの状態）と、ボタンの文字と、実際の切り替えが一致する
// 4. 切り替えを押した記録が「処理の段階の記録」に残る（実機で、いつ切りになったかを後から確かめられる）
import { chromium, devices } from 'playwright';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer } from './serve.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sample = path.join(root, 'samples', 'a-ruishin.jww');
const srv = await startServer({ port: Number(process.env.D186_PORT ?? 5361), host: false, quiet: true });
const browser = await chromium.launch({ args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
let failures = 0;
const check = (msg, ok, info) => {
  if (ok) console.log(`OK  ${msg}`);
  else { failures++; console.log(`NG  ${msg}`, info === undefined ? '' : JSON.stringify(info)); }
};
const KEY = 'jww-viewer:dev-stage5';

const open = async (page) => {
  await page.setInputFiles('#file', sample);
  await page.waitForFunction(() => /\.jww$/i.test(document.getElementById('title')?.textContent ?? ''), null, { timeout: 60000 });
  await page.waitForTimeout(300);
};
const state = (page) => page.evaluate(async (KEY) => {
  const s5 = (await import('/src/stage5.ts')).stage5();
  return {
    raw: localStorage.getItem(KEY),
    noMsaa: s5.noMsaa, quickSettle: s5.quickSettle,
    msaaBtn: document.getElementById('btn-check-msaa')?.textContent ?? '',
    settleBtn: document.getElementById('btn-check-settle')?.textContent ?? '',
    mode: document.getElementById('check-mode')?.textContent ?? '',
    antialias: window.__jww.renderer['gl'].getContextAttributes().antialias,
  };
}, KEY);
const consistent = (s) => (s.quickSettle ? /S-1 を切る/.test(s.settleBtn) && /止めた判定 S-1 入/.test(s.mode) : /S-1 を入れる/.test(s.settleBtn) && /止めた判定 S-1 切/.test(s.mode))
  && (s.noMsaa ? /MSAA を入れて/.test(s.msaaBtn) && s.antialias === false : /MSAA を切って/.test(s.msaaBtn) && s.antialias === true);

const fresh = async (init) => {
  const ctx = await browser.newContext({ ...devices['iPhone 14 Pro'], hasTouch: true });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${srv.url}?check`, { waitUntil: 'networkidle' });
  await page.evaluate(([KEY, v]) => { if (v === null) localStorage.removeItem(KEY); else localStorage.setItem(KEY, v); }, [KEY, init]);
  await page.goto(`${srv.url}?check`, { waitUntil: 'networkidle' });
  await open(page);
  await page.click('#btn-info');
  await page.waitForSelector('#btn-check-msaa');
  return { ctx, page, errors };
};
const pressMsaa = async (page) => {
  await Promise.all([page.waitForEvent('load'), page.click('#btn-check-msaa')]);
  await page.waitForLoadState('networkidle');
  await open(page);
  await page.click('#btn-info');
  await page.waitForSelector('#btn-check-msaa');
};

// 1. 既定のまま
{
  const { ctx, page, errors } = await fresh(null);
  const a = await state(page);
  await pressMsaa(page);
  const b = await state(page);
  check('1 既定のまま MSAA を切って読み込み直す：MSAA だけ切りになり、S-1 は既定のまま', b.noMsaa && !a.noMsaa && b.quickSettle === a.quickSettle, { a, b });
  check('1 欄の文字・ボタン・実際の描画面が一致（読み込み直す前と後）', consistent(a) && consistent(b), { a, b });
  await pressMsaa(page);
  const c = await state(page);
  check('1 MSAA を入れて読み込み直す：元どおり（S-1 も同じ）', !c.noMsaa && c.quickSettle === a.quickSettle && consistent(c), c);
  check('1 ページのエラーなし', errors.length === 0, errors);
  await ctx.close();
}
// 2. S-1 を押してから MSAA
for (const want of [true, false]) {
  const { ctx, page, errors } = await fresh(JSON.stringify({ quickSettle: !want }));
  await page.click('#btn-check-settle');
  const a = await state(page);
  check(`2 S-1 を${want ? '入れる' : '切る'}：押したとおり替わり、欄の文字も合う`, a.quickSettle === want && consistent(a), a);
  await pressMsaa(page);
  const b = await state(page);
  check(`2 そのあと MSAA を切って読み込み直す：S-1 は${want ? '入' : '切'}のまま`, b.noMsaa && b.quickSettle === want && consistent(b), b);
  await pressMsaa(page);
  const c = await state(page);
  check(`2 MSAA を入れて読み込み直す：S-1 は${want ? '入' : '切'}のまま`, !c.noMsaa && c.quickSettle === want && consistent(c), c);
  // 4. 段階の記録
  const log = await page.evaluate(async () => (await import('/src/stagelog.ts')).stageLogText(3));
  check('4 押した記録（S-1・MSAA）が処理の段階の記録に残る', /quickSettle/.test(log) && /msaa/.test(log), log.slice(-600));
  check('2 ページのエラーなし', errors.length === 0, errors);
  await ctx.close();
}

console.log(failures ? `\n${failures} 件 NG` : '\nすべて OK');
await browser.close();
await srv.close();
process.exit(failures ? 1 : 0);
