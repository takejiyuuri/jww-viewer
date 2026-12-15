// 段階 A-1（D-159）：PC の Chromium で図面を開き、描画の側（ページ＝renderer、GPU＝gpu-process）のメモリを実測する。
// K（円を GPU で描く）を切ったとき・入れたときを、1 回ずつ新しいブラウザで比べる。
//   node tools/measure-browser.mjs 図面 ...
// - 実測は /proc の VmRSS（共有分も含む）。開く途中は 100ms ごとに見て最大を取り、開き終わって 1 秒後の値も出す。
//   GPU は swiftshader（CPU で描く）なので、GPU 側の量は gpu-process の増えとして見える。iPhone の値ではない
// - 数えた量（tools/measure-budget.ts）とは別のもの。図面の名前はファイル名だけを出す
import { chromium, devices } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';
import { startServer } from './serve.mjs';

const files = process.argv.slice(2);
if (!files.length) {
  console.error('図面のパスを渡してください');
  process.exit(1);
}
const srv = await startServer({ port: 5343, host: false, quiet: true });

/** pid の子孫のプロセスを、種類（renderer・gpu-process・そのほか）ごとに VmRSS を足す */
function procMem(root) {
  const kids = new Map();
  for (const d of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(d)) continue;
    try {
      const st = fs.readFileSync(`/proc/${d}/stat`, 'utf8');
      const ppid = Number(st.slice(st.lastIndexOf(')') + 2).split(' ')[1]);
      if (!kids.has(ppid)) kids.set(ppid, []);
      kids.get(ppid).push(Number(d));
    } catch { /* 消えた */ }
  }
  const out = { renderer: 0, gpu: 0, other: 0 };
  const walk = (p) => {
    for (const c of kids.get(p) ?? []) {
      try {
        const cmd = fs.readFileSync(`/proc/${c}/cmdline`, 'utf8');
        const rss = Number(/VmRSS:\s+(\d+)/.exec(fs.readFileSync(`/proc/${c}/status`, 'utf8'))?.[1] ?? 0) * 1024;
        if (cmd.includes('--type=renderer')) out.renderer += rss;
        else if (cmd.includes('--type=gpu-process')) out.gpu += rss;
        else out.other += rss;
      } catch { /* 消えた */ }
      walk(c);
    }
  };
  walk(root);
  return out;
}
const MB = (b) => Math.round(b / 1e5) / 10;

for (const f of files) {
  for (const k of [false, true]) {
    const server = await chromium.launchServer({ args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
    const pid = server.process().pid;
    const browser = await chromium.connect(server.wsEndpoint());
    const context = await browser.newContext({ ...devices['iPhone 14 Pro'], hasTouch: true });
    const page = await context.newPage();
    await page.goto(srv.url, { waitUntil: 'networkidle' });
    await page.evaluate((on) => {
      localStorage.clear();
      if (on) localStorage.setItem('jww-viewer:dev-stage5', JSON.stringify({ kDraw: true }));
    }, k);
    await page.reload({ waitUntil: 'networkidle' });
    await page.waitForTimeout(1000);
    const base = procMem(pid);
    const peak = { renderer: base.renderer, gpu: base.gpu };
    let done = false;
    const poll = (async () => {
      while (!done) {
        const m = procMem(pid);
        peak.renderer = Math.max(peak.renderer, m.renderer);
        peak.gpu = Math.max(peak.gpu, m.gpu);
        peak.sum = Math.max(peak.sum ?? 0, m.renderer + m.gpu);
        await new Promise((r) => setTimeout(r, 100));
      }
    })();
    const t0 = Date.now();
    await page.setInputFiles('#file', f);
    await page.waitForFunction((n) => document.getElementById('title')?.textContent === n && !window.__jww.active, path.basename(f), { timeout: 600000 });
    const openMs = Date.now() - t0;
    await page.waitForTimeout(1000);
    done = true;
    await poll;
    const after = procMem(pid);
    const info = await page.evaluate(() => {
      const lm = window.__jww.renderer.lineMethod;
      return { method: lm.method, fallback: lm.fallback ?? null };
    });
    console.log(`■ ${path.basename(f)}・K ${k ? '入れる' : '切る'}（使った描き方 ${info.method}${info.fallback ? `・理由 ${info.fallback}` : ''}）・開くまで ${openMs}ms`);
    console.log(`  開く前 ページ ${MB(base.renderer)}MB・GPU ${MB(base.gpu)}MB`);
    console.log(`  開く途中の最大 ページ ${MB(peak.renderer)}MB・GPU ${MB(peak.gpu)}MB・同時の合計 ${MB(peak.sum)}MB`);
    console.log(`  開いた 1 秒後 ページ ${MB(after.renderer)}MB（+${MB(after.renderer - base.renderer)}）・GPU ${MB(after.gpu)}MB（+${MB(after.gpu - base.gpu)}）`);
    await browser.close();
    await server.close();
  }
}
await srv.close();
process.exit(0);
