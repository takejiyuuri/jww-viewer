// こわれた図面への対応（年末開発強化 作業4 の試作、既定は切）を、アプリの画面で確かめる。
//   node tools/e2e-damage.mjs [画面の写しを置くフォルダ]
// 図面はその場で組み立てる（tools/jww-synth.mjs）。切り替えは開発用の記録（{"damage":true}）で入れる
//   1. 切：こわれた図形のある図面も、途中で切れた図面も、今までどおり（知らせなし・開けないだけ）
//   2. 入：こわれた図形があれば「⚠ 一部未表示」と内訳に理由が出る。正常な図面では何も出ない
//   3. 入：途中で切れた図面では「読めた所だけ見る」が出て、押すまで開かない。押すと「図面の一部だけです」がずっと出る
//   4. 入：「読めた所だけ」の図面は、最近開いた図面にも前回の図面にも入らない
import { chromium, devices } from 'playwright';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { startServer } from './serve.mjs';
import { makeJww } from './jww-synth.mjs';

const shots = process.argv[2] ? path.resolve(process.argv[2]) : null;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-damage-'));
const put = (name, bytes) => { const f = path.join(dir, name); fs.writeFileSync(f, bytes); return f; };
const N = NaN;
const room = (more = {}) => {
  const dims = [0, 1000, 2500, 4000, 6000];
  return {
    entities: [
      ...Array.from({ length: 60 }, (_, i) => ({ line: [(i % 10) * 600, Math.floor(i / 10) * 600, (i % 10) * 600 + 500, Math.floor(i / 10) * 600 + 200] })),
      ...dims.slice(1).map((x, i) => ({ dim: [dims[i], -800, x, -800], value: String(x - dims[i]), size: 150, ...(i === 3 && more.dim ? { lineAs: [N, N, N, N] } : {}) })),
      { arc: [3000, 2000, 800, 0, Math.PI * 2, true] },
      { ref: 1, at: [500, 4500] },
      ...(more.extra ?? []),
    ],
    defs: [{ no: 1, entities: [{ line: [0, 0, 400, 400] }, { line: [0, 400, 400, 0] }] }],
  };
};
const good = put('good.jww', makeJww(room()));
const bad = put('bad.jww', makeJww(room({ dim: true, extra: [{ line: [N, 0, 100, 100] }, { arc: [0, 0, Infinity, 0, 1, false] }, { ref: 9, at: [0, 0] }] })));
const all = makeJww(room());
const cut = put('cut.jww', all.slice(0, Math.floor(all.length * 0.9)));

