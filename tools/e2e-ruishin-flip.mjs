// 累進寸法の起点反転（1.6.0 ①、D-189 B 案・D-206 1-2〜1-6）を画面で確かめる。
// 見本の図面（横・縦・斜めの列と、隠すレイヤの列）を開き、「全列を反転」「この列を反転」を押して次を見る。
//   1. 起点がそれぞれの列の反対の端（寸法線の上の端の点）に置かれるか。真ん中・範囲の外・寸法線から離れた点の決め方
//   2. 画面に書かれた累進の値が、寸法値の文字から検査の中で足し上げた値と一致するか
//   3. 全列でも履歴は 1 回。戻ると反転する前の起点（手で置いた寸法線から離れた点も）がそのまま戻り、進むで反転後へ
//   4. 隠したレイヤの列は動かない。隠している間に戻る・進むしても、表示に戻したとき正しい
//   5. ボタンの名前（この列／全列）・押せる条件・2 段の並び（幅 320 の iPhone・横向きでも収まる）
// 引数：出力先のフォルダ（画面の写し）。node tools/e2e-ruishin-flip.mjs [出力先]
import { chromium, devices } from 'playwright';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { startServer } from './serve.mjs';
import { makeJww } from './jww-synth.mjs';

const srv = await startServer({ port: 5351, host: false, quiet: true });
const outDir = process.argv[2] ?? '.';

// ---------- 見本の図面（縮尺 1/100、実寸 mm で書く） ----------
const S = 100;
const ents = [];
/** 検査の中で使う列（端の点の実寸と、各区間の寸法値） */
const chains = {};
const chainOf = (name, pts, values, layer = [0, 0]) => {
  for (let i = 0; i + 1 < pts.length; i++) {
    const [x1, y1] = pts[i], [x2, y2] = pts[i + 1];
    ents.push({ dim: [x1 / S, y1 / S, x2 / S, y2 / S], value: values[i], layer, ext: 300 / S });
  }
  const cum = [0];
  for (const v of values) cum.push(cum[cum.length - 1] + Number(v));
  chains[name] = { pts, cum };
};
// 横：真ん中（3000）がちょうど端の 1 つ
chainOf('横', [[0, -1000], [1000, -1000], [3000, -1000], [6000, -1000]], ['1000', '2000', '3000']);
// 縦
chainOf('縦', [[-3000, 0], [-3000, 1000], [-3000, 2500], [-3000, 4000]], ['1000', '1500', '1500']);
// 斜め（向き 3:4）
chainOf('斜め', [[8000, 0], [8600, 800], [9800, 2400]], ['1000', '2000']);
// 隠すレイヤ 0-1 の列
chainOf('隠す', [[0, -3000], [1000, -3000], [2000, -3000]], ['1000', '1000'], [0, 1]);
const work = mkdtempSync(path.join(tmpdir(), 'ruishin-flip-'));
const file = path.join(work, 'flip.jww');
writeFileSync(file, makeJww({ entities: ents, scale: S }));

// ---------- 画面 ----------
const browser = await chromium.launch({
  ...(process.env.PW_CHROMIUM ? { executablePath: process.env.PW_CHROMIUM } : {}),
  args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
});
const errors = [];
const context = await browser.newContext({ ...devices['iPhone 14 Pro'], hasTouch: true });
const page = await context.newPage();
page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
await page.addInitScript(() => {
  const orig = CanvasRenderingContext2D.prototype.fillText;
  window.__texts = null;
  CanvasRenderingContext2D.prototype.fillText = function (text, x, y, ...rest) {
    if (window.__texts && this.canvas.id === window.__overlayId) window.__texts.push(String(text));
    return orig.call(this, text, x, y, ...rest);
  };
});
await page.goto(srv.url, { waitUntil: 'networkidle' });
await page.setInputFiles('#file', file);
await page.waitForFunction(() => window.__jww?.scene?.entities?.count > 0, null, { timeout: 60000 });
await page.waitForTimeout(800);
await page.click('#btn-tool-ruishin');

const results = [];
const check = (name, ok, info) => { results.push({ name, ok, ...(info ? { info } : {}) }); if (!ok) console.log('NG', name, JSON.stringify(info ?? {})); };

