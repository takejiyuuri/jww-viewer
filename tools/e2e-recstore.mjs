// 計測の記録を端末に残す試作（src/records/、既定は切）を、Web 版の画面で確かめる。
// ブラウザを本当に閉じて（強制終了も）開き直し、記録が戻るか・別の図面に出ないか・失敗したときに前の記録が残るかを見る。
// 環境変数 E2E_BROWSER=webkit で Safari と同じ WebKit（容量不足は空きの上書きができないので chromium だけ）
// 引数：確かめる組だけ（例 node tools/e2e-recstore.mjs 基本 強制終了）。省けば全部
import { chromium, devices, webkit } from 'playwright';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { makeJww } from './jww-synth.mjs';
import { unitlessDxf } from './dxf-synth.mjs';

process.env.VITE_RECSTORE = 'on';
const { startServer } = await import('./serve.mjs');
const srv = await startServer({ port: Number(process.env.PORT ?? 5361), host: false, quiet: true });
const only = process.argv.slice(2);
const isWebkit = process.env.E2E_BROWSER === 'webkit';
const work = mkdtempSync(path.join(tmpdir(), 'recstore-'));

const results = [];
const errors = [];
const check = (name, ok, info) => {
  results.push({ name, ok });
  console.log(`${ok ? 'ok' : 'NG'}: ${name}${ok ? '' : ` ${JSON.stringify(info ?? {})}`}`);
};

// ---------- 図面（縮尺 1/50、用紙の mm で書く） ----------
const S = 50;
const plan = (wide = 200) => makeJww({
  scale: S,
  entities: [
    { line: [0, 0, wide, 0] }, { line: [wide, 0, wide, 120] }, { line: [wide, 120, 0, 120] }, { line: [0, 120, 0, 0] }, { line: [80, 0, 80, 120] },
    { dim: [0, -20, 80, -20], value: '4000' }, { dim: [80, -20, 200, -20], value: '6000' },
  ],
});
const file = (name, bytes) => ({ name, mimeType: 'application/octet-stream', buffer: Buffer.from(bytes) });
const A = file('1階平面図.jww', plan());
const A2 = file('1階平面図_最新.jww', plan());
const REV = file('1階平面図.jww', plan(200.5));
const B = file('2階平面図.jww', plan(180));

