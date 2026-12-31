// 計測の記録の画面（一覧・名前・合計・元に戻す・残した図面の一覧・記録を 1 件ずつ見る帯・「前の範囲」）を確かめる。
// 残す中身は e2e-recstore.mjs。環境変数 E2E_BROWSER=webkit で Safari と同じ WebKit。引数：確かめる組だけ。E2E_DEV で機種を 1 つに絞れる
import { A, A2, B, check, hint, idle, launch, live, openFile, openList, profile, record, REV, runGroups, same, serve, settled, shown } from './rec-kit.mjs';

await serve(Number(process.env.REC_PORT ?? 5366));

const rows = (page) => page.evaluate(() => [...document.querySelectorAll('#records-list .recent-row')].map((r) => r.textContent));
/** 記録を直に置く（点を押さずに。値・印の付き方は同じ） */
const put = (page, list) => page.evaluate((list) => {
  const a = window.__jww;
  for (const [mode, pts, name] of list) {
    a.setMeasurePrefs({ ...a.measurePrefs, mode, height: 2400 });
    a.points = pts.map(([x, y]) => ({ x, y, glayer: 0, kind: 'endpoint', scale: 50 }));
    a.syncAutoScale();
    a.updateReadout();
    a.recordMeasure();
    if (name) a.recStore.rename(a.records.at(-1).uid, name);
  }
  a.setMeasurePrefs({ ...a.measurePrefs, mode: 'length' });
}, list);
const EIGHT = [
  ['length', [[0, 0], [80, 0]], '廊下 南側'], ['length', [[80, 0], [200, 0]], ''], ['area', [[0, 0], [80, 0], [80, 120], [0, 120]], '事務室'], ['volume', [[80, 0], [200, 0], [200, 120], [80, 120]], ''],
  ['angle', [[80, 0], [0, 0], [0, 120]], ''], ['length', [[0, 120], [0, 0]], '西の壁'], ['length', [[80, 118], [80, 120]], ''], ['length', [[199, 0], [200, 0]], '小さなすき間'],
];
const view = (page) => page.evaluate(() => ({ ...window.__jww.view }));
/** 帯と、見ている記録が画面のどこにあるか */
const look = (page) => page.evaluate(() => {
  const a = window.__jww;
  const bar = document.querySelector('.rec-view');
  const box = (e) => { const r = e.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height, r: r.right, b: r.bottom }; };
  const r = a.records.find((x) => x.no === a.focusNo);
  const seen = (id) => { const e = document.getElementById(id); const b = box(e); return b.h > 0 && getComputedStyle(e).visibility !== 'hidden' ? b : null; };
  const pts = r ? r.points.map((p) => a.toCss(p.x, p.y)) : [];
  const value = bar.querySelector('.rec-view-value');
  const area = a.visibleArea();
  const k = a.dpr / a.view.zoom;
  return {
    no: a.focusNo, on: !bar.classList.contains('hidden') && bar.getBoundingClientRect().height > 0, text: bar.textContent, bar: box(bar), value: box(value), cut: value.scrollWidth > value.clientWidth + 1,
    btns: [...bar.querySelectorAll('.rec-view-btn')].map(box), off: [...bar.querySelectorAll('.rec-view-btn')].map((b) => b.disabled), pts,
    toolbar: seen('toolbar'), readout: seen('readout'), list: seen('records-panel'), other: seen('record-view'), topbar: seen('topbar'), w: innerWidth, h: innerHeight,
    fit: document.querySelector('#btn-fit span').textContent, room: { w: (area.right - area.left) * k, h: (area.bottom - area.top) * k },
  };
});
/** 記録の点が、バー・パネル・一覧に隠れていないか */
const clear = (l) => l.pts.every(([x, y]) => x >= -1 && y >= -1 && x <= l.w + 1 && y <= l.h + 1
  && ![l.toolbar, l.readout, l.list, l.other].some((b) => b && x > b.x && x < b.r && y > b.y && y < b.b) && y > (l.topbar?.b ?? 0) - 1);

