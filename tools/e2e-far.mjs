// 原点から遠い JWW を寄せる試作（年末開発強化 作業5、既定は切）を、アプリの画面で確かめる。
//   node tools/e2e-far.mjs [画面の写しを置くフォルダ]
// 縮尺 1/500 で原点から 100km 離れた、斜め 17 度の建物（柱間はちょうど 6m）を、切と入で開いて、指で柱から柱へ測る
import { chromium, devices } from 'playwright';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { startServer } from './serve.mjs';
import { makeJww } from './jww-synth.mjs';

const shots = process.argv[2] ? path.resolve(process.argv[2]) : null;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-far-'));
const S = 500, TH = (17 * Math.PI) / 180;
/** 柱の角（i・j は柱の番号）。建物の中の座標を 17 度回し、ox・oy だけ離す */
const column = (ox, oy, i, j, dx = 0, dy = 0) => {
  const x = i * 12 + dx, y = j * 12 + dy;
  return [ox + 0.123 + x * Math.cos(TH) - y * Math.sin(TH), oy + 0.457 + x * Math.sin(TH) + y * Math.cos(TH)];
};
const drawing = (ox, oy) => {
  const entities = [];
  for (let i = 0; i < 5; i++) for (let j = 0; j < 5; j++) {
    const at = (dx, dy) => column(ox, oy, i, j, dx, dy);
    entities.push({ line: [...at(0, 0), ...at(1.5, 0)] }, { line: [...at(0, 0), ...at(0, 1.5)] });
  }
  return makeJww({ scale: S, entities });
};
const FAR = [160000, -120000];
const files = {};
for (const [name, [ox, oy]] of [['far', FAR], ['near', [0, 0]]]) {
  files[name] = path.join(dir, `${name}.jww`);
  fs.writeFileSync(files[name], drawing(ox, oy));
}

const srv = await startServer({ port: 5357, host: false, quiet: true });
const browser = await chromium.launch({ args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
let failures = 0;
const check = (msg, ok, info) => {
  if (ok) console.log(`OK  ${msg}`);
  else { failures++; console.log(`NG  ${msg}`, info === undefined ? '' : JSON.stringify(info)); }
};

async function run(on) {
  const context = await browser.newContext({ ...devices['iPhone 14 Pro'], hasTouch: true });
  await context.addInitScript((v) => localStorage.setItem('jww-viewer:dev-stage5', JSON.stringify({ farShift: v })), on);
  const page = await context.newPage();
  const errors = [];
  page.on('console', (m) => { if (m.type() === 'error' && !/GL Driver|GPU stall/.test(m.text())) errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  await page.goto(srv.url);
  await page.waitForFunction(() => window.__jww);
  const open = async (name) => {
    await page.setInputFiles('#file', files[name]);
    await page.waitForFunction((n) => document.getElementById('title').textContent === n && !window.__jww.active
      && document.getElementById('loading').classList.contains('hidden'), `${name}.jww`, { timeout: 30000 });
    await page.waitForTimeout(500);
  };
  /** 柱 a・b の角を指で測って、画面に出た値を読む */
  const measure = async ([ox, oy], a, b) => {
    for (const [i, j] of [a, b]) {
      const [x, y] = column(ox, oy, i, j);
      const p = await page.evaluate(([px, py]) => {
        const app = window.__jww, o = app.scene.origin ?? [0, 0];
        return { x: ((px - o[0] - app.view.cx) * app.view.zoom) / app.dpr + app.cssW / 2, y: app.cssH / 2 - ((py - o[1] - app.view.cy) * app.view.zoom) / app.dpr };
      }, [x, y]);
      await page.touchscreen.tap(p.x, p.y);
      await page.waitForTimeout(450);
    }
    const out = await page.evaluate(() => ({ value: document.getElementById('readout-value').textContent, kinds: window.__jww.points.map((q) => q.kind) }));
    await page.evaluate(() => window.__jww.clearPoints?.());
    return out;
  };
  const state = () => page.evaluate(() => ({ origin: window.__jww.scene.origin ?? null, method: window.__jww.renderer.lineMethod?.method ?? null, zoom: window.__jww.view.zoom }));
  await open('near');
  const nearState = await state();
  await open('far');
  const farState = await state();
  await page.evaluate(() => { if (window.__jww.ortho) document.getElementById('btn-ortho').click(); });
  await page.waitForTimeout(300);
  const got = await measure(FAR, [0, 1], [1, 1]);
  if (shots) { fs.mkdirSync(shots, { recursive: true }); await page.screenshot({ path: path.join(shots, on ? 'far_on.png' : 'far_off.png') }); }
  await context.close();
  return { nearState, farState, got, errors };
}

const off = await run(false), on = await run(true);
check('切：今までどおり寄せない', off.farState.origin === null && off.nearState.origin === null, off.farState);
check('入：近い図面は寄せず、遠い図面だけ寄せる', on.nearState.origin === null && Array.isArray(on.farState.origin), on);
check('入：遠い図面の「全体」表示の大きさが、同じ建物を原点の近くに描いた図面と同じ', Math.abs(on.farState.zoom / on.nearState.zoom - 1) < 0.002, [on.farState.zoom, on.nearState.zoom]);
check('線の描き方（K を使うか）は、切と入で同じ', on.farState.method === off.farState.method, [off.farState.method, on.farState.method]);
check('入：柱の角から角へ指で測ると「6.000 m」', on.got.value === '6.000 m' && on.got.kinds.join() === 'endpoint,endpoint', on.got);
console.log(`    同じ所を切で測った値：${off.got.value}（${off.got.kinds.join('・')}）`);
check('エラーが出ていない', off.errors.length + on.errors.length === 0, [off.errors, on.errors]);
await browser.close();
await srv.close();
console.log(failures ? `${failures} 件 NG` : 'すべて OK');
process.exit(failures ? 1 : 0);
