// 1.6.1 で足した 3 つの切り替え（こわれた図面・遠い図面・前の図面を先に閉じる）が、1 つずつ別々に効くことを確かめる。
//   node tools/e2e-switch161.mjs
// 切り替えはビルドのときの VITE_DAMAGE・VITE_FARSHIFT・VITE_ASKRELEASE（off なら切、無ければ入）で決まる。この検査も同じ環境変数を見て、
//   入：1.6.1 の動きになる／切：1.6.0 と同じ動きになる（ほかの 2 つの入り切りに左右されない）
// の両方を見る。こわれた図面は本番ビルドで見る（端末に残った開発用の記録〈逆の値〉が読まれないことも兼ねる）。
// 遠い図面と、前の図面を先に閉じるのは、中の状態を見るので開発サーバーで見る（開発用の記録は置かない）。図面はその場で組み立てる
import { chromium, devices } from 'playwright';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { startServer } from './serve.mjs';
import { makeJww } from './jww-synth.mjs';

const want = { damage: process.env.VITE_DAMAGE !== 'off', farShift: process.env.VITE_FARSHIFT !== 'off', askRelease: process.env.VITE_ASKRELEASE !== 'off' };
const state = (on) => (on ? '入' : '切');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-switch161-'));
const put = (name, bytes) => { const f = path.join(dir, name); fs.writeFileSync(f, bytes); return f; };
const drawing = (ox, oy, extra = []) => ({ scale: 50, entities: [
  ...Array.from({ length: 300 }, (_, i) => ({ line: [ox + (i % 20) * 20, oy + Math.floor(i / 20) * 20, ox + (i % 20) * 20 + 12, oy + Math.floor(i / 20) * 20 + 9] })), ...extra,
] });
const good = put('good.jww', makeJww(drawing(0, 0)));
const broken = put('broken.jww', makeJww(drawing(0, 0, [{ line: [NaN, 0, 100, 100] }])));
const whole = makeJww(drawing(0, 0));
const cut = put('cut.jww', whole.slice(0, Math.floor(whole.length * 0.9)));
const far = put('far.jww', makeJww(drawing(160000, -120000)));
// 100MB を超える図面（図形は同じで、後ろに使わない場所を足す）
const big = put('big.jww', Buffer.concat([Buffer.from(makeJww(drawing(0, 0))), Buffer.alloc(110 * 1024 * 1024)]));