const groups = {
  async 一覧() {
    const dir = profile();
    let { ctx, page } = await launch(dir);
    await openFile(page, A);
    await record(page, [[0, 0], [80, 0]]);
    await record(page, [[80, 0], [200, 0]]);
    await record(page, [[0, 0], [80, 0], [80, 120], [0, 120]], 'area');
    await record(page, [[0, 0], [80, 0], [80, 120]], 'angle');
    await openList(page);
    check('どこまで残るかの説明が、決まった文のとおりに出る（D-225）', (await page.textContent('#rec-kept'))
      === '記録は、このブラウザの中だけに残ります。ブラウザのデータを消したとき、長期間利用しなかったとき、空き容量が不足したときなどに、消えることがあります。大事な値は「コピー」で控えてください', await page.textContent('#rec-kept'));
    // 選んで合計
    await page.click('#rec-pick');
    for (let i = 0; i < 4; i++) await page.click(`#records-list [data-pick] >> nth=${i}`);
    const sum = await page.textContent('#rec-sum');
    check('選ぶと、種類ごとの合計が出て、角度は合計しないと分かる', (await page.textContent('#rec-title')) === '4 件を選択' && sum.includes('距離（2）10.000 m') && sum.includes('面積（1）') && sum.includes('角度（1）は合計なし'), sum);
    await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (t) => { window.__copied = t; } } }));
    await page.click('#rec-pick-copy');
    const copied = await page.evaluate(() => window.__copied);
    check('コピーに、図面の名前・番号・種類・値・合計が入る', copied.split('\n').length === 6 && copied.startsWith('1階平面図.jww 計測の記録') && copied.includes('合計　距離（2 件）10.000 m'), copied);
    // 選んで消す → 元に戻す
    await page.click('#records-list [data-pick] >> nth=3');
    await page.click('#records-list [data-pick] >> nth=2');
    const four = await live(page);
    await page.click('#rec-pick-del');
    check('選んだ 2 件だけ消え、「元に戻す」が出る', (await live(page)).map((r) => r.no).join() === '3,4' && (await rows(page))[0].includes('2 件'), await rows(page));
    await page.click('[data-undo]');
    check('元に戻すと、番号も順番も元どおり', same(await live(page), four));
    // 1 件消して閉じる
    await page.click('#records-list [data-delete] >> nth=1');
    await page.click('#btn-records-close');
    await openList(page);
    check('一覧を閉じたら「元に戻す」は消える', !(await rows(page)).some((r) => r.includes('元に戻す')) && (await live(page)).length === 3);
    // 名前の候補
    await page.click('#records-list [data-edit] >> nth=0');
    await page.fill('#rec-name-input', '柱芯');
    await page.keyboard.press('Enter');
    await page.click('#records-list [data-edit] >> nth=1');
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
    await page.click('#btn-records-clear');
    check('すべて消すときは確かめる', await shown(page, 'confirm-dialog') && (await page.textContent('#confirm-title')).includes('（3 件）'));
    await page.click('#btn-confirm-cancel');
    check('やめれば残る', (await live(page)).length === 3);
    // 「選ぶ → すべて選ぶ → 消す」でも同じ窓。やめれば選んだまま、消しても一覧を閉じるまでは元に戻せる
    await page.click('#rec-pick');
    await page.click('#rec-pick');
    await page.click('#rec-pick-del');
    const asked = await shown(page, 'confirm-dialog') && (await page.textContent('#confirm-title')).includes('（3 件）をすべて');
    await page.click('#btn-confirm-cancel');
    check('「すべて選ぶ」から消すときも確かめ、やめれば選んだまま残る', asked && (await live(page)).length === 3 && (await page.textContent('#rec-title')) === '3 件を選択');
    await page.click('#rec-pick-del');
    await page.waitForTimeout(600);
    await page.click('#btn-confirm-ok');
    const zero = (await live(page)).length;
    await page.click('[data-undo]');
    check('全部消しても、一覧を閉じるまでは元に戻せる', zero === 0 && same(await live(page), kept), await live(page));
    // 1 件ずつ消して、最後の 1 件だけ確かめる
    await page.click('#records-list [data-delete] >> nth=0');
    await page.click('#records-list [data-delete] >> nth=0');
    const quiet = !await shown(page, 'confirm-dialog') && (await live(page)).length === 1;
    await page.click('#records-list [data-delete] >> nth=0');
    check('1 件ずつ消すときは聞かず、最後の 1 件だけ確かめる', quiet && await shown(page, 'confirm-dialog') && (await page.textContent('#confirm-title')).startsWith('最後の記録'), await page.textContent('#confirm-title'));
    await page.click('#btn-confirm-cancel');
    check('最後の 1 件も、やめれば残る', (await live(page)).length === 1);
    await page.click('#btn-records-clear');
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
    await page.click('#rec-named-btn');
    await page.fill('#rec-name-input', '南の壁');
    await page.click('#rec-name-ok');
    await idle(page);
    await page.click('#btn-open');
    await page.waitForSelector('#rec-saved:not(.hidden)');
    await page.click('#rec-saved');
    await page.waitForSelector('#records-list [data-drawing]');
    const list = await rows(page);
    check('残した計測の記録に、同じ名前の 2 枚が別々に並ぶ', list.length === 2 && list[0].includes('2 件') && list[0].includes('表示中') && list[1].includes('1 件') && list.every((r) => r.includes('同じ名前の別の図面あり')), list);
    const y = new Date();
    check('一覧には、計測した年月日・時刻と記録の名前（なければ値）が出て、図面の大きさは出さない', list.every((r) => r.includes(`${y.getFullYear()}/${y.getMonth() + 1}/${y.getDate()} `) && /\d:\d\d/.test(r) && !/\dKB|\dMB/.test(r)) && list[0].includes('南の壁') && list[1].includes('距離 4.000 m'), list);
    await page.click('#records-list [data-drawing] >> nth=1');
    await page.waitForSelector('[data-copy-doc]');
    check('図面を開かずに、前の版の記録の値を見られる', (await rows(page)).length === 1 && (await rows(page))[0].includes('4.000 m'), await rows(page));
    await page.click('#btn-records-close');
    await page.click('#records-list [data-drop] >> nth=1');
    check('図面ごとに消すときも確かめる', await shown(page, 'confirm-dialog') && (await page.textContent('#confirm-title')).includes('1階平面図.jww'));
    await page.waitForTimeout(600); // 出た直後の押し間違いよけ
    await page.click('#btn-confirm-ok');
    await page.waitForFunction(() => document.querySelectorAll('#records-list .recent-row').length === 1);
    check('図面ごとに消せる。表示中の図面の記録は残る', (await live(page)).length === 2);
    await page.click('#btn-records-close');
    check('「戻る」で図面の一覧に戻る', await shown(page, 'files-panel'));
    await ctx.close();
  },


  async 小さい画面() {
    // iPhone SE の横向き（初代 568×320、第 2・3 世代 667×375）。キーボードの高さは iPhone の横向きの目安（変換候補の段も入れて 200）
    for (const [w, h] of [[568, 320], [667, 375]]) {
      const { ctx, page } = await launch(profile(), { viewport: { width: w, height: h }, screen: { width: w, height: h } });
      const at = `${w}×${h}`;
      await openFile(page, A);
      await page.evaluate(() => {
        const a = window.__jww;
        const pt = ([x, y]) => ({ x, y, glayer: 0, kind: 'free', scale: null });
        const put = (mode, pts) => { a.setMeasurePrefs({ ...a.measurePrefs, mode, height: 2400 }); a.points = pts.map(pt); a.updateReadout(); a.recordMeasure(); };
        for (let i = 0; i < 4; i++) put('length', [[0, 0], [80.0085, i]]);
        for (const mode of ['area', 'area', 'volume', 'volume', 'angle']) put(mode, [[0, 0], [80.013, 0], [80, 60.007], [0, 60]]);
        for (const r of a.records) a.recStore.rename(r.uid, '2階 廊下 北側の壁 手すりまで');
      });
      await idle(page);
      await openList(page);
      const look = (sel) => page.evaluate((sel) => {
        const box = (e) => { const r = e.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height, b: r.bottom, r: r.right }; };
        const body = document.querySelector('#records-panel .sheet-body');
        body.scrollTop = body.scrollHeight;
        const rows = [...document.querySelectorAll('#records-list .recent-row')];
        rows.at(-1).scrollIntoView({ block: 'nearest' });
        const foot = document.getElementById('rec-foot');
        return { body: box(body), last: box(rows.at(-1)), btns: sel.map((s) => box([...document.querySelectorAll(s)].at(-1))), foot: box(foot),
          sums: [...document.querySelectorAll('#rec-sum .rec-sum-item')].map((e) => ({ ...box(e), cut: e.scrollWidth > e.clientWidth + 1 })), sumW: box(document.getElementById('rec-sum')) };
      }, sel);
      const l = await look(['#records-list [data-edit]', '#records-list [data-delete]']);
      check(`${at} 横：一覧の最終行が全部見えて、名前・消すのボタンが押せる大きさ（44 以上）で並ぶ`, l.last.y >= l.body.y - 1 && l.last.b <= l.body.b + 1 && l.btns.every((b) => b.w >= 44 && b.h >= 44 && b.b <= h && b.r <= w) && l.btns[1].x - l.btns[0].r >= 6, l);
      await page.click('#rec-pick');
      await page.click('#rec-pick');
      const s = await look(['#rec-pick-copy', '#rec-pick-del']);
      check(`${at} 横：合計が 3 種類と断り書きまで全部見える（はみ出し・重なりなし）`, s.sums.length === 5 && s.sums.every((x) => x.b <= h + 1 && x.r <= s.btns[0].x + 1 && x.h > 0), s);
      check(`${at} 横：合計の段が出ても最終行が見え、一覧は 1 行以上見える`, s.last.b <= s.foot.y + 1 && s.last.y >= s.body.y - 1 && s.body.h >= s.last.h, s);
      check(`${at} 横：「コピー」「消す」は高さ 44 以上、間が 8 以上`, s.btns.every((b) => b.h >= 44 && b.w >= 44 && b.b <= h) && s.btns[1].x - s.btns[0].r >= 8, s.btns);
      await page.click('#btn-records-close');
      await page.click('#records-list [data-edit] >> nth=0');
      const n = await page.evaluate(() => ['rec-name-input', 'rec-name-ok', 'rec-name-cancel'].map((id) => { const r = document.getElementById(id).getBoundingClientRect(); return { top: r.top, b: r.bottom, h: r.height }; }));
      check(`${at} 横：名前を入れるとき、入れる欄・決定・やめるがキーボードの上に出る`, n.every((r) => r.top >= 0 && r.b <= h - 200), n);
      await ctx.close();
    }
  },

  async 見る() {
    const { ctx, page } = await launch(profile());
    await openFile(page, A);
    await put(page, EIGHT);
    // 図面の途中を見ている所から始める
    await page.evaluate(() => { const a = window.__jww; a.view = { cx: 63.21, cy: 41.7, zoom: a.view.zoom * 2.3 }; a.requestDraw(true); });
    await page.waitForTimeout(300);
    const from = await view(page);
    let taps = 0;
    const tap = async (sel) => { taps++; await page.click(sel); await page.waitForTimeout(120); };
    await tap('#btn-records');
    check('一覧に、押すとその場所を表示することが書いてある', (await page.textContent('#records-summary')) === '8 件・押すとその場所を表示', await page.textContent('#records-summary'));
    await tap('#records-list [data-focus] >> nth=0');
    const seen = [];
    for (let i = 0; i < 8; i++) {
      const l = await look(page);
      seen.push(l);
      if (i < 7) await tap('.rec-view [data-by="1"]');
    }
    check('一覧から 8 件を 9 回押すだけで、全部を順に見られる', taps === 9 && seen.map((l) => l.no).join() === '1,2,3,4,5,6,7,8', { taps, no: seen.map((l) => l.no) });
    check('どの記録も、帯・バーに隠れない所に全部見える', seen.every((l) => l.on && clear(l)), seen.filter((l) => !clear(l)));
    check('まわりが分かる広さ（記録の 2.2 倍・紙の上で 60mm 以上）を見せる', seen.every((l) => l.room.w >= 60 && l.room.h >= 60), seen.map((l) => l.room));
    check('帯に、印・種類と値・名前・何件目かが出る', seen[0].text.includes('距離 4.000 m') && seen[0].text.includes('廊下 南側') && seen[0].text.includes('1/8 件目') && seen[2].text.includes('面積') && seen[2].text.includes('事務室'), seen.map((l) => l.text));
    check('最初の記録では「前へ」、最後の記録では「次へ」を押せない', same(seen[0].off, [true, false, false]) && same(seen[7].off, [false, true, false]) && same(seen[3].off, [false, false, false]), seen.map((l) => l.off));
    check('見ているあいだは「全体」が「前の範囲」になる', seen.every((l) => l.fit === '前の範囲'));
    await page.click('#btn-fit');
    const back = await view(page);
    const after = await look(page);
    check('8 件続けて見たあとも、1 回で元の場所と倍率へぴったり戻る', same(back, from), { from, back });
    check('戻ると帯が消え、ボタンは「全体」に戻る', !after.on && after.no === null && after.fit === '全体', after);

    // 前へ・札から
    await page.evaluate(() => window.__jww.focusRecord(5, false));
    await page.click('.rec-view [data-by="-1"]');
    check('「前へ」で 1 つ前の記録に戻る', (await look(page)).no === 4);
    // 札のない所を押しても、図面は動かない（計測のほかの操作で。計測中は点を置くと消える）
    await page.click('#btn-tool-inspect');
    const at = await view(page);
    await page.evaluate(() => window.__jww.clearFocus());
    const closed = await look(page);
    await page.click('#btn-tool-measure');
    check('帯だけを消しても、図面はその場所のまま。ボタンは「全体」', !closed.on && same(await view(page), at) && closed.fit === '全体');

    // 「全体」→「前の範囲」の途中から見始めても、戻れば同じ状態
    await page.evaluate((v) => { const a = window.__jww; a.view = { ...v }; a.updateFitButton(); }, from);
    await page.click('#btn-fit');
    const whole = await view(page);
    await page.evaluate(() => window.__jww.focusRecord(3, true));
    await page.click('#btn-fit');
    const w2 = await look(page);
    check('全体を見ている所から始めると、全体の表示に戻り、「前の範囲」もそのまま残る', same(await view(page), whole) && w2.fit === '前の範囲' && w2.no === null, w2);
    await page.click('#btn-fit');
    check('もう一度押すと、全体を押す前の範囲へ戻る', same(await view(page), from), await view(page));

    // 消した記録・出せない記録
    await page.evaluate(() => { const a = window.__jww; a.records[1].outside = true; a.focusRecord(1, true); });
    await page.click('.rec-view [data-by="1"]');
    const skip = await look(page);
    check('図面の上に出せない記録は「次へ」でとばす', skip.no === 3 && skip.text.includes('2/7'), skip.text);
    await page.evaluate(() => { delete window.__jww.records[1].outside; });
    await page.click('#btn-fit');
    check('そのあとも元の範囲へ戻れる', same(await view(page), from));
    await ctx.close();
  },

  async 帯で消す() {
    const dir = profile();
    let { ctx, page } = await launch(dir);
    await openFile(page, A);
    await put(page, EIGHT.slice(0, 4));
    const all = await live(page);
    await page.evaluate(() => { const a = window.__jww; a.view = { cx: 63.21, cy: 41.7, zoom: a.view.zoom * 2.3 }; a.requestDraw(true); });
    await page.waitForTimeout(300);
    const from = await view(page);
    const nos = async () => (await live(page)).map((r) => r.no).join();
    const by = (n) => page.click(`.rec-view [data-by="${n}"]`);
    const bar = () => page.evaluate(() => { const b = document.querySelector('.rec-view'); return { gone: b.classList.contains('gone'), value: b.querySelector('.rec-view-value').textContent, meta: b.querySelector('.rec-view-meta').textContent, undo: b.querySelector('[data-undo]').offsetWidth > 0, bin: getComputedStyle(b.querySelector('[data-del]')).visibility }; });
    const see = (no) => page.evaluate((no) => window.__jww.focusRecord(no, true), no);
    await see(2);
    const l0 = await look(page);
    const v0 = await view(page);
    await page.click('.rec-view [data-del]');
    const l1 = await look(page);
    const b1 = await bar();
    check('帯のゴミ箱で、見ている記録だけが消える（聞かない）', await nos() === '1,3,4' && !await shown(page, 'confirm-dialog'), await nos());
    check('同じ所に「消しました」と「元に戻す」が出て、図面は動かない', l1.on && b1.gone && b1.value === '消しました' && b1.meta.includes('②') && b1.undo && same(await view(page), v0) && !l1.cut, { b1, l1 });
    check('消しても「前へ」「次へ」は同じ所のまま、ゴミ箱の所は空く', same(l0.btns.slice(0, 2), l1.btns.slice(0, 2)) && b1.bin === 'hidden' && l0.bar.h === l1.bar.h, { a: l0.btns, b: l1.btns });
    // ゴミ箱のあった所をもう一度押しても何も起きない
    await page.mouse.click(l0.btns[2].x + 22, l0.btns[2].y + 22);
    check('続けて同じ所を押しても、ほかの記録は消えない', await nos() === '1,3,4' && (await bar()).gone);
    await page.click('.rec-view [data-undo]');
    const l2 = await look(page);
    check('「元に戻す」で、番号・順番・名前まで元どおりになり、その記録をまた見せる', same(await live(page), all) && l2.no === 2 && !(await bar()).gone && same(await view(page), v0), l2);
    // 消したあと、残りを続けて見る
    await page.click('.rec-view [data-del]');
    await by(1);
    const l3 = await look(page);
    check('消したあと「次へ」で、次の記録を続けて見られる', l3.no === 3 && l3.text.includes('2/3 件目') && !(await bar()).gone, l3.text);
    await openList(page);
    check('次へ進んだら、もう戻せない（一覧にも「元に戻す」は出ない）', !(await rows(page)).some((r) => r.includes('元に戻す')), await rows(page));
    await page.click('#btn-records-close');
    await see(3);
    await page.click('.rec-view [data-del]');
    await by(-1);
    check('消したあと「前へ」で、前の記録を続けて見られる', (await look(page)).no === 1 && await nos() === '1,4');
    await by(1);
    await page.click('.rec-view [data-del]');
    const l4 = await look(page);
    check('最後に並ぶ記録を消したら「次へ」は押せず、「前へ」は押せる', same(l4.off.slice(0, 2), [false, true]), l4.off);
    // 帯で消してから一覧を開いて戻す
    await openList(page);
    const inList = (await rows(page)).some((r) => r.includes('元に戻す'));
    await page.click('#btn-records-close');
    const still = (await bar()).undo && (await look(page)).on;
    check('帯で消したものは一覧でも戻せ、一覧を閉じても帯で戻せる', inList && still, { inList, still });
    await page.click('#btn-fit');
    const l5 = await look(page);
    check('消したあとも「前の範囲」で、見始める前の場所と倍率へぴったり戻る', same(await view(page), from) && !l5.on && l5.fit === '全体', { from, now: await view(page) });
    // 最後の 1 件
    await see(1);
    await page.click('.rec-view [data-del]');
    const ask = await shown(page, 'confirm-dialog') && (await page.textContent('#confirm-title')).startsWith('最後の記録（①');
    await page.waitForTimeout(600);
    await page.click('#btn-confirm-cancel');
    check('最後の 1 件は確かめる。やめれば残り、帯もそのまま', ask && await nos() === '1' && (await look(page)).no === 1);
    await page.click('.rec-view [data-del]');
    await page.waitForTimeout(600);
    await page.click('#btn-confirm-ok');
    const zero = await look(page);
    check('最後の 1 件を消しても「元に戻す」と「前の範囲」が残り、前へ・次へは押せない', await nos() === '' && (await bar()).undo && same(zero.off.slice(0, 2), [true, true]) && zero.fit === '前の範囲', zero);
    await page.click('.rec-view [data-undo]');
    check('最後の 1 件も元に戻せる', await nos() === '1' && (await look(page)).no === 1);
    await page.click('.rec-view [data-del]');
    await page.waitForTimeout(600);
    await page.click('#btn-confirm-ok');
    await page.click('#btn-fit');
    check('全部消して見終わると、元の場所に戻り、次の記録は ① から', same(await view(page), from) && await page.evaluate(() => window.__jww.nextRecordNo) === 1);
    await idle(page);
    await ctx.close();
    ({ ctx, page } = await launch(dir));
    await settled(page);
    check('帯で消した記録は、開き直しても戻らない', await nos() === '', await nos());
    // 消したまま測り始める・別の図面を開く
    await put(page, EIGHT.slice(0, 3));
    await see(2);
    await page.click('.rec-view [data-del]');
    const p = await page.evaluate(() => { const a = window.__jww; a.showBadges = false; return a.toCss(80, 0); });
    await page.touchscreen.tap(...p);
    await page.waitForTimeout(400);
    check('「元に戻す」が出ていても、点を置けば測り始め、帯は消える', !(await look(page)).on && await page.evaluate(() => window.__jww.points.length) === 1 && await nos() === '1,3', await look(page));
    await see(1);
    await page.click('.rec-view [data-del]');
    await openFile(page, B);
    const nb = await look(page);
    check('「元に戻す」が出ていても、別の図面を開けば帯は消え、前の図面の記録は混ざらない', !nb.on && nb.fit === '全体' && await nos() === '', nb);
    await openFile(page, A);
    await idle(page);
    check('前の図面に戻ると、消した記録は戻らず、残りだけが出る', await nos() === '3', await nos());
    await ctx.close();
    // iPad の横：一覧と帯が並んで見えるとき
    ({ ctx, page } = await launch(profile(), { viewport: { width: 1133, height: 744 }, screen: { width: 1133, height: 744 }, deviceScaleFactor: 2 }));
    await openFile(page, A);
    await put(page, EIGHT.slice(0, 4));
    const pad = await view(page);
    await openList(page);
    await page.click('#records-list [data-focus="2"]');
    await page.click('#records-list [data-delete="2"]');
    const two = await bar();
    check('iPad 横：見ている記録を一覧のゴミ箱で消しても、帯に「元に戻す」が出る', two.gone && two.undo && (await rows(page)).some((r) => r.includes('元に戻す')), two);
    await page.click('#records-list [data-undo]');
    check('iPad 横：一覧の「元に戻す」で、帯もその記録に戻る', !(await bar()).gone && (await look(page)).no === 2 && await nos() === '1,2,3,4');
    await page.click('#records-list [data-delete="4"]');
    check('iPad 横：見ていない記録を消しても、帯はそのまま', !(await bar()).gone && (await look(page)).no === 2 && (await look(page)).text.includes('2/3'));
    await page.click('.rec-view [data-del]');
    await by(1);
    check('iPad 横：一覧を開いたまま次へ進んだら、一覧ではまだ戻せる', (await look(page)).no === 3 && (await rows(page)).some((r) => r.includes('元に戻す')));
    await page.click('#btn-fit');
    check('iPad 横：そのあとも元の範囲へ戻る', same(await view(page), pad), { pad, now: await view(page) });
    await ctx.close();
  },

  async コピーの知らせ() {
    const { ctx, page } = await launch(profile());
    await openFile(page, A);
    await put(page, EIGHT.slice(0, 3));
    await idle(page);
    const mode = (m) => page.evaluate((m) => {
      document.execCommand = () => false;
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: (t) => (m === 'ok' ? (window.__copied = t, Promise.resolve()) : m === 'slow' ? new Promise((ok) => setTimeout(ok, 700)) : Promise.reject(new Error('x'))) } });
    }, m);
    const at = (id) => page.evaluate((id) => { const e = document.getElementById(id); const r = e.getBoundingClientRect(); const c = e.querySelector('.rec-copied'); const q = c.getBoundingClientRect(); const g = document.createRange(); g.selectNodeContents(c); const t = g.getBoundingClientRect(); return { box: [r.x, r.y, r.width, r.height], done: getComputedStyle(c).display !== 'none', text: c.textContent, fits: t.width <= q.width && t.height <= q.height }; }, id);
    const one = async (id, name) => {
      const b = await at(id);
      const next = () => page.evaluate((id) => { const r = document.getElementById(id).nextElementSibling?.getBoundingClientRect(); return r ? [r.x, r.y, r.width, r.height] : null; }, id);
      const n0 = await next();
      await mode('ng');
      await page.click(`#${id}`);
      await page.waitForTimeout(150);
      const ng = await at(id);
      check(`${name}：写せなかったら「✓ コピーしました」は出ず、「コピーできませんでした」と知らせる`, !b.done && !ng.done && (await page.textContent('#hint')) === 'コピーできませんでした', { ng, hint: await page.textContent('#hint') });
      await mode('ok');
      const t0 = Date.now();
      await page.click(`#${id}`);
      await page.waitForFunction((id) => document.getElementById(id).classList.contains('done'), id);
      const ok = await at(id);
      check(`${name}：写せたら、押したボタンが「✓ コピーしました」に変わる（上の知らせも出る）`, ok.done && ok.text === '✓ コピーしました' && ok.fits && (await page.textContent('#hint')).includes('コピーしました'), ok);
      check(`${name}：ボタンも、隣も、位置と大きさが変わらない`, same(ok.box, b.box) && same(await next(), n0), { ok, b });
      await page.waitForFunction((id) => !document.getElementById(id).classList.contains('done'), id);
      const ms = Date.now() - t0;
      check(`${name}：約 2 秒で元の「コピー」に戻る`, ms >= 1900 && ms < 3500 && !(await at(id)).done, ms);
    };
    await openList(page);
    await one('btn-records-copy', '一覧');
    await mode('slow');
    await page.click('#btn-records-copy');
    await page.waitForTimeout(250);
    const early = await at('btn-records-copy');
    await page.waitForFunction(() => document.getElementById('btn-records-copy').classList.contains('done'));
    check('写し終わるまでは「✓ コピーしました」を出さない', !early.done);
    await page.click('#rec-pick');
    await page.click('#rec-pick');
    await one('rec-pick-copy', '選んだ分と合計');
    await mode('ok');
    await page.click('#rec-pick-copy');
    await page.waitForFunction(() => document.getElementById('rec-pick-copy').classList.contains('done'));
    await page.click('#records-list [data-pick] >> nth=0');
    check('写したあとに選び直したら、すぐ「コピー」に戻る', !(await at('rec-pick-copy')).done);
    await page.click('#btn-records-close');
    await page.click('#btn-records-close');
    await page.click('#btn-open');
    await page.click('#rec-saved');
    await page.click('#records-list [data-drawing]');
    await page.waitForSelector('#rec-doc-copy');
    await one('rec-doc-copy', '残した記録');
    await mode('ok');
    await page.click('#rec-doc-copy');
    await page.waitForFunction(() => document.getElementById('rec-doc-copy').classList.contains('done'));
    await page.evaluate(() => window.__jww.renderRecords());
    check('一覧を書き直しても、出しているあいだは消えない', (await at('rec-doc-copy')).done);
    const icons = await page.evaluate(() => [...document.querySelectorAll('.rec-view [data-del], #records-panel .recent-remove')].every((e) => e.querySelector('svg') && !e.textContent.includes('×')));
    check('消すボタンは、帯も一覧もゴミ箱の印', icons);
    await ctx.close();
  },

  async 測る() {
    const { ctx, page } = await launch(profile());
    await openFile(page, A);
    await put(page, EIGHT);
    // 見る前と後で、同じ所を押したときに吸い付く点と値が同じか
    const snaps = () => page.evaluate(() => {
      const a = window.__jww;
      const keep = a.view;
      a.view = { cx: 90, cy: 60, zoom: 3 * a.dpr };
      const out = [];
      for (let x = 20; x < 380; x += 24) for (let y = 120; y < 560; y += 24) { const h = a.snapFor(x, y, null); out.push(h ? [h.kind, h.x, h.y] : null); }
      a.view = keep;
      return out;
    });
    const s0 = await snaps();
    await page.evaluate(() => window.__jww.focusRecord(1, true));
    for (let i = 0; i < 7; i++) await page.click('.rec-view [data-by="1"]');
    check('記録を見ているあいだも、吸い付く点は変わらない', same(await snaps(), s0));
    // 帯を出したまま測り始める
    await page.evaluate(() => { const a = window.__jww; a.focusRecord(1, true); a.showBadges = false; });
    await page.waitForTimeout(200);
    const p = await page.evaluate(() => window.__jww.toCss(80, 0));
    const at = await view(page);
    await page.touchscreen.tap(...p);
    await page.waitForTimeout(500);
    const l = await look(page);
    check('点を置くと帯は消え、図面は動かさずに測り始める', !l.on && l.no === null && l.fit === '全体' && await page.evaluate(() => window.__jww.points.length) === 1 && same(at, await view(page)), l);
    const q = await page.evaluate(() => window.__jww.toCss(0, 0));
    await page.touchscreen.tap(...q);
    await page.waitForTimeout(500);
    check('値はいつもと同じ', (await page.textContent('#readout-value')) === '4.000 m', await page.textContent('#readout-value'));
    // 記録した直後の「名前」「一覧」
    await page.click('#btn-record');
    const named = await page.evaluate(() => ['rec-named-btn', 'rec-named-list'].map((id) => { const r = document.getElementById(id).getBoundingClientRect(); const a = getComputedStyle(document.getElementById(id), '::after'); return { w: r.width, h: r.height - parseFloat(a.top), y: r.y }; }));
    check('記録した直後の段に「名前」と「一覧」が出る（押せる大きさ 44 以上）', named.every((b) => b.w >= 44 && b.h >= 44) && (await page.textContent('#rec-named-main')).includes('⑨ 距離 4.000 m'), named);
    await page.waitForTimeout(1300);
    check('時間がたっても、次の操作までは出ている', await page.isVisible('#rec-named-list'));
    await page.click('#rec-named-btn');
    await page.fill('#rec-name-input', '入口');
    await page.keyboard.press('Enter');
    check('名前を付けたあとも「一覧」は押せる', await page.isVisible('#rec-named-list') && (await page.textContent('#rec-named-main')).includes('入口'));
    await page.click('#rec-named-list');
    check('「一覧」1 回で一覧が開き、いまの記録が見えている', await page.isVisible('#records-list [data-focus="9"]') && await page.evaluate(() => { const r = document.querySelector('[data-focus="9"]').getBoundingClientRect(); return r.bottom <= innerHeight + 1 && r.top > 0; }));
    await page.click('#btn-records-close');
    const c = await page.evaluate(() => window.__jww.toCss(80, 0));
    await page.touchscreen.tap(...c);
    await page.waitForTimeout(500);
    check('次の点を置くと、その段は消えて計測に戻る', !await page.isVisible('#rec-named-list') && await page.isVisible('#btn-undo'));
    await page.click('#btn-undo');
    // ほかの操作のとき
    for (const [id, panel] of [['btn-tool-ruishin', 'ruishin-panel'], ['btn-tool-inspect', 'inspect-panel']]) {
      await page.click(`#${id}`);
      const v0 = await view(page);
      await page.evaluate(() => window.__jww.focusRecord(3, true));
      const m = await look(page);
      check(`${id === 'btn-tool-ruishin' ? '累進' : '属性'}のときも帯が出て、そのパネルと重ならない`, m.on && !await page.isVisible(`#${panel}`) && clear(m) && m.bar.b <= m.toolbar.y, m);
      await page.click('#btn-fit');
      check('戻すと、そのパネルに戻る', await page.isVisible(`#${panel}`) && same(await view(page), v0));
    }
    // 見ているあいだに操作を替える
    await page.evaluate(() => window.__jww.focusRecord(3, true));
    await page.click('#btn-tool-measure');
    const t = await look(page);
    check('見ているあいだに計測へ替えても、帯は 1 つだけ', t.on && await page.evaluate(() => document.querySelectorAll('.rec-view').length) === 1 && t.readout && !t.other, t);
    // ボタンを隠す
    await page.evaluate(() => window.__jww.setUiHidden(true));
    check('ボタンを隠しているあいだは帯も出さない', !(await look(page)).on);
    await page.evaluate(() => window.__jww.setUiHidden(false));
    // 別の図面を開くと忘れる
    await openFile(page, B);
    const n = await look(page);
    check('別の図面を開くと、帯も「前の範囲」も出ない', !n.on && n.fit === '全体', n);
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
        await put(page, [...EIGHT, ['volume', [[0, 0], [199.99, 0], [199.99, 119.99], [0, 119.99]], '2階 廊下 北側の壁 手すりまで']]);
        await idle(page);
        for (const bg of ['dark', 'light']) {
          await page.evaluate((bg) => document.querySelector(`#seg-bg [data-value="${bg}"]`).click(), bg);
          const bad = [];
          const v0 = await view(page);
          for (let no = 1; no <= 9; no++) {
            await page.evaluate((no) => window.__jww.focusRecord(no, true), no);
            const l = await look(page);
            const inside = l.bar.x >= 0 && l.bar.r <= l.w && l.bar.b <= l.h && (!l.toolbar || l.bar.b <= l.toolbar.y + 1 || l.bar.r <= l.toolbar.x + 1);
            const press = l.btns.every((b) => b.w >= 44 && b.h >= 44) && l.btns.slice(1).every((b, i) => b.x >= l.btns[i].r) && l.btns[2].x - l.btns[1].r >= 20;
            const apart = l.value.r <= l.btns[0].x + 1 || l.value.b <= l.btns[0].y + 1;
            if (!l.on || l.cut || !inside || !press || !apart || !clear(l)) bad.push({ no, inside, press, apart, clear: clear(l), l });
          }
          check(`${at} ${bg === 'dark' ? '黒' : '白'}：9 件とも、帯が切れず重ならず、ボタンは 44 以上、記録が隠れない`, bad.length === 0, bad.slice(0, 2));
          await page.click('#btn-fit');
          check(`${at} ${bg === 'dark' ? '黒' : '白'}：元の場所と倍率へ戻る`, same(await view(page), v0));
        }
        // 見ている記録を消したとき（9 件目の体積がいちばん長い）
        await page.evaluate(() => window.__jww.focusRecord(9, true));
        const g0 = await look(page);
        await page.click('.rec-view [data-del]');
        const g1 = await look(page);
        const undo = await page.evaluate(() => { const r = document.querySelector('.rec-view [data-undo]').getBoundingClientRect(); const t = document.querySelector('.rec-view-text').getBoundingClientRect(); return { x: r.x, r: r.right, y: r.y, b: r.bottom, w: r.width, h: r.height, text: t.right }; });
        await page.click('.rec-view [data-undo]');
        check(`${at}：消したときの「元に戻す」が 44 以上で、文字・ほかのボタンと重ならず、帯の高さと「前へ・次へ」の所は変わらない`, undo.w >= 44 && undo.h >= 44 && undo.x >= undo.text && !g1.cut
          && (undo.r <= g1.btns[0].x || undo.b <= g1.btns[0].y) && undo.r <= g1.bar.r + 1 && same(g0.bar, g1.bar) && same(g0.btns.slice(0, 2), g1.btns.slice(0, 2)) && (await live(page)).length === 9, { undo, g0: [g0.bar, g0.btns], g1: [g1.bar, g1.btns, g1.cut] });
        await page.click('#btn-fit');
        // 一覧から
        await openList(page);
        const cut = await page.evaluate(() => [...document.querySelectorAll('#records-panel button, #records-panel .rec-value, #records-panel .rec-name, #records-summary')].filter((e) => {
          const r = e.getBoundingClientRect();
          // 押せる所を外へ広げた分（::after）は数えず、字そのものの幅で見る
          const g = document.createRange();
          g.selectNodeContents(e);
          const t = g.getBoundingClientRect();
          return r.width > 0 && (t.width > r.width + 1 || r.right > innerWidth + 1 || r.left < -1);
        }).map((e) => e.id || e.textContent));
        const small = await page.evaluate(() => [...document.querySelectorAll('#records-list button, #rec-pick, #btn-records-close, #btn-records-copy, #btn-records-badges, #btn-records-clear')].map((e) => {
          const r = e.getBoundingClientRect();
          const s = getComputedStyle(e, '::after');
          const g = s.content !== 'none' && s.position === 'absolute' ? [s.top, s.right, s.bottom, s.left].map((v) => Math.max(0, -parseFloat(v) || 0)) : [0, 0, 0, 0];
          return { t: e.id || e.getAttribute('aria-label') || e.textContent.slice(0, 12), w: Math.round(r.width + g[1] + g[3]), h: Math.round(r.height + g[0] + g[2]) };
        }).filter((b) => b.w < 44 || b.h < 44));
        check(`${at}：一覧の字が切れず、ボタンは押せる大きさ（44 以上）`, cut.length === 0 && small.length === 0, { cut, small });
        await page.evaluate(() => document.querySelector('#records-list [data-focus="3"]').click());
        const l = await look(page);
        if (land) {
          check(`${at}：一覧を開いたまま、記録を隠さずに見せる`, l.list !== null && clear(l), l);
          if (pad) {
            const over = (p, q) => p && q && p.x < q.r && q.x < p.r && p.y < q.b && q.y < p.b;
            check(`${at}：右に置いた一覧が、計測のパネル・下のボタンに重ならない`, !over(l.list, l.readout) && !over(l.list, l.toolbar) && l.list.r <= l.w && l.list.y >= l.topbar.b - 1 && l.list.h >= 300, l);
            await page.click('#records-list [data-focus="6"]');
            check(`${at}：一覧を開いたまま続けて別の記録を押せて、一覧の高さは変わらない`, (await look(page)).no === 6 && (await look(page)).list.h === l.list.h);
          }
        } else check(`${at}：一覧は閉じて、帯で続きを見られる`, l.list === null && l.on, l);
        await page.click('#btn-fit');
        // 見ているあいだに画面を回す
        await page.evaluate(() => { const a = window.__jww; a.openSheet(null); a.fit(); a.recordFit(); a.focusRecord(3, true); });
        await page.setViewportSize({ width: h, height: w });
        await page.waitForTimeout(400);
        const r = await look(page);
        check(`${at} から回す：見ている記録が、回した画面でも隠れずに見える`, r.no === 3 && clear(r), r);
        await page.click('#btn-fit');
        check(`${at} から回す：全体を見ていたなら、回した画面の全体に戻る`, await page.evaluate(() => { const a = window.__jww; return a.nearView(a.view, a.fitView()); }));
        await ctx.close();
      }
    }
  },

  async 残せないとき() {
    const { ctx, page } = await launch(profile());
    await openFile(page, A);
    await put(page, EIGHT.slice(0, 2));
    await idle(page);
    await page.evaluate(() => { const st = window.__jww.recStore.store; window.__save = st.save; st.save = async () => { throw new Error('空きがない'); }; });
    await put(page, EIGHT.slice(2, 3));
    await page.waitForFunction(() => document.getElementById('btn-records').classList.contains('rec-bad'));
    await openList(page);
    check('残せないあいだは、上のバーと一覧に注意と「もう一度」が出る', (await page.textContent('#rec-alert')).includes('端末に残せていません') && await page.isVisible('[data-retry]'), await page.textContent('#rec-alert'));
    await page.evaluate(() => { window.__jww.recStore.store.save = window.__save; });
    await page.click('[data-retry]');
    await page.waitForFunction(() => !document.getElementById('btn-records').classList.contains('rec-bad'));
    check('「もう一度」で残せたら、注意は消える', !await page.isVisible('#rec-alert') && (await live(page)).length === 3);
    // 記録を読めないとき（残す先がない）
    await page.evaluate(() => { window.__jww.recStore.leave(); window.__jww.renderRecords(); });
    check('残す先がないときは、別の図面を開くと消えることを一覧に書く', (await page.textContent('#rec-alert')).includes('別の図面を開くと消えます'), await page.textContent('#rec-alert'));
    await ctx.close();
  },

  async 同じ名前() {
    const { ctx, page } = await launch(profile());
    await openFile(page, A);
    await put(page, EIGHT.slice(0, 2));
    await idle(page);
    await openFile(page, REV);
    await page.waitForTimeout(300);
    check('同じ名前で中身の違う図面では、記録があることだけ知らせ、出さない', (await hint(page)).includes('同じ名前で中身の違う図面の記録があります') && (await live(page)).length === 0, await hint(page));
    await openFile(page, A2);
    await page.waitForTimeout(300);
    check('名前を変えた同じ図面なら戻り、その知らせは出ない', (await live(page)).length === 2 && !(await hint(page)).includes('同じ名前で'), await hint(page));
    // 最近開いた図面から外しても、記録は見られる
    await page.evaluate(async () => { const a = window.__jww; for (const r of [...a.recent]) await a.forgetRecent(r.key); a.undoRemove = null; });
    await page.click('#btn-open');
    await page.waitForSelector('#rec-saved:not(.hidden)');
    check('最近開いた図面が 1 枚もなくても、残した記録の入口がある', await page.isVisible('#rec-saved'));
    await page.click('#rec-saved');
    await page.waitForSelector('#records-list [data-drawing]');
    await page.click('#records-list [data-drawing] >> nth=0');
    await page.waitForSelector('[data-copy-doc]');
    check('端末に図面がないときは「この図面を開く」を出さず、わけを書く', !await page.isVisible('[data-recent]') && ((await page.textContent('.rec-doc-acts')).includes('図面は端末に残っていません') || (await page.textContent('.rec-doc-acts')).includes('表示中の図面')));
    await ctx.close();
  },

  async 一部だけの図面() {
    const { ctx, page } = await launch(profile());
    await openFile(page, A);
    // 読めた所だけの図面で測った記録（印は計測したときに付く）
    await page.evaluate(() => { window.__jww.scene.trust ??= { all: false }; });
    await put(page, EIGHT.slice(0, 1));
    await page.evaluate(() => { const a = window.__jww; if (a.scene.trust && 'all' in a.scene.trust) a.scene.trust = null; });
    await idle(page);
    await openList(page);
    check('一覧に、図面の一部だけを表示して計測した印が付く', (await rows(page))[0].includes('⚠ 図面の一部だけを表示して計測'), await rows(page));
    await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (t) => { window.__copied = t; } } }));
    await page.click('#btn-records-copy');
    const c1 = await page.evaluate(() => window.__copied);
    await page.click('#btn-records-close');
    await page.click('#btn-open');
    await page.waitForSelector('#rec-saved:not(.hidden)');
    await page.click('#rec-saved');
    await page.click('#records-list [data-drawing]');
    await page.waitForSelector('[data-copy-doc]');
    const saved = await rows(page);
    await page.click('[data-copy-doc]');
    const c2 = await page.evaluate(() => window.__copied);
    check('残した記録の一覧と、どちらのコピーにも同じ印が付く', saved[0].includes('⚠ 図面の一部だけ') && [c1, c2].every((c) => c.includes('元の図面で確かめてください') && c.includes('（図面の一部だけを表示して計測）')), { saved, c1, c2 });
    await ctx.close();
  },
};

await runGroups(groups);
