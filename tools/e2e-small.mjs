// 使いやすさの小さな直し（1.7.0 段階 A-3）を確かめる：開いた直後の案内・図面情報の並び・見出しを下へずらして閉じる・
// 白い背景での計測の線のふち・背景の切り替えの高さ。E2E_BROWSER=webkit で Safari と同じ WebKit。引数：確かめる組だけ。E2E_DEV で機種を 1 つに絞れる
import { basicDxf } from './dxf-synth.mjs';
import { basicSfc } from './sxf-synth.mjs';
import { A, B, check, file, hint, isWebkit, launch, openFile, profile, runGroups, serve, settled, shown, visit } from './rec-kit.mjs';

await serve(Number(process.env.REC_PORT ?? 5367));

const GUIDE = 'タップで点を置くと測れます';
const hintShown = (page) => page.evaluate(() => { const h = document.getElementById('hint'); return h.classList.contains('hidden') ? '' : h.textContent; });
const box = (page, sel) => page.evaluate((sel) => { const r = document.querySelector(sel).getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height, r: r.right, b: r.bottom }; }, sel);
/** 点を直に置く（値・印の付き方は押したときと同じ） */
const points = (page, mode, pts) => page.evaluate(([mode, pts]) => {
  const a = window.__jww;
  a.setMeasurePrefs({ ...a.measurePrefs, mode, height: 2400 });
  a.points = pts.map(([x, y]) => ({ x, y, glayer: 0, kind: 'endpoint', scale: 50 }));
  a.syncAutoScale();
  a.updateReadout();
  a.requestDraw(true);
}, [mode, pts]);
const background = (page, v) => page.evaluate((v) => document.querySelector(`#seg-bg [data-value="${v}"]`).click(), v);

/** 指でなぞる。Chromium では本物のタッチとして送る（ブラウザの送りとのぶつかりも確かめられる）。end: 'cancel' で途中で指を取られる */
const swipe = async (page, from, to, end = 'up') => {
  const at = (t) => [from[0] + (to[0] - from[0]) * t, from[1] + (to[1] - from[1]) * t];
  if (isWebkit) {
    await page.mouse.move(...from);
    await page.mouse.down();
    for (let i = 1; i <= 8; i++) await page.mouse.move(...at(i / 8));
    await page.mouse.up();
  } else {
    const cdp = await page.context().newCDPSession(page);
    const send = (type, p) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: p ? [{ x: p[0], y: p[1] }] : [] });
    await send('touchStart', from);
    for (let i = 1; i <= 8; i++) { await send('touchMove', at(i / 8)); await page.waitForTimeout(16); }
    await send(end === 'cancel' ? 'touchCancel' : 'touchEnd');
    await cdp.detach();
  }
  await page.waitForTimeout(300);
};

/** 重ね描き（計測の線の層）の色を、図面の座標の点からずらした所で読む */
const inkAt = (page, x, y, offs) => page.evaluate(([x, y, offs]) => {
  const a = window.__jww;
  const c = document.getElementById('overlay');
  const [cx, cy] = a.toCss(x, y);
  const k = c.width / c.getBoundingClientRect().width;
  const g = c.getContext('2d');
  return offs.map(([dx, dy]) => [...g.getImageData(Math.round((cx + dx) * k), Math.round((cy + dy) * k), 1, 1).data]);
}, [x, y, offs]);
const near = (p, rgb, tol = 24) => p[3] > 200 && rgb.every((v, i) => Math.abs(p[i] - v) <= tol);
const EDGE = [0x12, 0x26, 0x2a];