const near = (p, q, tol = 0.5) => Math.hypot(p[0] - q[0], p[1] - q[1]) <= tol;
/** アプリの列（両端の点・起点、実寸 mm） */
const appChains = () => page.evaluate((S) => {
  const a = window.__jww;
  const at = (c, t) => [(c.ux * t + c.nx * c.offset) * S, (c.uy * t + c.ny * c.offset) * S];
  return a.chains.map((c) => {
    const o = a.origins.get(c.id);
    return { id: c.id, lo: at(c, c.stops[0]), hi: at(c, c.stops[c.stops.length - 1]), origin: [o.x * S, o.y * S] };
  });
}, S);
/** 検査の列の名前 → アプリの列（両端の点で見分ける。向きはどちらでもよい） */
async function find() {
  const out = {};
  for (const c of await appChains()) {
    for (const [name, e] of Object.entries(chains)) {
      const a = e.pts[0], b = e.pts[e.pts.length - 1];
      // first＝アプリの最初の端（既定の起点）、last＝最後の端。rev は検査の点の並びと逆向きか
      if (near(c.lo, a) && near(c.hi, b)) out[name] = { ...c, first: a, last: b, rev: false };
      else if (near(c.lo, b) && near(c.hi, a)) out[name] = { ...c, first: b, last: a, rev: true };
    }
  }
  return out;
}
const flip = () => page.click('#btn-ruishin-flip');
const hint = () => page.evaluate(() => document.getElementById('hint')?.textContent ?? '');
const histLen = () => page.evaluate(() => window.__jww.originPast.length);
const select = (id) => page.evaluate((id) => { const a = window.__jww; a.activeChain = id; a.updateRuishinPanel(); }, id);
const setOrigin = (id, x, y) => page.evaluate(({ id, x, y, S }) => window.__jww.setOrigin(id, { x: x / S, y: y / S }), { id, x, y, S });
const undo = () => page.evaluate(() => window.__jww.undoOrigin());
const redo = () => page.evaluate(() => window.__jww.redoOrigin());
const toggleLayer = (k) => page.evaluate((k) => window.__jww.toggleLayer(k), k);
const buttons = () => page.evaluate(() => {
  const r = document.getElementById('btn-ruishin-reset'), f = document.getElementById('btn-ruishin-flip');
  return { reset: r.textContent, flip: f.textContent, flipDisabled: f.disabled, flipLabel: f.getAttribute('aria-label') };
});
let revOf = {};
/** 列の名前 → 起点が「first」（最初の端）「last」（最後の端）のどちらか（どちらでもなければ点そのもの） */
async function where() {
  const cs = await find();
  revOf = Object.fromEntries(Object.entries(cs).map(([n, c]) => [n, c.rev]));
  const out = {};
  for (const [name, c] of Object.entries(cs)) out[name] = near(c.origin, c.first, 0.01) ? 'first' : near(c.origin, c.last, 0.01) ? 'last' : c.origin.map((v) => Math.round(v * 100) / 100).join(',');
  return out;
}
/** 書かれた値（起点が端にある列だけ。起点の端は値を書かず丸だけ） */
async function labels() {
  await page.evaluate(() => { window.__jww.activeChain = -1; window.__texts = []; window.__jww.requestDraw(true); });
  await page.waitForTimeout(250);
  return page.evaluate(() => { const t = window.__texts; window.__texts = null; return t.slice().sort(); });
}
function expectedLabels(w) {
  const out = [];
  for (const [name, at] of Object.entries(w)) {
    const { cum } = chains[name];
    const i0 = (at === 'first') !== revOf[name] ? 0 : cum.length - 1;
    for (let i = 0; i < cum.length; i++) if (i !== i0) out.push(String(Math.abs(cum[i] - cum[i0])));
  }
  return out.sort();
}
/** 並び順によらず同じか（列の名前の順は比べない） */
const canon = (v) => (Array.isArray(v) || typeof v !== 'object' || v === null ? v : Object.fromEntries(Object.keys(v).sort().map((k) => [k, v[k]])));
const same = (a, b) => JSON.stringify(canon(a)) === JSON.stringify(canon(b));
async function expectWhere(step, want, withLabels = false) {
  const got = await where();
  check(`${step}：起点`, same(got, want), same(got, want) ? undefined : { got, want });
  if (withLabels) {
    const l = await labels();
    const wl = expectedLabels(got);
    check(`${step}：書かれた値`, same(l, wl), same(l, wl) ? undefined : { got: l.join(' '), want: wl.join(' ') });
  }
}
const all = (v, names = Object.keys(chains)) => Object.fromEntries(names.map((n) => [n, v]));

