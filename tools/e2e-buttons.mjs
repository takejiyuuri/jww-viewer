// 下のボタンの見え方（1.6.0 ⑥、I-119・D-206 3 章）を画面で確かめる。
//   選んでいる操作モード（計測・累進・属性）＝ボタン全体が緑
//   有効な機能＝右上の小さな緑の点（累進＝累進表示が入っている、どのモードでも。計測＝直交が入っている、角度のときを除く）
//   開いている補助パネル（レイヤ・色・背景）＝緑の枠だけ（中は塗らない、文字は白）。パネルを開いても操作モードのボタンは緑のまま
// これを 計測・累進・属性 × パネルなし・レイヤ・色・背景 × iPhone SE〜iPad の縦・横 × 黒背景・白背景 で見る。
// 引数：出力先のフォルダ（画面の写し）。node tools/e2e-buttons.mjs [出力先]
import { chromium } from 'playwright';
import path from 'node:path';
import { startServer, projectRoot as root } from './serve.mjs';

const srv = await startServer({ port: 5353, host: false, quiet: true });
const outDir = process.argv[2] ?? '.';
const sample = path.join(root, 'public', 'ruishin-sample.jww');

const browser = await chromium.launch({
  ...(process.env.PW_CHROMIUM ? { executablePath: process.env.PW_CHROMIUM } : {}),
  args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
});
const results = [];
const check = (name, ok, info) => { results.push({ name, ok, ...(info ? { info } : {}) }); if (!ok) console.log('NG', name, JSON.stringify(info ?? {})); };
const errors = [];