const groups = {
  async 案内() {
    const { ctx, page } = await launch(profile());
    const seen = [];
    for (const f of [A, B, A, B]) {
      await openFile(page, f);
      seen.push(await hintShown(page));
      if (seen.length === 1) check('開いた直後の案内は、図面の線の本数や時間ではない', !/本の線|ms/.test(await hint(page)), await hint(page));
    }
    check('測り方の案内は最初の 3 回だけ。4 回目は何も出さない', seen.slice(0, 3).every((t) => t === GUIDE) && seen[3] === '', seen);
    await page.reload();
    await page.waitForFunction(() => window.__jww?.recStore);
    await settled(page);
    check('開き直しても、4 回目からは出さない', await hintShown(page) === '', await hintShown(page));
    await page.evaluate(() => localStorage.removeItem('jww-viewer:tapguide'));
    await page.click('#btn-tool-ruishin');
    await openFile(page, A);
    check('計測でないときは、点を置く案内を出さない（回数も数えない）', !(await hintShown(page)).includes(GUIDE) && await page.evaluate(() => localStorage.getItem('jww-viewer:tapguide')) === null, await hintShown(page));
    // 大事な知らせ（隠しているレイヤなど）があれば、そちらを出す
    await page.click('#btn-tool-measure');
    await page.evaluate(() => { const a = window.__jww; a.changeLayers(false, () => { a.layers.layer[a.layers.layer.findIndex((v) => v)] = false; }); });
    await page.waitForTimeout(300);
    await openFile(page, B);
    await openFile(page, A);
    const t = await hintShown(page);
    check('隠しているレイヤの知らせは、今までどおり出る', /非表示/.test(t) && !t.includes(GUIDE), t);
    await ctx.close();
  },

  async 図面情報() {
    const { ctx, page } = await launch(profile());
    const order = () => page.evaluate(() => {
      const b = document.getElementById('info-body');
      const y = (q) => { const e = b.querySelector(q); return e ? e.getBoundingClientRect().top : null; };
      return { scale: y('.group-list'), kv: y('dl.kv'), more: y('#info-more'), howto: y('#info-howto'), links: y('.about-links'), top: b.getBoundingClientRect().top, bottom: b.getBoundingClientRect().bottom, scroll: b.scrollTop,
        open: b.querySelector('#info-more').open, folded: !b.querySelector('#info-more dl').checkVisibility() };
    });
    for (const [name, f, pick] of [['JWW', A, '.group-row.pick'], ['DXF', file('検査.dxf', basicDxf()), '#dxf-scale'], ['SXF', file('検査.sfc', basicSfc()), '.group-row.pick']]) {
      await openFile(page, f);
      await page.click('#btn-scale');
      const o = await order();
      check(`${name}：縮尺 → 図面のあらまし → くわしい情報 → 使い方 → 案内 の順`, o.scale < o.kv && o.kv < o.more && o.more < o.howto && o.howto < o.links, o);
      const r = await box(page, `#info-body ${pick}`);
      check(`${name}：縮尺が、押した直後に見える所にあり、押せる高さが 44 以上`, r.y >= o.top && r.b <= o.bottom && r.h >= 43.9, { r, o });
      check(`${name}：くわしい数は、初めはたたんである`, !o.open && o.folded, o);
      await page.click('#info-more summary');
      const more = await page.textContent('#info-more');
      check(`${name}：開くと、読み込みの時間・線分の数と上限がある（情報は減っていない）`, /読み込みの時間\d+ ms/.test(more) && /描画用線分数.*上限 [\d,]+ 本/.test(more) && /未表示図形数なし/.test(more), more);
      if (name === 'JWW') {
        await page.click('#info-body .group-row.pick >> nth=1');
        check('縮尺を選び直しても、くわしい情報は開いたまま。選んだ縮尺になる', (await order()).open && await page.evaluate(() => window.__jww.manualScale));
        await page.evaluate(() => { document.getElementById('info-body').scrollTop = 9999; });
        await page.click('#btn-info-close');
        await page.click('#btn-scale');
        check('次に開いたときも、縮尺が見える所から始まる', (await order()).scroll === 0, await order());
      }
      await page.click('#btn-info-close');
    }
    // 表示していない図形があるときは、数を隠さない
    await page.evaluate(() => { document.getElementById('info-body').innerHTML = ''; window.__jww.scene.missing = { none: { line: 3 }, part: {}, causes: [], uncounted: false }; });
    await page.click('#btn-info');
    const m = await page.evaluate(() => ({ open: document.getElementById('info-more').open, first: document.getElementById('info-body').firstElementChild.textContent }));
    check('表示していない図形があるときは、いちばん上に知らせ、くわしい数も初めから開く', m.open && /一部の図形を表示していません/.test(m.first), m);
    await ctx.close();
  },

  async 閉じる() {
    const { ctx, page } = await launch(profile());
    await openFile(page, A);
    await openFile(page, B);
    for (let i = 0; i < 12; i++) { await points(page, 'length', [[0, 0], [80, 0]]); await page.evaluate(() => window.__jww.recordMeasure()); }
    const SHEET = [['記録', 'btn-records', 'records-panel'], ['ファイル', 'btn-open', 'files-panel'], ['図面情報', 'btn-info', 'info-panel']];
    for (const [name, btn, id] of SHEET) {
      const open = async () => { if (!await shown(page, id)) await page.click(`#${btn}`); await page.waitForTimeout(250); };
      const grip = async () => { const r = await box(page, `#${id} .sheet-head`); return [r.x + r.w * 0.45, r.y + r.h / 2]; };
      // 見出しのボタンの上から始めても、下へずらせば閉じ、少しだけなら戻るだけで、どちらもボタンは押されない。押すだけなら今までどおり
      const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
      for (const sel of await page.evaluate((id) => [...document.querySelectorAll(`#${id} .sheet-head button`)].filter((b) => b.offsetWidth > 0).map((b) => b.id).filter(Boolean), id).then(async (l) => (l.length ? l : (await open(), page.evaluate((id) => [...document.querySelectorAll(`#${id} .sheet-head button`)].filter((b) => b.offsetWidth > 0).map((b) => b.id).filter(Boolean), id))))) {
        await open();
        const look = () => page.evaluate((id) => [document.getElementById('share-panel').classList.contains('hidden'), !!document.querySelector('#records-panel .rec-check'), document.getElementById(id).style.transform], id);
        const r = await box(page, `#${sel}`), p = [r.x + r.w / 2, r.y + r.h / 2], before = await look();
        await swipe(page, p, [p[0], p[1] + 30]);
        const stay = await shown(page, id) && same(await look(), before);
        await swipe(page, p, [p[0], p[1] + 130]);
        await page.waitForTimeout(250);
        check(`${name}：ボタン（${sel}）の上から下へずらすと閉じ、少しだけなら戻る。ボタンは押されない`, stay && !await shown(page, id) && same(await look(), before), { stay, before, after: await look() });
      }
      const steady = () => page.evaluate((id) => document.getElementById(id).style.transform === '', id);
      await open();
      let [x, y] = await grip();
      const v0 = await page.evaluate(() => ({ ...window.__jww.view }));
      await swipe(page, [x, y], [x, y + 40]);
      check(`${name}：少しだけずらして離すと、閉じずに元の位置へ戻る`, await shown(page, id) && await steady() && Math.abs((await grip())[1] - y) < 1);
      await swipe(page, [x, y], [x + 120, y + 30]);
      check(`${name}：横へ動かし始めた指では閉じない`, await shown(page, id) && await steady());
      await swipe(page, [x, y], [x, y - 80]);
      check(`${name}：上へずらしても閉じない`, await shown(page, id) && await steady());
      if (!isWebkit) {
        await swipe(page, [x, y], [x, y + 150], 'cancel');
        check(`${name}：途中で指を取られたら、閉じずに元の位置へ戻る`, await shown(page, id) && await steady());
      }
      // 中身の上でなぞる：中身が送られるだけで、閉じない（送り終わりの先まで下へなぞっても）
      const body = await box(page, `#${id} .sheet-body`);
      const at = [body.x + body.w * 0.3, body.y + body.h * 0.5];
      if (!isWebkit) {
        await page.evaluate((id) => { document.querySelector(`#${id} .sheet-body`).scrollTop = 0; }, id);
        const can = await page.evaluate((id) => { const b = document.querySelector(`#${id} .sheet-body`); return b.scrollHeight - b.clientHeight; }, id);
        await swipe(page, at, [at[0], at[1] - 90]);
        const sc = await page.evaluate((id) => document.querySelector(`#${id} .sheet-body`).scrollTop, id);
        check(`${name}：中身の上でなぞると中身が送られ、閉じない`, await shown(page, id) && (can < 5 || sc > 0), { can, sc });
        await page.evaluate((id) => { document.querySelector(`#${id} .sheet-body`).scrollTop = 0; }, id);
      }
      await swipe(page, at, [at[0], Math.min(at[1] + 200, body.b - 2)]);
      check(`${name}：いちばん上から、さらに下へなぞっても閉じない`, await shown(page, id) && await steady());
      [x, y] = await grip();
      await swipe(page, [x, y], [x, y + 130]);
      check(`${name}：見出しを下へずらすと閉じる`, !await shown(page, id) && await steady() && await page.getAttribute(`#${btn === 'btn-info' ? 'btn-open' : btn}`, 'aria-expanded') === 'false');
      const v1 = await page.evaluate(() => ({ ...window.__jww.view, n: window.__jww.points.length }));
      check(`${name}：なぞっているあいだに、図面は動かず、点も置かれない`, v0.cx === v1.cx && v0.cy === v1.cy && v0.zoom === v1.zoom && v1.n === 0, [v0, v1]);
      await open();
      check(`${name}：もう一度開くと、元の位置に出る`, Math.abs((await grip())[1] - y) < 1);
      await page.click(id === 'records-panel' ? '#btn-records-close' : id === 'files-panel' ? '#btn-files-close' : '#btn-info-close');
      check(`${name}：「閉じる」のボタンも今までどおり`, !await shown(page, id));
    }
    // 「選ぶ」の途中でずらして閉じたら、次に開いたときは元の一覧
    await page.click('#btn-records');
    await page.click('#rec-pick');
    const r = await box(page, '#rec-title');
    await swipe(page, [r.x + 10, r.y + r.h / 2], [r.x + 10, r.y + 140]);
    await page.click('#btn-records');
    check('選ぶ途中でずらして閉じても、次は元の一覧から始まり、記録は減っていない', await page.textContent('#rec-title') === '計測の記録' && await page.evaluate(() => window.__jww.records.length) === 12, await page.textContent('#rec-title'));
    await page.click('#btn-records-close');
    // iPad の横：右に開いたままにする一覧は動かさない
    await page.setViewportSize({ width: 1133, height: 744 });
    await page.waitForTimeout(400);
    await page.click('#btn-records');
    await page.waitForTimeout(250);
    const h = await box(page, '#records-panel .sheet-head');
    await swipe(page, [h.x + 150, h.y + 20], [h.x + 150, h.y + 220]);
    check('iPad の横で右に出す一覧は、ずらしても閉じない（開いたまま使うため）', await shown(page, 'records-panel') && !await page.evaluate(() => document.querySelector('#records-panel .grab').checkVisibility()));
    await ctx.close();
  },

  async 白い背景() {
    const { ctx, page } = await launch(profile());
    await openFile(page, A);
    await page.evaluate(() => { window.__jww.showBadges = false; });
    const COLOR = { green: [0x35, 0xd0, 0x7f], blue: [0x3f, 0xa9, 0xff], red: [0xff, 0x4d, 0x4d], orange: [0xff, 0x95, 0], yellow: [0xff, 0xd6, 0x0a], purple: [0xbf, 0x5a, 0xf2], pink: [0xff, 0x5f, 0xa2] };
    // 横の線。真ん中の札を避けて、線の 1/5 の所を上下に読む
    const row = [[0, 0], [0, -2.6], [0, 2.6], [0, -6], [0, 6]];
    const probe = async () => { await page.waitForTimeout(120); return inkAt(page, 40, 0, row); };
    await background(page, 'light');
    const bad = [];
    for (const [id, rgb] of Object.entries(COLOR)) {
      await page.evaluate((id) => window.__jww.setMeasurePrefs({ ...window.__jww.measurePrefs, color: id }), id);
      await points(page, 'length', [[0, 0], [200, 0]]);
      const p = await probe();
      if (!near(p[0], rgb) || !near(p[1], EDGE) || !near(p[2], EDGE) || p[3][3] > 8 || p[4][3] > 8) bad.push([id, p]);
    }
    check('白い背景：7 色とも、線の両側に濃いふちが付き、その外は図面のまま', bad.length === 0, bad);
    await page.evaluate(() => window.__jww.setMeasurePrefs({ ...window.__jww.measurePrefs, color: 'mono' }));
    await points(page, 'length', [[0, 0], [200, 0]]);
    const mono = await probe();
    check('白い背景の「白黒」は、今までどおり黒い線だけ', mono[0][0] < 60 && mono[0][3] > 180 && mono[1][3] < 60, mono);
    await page.evaluate(() => window.__jww.setMeasurePrefs({ ...window.__jww.measurePrefs, color: 'green' }));
    // 端の印：ふちが二重になり、中の十字（置いた場所）は隠れない
    await points(page, 'length', [[0, 0], [200, 0]]);
    await page.waitForTimeout(120);
    const mark = await inkAt(page, 0, 0, [[0, 0], [-6, 0], [-8.4, 0], [0, -6], [0, -8.4]]);
    check('白い背景：点の印は、色の丸の外に濃いふちがあり、真ん中の十字も色で見える', near(mark[0], COLOR.green, 40) && near(mark[1], COLOR.green, 60) && near(mark[2], EDGE, 40) && near(mark[3], COLOR.green, 60) && near(mark[4], EDGE, 40), mark);
    // 短い線：値の札が両端の印に重ならない
    for (const [name, a, b] of [['横', [80, 60], [96, 60]], ['縦', [80, 60], [80, 76]], ['斜め', [80, 60], [92, 72]]]) {
      await points(page, 'length', [a, b]);
      await page.waitForTimeout(120);
      const ends = await Promise.all([a, b].map(([x, y]) => inkAt(page, x, y, [[0, 0]])));
      check(`白い背景：短い線（${name}）でも、両端の点の真ん中が値の札に隠れない`, ends.every((e) => near(e[0], COLOR.green, 60)), ends);
    }
    // 黒い背景は今までのまま
    await background(page, 'dark');
    await points(page, 'length', [[0, 0], [200, 0]]);
    const d = await probe();
    check('黒い背景：線は今までどおり（ふちは付かない）', near([...d[0].slice(0, 3), 255], COLOR.green) && d[0][3] > 180 && d[1][3] < 60 && d[2][3] < 60, d);
    await ctx.close();
  },

  async 機種() {
    // 本人の 3 台（iPhone 15 Pro Max・XS Max・iPad mini）と、小さい iPhone SE（SE は計算した大きさだけ。実機は未検証）
    const DEV = [['15 Pro Max', 430, 932, 59, 34], ['XS Max', 414, 896, 44, 34], ['iPad mini', 744, 1133, 24, 20], ['SE', 320, 568, 20, 0]];
    for (const [name, a, b, safe, home] of DEV.filter((d) => !process.env.E2E_DEV || d[0] === process.env.E2E_DEV)) {
      for (const land of [false, true]) {
        const [w, h] = land ? [b, a] : [a, b];
        const pad = name === 'iPad mini';
        const { ctx, page } = await launch(profile(), { viewport: { width: w, height: h }, screen: { width: w, height: h }, deviceScaleFactor: 2 });
        const at = `${name} ${land ? '横' : '縦'}`;
        const side = land && !pad && name !== 'SE' ? safe : 0;
        await page.addStyleTag({ content: `:root{--safe-top:${land && !pad ? 0 : safe}px!important;--safe-bottom:${home}px!important;--safe-left:${side}px!important;--safe-right:${side}px!important}` });
        await page.evaluate(() => window.dispatchEvent(new Event('resize')));
        await openFile(page, A);
        const say = await box(page, '#hint');
        check(`${at}：開いた直後の案内が 1 行で、画面に収まる`, say.x >= side && say.r <= w - side && say.h < 48, say);
        for (const bg of ['dark', 'light']) {
          await page.click('#btn-display');
          await page.waitForTimeout(200);
          await page.locator(`#seg-bg [data-value="${bg}"]`).tap();
          const seg = await page.evaluate(() => [...document.querySelectorAll('#seg-bg button')].map((e) => { const r = e.getBoundingClientRect(), p = document.getElementById('display-panel').getBoundingClientRect(); return { h: r.height, w: r.width, r: r.right, pr: p.right }; }));
          check(`${at}（${bg}）：黒・白の切り替えは縦横とも 44 以上で、パネルからはみ出さない`, seg.every((s) => s.h >= 43.9 && s.w >= 44 && s.r <= s.pr - 8), seg);
          await page.click('#btn-display-close');
          await page.click('#btn-scale');
          await page.waitForTimeout(250);
          const info = await page.evaluate(() => {
            const P = document.getElementById('info-panel').getBoundingClientRect(), B = document.getElementById('info-body');
            const hits = [...document.querySelectorAll('#info-panel .group-row.pick, #info-panel summary')].map((e) => Math.round(e.getBoundingClientRect().height * 10) / 10);
            const kids = [...B.children].map((e) => e.getBoundingClientRect()).filter((r) => r.height > 0);
            return { hits, wide: B.scrollWidth - B.clientWidth, over: kids.some((r, i) => i && r.top < kids[i - 1].bottom - 0.5), p: { x: P.x, r: P.right, y: P.y, b: P.bottom },
              close: document.getElementById('btn-info-close').getBoundingClientRect().height, grab: document.querySelector('#info-panel .grab').getBoundingClientRect().bottom - document.querySelector('#info-panel strong').getBoundingClientRect().top };
          });
          check(`${at}（${bg}）：図面情報に切れ・重なりがなく、押す所は 44 以上`, info.wide <= 0 && !info.over && info.grab <= 0 && info.hits.every((x) => x >= 43.9) && info.p.x >= 0 && info.p.r <= w && info.p.y >= 0 && info.p.b <= h + 1, info);
          await page.click('#btn-info-close');
        }
        await ctx.close();
      }
    }
  },
};
await runGroups(groups);