// ---------- 1. 押せる条件と名前 ----------
{
  const b = await buttons();
  check('1a 累進表示が切のあいだは「全列を反転」を押せない', b.flipDisabled && b.flip === '全列を反転', b);
  await page.click('#btn-ruishin-on');
  await page.evaluate(() => { window.__overlayId = window.__jww.overlay.canvas.id; });
  await page.waitForTimeout(300);
  const b2 = await buttons();
  check('1b 累進表示を入れると押せる。名前は「全列を戻す」「全列を反転」', !b2.flipDisabled && b2.flip === '全列を反転' && b2.reset === '全列を戻す', b2);
  const cs = await find();
  check('1c 横・縦・斜め・隠すの 4 列がある', Object.keys(cs).length === 4, { names: Object.keys(cs) });
  await expectWhere('1d 開いた直後はどの列も最初の端', all('first'), true);
}

// ---------- 2. 全列を反転（それぞれの列の反対の端へ、履歴は 1 回） ----------
{
  const h0 = await histLen();
  await flip();
  check('2a 全列を反転：履歴は 1 回', (await histLen()) === h0 + 1, { h0, h: await histLen() });
  check('2b 案内「すべての列の起点を反対の端にしました（4列）」', (await hint()).includes('すべての列の起点を反対の端にしました（4列）'), { hint: await hint() });
  await expectWhere('2c 横・縦・斜めとも反対の端', all('last'), true);
  const cs = await find();
  const onLine = Object.values(cs).every((c) => near(c.origin, c.last, 1e-3));
  check('2d 置いた所は寸法線の上の端の点', onLine);
  await page.screenshot({ path: path.join(outDir, 'flip-2-全列を反転.png') });
  await flip();
  await expectWhere('2e もう一度押すと、反対（最初の端）へ戻る', all('first'), true);
  check('2f 2 回目も履歴は 1 回', (await histLen()) === h0 + 2);
  await undo();
  await expectWhere('2g 戻る 1 回で全列が反転後へ', all('last'));
  await undo();
  await expectWhere('2h もう 1 回戻ると全列が最初の端', all('first'), true);
  await redo();
  await expectWhere('2i 進むで全列が反転後へ', all('last'), true);
  await page.click('#btn-ruishin-reset');
  await expectWhere('2j 全列を戻すで最初の端', all('first'));
}

// ---------- 3. この列を反転 ----------
{
  const cs = await find();
  await select(cs['横'].id);
  const b = await buttons();
  check('3a 列を選ぶと「この列を戻す」「この列を反転」', b.reset === 'この列を戻す' && b.flip === 'この列を反転' && !b.flipDisabled, b);
  const h0 = await histLen();
  await flip();
  check('3b 案内「この列の起点を反対の端にしました」', (await hint()).includes('この列の起点を反対の端にしました'), { hint: await hint() });
  check('3c 履歴は 1 回', (await histLen()) === h0 + 1);
  await expectWhere('3d 選んだ列だけ反対の端', { ...all('first'), 横: 'last' }, true);
  await select(-1);
  const b2 = await buttons();
  check('3e 選びを外すと「全列を反転」に戻る', b2.flip === '全列を反転', b2);
  await page.click('#btn-ruishin-reset');
}

// ---------- 4. 反対の端の決め方（真ん中・範囲の外・寸法線から離れた点） ----------
{
  const cs = await find();
  const id = cs['横'].id;
  // 横の列は 0〜6000、真ん中は 3000（寸法線 y = -1000）。最初の端は 0 の側
  check('4- 横の列の最初の端は x = 0', !cs['横'].rev, { rev: cs['横'].rev });
  const cases = [
    ['4a 寸法線から離れた点（最初の端の側）', 1000, -500, 'last'],
    ['4b 範囲の外で最初の端より手前', -500, -1000, 'last'],
    ['4c 範囲の外で最後の端より先', 7000, -1000, 'first'],
    ['4d ちょうど真ん中は最後の端へ', 3000, -1000, 'last'],
    ['4e 真ん中から 0.05mm（同じとみなす幅の内）は最後の端へ', 3000.05, -1000, 'last'],
    ['4f 真ん中より 1mm 最後の端の側は最初の端へ', 3001, -1000, 'first'],
    ['4g 真ん中より 1mm 最初の端の側は最後の端へ', 2999, -1000, 'last'],
    ['4h 最後の端の側で寸法線から離れた点', 5000, 1200, 'first'],
  ];
  for (const [name, x, y, want] of cases) {
    await setOrigin(id, x, y);
    await select(id);
    await flip();
    const w = (await where())['横'];
    check(`${name} → ${want === 'last' ? '最後' : '最初'}の端`, w === want, { got: w });
    await undo();
    const back = (await find())['横'].origin;
    check(`${name}：戻ると反転する前の点そのもの`, near(back, [x, y], 1e-3), { back });
  }
  await select(-1);
  await page.click('#btn-ruishin-reset');
  await expectWhere('4i 全列を戻した', all('first'), true);
}

