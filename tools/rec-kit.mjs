// 計測の記録の画面の検査（e2e-recstore.mjs・e2e-recui.mjs）で共通に使う、図面と操作
import { chromium, devices, webkit } from 'playwright';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { makeJww } from './jww-synth.mjs';

const { startServer } = await import('./serve.mjs');
export const isWebkit = process.env.E2E_BROWSER === 'webkit';
export const work = mkdtempSync(path.join(tmpdir(), 'recstore-'));
let srv = null;
export const serve = async (port) => { srv = await startServer({ port: port, host: false, quiet: true }); return srv; };

export const results = [];
export const errors = [];
export const check = (name, ok, info) => {
  results.push({ name, ok });
  console.log(`${ok ? 'OK' : 'NG'}: ${name}${ok ? '' : ` ${JSON.stringify(info ?? {})}`}`);
};

// ---------- 図面（縮尺 1/50、用紙の mm で書く） ----------
export const S = 50;
export const plan = (wide = 200) => makeJww({
  scale: S,
  entities: [
    { line: [0, 0, wide, 0] }, { line: [wide, 0, wide, 120] }, { line: [wide, 120, 0, 120] }, { line: [0, 120, 0, 0] }, { line: [80, 0, 80, 120] },
    { dim: [0, -20, 80, -20], value: '4000' }, { dim: [80, -20, 200, -20], value: '6000' },
  ],
});
export const file = (name, bytes) => ({ name, mimeType: 'application/octet-stream', buffer: Buffer.from(bytes) });
export const A = file('1階平面図.jww', plan());
export const A2 = file('1階平面図_最新.jww', plan());
export const REV = file('1階平面図.jww', plan(200.5));
export const B = file('2階平面図.jww', plan(180));

// ---------- 操作 ----------
let profileNo = 0;
export const profile = () => path.join(work, `p${++profileNo}`);
export const launch = async (dir, opts = {}) => {
  const ctx = await (isWebkit ? webkit : chromium).launchPersistentContext(dir, {
    ...devices['iPhone 14 Pro'], hasTouch: true, ...opts,
    ...(isWebkit ? {} : { args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--remote-debugging-port=0'] }),
  });
  ctx.setDefaultTimeout(8000);
  const page = ctx.pages()[0] ?? await ctx.newPage();
  await visit(page);
  return { ctx, page };
};
export const visit = async (page) => {
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  await page.goto(srv.url, { waitUntil: 'load' });
  await page.waitForFunction(() => window.__jww?.recStore);
};
/** 図面が出て、前の記録を読み終えるまで待つ */
export const settled = async (page) => {
  await page.waitForFunction(() => {
    const a = window.__jww;
    const r = a.recStore;
    return a.scene && !a.active && r.cur && r.keptView !== '';
  }, null, { timeout: 30000 });
  await page.waitForTimeout(150);
};
export const openFile = async (page, f) => {
  const n = await page.evaluate(() => window.__jww.recStore.opened);
  await page.setInputFiles('#file', f);
  // 図面を外したときに 1 つ、開いたときに 1 つ進む
  await page.waitForFunction((n) => window.__jww.recStore.opened >= n + 2, n);
  await settled(page);
};
/** 起動したときに前回の図面が出ればそのまま、出なければ（空きがなくて図面を覚えられなかったときなど）開き直す */
export const again = async (page, f) => {
  if (!await page.waitForFunction(() => window.__jww.scene, null, { timeout: 2500 }).then(() => true, () => false)) await openFile(page, f);
  await settled(page);
};
export const tapWorld = async (page, x, y) => {
  const [cx, cy] = await page.evaluate(([x, y]) => window.__jww.toCss(x, y), [x, y]);
  await page.touchscreen.tap(cx, cy);
  await page.waitForTimeout(120);
};
export const record = async (page, pts, mode = 'length') => {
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
export const idle = (page) => page.evaluate(() => window.__jww.recStore.idle());
/** 端末から読み戻したものを比べる形（1 件ずつの中身） */
export const live = (page) => page.evaluate(() => window.__jww.records.map((r) => ({
  uid: r.uid, no: r.no, mode: r.mode, name: r.name, value: r.value, scaleText: r.scaleText, raw: r.raw, pts: r.points.map((p) => [p.x, p.y, p.kind]), outside: !!r.outside,
})));
export const hint = (page) => page.evaluate(() => document.getElementById('hint').textContent);
export const shown = (page, id) => page.evaluate((id) => !document.getElementById(id).classList.contains('hidden'), id);
export const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
/** 記録を消す（一覧の × と同じ） */
export const del = (page, no) => page.evaluate((no) => window.__jww.deleteRecord(no), no);
export const nameIt = (page, no, name) => page.evaluate(([no, name]) => { const a = window.__jww; a.recStore.rename(a.records.find((r) => r.no === no).uid, name); }, [no, name]);
export const summary = (page) => page.evaluate(() => document.getElementById('records-summary').textContent);
export const openList = async (page) => { if (!await shown(page, 'records-panel')) await page.click('#btn-records'); await page.waitForTimeout(150); };

/** 組を順に流して、結果をまとめて終わる。引数に組の名前があれば、その組だけ */
export async function runGroups(groups) {
  const only = process.argv.slice(2);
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
}