// 本番ビルドを配る側を先に起動すると、開発サーバーまで本番の扱いになるので、開発サーバーが先
const dev = await startServer({ port: 5363, host: false, quiet: true });
const prod = await startServer({ port: 5362, host: false, preview: true, quiet: true });
const browser = await chromium.launch({ args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
let failures = 0;
const check = (msg, ok, info) => {
  if (ok) console.log(`OK  ${msg}`);
  else { failures++; console.log(`NG  ${msg}`, info === undefined ? '' : JSON.stringify(info)); }
};

async function start(srv, full = false) {
  // Service Worker が前のビルドを出さないように止める
  const context = await browser.newContext({ ...devices['iPhone 14 Pro'], hasTouch: true, serviceWorkers: 'block' });
  await context.addInitScript(({ opposite, full }) => {
    if (opposite) localStorage.setItem('jww-viewer:dev-stage5', JSON.stringify(opposite));
    if (!full) return;
    const add = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (v, k) {
      if (this.name === 'recent-data' && v instanceof ArrayBuffer) throw new DOMException('空きが足りない（検査）', 'QuotaExceededError');
      return add.call(this, v, k);
    };
  }, { opposite: srv === prod ? Object.fromEntries(Object.entries(want).map(([k, v]) => [k, !v])) : null, full });
  const page = await context.newPage();
  page.setDefaultTimeout(20000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(srv.url);
  await page.waitForFunction((d) => (d ? !!window.__jww : !document.getElementById('welcome').classList.contains('hidden')), srv === dev);
  await page.waitForTimeout(300);
  const open = async (file) => {
    await page.setInputFiles('#file', file);
    await page.waitForTimeout(400);
    await page.waitForFunction(() => !document.getElementById('confirm-dialog').classList.contains('hidden')
      || (!window.__jww?.active && !window.__jww?.earlyReading && document.getElementById('loading').classList.contains('hidden')));
    await page.waitForTimeout(400);
  };
  const look = () => page.evaluate(() => {
    const a = window.__jww;
    const shown = (id) => { const e = document.getElementById(id); return !!e && !e.classList.contains('hidden') && e.getClientRects().length > 0; };
    return { title: document.getElementById('title').textContent, scene: a ? !!a.scene : null, origin: a?.scene?.origin ?? null, records: a?.records.length,
      offer: shown('partial-offer'), missing: shown('btn-missing'), asking: shown('confirm-dialog'), hint: document.getElementById('hint').textContent };
  });
  return { context, page, errors, open, look };
}

{
  const p = await start(prod);
  await p.open(good);
  let s = await p.look();
  check('ふつうの図面は何も聞かれずに開き、印も無い', s.title === 'good.jww' && !s.offer && !s.missing && !s.asking, s);
  await p.open(cut);
  s = await p.look();
  check(`こわれた図面（${state(want.damage)}）：途中で切れた図面は${want.damage ? '「読めた所だけ見る」の案内を出す' : '開けないと知らせるだけ'}`, s.offer === want.damage && s.title === 'good.jww', s);
  if (s.offer) await p.page.evaluate(() => document.getElementById('partial-offer').remove());
  await p.open(broken);
  s = await p.look();
  check(`こわれた図面（${state(want.damage)}）：図形がこわれた図面は${want.damage ? '案内を出してから' : '知らせずに開く'}`, want.damage ? s.offer && s.title === 'good.jww' : !s.offer && !s.missing && s.title === 'broken.jww', s);
  if (s.offer) await p.page.evaluate(() => document.getElementById('partial-offer').remove());
  check('本番ビルド：エラーが出ていない', p.errors.length === 0, p.errors);
  await p.context.close();
}
{
  const p = await start(dev);
  await p.open(good);
  let s = await p.look();
  check('近い図面は、入でも切でも寄せない', s.title === 'good.jww' && s.origin === null, s);
  await p.open(far);
  s = await p.look();
  check(`遠い図面（${state(want.farShift)}）：${want.farShift ? '図面の中ほどへ寄せる' : '寄せない'}`, s.title === 'far.jww' && Array.isArray(s.origin) === want.farShift && !s.offer, s);
  await p.open(big);
  s = await p.look();
  check('保存できている図面のあとの大きい図面は、聞かずに開く', s.title === 'big.jww' && !s.asking, s);
  check('エラーが出ていない', p.errors.length === 0, p.errors);
  await p.context.close();
}
{
  const p = await start(dev, true);
  await p.open(good);
  await p.page.evaluate(() => {
    const a = window.__jww;
    a.addPoint(a.snapIndex.query(0, 0, 0.5)); a.addPoint(a.snapIndex.query(12, 9, 0.5)); a.recordMeasure();
  });
  await p.open(big);
  let s = await p.look();
  check(`前の図面を先に閉じる（${state(want.askRelease)}）：保存できていないとき${want.askRelease ? 'は聞く' : 'も聞かずに開く'}`, want.askRelease ? s.asking && s.title === 'good.jww' : !s.asking && s.title === 'big.jww', s);
  if (s.asking) {
    await p.page.waitForTimeout(600);
    await p.page.click('#btn-confirm-cancel');
    await p.page.waitForTimeout(500);
    s = await p.look();
    check('「やめる」で、前の図面と記録がそのまま残る', s.title === 'good.jww' && s.scene && s.records === 1 && !s.asking, s);
  } else {
    check('開いたあと、窓も読み込み中も残らない', s.scene && !s.asking, s);
  }
  check('保存できないとき：エラーが出ていない', p.errors.length === 0, p.errors);
  await p.context.close();
}
await browser.close();
await prod.close();
await dev.close();
console.log(failures ? `${failures} 件 NG` : 'すべて OK');
process.exit(failures ? 1 : 0);