// ---------- 5. 隠したレイヤの列は動かない・隠している間の戻る ----------
{
  await toggleLayer(1);
  const names3 = ['横', '縦', '斜め'];
  check('5a レイヤ 0-1 を隠すと列は 3 つ', Object.keys(await find()).length === 3);
  await flip();
  check('5b 案内は（3列）', (await hint()).includes('（3列）'), { hint: await hint() });
  await expectWhere('5c 見えている 3 列だけ反対の端', all('last', names3), true);
  await toggleLayer(1);
  await expectWhere('5d 表示に戻すと、隠していた列は最初の端のまま', { ...all('last', names3), 隠す: 'first' }, true);
  // 全列を反転（隠すの列も見えている）→ 隠す → 戻る → 表示：隠していた列も反転前（最初の端）に戻る
  await flip();
  await expectWhere('5e もう一度全列を反転', { ...all('first', names3), 隠す: 'last' });
  await toggleLayer(1);
  await undo();
  await toggleLayer(1);
  await expectWhere('5f 隠している間に戻る→表示：隠していた列も反転前', { ...all('last', names3), 隠す: 'first' }, true);
  await toggleLayer(1);
  await redo();
  await toggleLayer(1);
  await expectWhere('5g 隠している間に進む→表示：隠していた列も反転後', { ...all('first', names3), 隠す: 'last' }, true);
  await page.click('#btn-ruishin-reset');
}

// ---------- 6. 累進表示を切ると押せない ----------
{
  await page.click('#btn-ruishin-on');
  const b = await buttons();
  const h0 = await histLen();
  await page.evaluate(() => window.__jww.flipOrigins());
  check('6a 累進表示を切ると押せず、呼んでも何もしない', b.flipDisabled && (await histLen()) === h0, { b });
  await page.click('#btn-ruishin-on');
  check('6b 入れ直すと押せる', !(await buttons()).flipDisabled);
}

// ---------- 7. 2 段の並び（幅 320・393・横向き、選んだときの長い名前でも） ----------
for (const [w, h] of [[320, 568], [393, 659], [852, 393]]) {
  await page.setViewportSize({ width: w, height: h });
  await page.waitForTimeout(300);
  for (const sel of [false, true]) {
    const cs = await find();
    await select(sel ? cs['横'].id : -1);
    const r = await page.evaluate(() => {
      const panel = document.getElementById('ruishin-panel').getBoundingClientRect();
      return [...document.querySelectorAll('#ruishin-actions .pill')].map((b) => {
        const q = b.getBoundingClientRect();
        return { id: b.id, text: b.textContent, fits: b.scrollWidth <= b.clientWidth + 1, inside: q.left >= panel.left - 0.5 && q.right <= panel.right + 0.5 && q.bottom <= innerHeight + 0.5,
          top: Math.round(q.top), h: Math.round(q.height), font: parseFloat(getComputedStyle(b).fontSize) };
      });
    });
    const ids = r.map((b) => b.id).join();
    const rows = r.length === 4 && r[0].top === r[1].top && r[2].top === r[3].top && r[2].top >= r[0].top + r[0].h;
    check(`7 幅${w}${sel ? '（列を選んだとき）' : ''}：上の段にスイッチ 2 つ、下の段に戻す・反転。収まり、文字 12px 以上・高さ 40px 以上`,
      ids === 'btn-ruishin-on,btn-ruishin-along,btn-ruishin-reset,btn-ruishin-flip' && rows && r.every((b) => b.fits && b.inside && b.font >= 12 && b.h >= 40),
      { r: r.map((b) => `${b.text} top${b.top} h${b.h} fit${b.fits} in${b.inside}`) });
  }
  await select(-1);
  await page.screenshot({ path: path.join(outDir, `flip-7-ボタン-${w}.png`) });
}

check('画面のエラーなし', errors.length === 0, { errors: errors.slice(0, 5) });
const ng = results.filter((r) => !r.ok);
for (const r of results) console.log(`${r.ok ? 'OK' : 'NG'} ${r.name}`);
console.log(`\n${results.length - ng.length}/${results.length} OK`);
await browser.close();
await srv.close?.();
process.exit(ng.length ? 1 : 0);
