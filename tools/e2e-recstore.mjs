// 計測の記録を端末に残す仕組み（src/records/）を、Web 版で確かめる（一覧の見た目は A-2 で別に確かめる）。
// ブラウザを本当に閉じて（強制終了も）開き直し、記録が戻るか・別の図面に出ないか・失敗したときに前の記録が残るかを見る。
// 環境変数 E2E_BROWSER=webkit で Safari と同じ WebKit（容量不足は空きの上書きができないので chromium だけ）
// 引数：確かめる組だけ（例 node tools/e2e-recstore.mjs 基本 強制終了）。省けば全部
import { chromium, devices, webkit } from 'playwright';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { makeJww } from './jww-synth.mjs';
import { unitlessDxf } from './dxf-synth.mjs';

const { startServer } = await import('./serve.mjs');
const srv = await startServer({ port: Number(process.env.REC_PORT ?? 5365), host: false, quiet: true });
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
  await page.waitForFunction(() => window.__jww?.recStore);
};
/** 図面が出て、前の記録を読み終えるまで待つ */
const settled = async (page) => {
  await page.waitForFunction(() => {
    const a = window.__jww;
    const r = a.recStore;
    return a.scene && !a.active && r.cur && r.keptView !== '';
  }, null, { timeout: 30000 });
  await page.waitForTimeout(150);
};
const openFile = async (page, f) => {
  const n = await page.evaluate(() => window.__jww.recStore.opened);
  await page.setInputFiles('#file', f);
  // 図面を外したときに 1 つ、開いたときに 1 つ進む
  await page.waitForFunction((n) => window.__jww.recStore.opened >= n + 2, n);
  await settled(page);
};
/** 起動したときに前回の図面が出ればそのまま、出なければ（空きがなくて図面を覚えられなかったときなど）開き直す */
const again = async (page, f) => {
  if (!await page.waitForFunction(() => window.__jww.scene, null, { timeout: 2500 }).then(() => true, () => false)) await openFile(page, f);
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
const idle = (page) => page.evaluate(() => window.__jww.recStore.idle());
/** 端末から読み戻したものを比べる形（1 件ずつの中身） */
const live = (page) => page.evaluate(() => window.__jww.records.map((r) => ({
  uid: r.uid, no: r.no, mode: r.mode, name: r.name, value: r.value, scaleText: r.scaleText, raw: r.raw, pts: r.points.map((p) => [p.x, p.y, p.kind]), outside: !!r.outside,
})));
const hint = (page) => page.evaluate(() => document.getElementById('hint').textContent);
const shown = (page, id) => page.evaluate((id) => !document.getElementById(id).classList.contains('hidden'), id);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
/** 記録を消す（一覧の × と同じ） */
const del = (page, no) => page.evaluate((no) => window.__jww.deleteRecord(no), no);
const nameIt = (page, no, name) => page.evaluate(([no, name]) => { const a = window.__jww; a.recStore.rename(a.records.find((r) => r.no === no).uid, name); }, [no, name]);
const summary = (page) => page.evaluate(() => document.getElementById('records-summary').textContent);
const openList = async (page) => { if (!await shown(page, 'records-panel')) await page.click('#btn-records'); await page.waitForTimeout(150); };

const groups = {
  async 基本() {
    const dir = profile();
    let { ctx, page } = await launch(dir);
    await openFile(page, A);
    await record(page, [[0, 0], [80, 0]]);
    await nameIt(page, 1, '廊下 南側');
    await record(page, [[80, 0], [200, 0]]);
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
    check('改訂した（同じ名前・中身が違う）図面には戻さない', (await live(page)).length === 0, await live(page));
    await record(page, [[0, 0], [80, 0]]);
    await openFile(page, A);
    check('元の図面に戻ると、元の 5 件だけ', (await live(page)).length === 5);
    await openList(page);
    check('一覧に「このブラウザに残ります」と出て、「消えます」とは出ない', (await summary(page)) === '5 件・このブラウザに残ります', await summary(page));
    await page.click('#btn-records-close');
    // 消して開き直す・すべて消して開き直す
    await del(page, 2);
    await idle(page);
    await openFile(page, B);
    await openFile(page, A);
    check('消した記録は、開き直しても戻らない（番号は詰めない）', same((await live(page)).map((r) => r.no), [1, 3, 4, 5]), await live(page));
    await openList(page);
    await page.click('#btn-records-clear');
    await page.waitForTimeout(600);
    await page.click('#btn-confirm-ok');
    await idle(page);
    await openFile(page, B);
    await openFile(page, A);
    check('すべて消したあと開き直しても戻らない', (await live(page)).length === 0, await live(page));
    await record(page, [[0, 0], [80, 0]]);
    check('次の記録は ① から', (await live(page))[0].no === 1);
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
    await page.waitForFunction(() => window.__jww?.recStore);
    await openFile(page, B);
    await openFile(page, D);
    await page.evaluate(() => { const a = window.__jww; a.dxfUnit = 6; a.dxfScale = 100; a.applyDxfScale(a.scene, a.info); a.updateReadout(); a.recStore.touched(); });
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
    check('戻した単位・縮尺の内容を知らせる', (await hint(page)).includes('計測の単位・縮尺（m・1/100）'), await hint(page));
    // 前の記録を読み終える前に、利用者が単位・縮尺を選んだとき：選んだほうを変えない
    await openFile(page, B);
    await page.evaluate(() => {
      localStorage.clear();
      const s = window.__jww.recStore.store;
      s.__load = s.load;
      s.load = async (id) => { await new Promise((r) => { window.__go = r; }); return s.__load(id); };
    });
    await page.setInputFiles('#file', D);
    await page.waitForFunction(() => window.__go && window.__jww.info?.format === 'dxf' && document.getElementById('dxf-scale'));
    await page.evaluate(() => { const e = document.getElementById('dxf-scale'); e.value = '50'; e.dispatchEvent(new Event('change')); });
    await page.evaluate(() => { const s = window.__jww.recStore.store; s.load = s.__load; window.__go(); });
    await settled(page);
    const mine = await page.evaluate(() => [window.__jww.dxfUnit, window.__jww.dxfScale]);
    const said = await hint(page);
    check('今回選んだ縮尺は変えず、前回の内容だけを知らせる。記録は前の値のまま戻る', mine[1] === 50 && mine[0] !== 6 && said.includes('いま選んだ') && said.includes('前回は m・1/100') && same((await live(page)).map((r) => [r.uid, r.value]), r1.map((r) => [r.uid, r.value])), { mine, said });
    await idle(page);
    await openFile(page, B);
    await page.evaluate(() => localStorage.clear());
    await openFile(page, D);
    check('次に開いたときは、最後に選んだ縮尺で戻る', same(await page.evaluate(() => [window.__jww.dxfUnit, window.__jww.dxfScale]), mine), mine);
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
    await idle(page);
    await openFile(two, B);
    await openFile(two, A);
    const all = await live(two);
    check('同じ図面を 2 つの窓で記録しても、互いの記録を消さない（番号が重なったら続きの番号になる）', all.length === 3 && same(all.map((r) => r.no), [1, 2, 3]), all);
    // 片方の窓で消した記録は、もう片方（消したことを知らない窓）が記録しても戻らない
    await page.reload();
    await page.waitForFunction(() => window.__jww?.recStore);
    await settled(page);
    await two.bringToFront();
    await del(two, 1);
    await idle(two);
    await page.bringToFront();
    await record(page, [[0, 60], [200, 60]]);
    await idle(page);
    await openFile(page, B);
    await openFile(page, A);
    const after = await live(page);
    check('片方の窓で消した記録は、もう片方の窓で記録しても戻らない', after.length === 3 && !after.some((r) => r.uid === all[0].uid), after.map((r) => r.no));
    // 消したことを知らない窓で、その記録に名前を付けても戻らない。画面からも外して知らせる
    await openFile(two, A);
    const two3 = await live(two);
    await del(page, two3[1].no);
    await idle(page);
    await two.bringToFront();
    await nameIt(two, two3[1].no, '消した記録');
    await idle(two);
    const left = await live(two), told = await hint(two);
    await openFile(page, B);
    await openFile(page, A);
    check('片方の窓で消した記録に、もう片方の窓で名前を付けても戻らず、一覧から外れて知らせる', !left.some((r) => r.uid === two3[1].uid) && told.includes('ほかの窓で消した記録（1 件）') && !(await live(page)).some((r) => r.uid === two3[1].uid) && (await live(page)).length === 2, { left, told });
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
    check('空きがないとき、残せないことを知らせ、記録は画面に残る', (await hint(page)).includes('端末に残せませんでした') && (await live(page)).length === 2, await hint(page));
    await openList(page);
    check('一覧に「まだ端末に残せていません」と出る', (await summary(page)) === '2 件・まだ端末に残せていません', await summary(page));
    check('残せていないあいだは、別の図面を開く前に確かめる', await page.evaluate(() => { let ran = false; window.__jww.whenDiscardOk(() => { ran = true; }); return !ran; }) && await shown(page, 'confirm-dialog'));
    const kept2 = (await page.textContent('#confirm-title')).includes('まだ端末に残せていません');
    await page.click('#btn-confirm-cancel');
    // 残せないまま別の図面へ移り、戻ってくる
    const two2 = await live(page);
    await openFile(page, B);
    const said = await hint(page);
    const held = await page.evaluate(() => window.__jww.recStore.heldOthers());
    check('残せないまま別の図面を開くと、消えると言わず、「まだ端末に残せていません」と知らせる', kept2 && held && said.includes('まだ端末に残せていません') && !said.includes('消えました'), { kept2, held, said });
    await openFile(page, A);
    check('元の図面に戻ると、残せていなかった分も 2 件とも出る', same(await live(page), two2), await live(page));
    // このまま終わっても、前の 1 件は残っている
    const other = await ctx.newPage();
    await visit(other);
    await again(other, A);
    check('残せなかったときも、前の記録はそのまま残っている', (await live(other)).length === 1);
    await other.close();
    await cdp.send('Storage.overrideQuotaForOrigin', { origin });
    await page.evaluate(() => window.__jww.recStore.retry());
    await openList(page);
    check('空きができて書き直すと入る', (await summary(page)) === '2 件・このブラウザに残ります', await summary(page));
    await ctx.close();
    ({ ctx, page } = await launch(dir));
    await again(page, A);
    check('開き直すと 2 件とも戻る', (await live(page)).length === 2);
    // 残せないまま別の図面へ移ったあとで空きができたら、元の図面に戻らなくても入る
    await ctx.close();
    ({ ctx, page } = await launch(dir));
    await again(page, A);
    const cdp3 = await ctx.newCDPSession(page);
    await cdp3.send('Storage.overrideQuotaForOrigin', { origin, quotaSize: 1 });
    await record(page, [[0, 120], [200, 120]]);
    await idle(page);
    const failed = await page.evaluate(() => window.__jww.recStore.fate());
    await openFile(page, B);
    await cdp3.send('Storage.overrideQuotaForOrigin', { origin });
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await idle(page);
    const cleared = !await page.evaluate(() => window.__jww.recStore.heldOthers());
    await ctx.close();
    ({ ctx, page } = await launch(dir));
    await again(page, A);
    await openFile(page, A);
    check('別の図面を開いているあいだに空きができれば、前の図面の記録も端末に入る', failed === 'held' && cleared && (await live(page)).length === 3, { failed, cleared, n: (await live(page)).length });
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
          void a.recStore.keeper.running?.then(() => { if (a.recStore.fate() === 'safe' && !a.recStore.keeper.dirty(a.recStore.cur.id)) window.__saved(n); });
        };
        window.__t = setInterval(() => { if (a.records.length < 50) one(); }, 6);
      });
      await page.waitForTimeout(40 + Math.floor(Math.random() * 60));
      const inFlight = await page.evaluate(() => window.__jww.recStore.keeper.running !== null).catch(() => true);
      if (inFlight) mid++;
      const browserPid = pidOf(dir);
      for (const p of browserPid) { try { process.kill(p, 'SIGKILL'); } catch { /* もう終わっている */ } }
      await ctx.close().catch(() => {});
      expect = saved;
      rmSync(path.join(dir, 'SingletonLock'), { force: true });
    }
    check(`書いている途中でブラウザごと強制終了 ${rounds - 1} 回（うち書いている最中 ${mid} 回）：書き終えた記録は 1 件も失わず、こわれない（最後 ${expect} 件）`, lost === 0 && bad === 0 && expect > 10, { lost, bad, expect });
  },

  async 削除中の強制終了() {
    const dir = profile();
    let revived = 0, missing = 0, deleted = 0, mid = 0;
    const gone = new Set(), asked = new Set();
    let all = [];
    const rounds = 11;
    for (let k = 0; k < rounds; k++) {
      const { ctx, page } = await launch(dir);
      const auto = k > 0 && await page.waitForFunction(() => window.__jww.scene, null, { timeout: 2500 }).then(() => true, () => false);
      if (!auto) await openFile(page, A);
      await settled(page);
      if (k === 0) {
        await page.evaluate(() => {
          const a = window.__jww;
          for (let i = 0; i < 50; i++) {
            a.points = [{ x: 0, y: 0, glayer: 0, kind: 'free', scale: null }, { x: 80, y: i / 4, glayer: 0, kind: 'free', scale: null }];
            a.updateReadout();
            a.recordMeasure();
          }
        });
        await idle(page);
        all = (await live(page)).map((r) => r.uid);
      }
      const now = new Set((await live(page)).map((r) => r.uid));
      for (const u of gone) if (now.has(u)) revived++;
      if (all.filter((u) => !now.has(u)).length > asked.size) missing++;
      for (const u of all) if (!now.has(u) && !asked.has(u)) missing++;
      if (k === rounds - 1) { await ctx.close(); break; }
      await page.exposeFunction('__ask', (u) => { asked.add(u); });
      await page.exposeFunction('__gone', (u) => { gone.add(u); });
      // 1 件ずつ消し続ける。端末に入ったと返ったものだけを「消えたはず」に数える
      await page.evaluate(() => {
        const a = window.__jww, p = a.recStore;
        window.__t = setInterval(async () => {
          if (a.records.length < 2) return;
          const { uid: u, no } = a.records[Math.floor(Math.random() * a.records.length)];
          await window.__ask(u);
          a.deleteRecord(no);
          await p.keeper.running;
          if (!p.keeper.dirty(p.cur.id) && p.keeper.state(p.cur.id) === 'saved') void window.__gone(u);
        }, 8);
      });
      await page.waitForTimeout(60 + Math.floor(Math.random() * 60));
      if (await page.evaluate(() => window.__jww.recStore.keeper.running !== null).catch(() => true)) mid++;
      for (const p of pidOf(dir)) { try { process.kill(p, 'SIGKILL'); } catch { /* もう終わっている */ } }
      await ctx.close().catch(() => {});
      rmSync(path.join(dir, 'SingletonLock'), { force: true });
    }
    deleted = gone.size;
    check(`消している途中でブラウザごと強制終了 ${rounds - 1} 回（うち書いている最中 ${mid} 回、消し終えた ${deleted} 件）：消した記録は 1 件も戻らず、消していない記録は減らない`, revived === 0 && missing === 0 && deleted > 10, { revived, missing, deleted });
  },

  // 1.6.1 の 3 つ（遠い図面・読めた所だけ・前の図面を先に閉じる）と重なったとき（D-229 の 6、検証計画 14〜17）
  async 遠い図面() {
    const F = [160000, -120000];
    const far = (k = 0) => makeJww({ scale: S, entities: [
      { line: [F[0], F[1], F[0] + 200 + k, F[1]] }, { line: [F[0] + 200 + k, F[1], F[0] + 200 + k, F[1] + 120] }, { line: [F[0], F[1] + 120, F[0], F[1]] },
      { dim: [F[0], F[1] - 20, F[0] + 80, F[1] - 20], value: '4000' }, { dim: [F[0] + 80, F[1] - 20, F[0] + 200, F[1] - 20], value: '6000' },
    ] });
    const A1 = file('敷地.jww', far()), B1 = file('別の敷地.jww', far(1));
    const dir = profile();
    const look = (page) => page.evaluate(() => {
      const a = window.__jww, o = a.scene.origin ?? [0, 0];
      return { moved: !!a.scene.origin, recs: a.records.map((r) => [r.uid, r.value, !!r.outside, r.points.map((p) => [p.x + o[0], p.y + o[1]])]),
        origins: a.originMems.filter((m) => m.origin).map((m) => [m.origin.x + o[0], m.origin.y + o[1]]), badges: a.recordBadges().length };
    });
    const near = (p, q) => JSON.stringify(p.recs.map((r) => r.slice(0, 3))) === JSON.stringify(q.recs.map((r) => r.slice(0, 3)))
      && [...p.recs.flatMap((r) => r[3]), ...p.origins].every((v, i) => { const w = [...q.recs.flatMap((r) => r[3]), ...q.origins][i]; return w && Math.hypot(v[0] - w[0], v[1] - w[1]) < 1e-6; })
      && p.origins.length === q.origins.length;
    let first = null, last = null;
    // 補正の切 → 入 → 切 → 入 の順に開き直しても、同じ所に戻る
    for (const [k, on] of [false, true, false, true].entries()) {
      const { ctx, page } = await launch(dir);
      await page.evaluate((v) => localStorage.setItem('jww-viewer:dev-stage5', JSON.stringify({ farShift: v })), on);
      await openFile(page, A1);
      if (k === 0) {
        await page.evaluate((F) => {
          const a = window.__jww;
          a.ortho = false;
          const hit = (x, y) => a.snapIndex.query(x + F[0], y + F[1], 0.5);
          a.addPoint(hit(0, 0)); a.addPoint(hit(200, 0)); a.recordMeasure();
          a.addPoint(hit(200, 0)); a.addPoint(hit(200, 120)); a.recordMeasure();
          a.setRuishinOn(true);
          a.setOrigin(a.chains[0].id, { x: F[0] + 80, y: F[1] - 20 });
        }, F);
        await idle(page);
        first = await look(page);
        check('遠い図面で記録と起点が入る', first.recs.length === 2 && first.origins.length === 1 && !first.moved, first);
      } else {
        last = await look(page);
        check(`座標の補正が「${on ? '入' : '切'}」で開き直しても、記録・起点が同じ所に戻る（図面の上にも出る）`, last.moved === on && near(first, last) && last.recs.every((r) => !r[2]) && last.badges === 2, { first, last });
      }
      await openFile(page, B1);
      check(`補正「${on ? '入' : '切'}」：よく似た別の遠い図面には出ない`, (await live(page)).length === 0);
      await ctx.close();
    }
  },

  async 読めた所だけ() {
    const N = 400;
    const all = makeJww({ scale: S, entities: [
      { line: [0, 0, 200, 0] }, { line: [200, 0, 200, 120] }, { line: [200, 120, 0, 120] }, { line: [0, 120, 0, 0] },
      ...Array.from({ length: N }, (_, i) => ({ line: [(i % 40) * 5, 130 + Math.floor(i / 40) * 5, (i % 40) * 5 + 4, 130 + Math.floor(i / 40) * 5] })),
    ] });
    const cut = file('途中まで.jww', all.slice(0, Math.floor(all.length * 0.9)));
    const { ctx, page } = await launch(profile());
    const openCut = async () => {
      await page.setInputFiles('#file', cut);
      await page.waitForSelector('#partial-open');
      const n = await page.evaluate(() => window.__jww.recStore.opened);
      await page.click('#partial-open');
      await page.waitForFunction((n) => window.__jww.recStore.opened >= n + 2, n);
      await settled(page);
    };
    await openCut();
    await page.evaluate(() => {
      const a = window.__jww;
      a.ortho = false;
      const hit = (x, y) => a.snapIndex.query(x, y, 0.5);
      a.addPoint(hit(0, 0)); a.addPoint(hit(200, 0)); a.recordMeasure();
    });
    await idle(page);
    await openFile(page, B);
    check('「読めた所だけ」の記録は、別の図面には出ない', (await live(page)).length === 0);
    await openCut();
    const back = await page.evaluate(() => window.__jww.records.map((r) => [r.value, !!r.partial, !!r.outside]));
    const said = await hint(page);
    check('「読めた所だけ」の図面を開き直すと、部分表示の印が付いたまま戻る', same(back, [['10.000 m', true, false]]), back);
    check('戻した知らせで、「図面の一部だけです」の知らせが消えない', said.includes('図面の一部だけです') && said.includes('前回の計測の記録 1 件を戻しました') && await page.isVisible('#btn-missing'), said);
    await openList(page);
    const copied = await page.evaluate(async () => {
      const got = [];
      const a = window.__jww;
      a.copyText = (t) => got.push(t);
      document.getElementById('btn-records-copy').click();
      delete a.copyText;
      return got[0] ?? '';
    });
    const list = await page.textContent('#records-list');
    check('戻した記録の一覧とコピーにも「図面の一部だけを表示して計測」と出る', list.includes('図面の一部だけを表示して計測') && copied.includes('図面の一部だけを表示して計測'), { list, copied });
    await ctx.close();
  },

  async 先に閉じる() {
    const broken = file('こわれ.jww', plan(190).slice(0, -1500));
    // stored：前の図面が端末に取ってある（閉じても出し直せる）。false なら、確かめてから閉じる（I-006）
    const begin = async (stored) => {
      const p = await launch(profile());
      await p.page.evaluate((stored) => {
        localStorage.setItem('jww-viewer:dev-stage5', JSON.stringify({ askRelease: true, releaseMinBytes: 0, askReleaseMinBytes: 0, damage: false }));
        if (stored) return;
        const add = IDBObjectStore.prototype.put;
        IDBObjectStore.prototype.put = function (v, k) {
          if (this.name === 'recent-data' && v instanceof ArrayBuffer) throw new DOMException('空きが足りない（検査）', 'QuotaExceededError');
          return add.call(this, v, k);
        };
      }, stored);
      return p;
    };
    const calm = async (page) => {
      await page.waitForTimeout(250);
      await page.waitForFunction(() => !document.getElementById('confirm-dialog').classList.contains('hidden')
        || (!window.__jww.active && !window.__jww.earlyReading && document.getElementById('loading').classList.contains('hidden')));
      await page.waitForTimeout(500);
    };
    const pick = async (page, f) => { await page.setInputFiles('#file', f); await calm(page); };
    const answer = async (page, yes) => { await page.waitForTimeout(500); await page.click(yes ? '#btn-confirm-ok' : '#btn-confirm-cancel'); await calm(page); };
    const fail = (page) => page.evaluate(() => { const s = window.__jww.recStore.store; s.__save ??= s.save; s.save = async () => { throw new DOMException('空きがありません', 'QuotaExceededError'); }; });
    const mend = (page) => page.evaluate(() => { const s = window.__jww.recStore.store; s.save = s.__save; });

    // 残せている記録：消えると言わない。やめれば前のまま、開いて戻れば記録も戻る
    {
      const { ctx, page } = await begin(false);
      await openFile(page, A);
      await record(page, [[0, 0], [80, 0]]);
      await record(page, [[80, 0], [200, 0]]);
      await idle(page);
      const two = await live(page);
      await pick(page, B);
      const ask = await page.textContent('#confirm-text');
      check('先に閉じる窓で、残せている記録を「消える」と言わない', ask.includes('計測の記録（2 件）は残っていて') && !ask.includes('消え'), ask);
      await answer(page, false);
      check('「やめる」なら、前の図面の記録がそのまま残る', same(await live(page), two) && (await page.textContent('#title')) === '1階平面図.jww');
      await pick(page, broken);
      await answer(page, true);
      const w = await page.textContent('#welcome .welcome-body p');
      check('次が開けず、前の図面も出し直せないときは、記録が戻ると知らせる', w.includes('計測の記録（2 件）は消していません') && (await live(page)).length === 0, w);
      await openFile(page, A);
      check('同じ図面を開き直すと、控えと端末の記録が重ならずに 2 件だけ戻る', same(await live(page), two), await live(page));
      await pick(page, broken);
      await answer(page, true);
      await openFile(page, B);
      check('控えたまま別の図面を開いても、消えたとは言わず、混ざらない', (await live(page)).length === 0 && !(await hint(page)).includes('消えました'), await hint(page));
      await openFile(page, A).catch(() => {});
      if (await shown(page, 'confirm-dialog')) { await answer(page, true); await settled(page); }
      check('そのあと元の図面を開けば 2 件とも戻る', same(await live(page), two), await live(page));
      await ctx.close();
    }
    // 残せていない記録：閉じる前に知らせ、控え・持ち続けている分のどちらからも失わない
    {
      const { ctx, page } = await begin(false);
      await openFile(page, A);
      await record(page, [[0, 0], [80, 0]]);
      await idle(page);
      await fail(page);
      await record(page, [[80, 0], [200, 0]]);
      await del(page, 1);
      await idle(page);
      const now = await live(page);
      await pick(page, broken);
      const ask = await page.textContent('#confirm-text');
      check('残せていない記録は、先に閉じる前に「まだ端末に残せていません」と知らせる', ask.includes('計測の記録（1 件）は、まだ端末に残せていません'), ask);
      await answer(page, true);
      await openFile(page, A);
      check('残せないまま控えから戻しても、消した記録は戻らず、残せていない記録は残る', same(await live(page), now), { now, got: await live(page) });
      await pick(page, B);
      await answer(page, true);
      await settled(page);
      const said = await hint(page);
      check('残せないまま別の図面へ替えると、「まだ端末に残せていません」と知らせる', said.includes('まだ端末に残せていません') && !said.includes('消えました') && (await live(page)).length === 0, said);
      await mend(page);
      await page.evaluate(() => window.__jww.recStore.retry());
      await pick(page, A);
      if (await shown(page, 'confirm-dialog')) await answer(page, true);
      await settled(page);
      check('書けるようになれば、開いていない図面の分も入り、あとで戻る', same(await live(page), now), await live(page));
      await ctx.close();
    }
    // 前の記録を読んでいるあいだに次を開き始め、その次が開けずに前の図面を出し直したとき（遠い図面で、寄せた座標も合うか）
    {
      const F = [160000, -120000];
      const far = file('敷地.jww', makeJww({ scale: S, entities: [{ line: [F[0], F[1], F[0] + 200, F[1]] }, { line: [F[0] + 200, F[1], F[0] + 200, F[1] + 120] }] }));
      const { ctx, page } = await begin(true);
      await openFile(page, far);
      await page.evaluate(() => {
        const a = window.__jww, o = a.scene.origin;
        a.ortho = false;
        const hit = (x, y) => a.snapIndex.query(x + 160000 - o[0], y - 120000 - o[1], 0.5);
        a.addPoint(hit(0, 0)); a.addPoint(hit(200, 0)); a.recordMeasure();
      });
      await idle(page);
      const was = await live(page);
      await openFile(page, B);
      await page.evaluate(() => { const s = window.__jww.recStore.store; s.__load = s.load; s.load = async (id) => { await new Promise((r) => { window.__go = r; }); return s.__load(id); }; });
      await page.setInputFiles('#file', far);
      await page.waitForFunction(() => window.__go && window.__jww.scene?.origin);
      await page.waitForTimeout(700);
      // 次の図面の読み込みが前の図面を手放した所で、前の記録の読み出しが終わる
      await page.evaluate(() => { const a = window.__jww; const f = a.parse.bind(a); a.parse = async (...x) => { a.parse = f; window.__sceneAt = a.scene === null; window.__jww.recStore.store.load = window.__jww.recStore.store.__load; window.__go(); await new Promise((r) => setTimeout(r, 300)); window.__early = a.records.length; return f(...x); }; });
      await page.setInputFiles('#file', broken);
      await page.waitForFunction(() => window.__early !== undefined);
      await calm(page);
      await settled(page);
      const got = await live(page);
      const st = await page.evaluate(() => ({ released: window.__sceneAt, early: window.__early, title: document.getElementById('title').textContent, badges: window.__jww.recordBadges().length }));
      check('前の図面を先に閉じているあいだに読み終えた記録は、図面が戻ってから正しい所に出る', st.released && st.early === 0 && st.title === '敷地.jww' && same(got, was) && st.badges === 1, { st, got, was });
      await ctx.close();
    }
  },

  async 組み合わせ() {
    // 遠い図面・読めた所だけ・先に閉じるの入・切 8 通りで、続けて開いても、記録を失わず、別の図面と混ざらない
    const F = [160000, -120000];
    const far = file('遠い.jww', makeJww({ scale: S, entities: [{ line: [F[0], F[1], F[0] + 200, F[1]] }, { line: [F[0] + 200, F[1], F[0] + 200, F[1] + 120] }] }));
    const bad = file('こわれた図形.jww', makeJww({ scale: S, entities: [{ line: [0, 0, 160, 0] }, { line: [160, 0, 160, 90] }, ...Array.from({ length: 200 }, (_, i) => ({ line: [(i % 20) * 8, 100 + Math.floor(i / 20) * 8, (i % 20) * 8 + 6, 100 + Math.floor(i / 20) * 8] })), { line: [NaN, 0, 5, 5] }] }));
    const rows = [];
    for (let bits = 0; bits < 8; bits++) {
      const set = { farShift: !!(bits & 1), damage: !!(bits & 2), askRelease: !!(bits & 4), releaseMinBytes: 0, askReleaseMinBytes: 0 };
      const { ctx, page } = await launch(profile());
      await page.evaluate((v) => localStorage.setItem('jww-viewer:dev-stage5', JSON.stringify(v)), set);
      const go = async (f) => {
        const n = await page.evaluate(() => window.__jww.recStore.opened);
        await page.setInputFiles('#file', f);
        await page.waitForFunction((n) => window.__jww.recStore.opened >= n + 2 || document.getElementById('partial-open') || !document.getElementById('confirm-dialog').classList.contains('hidden'), n);
        for (let i = 0; i < 2; i++) {
          if (await page.evaluate(() => !!document.getElementById('partial-open')?.getClientRects().length)) await page.click('#partial-open');
          if (await shown(page, 'confirm-dialog')) { await page.waitForTimeout(500); await page.click('#btn-confirm-ok'); }
        }
        await page.waitForFunction((n) => window.__jww.recStore.opened >= n + 2, n);
        await settled(page);
      };
      const add = (dx, len) => page.evaluate(([dx, dy, len]) => {
        const a = window.__jww, o = a.scene.origin ?? [0, 0];
        a.ortho = false;
        a.addPoint(a.snapIndex.query(dx - o[0], dy - o[1], 0.5));
        a.addPoint(a.snapIndex.query(dx + len - o[0], dy - o[1], 0.5));
        a.recordMeasure();
        return a.records.length;
      }, [dx[0], dx[1], len]);
      await go(far); const n1 = await add(F, 200);
      await go(bad); const n2 = await add([0, 0], 160);
      await go(B); const n3 = await add([0, 0], 180);
      await idle(page);
      const got = [];
      for (const f of [far, bad, B, far]) { await go(f); got.push((await live(page)).map((r) => [r.value, r.outside])); }
      const partial = await page.evaluate(async () => (await window.__jww.recStore.list()).length);
      const ok = n1 === 1 && n2 === 1 && n3 === 1 && partial === 3 && same(got, [[['10.000 m', false]], [['8.000 m', false]], [['9.000 m', false]], [['10.000 m', false]]]);
      rows.push({ ...set, ok, n: [n1, n2, n3], got: ok ? undefined : got, docs: partial });
      await ctx.close();
    }
    check('1.6.1 の 3 つの入・切 8 通りで、遠い・こわれた・ふつうの図面を続けて開いても、記録は失われず混ざらない', rows.every((r) => r.ok), rows.filter((r) => !r.ok));
  },

  async 上限() {
    const { ctx, page } = await launch(profile());
    await openFile(page, A);
    const add = (n) => page.evaluate((n) => {
      const a = window.__jww;
      for (let i = 0; i < n; i++) {
        a.points = [{ x: 0, y: 0, glayer: 0, kind: 'free', scale: null }, { x: 80, y: a.records.length / 4, glayer: 0, kind: 'free', scale: null }];
        a.updateReadout();
        a.recordMeasure();
      }
      return { n: a.records.length, points: a.points.length };
    }, n);
    const n49 = await add(49);
    await idle(page);
    const n50 = await add(1);
    await idle(page);
    const before = await live(page);
    const n51 = await add(1);
    const full = await hint(page);
    await idle(page);
    check('49 件目・50 件目は入り、51 件目は入らない。知らせて、置いた点は残し、前の 50 件はそのまま', n49.n === 49 && n50.n === 50 && n50.points === 0 && n51.n === 50 && n51.points === 2 && full.includes('50 件まで') && same(await live(page), before), { n49, n50, n51, full });
    await del(page, 1);
    const more1 = await add(1);
    check('1 件消せば、また 1 件入る', more1.n === 50);
    await idle(page);
    const two = await ctx.newPage();
    await visit(two);
    await settled(two);
    check('開き直すと 50 件とも戻る', same((await live(two)).map((r) => r.uid), (await live(page)).map((r) => r.uid)));
    // 2 つの窓で 1 件ずつ余分に入って上限を超えても、勝手に消さない
    await del(two, (await live(two))[0].no);
    await idle(two);
    await page.reload();
    await page.waitForFunction(() => window.__jww?.recStore);
    await settled(page);
    const put = (p, y) => p.evaluate((y) => {
      const a = window.__jww;
      a.points = [{ x: 0, y: 0, glayer: 0, kind: 'free', scale: null }, { x: 200, y, glayer: 0, kind: 'free', scale: null }];
      a.updateReadout();
      a.recordMeasure();
      return a.records.at(-1).uid;
    }, y);
    const u1 = await put(page, 1), u2 = await put(two, 2);
    await idle(page);
    await idle(two);
    await openFile(page, B);
    await openFile(page, A);
    const over = await live(page);
    const more = await add(1);
    check('上限を超えて戻った 51 件は 1 件も消さず、新しい記録だけを止める', over.length === 51 && over.some((r) => r.uid === u1) && over.some((r) => r.uid === u2) && more.n === 51, { n: over.length, more });
    await ctx.close();
  },

  async 読めない記録() {
    // 1 件だけおかしい・全部おかしい・新しい版が書いた
    const { ctx, page } = await launch(profile());
    await openFile(page, A);
    await record(page, [[0, 0], [80, 0]]);
    await record(page, [[80, 0], [200, 0]]);
    await idle(page);
    const edit = (fn) => page.evaluate((fn) => new Promise((done) => {
      const q = indexedDB.open('jww-records');
      q.onsuccess = () => {
        const tx = q.result.transaction(['docs', 'records'], 'readwrite');
        // eslint-disable-next-line no-new-func
        new Function('docs', 'records', fn)(tx.objectStore('docs'), tx.objectStore('records'));
        tx.oncomplete = () => { q.result.close(); done(); };
      };
    }), fn);
    const count = () => page.evaluate(() => new Promise((done) => {
      const q = indexedDB.open('jww-records');
      q.onsuccess = () => { const g = q.result.transaction('records').objectStore('records').getAll(); g.onsuccess = () => { q.result.close(); done(g.result.length); }; };
    }));
    await openFile(page, B);
    await edit('const g = records.getAll(); g.onsuccess = () => { const r = g.result.find((x) => x.record.no === 2); r.record.value = 5; records.put(r); };');
    await openFile(page, A);
    const said = await hint(page);
    check('読めない記録が 1 件あれば、数を知らせ、ほかは戻す', (await live(page)).length === 1 && said.includes('読めない記録が 1 件') && said.includes('前回の計測の記録 1 件'), said);
    await record(page, [[0, 120], [200, 120]]);
    await idle(page);
    check('そのまま記録を続けても、読めない記録は端末から消えない', await count() === 3, await count());
    await openFile(page, B);
    await edit('const g = docs.getAll(); g.onsuccess = () => { for (const d of g.result) docs.put({ ...d, v: 99 }); };');
    await openFile(page, A);
    const newer = await hint(page);
    await record(page, [[0, 120], [200, 120]]);
    await idle(page);
    check('新しい版が書いた記録は読まず、上書きもしない', newer.includes('新しい版のアプリ') && await count() === 3, { newer, n: await count() });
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