// ---------- 操作 ----------
let profileNo = 0;
const profile = () => path.join(work, `p${++profileNo}`);
const launch = async (dir, opts = {}) => {
  const ctx = await (isWebkit ? webkit : chromium).launchPersistentContext(dir, {
    ...devices['iPhone 14 Pro'], hasTouch: true, ...opts,
    ...(isWebkit ? {} : { args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--remote-debugging-port=0'] }),
  });
  ctx.setDefaultTimeout(8000);
  const page = ctx.pages()[0] ?? await ctx.newPage();
  await visit(page);
  return { ctx, page };
};
const visit = async (page) => {
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  await page.goto(srv.url, { waitUntil: 'load' });
  await page.waitForFunction(() => window.__jww?.recPlus);
};
/** 図面が出て、前の記録を読み終えるまで待つ */
const settled = async (page) => {
  await page.waitForFunction(() => {
    const a = window.__jww;
    const r = a.recPlus;
    return a.scene && !a.active && r.cur && r.keptView !== '';
  }, null, { timeout: 30000 });
  await page.waitForTimeout(150);
};
const openFile = async (page, f) => {
  const n = await page.evaluate(() => window.__jww.recPlus.opened);
  await page.setInputFiles('#file', f);
  // 図面を外したときに 1 つ、開いたときに 1 つ進む
  await page.waitForFunction((n) => window.__jww.recPlus.opened >= n + 2, n);
  await settled(page);
};
const tapWorld = async (page, x, y) => {
  const [cx, cy] = await page.evaluate(([x, y]) => window.__jww.toCss(x, y), [x, y]);
  await page.touchscreen.tap(cx, cy);
  await page.waitForTimeout(120);
};
const record = async (page, pts, mode = 'length') => {
  if (await page.evaluate(() => window.__jww.measurePrefs.mode) !== mode) {
    await page.click(`#seg-mode [data-mode="${mode}"]`);
    await page.waitForTimeout(300);
  }
  await page.evaluate(() => window.__jww.fitView?.());
  // 札の上を押すと、点を置かずにその記録を見せる（今と同じ）ので、置くあいだは札を隠す
  await page.evaluate(() => { window.__b = window.__jww.showBadges; window.__jww.showBadges = false; });
  for (const [x, y] of pts) await tapWorld(page, x, y);
  await page.evaluate(() => { window.__jww.showBadges = window.__b; });
  await page.waitForTimeout(450);
  await page.click('#btn-record');
};
const idle = (page) => page.evaluate(() => window.__jww.recPlus.idle());
/** 端末から読み戻したものを比べる形（1 件ずつの中身） */
const live = (page) => page.evaluate(() => window.__jww.records.map((r) => ({
  uid: r.uid, no: r.no, mode: r.mode, name: r.name, value: r.value, scaleText: r.scaleText, raw: r.raw, pts: r.points.map((p) => [p.x, p.y, p.kind]), outside: !!r.outside,
})));
const hint = (page) => page.evaluate(() => document.getElementById('hint').textContent);
const shown = (page, id) => page.evaluate((id) => !document.getElementById(id).classList.contains('hidden'), id);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const openList = async (page) => { await page.click('#btn-records'); await page.waitForTimeout(150); };
const rows = (page) => page.evaluate(() => [...document.querySelectorAll('#rec-list .recent-row')].map((r) => r.textContent));

const groups = {
  async 基本() {
    const dir = profile();
    let { ctx, page } = await launch(dir);
    await openFile(page, A);
    await record(page, [[0, 0], [80, 0]]);
    check('記録した直後、値の段に「① 距離… 記録しました［名前を付ける］」が出る', await page.isVisible('#rec-named-btn') && (await page.textContent('#rec-named-main')).startsWith('① 距離 4.000 m'), await page.textContent('#rec-named-main'));
    await page.click('#rec-named-btn');
    await page.fill('#rec-name-input', '廊下 南側');
    await page.click('#rec-name-ok');
    await record(page, [[80, 0], [200, 0]]);
    await tapWorld(page, 80, 60);
    check('名前を付けずに次の点を置くと、「名前を付ける」の段は消え、そのまま測れる', !await page.isVisible('#rec-named-btn') && await page.evaluate(() => window.__jww.points.length) === 1);
    await page.waitForTimeout(400);
    await page.click('#btn-clear');
    await page.waitForTimeout(1200);
    await record(page, [[0, 0], [80, 0], [80, 120], [0, 120]], 'area');
    await record(page, [[0, 0], [80, 0], [80, 120]], 'angle');
    await idle(page);
    const before = await live(page);
    await ctx.close();

    ({ ctx, page } = await launch(dir));
    await settled(page);
    const after = await live(page);
    check('ブラウザを閉じて開き直すと、前回の図面といっしょに 4 件とも同じ中身・同じ位置で戻る', before.length === 4 && same(before, after) && before[0].name === '廊下 南側', { before, after });
    check('戻したことを知らせる', (await hint(page)).includes('前回の計測の記録 4 件を戻しました'), await hint(page));
    check('図面の札も 4 つ出る', await page.evaluate(() => window.__jww.recordBadges().length) === 4);

    // 続きの番号で記録できる
    await record(page, [[0, 120], [200, 120]]);
    const five = await live(page);
    check('続けて記録すると ⑤ になる', five.length === 5 && five[4].no === 5);

    // 別の図面を開くとき、消える確認は出ない
    await page.click('#btn-open');
    await page.waitForSelector('#recent-list [data-open]');
    check('残せていれば、別の図面を開くときの「消えます」の窓は出ない', await page.evaluate(() => { let ran = false; window.__jww.whenDiscardOk(() => { ran = true; }); return ran; }) && !await shown(page, 'confirm-dialog'));
    await page.click('#btn-files-close');
    await openFile(page, B);
    check('別の図面には出ない', (await live(page)).length === 0 && !(await hint(page)).includes('消えました'), await hint(page));
    await openFile(page, A2);
    check('名前を変えた同じ図面では戻る', (await live(page)).length === 5);
    await openFile(page, REV);
    check('改訂した（同じ名前・中身が違う）図面には戻さず、前の版の記録があると知らせる', (await live(page)).length === 0 && (await hint(page)).includes('同じ名前で中身の違う図面の記録があります'), await hint(page));
    await record(page, [[0, 0], [80, 0]]);
    await openFile(page, A);
    check('元の図面に戻ると、元の 5 件だけ', (await live(page)).length === 5);
    await ctx.close();
  },

  async 一覧() {
    const dir = profile();
    let { ctx, page } = await launch(dir);
    await openFile(page, A);
    await record(page, [[0, 0], [80, 0]]);
    await record(page, [[80, 0], [200, 0]]);
    await record(page, [[0, 0], [80, 0], [80, 120], [0, 120]], 'area');
    await record(page, [[0, 0], [80, 0], [80, 120]], 'angle');
    await openList(page);
    // 選んで合計
    await page.click('#rec-pick');
    for (let i = 0; i < 4; i++) await page.click(`#rec-list [data-pick] >> nth=${i}`);
    const sum = await page.textContent('#rec-sum');
    check('選ぶと、種類ごとの合計が出て、角度は合計しないと分かる', (await page.textContent('#rec-title')) === '4 件を選択' && sum.includes('距離（2）10.000 m') && sum.includes('面積（1）') && sum.includes('角度（1）は合計なし'), sum);
    await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (t) => { window.__copied = t; } } }));
    await page.click('#rec-pick-copy');
    const copied = await page.evaluate(() => window.__copied);
    check('コピーに、図面の名前・番号・種類・値・合計が入る', copied.split('\n').length === 6 && copied.startsWith('1階平面図.jww 計測の記録') && copied.includes('合計　距離（2 件）10.000 m'), copied);
    // 選んで消す → 元に戻す
    await page.click('#rec-list [data-pick] >> nth=3');
    await page.click('#rec-list [data-pick] >> nth=2');
    const four = await live(page);
    await page.click('#rec-pick-del');
    check('選んだ 2 件だけ消え、「元に戻す」が出る', (await live(page)).map((r) => r.no).join() === '3,4' && (await rows(page))[0].includes('2 件'), await rows(page));
    await page.click('[data-undo]');
    check('元に戻すと、番号も順番も元どおり', same(await live(page), four));
    // 1 件消して閉じる
    await page.click('#rec-list [data-del] >> nth=1');
    await page.click('#rec-close');
    await openList(page);
    check('一覧を閉じたら「元に戻す」は消える', !(await rows(page)).some((r) => r.includes('元に戻す')) && (await live(page)).length === 3);
    // 名前の候補
    await page.click('#rec-list [data-edit] >> nth=0');
    await page.fill('#rec-name-input', '柱芯');
    await page.keyboard.press('Enter');
    await page.click('#rec-list [data-edit] >> nth=1');
    check('前に付けた名前が候補に出る', (await page.textContent('#rec-name-chips')) === '柱芯');
    await page.click('#rec-name-chips [data-name]');
    check('候補を押すだけで名前が付く', (await live(page)).filter((r) => r.name === '柱芯').length === 2);
    const kept = await live(page);
    await idle(page);
    await ctx.close();
    ({ ctx, page } = await launch(dir));
    await settled(page);
    check('消した記録は戻らず、名前は残る', same(await live(page), kept), await live(page));
    // すべて消す
    await openList(page);
    await page.click('#rec-clear');
    check('すべて消すときだけ確かめる', await shown(page, 'confirm-dialog') && (await page.textContent('#confirm-title')).includes('（3 件）'));
    await page.click('#btn-confirm-cancel');
    check('やめれば残る', (await live(page)).length === 3);
    await page.click('#rec-clear');
    await page.waitForTimeout(600); // 出た直後の押し間違いよけ
    await page.click('#btn-confirm-ok');
    await idle(page);
    await ctx.close();
    ({ ctx, page } = await launch(dir));
    await settled(page);
    check('すべて消したあと開き直しても戻らない', (await live(page)).length === 0, await live(page));
    await record(page, [[0, 0], [80, 0]]);
    check('次の記録は ① から', (await live(page))[0].no === 1);

    // 残した記録の一覧
    await openFile(page, REV);
    await record(page, [[0, 0], [80, 0]]);
    await record(page, [[0, 120], [80, 120]]);
    await idle(page);
    await page.click('#btn-open');
    await page.waitForSelector('#rec-saved:not(.hidden)');
    await page.click('#rec-saved');
    await page.waitForSelector('#rec-list [data-drawing]');
    const list = await rows(page);
    check('残した計測の記録に、同じ名前の 2 枚が別々に並ぶ', list.length === 2 && list[0].includes('2 件') && list[0].includes('表示中') && list[1].includes('1 件') && list.every((r) => r.includes('同じ名前で中身が違う図面あり')), list);
    await page.click('#rec-list [data-drawing] >> nth=1');
    await page.waitForSelector('[data-copy-doc]');
    check('図面を開かずに、前の版の記録の値を見られる', (await rows(page)).length === 1 && (await rows(page))[0].includes('4.000 m'), await rows(page));
    await page.click('#rec-close');
    await page.click('#rec-list [data-drop] >> nth=1');
    await page.waitForTimeout(600); // 出た直後の押し間違いよけ
    await page.click('#btn-confirm-ok');
    await page.waitForFunction(() => document.querySelectorAll('#rec-list .recent-row').length === 1);
    check('図面ごとに消せる。表示中の図面の記録は残る', (await live(page)).length === 2);
    await page.click('#rec-close');
    check('「戻る」で図面の一覧に戻る', await shown(page, 'files-panel'));
    await ctx.close();
  },

  async 起点とDXF() {
    const dir = profile();
    let { ctx, page } = await launch(dir);
    await openFile(page, A);
    await page.click('#btn-tool-ruishin');
    await page.waitForTimeout(200);
    await page.evaluate(() => { const a = window.__jww; a.setRuishinOn?.(true); });
    await page.click('#btn-ruishin-flip');
    await page.waitForTimeout(200);
    const flip = await page.evaluate(() => [...window.__jww.origins.values()].map((o) => [o.x, o.y]));
    await idle(page);
    await ctx.close();
    ({ ctx, page } = await launch(dir));
    await settled(page);
    const back = await page.evaluate(() => [...window.__jww.origins.values()].map((o) => [o.x, o.y]));
    check('動かした起点が戻る（I-041）', flip.length > 0 && same(flip, back) && (await hint(page)).includes('動かした起点を戻しました'), { flip, back, hint: await hint(page) });
    // 開いただけの図面には何も書かない
    await openFile(page, B);
    await idle(page);
    const docs = await page.evaluate(() => new Promise((res) => {
      const q = indexedDB.open('jww-records');
      q.onsuccess = () => { const g = q.result.transaction('docs').objectStore('docs').getAllKeys(); g.onsuccess = () => { q.result.close(); res(g.result.length); }; };
    }));
    check('開いただけの図面の分は書かない', docs === 1, docs);

    // DXF
    const D = file('敷地.dxf', unitlessDxf());
    // 開発サーバは、DXF を初めて開いたときに部品を読み足してページを読み直すことがある。先に 1 回開いて落ち着かせる
    await page.setInputFiles('#file', D);
    await page.waitForTimeout(2500);
    await page.goto(srv.url, { waitUntil: 'load' });
    await page.waitForFunction(() => window.__jww?.recPlus);
    await openFile(page, B);
    await openFile(page, D);
    await page.evaluate(() => { const a = window.__jww; a.dxfUnit = 6; a.dxfScale = 100; a.applyDxfScale(a.scene, a.info); a.updateReadout(); a.recPlus.touched(); });
    const b = await page.evaluate(() => { const a = window.__jww; const e = a.scene.bounds ?? null; return e; });
    const seg = await page.evaluate(() => { const s = window.__jww.scene; return Array.from((s.segs?.data ?? s.lines ?? s.segments ?? []).slice?.(0, 4) ?? []); });
    void b;
    await page.evaluate((seg) => {
      const a = window.__jww;
      const pts = seg.length === 4 ? [[seg[0], seg[1]], [seg[2], seg[3]]] : [[0, 0], [100, 0]];
      a.points = pts.map(([x, y]) => ({ x, y, glayer: 0, kind: 'free', scale: null }));
      a.updateReadout();
      a.recordMeasure();
    }, seg);
    const r1 = await live(page);
    await idle(page);
    // 「最近開いた図面」の側の覚えを消しても、記録の側の単位・縮尺で戻るか
    await page.evaluate(() => localStorage.clear());
    await openFile(page, B);
    await openFile(page, D);
    const r2 = await live(page);
    const dxf = await page.evaluate(() => [window.__jww.dxfUnit, window.__jww.dxfScale]);
    check('DXF は、記録したときの単位・縮尺もいっしょに戻る', same(r1, r2) && same(dxf, [6, 100]), { r1, r2, dxf });
    await ctx.close();
  },

  async 二つの窓() {
    const { ctx, page } = await launch(profile());
    await openFile(page, A);
    await record(page, [[0, 0], [80, 0]]);
    await idle(page);
    const two = await ctx.newPage();
    await visit(two);
    await settled(two);
    await record(two, [[80, 0], [200, 0]]);
    await idle(two);
    await page.bringToFront();
    await record(page, [[0, 120], [200, 120]]);
    await page.click('#btn-records');
    await idle(page);
    await openFile(two, B);
    await openFile(two, A);
    const all = await live(two);
    check('同じ図面を 2 つの窓で記録しても、互いの記録を消さない（番号が重なったら続きの番号になる）', all.length === 3 && same(all.map((r) => r.no), [1, 2, 3]), all);
    await ctx.close();
  },

  async 容量不足() {
    const dir = profile();
    let { ctx, page } = await launch(dir);
    await openFile(page, A);
    await record(page, [[0, 0], [80, 0]]);
    await idle(page);
    await ctx.close();
    // ブラウザは書くたびに空きを調べ直さない（しばらく覚えている）ので、開き直して、書く前に空きを無くす
    ({ ctx, page } = await launch(dir));
    await settled(page);
    const cdp = await ctx.newCDPSession(page);
    const origin = new URL(srv.url).origin;
    await cdp.send('Storage.overrideQuotaForOrigin', { origin, quotaSize: 1 });
    await record(page, [[80, 0], [200, 0]]);
    await idle(page);
    check('空きがないとき、上のバーの「記録」に印が付き、記録は画面に残る', await page.evaluate(() => document.getElementById('btn-records').classList.contains('rec-bad')) && (await live(page)).length === 2,
      await page.evaluate(() => window.__jww.recPlus.keeper.state(window.__jww.recPlus.cur.id)));
    await openList(page);
    check('一覧に「端末に残せていません」と「もう一度」が出る', (await page.textContent('#rec-alert')).includes('端末に残せていません') && await page.isVisible('[data-retry]'));
    check('残せていないあいだは、別の図面を開く前に確かめる', await page.evaluate(() => { let ran = false; window.__jww.whenDiscardOk(() => { ran = true; }); return !ran; }) && await shown(page, 'confirm-dialog'));
    await page.click('#btn-confirm-cancel');
    // このまま終わっても、前の 1 件は残っている
    const other = await ctx.newPage();
    await visit(other);
    await settled(other);
    check('残せなかったときも、前の記録はそのまま残っている', (await live(other)).length === 1);
    await other.close();
    await cdp.send('Storage.overrideQuotaForOrigin', { origin });
    if (!await shown(page, 'records-panel')) await openList(page);
    await page.click('[data-retry]');
    await idle(page);
    check('空きができて「もう一度」を押すと入り、印が消える', !await shown(page, 'rec-alert') && !await page.evaluate(() => document.getElementById('btn-records').classList.contains('rec-bad')));
    await ctx.close();
    ({ ctx, page } = await launch(dir));
    await settled(page);
    check('開き直すと 2 件とも戻る', (await live(page)).length === 2);
    await ctx.close();
  },

  async 強制終了() {
    const dir = profile();
    let expect = 0;
    let lost = 0, bad = 0, mid = 0;
    const rounds = 20;
    for (let k = 0; k < rounds; k++) {
      const { ctx, page } = await launch(dir);
      // 開いてすぐ強制終了すると、次の起動では前回の図面を自動で開かない（落ち続けるのを防ぐ今の決まり）ので、そのときは開き直す
      const auto = k > 0 && await page.waitForFunction(() => window.__jww.scene, null, { timeout: 2500 }).then(() => true, () => false);
      if (!auto) await openFile(page, A);
      await settled(page);
      const now = await live(page);
      if (now.length < expect) { lost++; }
      if (now.some((r, i) => r.no !== i + 1 || r.pts.length !== 2)) bad++;
      if (k === rounds - 1) { await ctx.close(); break; }
      // 続けて記録しながら、書き終わったと返った数を外へ出し、途中でブラウザごと止める
      let saved = now.length;
      await page.exposeFunction('__saved', (n) => { saved = Math.max(saved, n); });
      await page.evaluate(() => {
        const a = window.__jww;
        const one = () => {
          a.points = [{ x: 0, y: 0, glayer: 0, kind: 'free', scale: null }, { x: 80, y: a.records.length, glayer: 0, kind: 'free', scale: null }];
          a.updateReadout();
          a.recordMeasure();
          const n = a.records.length;
          void a.recPlus.keeper.running?.then(() => { if (a.recPlus.safe() && !a.recPlus.keeper.dirty(a.recPlus.cur.id)) window.__saved(n); });
        };
        window.__t = setInterval(() => { if (a.records.length < 200) one(); }, 6);
      });
      await page.waitForTimeout(40 + Math.floor(Math.random() * 60));
      const inFlight = await page.evaluate(() => window.__jww.recPlus.keeper.running !== null).catch(() => true);
      if (inFlight) mid++;
      const browserPid = pidOf(dir);
      for (const p of browserPid) { try { process.kill(p, 'SIGKILL'); } catch { /* もう終わっている */ } }
      await ctx.close().catch(() => {});
      expect = saved;
      rmSync(path.join(dir, 'SingletonLock'), { force: true });
    }
    check(`書いている途中でブラウザごと強制終了 ${rounds - 1} 回（うち書いている最中 ${mid} 回）：書き終えた記録は 1 件も失わず、こわれない（最後 ${expect} 件）`, lost === 0 && bad === 0 && expect > 10, { lost, bad, expect });
  },

  async 上限() {
    const { ctx, page } = await launch(profile());
    await openFile(page, A);
    await page.evaluate(() => {
      const a = window.__jww;
      for (let i = 0; i < 201; i++) {
        a.points = [{ x: 0, y: 0, glayer: 0, kind: 'free', scale: null }, { x: 80, y: i / 4, glayer: 0, kind: 'free', scale: null }];
        a.updateReadout();
        a.recordMeasure();
      }
    });
    check('200 件まで。それ以上は知らせて、点は残す', (await live(page)).length === 200 && (await hint(page)).includes('200 件まで') && await page.evaluate(() => window.__jww.points.length) === 2, await hint(page));
    await idle(page);
    await openFile(page, B);
    await openFile(page, A);
    check('200 件とも戻る', (await live(page)).length === 200);
    await ctx.close();
  },
};

/** そのプロファイルで動いているブラウザの番号（この検査が起動したものだけ） */
function pidOf(dir) {
  return execFileSync('ps', ['-axww', '-o', 'pid=,command='], { encoding: 'utf8', maxBuffer: 1 << 26 }).split('\n')
    .filter((l) => l.includes(dir)).map((l) => Number(l.trim().split(/\s+/)[0])).filter((p) => p && p !== process.pid);
}

for (const [name, fn] of Object.entries(groups)) {
  if (only.length && !only.includes(name)) continue;
  console.log(`--- ${name}`);
  try {
    await fn();
  } catch (e) {
    check(`${name}：最後まで動く`, false, String(e).slice(0, 600));
  }
}
await srv.close();
rmSync(work, { recursive: true, force: true });
const real = errors.filter((e) => !/ERR_ABORTED|net::/.test(e));
check('画面のエラーが出ない', real.length === 0, real.slice(0, 5));
const ng = results.filter((r) => !r.ok).length;
console.log(ng ? `NG ${ng} / ${results.length}` : `全部 OK（${results.length} 項目）`);
process.exit(ng ? 1 : 0);