const srv = await startServer({ port: 5356, host: false, quiet: true });
const browser = await chromium.launch({ args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
let failures = 0;
const check = (msg, ok, info) => {
  if (ok) console.log(`OK  ${msg}`);
  else { failures++; console.log(`NG  ${msg}`, info === undefined ? '' : JSON.stringify(info)); }
};

async function start(on) {
  const context = await browser.newContext({ ...devices['iPhone 14 Pro'], hasTouch: true });
  await context.addInitScript((v) => localStorage.setItem('jww-viewer:dev-stage5', JSON.stringify({ damage: v })), on);
  const page = await context.newPage();
  const errors = [];
  page.on('console', (m) => { if (m.type() === 'error' && !/GL Driver|GPU stall/.test(m.text())) errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  await page.goto(srv.url);
  await page.waitForFunction(() => window.__jww);
  const idle = () => page.waitForFunction(() => !window.__jww.active && !window.__jww.earlyReading
    && document.getElementById('loading').classList.contains('hidden'), null, { timeout: 30000 });
  const open = async (file) => { await page.setInputFiles('#file', file); await page.waitForTimeout(300); await idle(); await page.waitForTimeout(300); };
  const visible = (sel) => page.evaluate((s) => { const e = document.querySelector(s); return !!e && !e.classList.contains('hidden') && e.getClientRects().length > 0; }, sel);
  const text = (sel) => page.evaluate((s) => document.querySelector(s)?.textContent ?? '', sel);
  const shot = async (n) => { if (shots) { fs.mkdirSync(shots, { recursive: true }); await page.screenshot({ path: path.join(shots, `${n}.png`) }); } };
  return { context, page, errors, open, idle, visible, text, shot };
}

// 1. 切
{
  const p = await start(false);
  await p.open(bad);
  check('切：こわれた図形があっても、今までどおり知らせない', await p.text('#title') === 'bad.jww' && !await p.visible('#btn-missing'));
  await p.open(cut);
  check('切：途中で切れた図面は、今までどおり開けないと知らせるだけ', await p.text('#title') === 'bad.jww' && !await p.visible('#partial-offer'), await p.text('#title'));
  check('切：エラーが出ていない', p.errors.length === 0, p.errors);
  await p.context.close();
}
// 2〜4. 入
{
  const p = await start(true);
  await p.open(good);
  check('入：正常な図面では何も知らせない', await p.text('#title') === 'good.jww' && !await p.visible('#btn-missing') && !await p.visible('#partial-offer'));
  await p.open(bad);
  check('入：こわれた図形のある図面は「⚠ 一部未表示」が出る', await p.visible('#btn-missing') && (await p.text('#btn-missing')).includes('一部未表示'), await p.text('#btn-missing'));
  await p.shot('1_こわれた図形_開いた直後');
  await p.page.click('#btn-missing');
  const detail = await p.text('#missing-body');
  check('内訳：理由が「こわれている」で、量の上限とは書かない', detail.includes('図形のデータの一部がこわれている') && detail.includes('部品のデータがこわれています') && !detail.includes('上限'), detail);
  check('内訳：線 1・円弧 1・部品 1 がまったく出ない、寸法 1 が一部', ['線：まったく表示していない1 個', '円・円弧：まったく表示していない1 個', '部品（ブロック）の配置：まったく表示していない1 個', '寸法：一部を表示していない1 個'].every((s) => detail.includes(s)), detail);
  await p.page.waitForTimeout(400);
  await p.shot('2_こわれた図形_内訳');
  await p.page.click('#btn-missing-close');

  const recentBefore = await p.page.evaluate(() => JSON.stringify(Object.keys(localStorage).sort().map((k) => [k, localStorage.getItem(k)]).filter(([k]) => /recent|last/.test(k))));
  await p.open(cut);
  check('入：途中で切れた図面は、押すまで開かない（前の図面のまま）', await p.visible('#partial-offer') && await p.text('#title') === 'bad.jww', await p.text('#title'));
  const offer = await p.text('#partial-offer');
  check('案内に、読めた図形の数が出る', /図形 66 個のうち \d+ 個まで/.test(offer), offer);
  await p.shot('3_途中で切れた図面_案内');
  await p.page.click('#partial-close');
  check('「閉じる」で案内が消え、前の図面のまま使える', !await p.visible('#partial-offer') && await p.text('#title') === 'bad.jww');
  await p.open(cut);
  await p.page.click('#partial-open');
  await p.page.waitForTimeout(300);
  await p.idle();
  await p.page.waitForTimeout(400);
  check('「読めた所だけ見る」で開き、「図面の一部だけです」が出る', await p.text('#title') === 'cut.jww' && await p.visible('#btn-missing') && (await p.text('#btn-missing')).includes('図面の一部だけです'), [await p.text('#title'), await p.text('#btn-missing')]);
  await p.shot('4_読めた所だけ');
  await p.page.waitForTimeout(9000);
  check('時間がたっても「図面の一部だけです」は消えない', await p.visible('#btn-missing') && (await p.text('#btn-missing')).includes('図面の一部だけです'));
  await p.page.click('#btn-missing');
  check('内訳に、読めた所と理由が出る', (await p.text('#missing-body')).includes('読めた所：図形') && (await p.text('#missing-body')).includes('ファイルが途中で切れている'), await p.text('#missing-body'));
  await p.page.waitForTimeout(400);
  await p.shot('5_読めた所だけ_内訳');
  await p.page.click('#btn-missing-close');
  const recentAfter = await p.page.evaluate(() => JSON.stringify(Object.keys(localStorage).sort().map((k) => [k, localStorage.getItem(k)]).filter(([k]) => /recent|last/.test(k))));
  check('端末の記録（最近・前回）は変わらない', recentAfter === recentBefore && !recentAfter.includes('cut.jww'), recentAfter);
  await p.page.reload();
  await p.page.waitForFunction(() => window.__jww);
  await p.page.waitForTimeout(1500);
  await p.idle();
  check('開き直すと、前回の図面は「読めた所だけ」の図面ではなく、その前の図面', await p.text('#title') === 'bad.jww', await p.text('#title'));
  await p.open(good);
  check('正常な図面に替えると知らせは消える', await p.text('#title') === 'good.jww' && !await p.visible('#btn-missing'));
  await p.open(bad);
  check('そのあとの知らせの文は「一部未表示」に戻っている', (await p.text('#btn-missing')).includes('一部未表示'), await p.text('#btn-missing'));
  check('入：エラーが出ていない', p.errors.length === 0, p.errors);
  await p.context.close();
}
await browser.close();
await srv.close();
console.log(failures ? `${failures} 件 NG` : 'すべて OK');
process.exit(failures ? 1 : 0);