/** 下のボタンの見え方 */
const look = (page) => page.evaluate(() => {
  const one = (id) => {
    const b = document.getElementById(id);
    const cs = getComputedStyle(b);
    const dot = b.querySelector('.live-dot');
    const dotOn = !!dot && getComputedStyle(dot).display !== 'none';
    const q = b.getBoundingClientRect();
    const d = dot && dotOn ? dot.getBoundingClientRect() : null;
    return {
      on: b.classList.contains('on'), open: b.classList.contains('open'),
      bg: cs.backgroundColor, color: cs.color, border: cs.borderTopColor, shadow: cs.boxShadow,
      dot: dotOn, dotInside: d ? d.left >= q.left && d.right <= q.right && d.top >= q.top && d.bottom <= q.bottom : null,
      label: b.getAttribute('aria-label'),
      visible: q.width > 0 && q.bottom <= innerHeight + 0.5 && q.right <= innerWidth + 0.5,
    };
  };
  return Object.fromEntries(['btn-tool-measure', 'btn-tool-ruishin', 'btn-tool-inspect', 'btn-layers', 'btn-display'].map((id) => [id, one(id)]));
});
const GREEN_FILL = 'rgb(17, 48, 31)';
const ACCENT = 'rgb(53, 208, 127)';
/** 緑の枠：縁の線（1px）と、その内側の線（1px）の両方が緑。背景の白黒で太さが変わらないことも見る */
const hasFrame = (p) => p.border === ACCENT && p.shadow.includes(`${ACCENT} 0px 0px 0px 1px inset`);
const isGreenText = (c) => /^rgb\(\s*(\d+),\s*(\d+),\s*(\d+)/.exec(c)?.slice(1).map(Number).every((v, i) => (i === 1 ? v > 150 : v < 140)) ?? false;

const screens = [
  ['iPhone SE 縦', 320, 568], ['iPhone 15 縦', 393, 852], ['iPhone 15 横', 852, 393], ['iPad 縦', 820, 1180],
];
/** 1 つの画面を、1 つの背景で確かめる */
async function run([device, w, h], bg) {
  const label = `${device}・${bg === 'dark' ? '黒背景' : '白背景'}`;
  const context = await browser.newContext({ viewport: { width: w, height: h }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const page = await context.newPage();
  page.on('pageerror', (e) => errors.push(`${label} ${e.message}`));
  await page.goto(srv.url, { waitUntil: 'networkidle' });
  await page.setInputFiles('#file', sample);
  await page.waitForFunction(() => window.__jww?.scene?.entities?.count > 0, null, { timeout: 60000 });
  await page.waitForTimeout(600);

  if (bg === 'light') {
    await page.click('#btn-display');
    await page.click('#seg-bg button[data-value="light"]');
    await page.click('#btn-display-close');
    await page.waitForTimeout(250);
  }
  check(`${label}：背景の設定`, await page.evaluate(() => document.body.dataset.bg) === bg);

  // 最初：計測・直交が入（いつも入から始まる）・累進表示は切
  const s0 = await look(page);
  check(`${label}：開いた直後は計測が緑、計測に直交の点、累進に点なし`, s0['btn-tool-measure'].on && s0['btn-tool-measure'].bg === GREEN_FILL && s0['btn-tool-measure'].dot
    && s0['btn-tool-measure'].dotInside && s0['btn-tool-measure'].label === '計測（直交：入）' && !s0['btn-tool-ruishin'].dot, s0['btn-tool-measure']);
  // 直交を切ると点が消え、角度でも消える
  await page.click('#btn-ortho');
  await page.waitForTimeout(150);
  const s1 = await look(page);
  await page.click('#btn-ortho');
  await page.waitForTimeout(150);
  await page.click('#seg-mode button[data-mode="angle"]');
  await page.waitForTimeout(150);
  const s2 = await look(page);
  await page.click('#seg-mode button[data-mode="length"]');
  await page.waitForTimeout(150);
  check(`${label}：直交を切ると計測の点は消え、角度のときも出ない`, !s1['btn-tool-measure'].dot && s1['btn-tool-measure'].label === '計測' && !s2['btn-tool-measure'].dot, { s1: s1['btn-tool-measure'].dot, s2: s2['btn-tool-measure'].dot });
  // 累進表示を入れる
  await page.click('#btn-tool-ruishin');
  await page.waitForTimeout(250);
  await page.click('#btn-ruishin-on');
  await page.waitForTimeout(250);

  for (const tool of ['measure', 'ruishin', 'inspect']) {
    await page.click(`#btn-tool-${tool}`);
    await page.waitForTimeout(250);
    for (const panel of [null, 'btn-layers', 'btn-display']) {
      if (panel) { await page.click(`#${panel}`); await page.waitForTimeout(300); }
      const s = await look(page);
      const mode = s[`btn-tool-${tool}`];
      const others = ['measure', 'ruishin', 'inspect'].filter((t) => t !== tool).map((t) => s[`btn-tool-${t}`]);
      const panels = ['btn-layers', 'btn-display'].map((id) => ({ id, ...s[id] }));
      const okMode = mode.on && mode.bg === GREEN_FILL && isGreenText(mode.color) && others.every((o) => !o.on && o.bg !== GREEN_FILL);
      const okDots = s['btn-tool-ruishin'].dot && s['btn-tool-ruishin'].dotInside && s['btn-tool-ruishin'].label === '累進（累進寸法を表示中）'
        && s['btn-tool-measure'].dot && s['btn-tool-measure'].dotInside;
      // パネルのボタンは、ボタンが画面に見えているときだけ見え方を比べる（縦の iPhone ではパネルがボタンの上に重なる）
      const okPanels = panels.every((p) => (p.id === panel
        ? p.open && p.bg !== GREEN_FILL && !isGreenText(p.color) && hasFrame(p)
        : !p.open && !p.on && p.border !== ACCENT && !hasFrame(p)));
      const name = `${label}：${{ measure: '計測', ruishin: '累進', inspect: '属性' }[tool]}${panel ? `＋${panel === 'btn-layers' ? 'レイヤ' : '色・背景'}を開く` : ''}`;
      check(`${name}：モードは全体が緑のまま、累進・計測の点、開いたパネルは緑の枠だけ`, okMode && okDots && okPanels,
        okMode && okDots && okPanels ? undefined : { mode, dots: [s['btn-tool-ruishin'].dot, s['btn-tool-measure'].dot], panels });
      if (panel === 'btn-layers' && tool === 'inspect') await page.screenshot({ path: path.join(outDir, `buttons-${w}x${h}-${bg}-属性とレイヤ.png`) });
      if (panel) {
        await page.click(panel === 'btn-layers' ? '#btn-layer-close' : '#btn-display-close');
        await page.waitForTimeout(250);
      }
    }
  }
  await page.click('#btn-tool-measure');
  await page.waitForTimeout(200);
  await page.screenshot({ path: path.join(outDir, `buttons-${w}x${h}-${bg}-計測.png`) });
  // 累進表示を切ると、どのモードでも点は消える
  await page.click('#btn-tool-ruishin');
  await page.waitForTimeout(200);
  await page.click('#btn-ruishin-on');
  await page.waitForTimeout(200);
  const s9 = await look(page);
  check(`${label}：累進表示を切ると「累進」の点は消える`, !s9['btn-tool-ruishin'].dot && s9['btn-tool-ruishin'].label === '累進', s9['btn-tool-ruishin']);
  await context.close();
}
// 黒背景と白背景は別々の画面なので並べて流す
await Promise.all(['dark', 'light'].map(async (bg) => { for (const s of screens) await run(s, bg); }));

check('画面のエラーなし', errors.length === 0, { errors: errors.slice(0, 5) });
const ng = results.filter((r) => !r.ok);
for (const r of results) console.log(`${r.ok ? 'OK' : 'NG'} ${r.name}`);
console.log(`\n${results.length - ng.length}/${results.length} OK`);
await browser.close();
await srv.close?.();
process.exit(ng.length ? 1 : 0);
