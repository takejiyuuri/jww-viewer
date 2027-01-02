// 自動の見張り。計算の検査（verify-*・fuzz）と画面の検査（e2e*）をまとめて流し、前からの不合格と新しい不合格を分けて出す。
//   node tools/check-all.mjs calc      … 計算の検査だけ（既定。4 本ずつ並べる）
//   node tools/check-all.mjs screen    … 画面の検査だけ（2 本ずつ並べる。40 分ほどかかる）
//   node tools/check-all.mjs all       … 両方
//     --only 名前,名前   その検査だけ（例 --only verify-snap,e2e-ruishin）
//     --jobs N           同時に流す本数
//     --repeat N         同じ検査を N 回流し、項目ごとに落ちた回数を出す（ときどき落ちる項目を調べるとき）
//     --json ファイル     結果を書き出す
//     --work 名前        出力の置き場の名前（2 つ同時に流すとき。既定 run）
//     --update           今回の項目の数を check-known.json の counts に書く（検査を足した・直したとき）
//
// 図面は check-samples.mjs がその場で作る合成のものだけを使う（手元の samples/ は見ない）。
// 前からの不合格は check-known.json に項目の名前で書いてあり、合格にはしない。見分け方：
//   新しく落ちた     … 一覧にない不合格。検査が途中で止まった・時間切れ・項目が減ったときもここ。あれば終了コード 1
//   直った           … 一覧にあるのに、今回は通った。一覧から外してよいかを見る
//   前から           … 一覧にある不合格
//   ときどき落ちる   … 一覧で「ときどき」と書いてある項目。落ちても通っても別に出すだけ
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeCheckSamples } from './check-samples.mjs';

const tools = path.dirname(fileURLToPath(import.meta.url));
const root = path.dirname(tools);
const knownFile = path.join(tools, 'check-known.json');

// ---------- 引数 ----------
const argv = process.argv.slice(2);
const option = (name, hasValue = true) => {
  const i = argv.indexOf(name);
  if (i < 0) return null;
  return argv.splice(i, hasValue ? 2 : 1)[hasValue ? 1 : 0] ?? null;
};
const only = option('--only')?.split(',').filter(Boolean) ?? null;
const jobsArg = Number(option('--jobs') ?? 0);
const repeat = Math.max(1, Number(option('--repeat') ?? 1));
const jsonOut = option('--json');
const update = option('--update', false) !== null;
// git にも開発サーバーの見張りにも入らない場所
const work = path.join(root, 'node_modules', '.check', option('--work') ?? 'run');
const group = argv.shift() ?? (only ? 'all' : 'calc');
if (!['calc', 'screen', 'all'].includes(group) || argv.length) {
  console.error('使い方: node tools/check-all.mjs [calc|screen|all] [--only 名前,…] [--jobs N] [--repeat N] [--json ファイル] [--update]');
  process.exit(2);
}

// ---------- 流す検査 ----------
/** 1 本ずつの時間の上限（分） */
const LIMIT_MIN = { calc: 5, screen: 20 };
const names = readdirSync(tools).sort();
/** 決まったポートで待つ検査は、同じポートのものを同時に流さない */
const portsOf = (file) => new Set([...readFileSync(path.join(tools, file), 'utf8').matchAll(/(?:port: *|_PORT\d? \?\? )(\d{4,5})/g)].map((m) => m[1]));
const calc = [...names.filter((f) => /^verify-.*\.(ts|mjs)$/.test(f)), 'fuzz.ts'].map((file) => ({ file, kind: 'calc', ports: portsOf(file) }));
const screen = names.filter((f) => /^e2e.*\.mjs$/.test(f)).map((file) => ({ file, kind: 'screen', ports: portsOf(file) }));
let list = [...(group !== 'screen' ? calc : []), ...(group !== 'calc' ? screen : [])]
  .map((c) => ({ ...c, name: c.file.replace(/\.(ts|mjs)$/, '') }));
if (only) {
  const unknown = only.filter((n) => !list.some((c) => c.name === n));
  if (unknown.length) { console.error(`その名前の検査はありません: ${unknown.join('、')}`); process.exit(2); }
  list = list.filter((c) => only.includes(c.name));
}

// ---------- 用意 ----------
const known = JSON.parse(readFileSync(knownFile, 'utf8'));
rmSync(work, { recursive: true, force: true });
const samplesDir = path.join(work, 'samples');
const samples = writeCheckSamples(samplesDir);
const logs = path.join(work, 'logs');
mkdirSync(logs, { recursive: true });

/** 検査ごとの引数。省いた検査は引数なし（図面は環境変数の合成の図面） */
const ARGS = {
  fuzz: () => samples,
  'e2e-bmotion-time': () => [path.join(samplesDir, 'd-jitsumu2.jww')],
  'e2e-upgrade': () => [baseDist],
};

/**
 * 検査ごとの環境変数。拡大鏡の検査（e2e-magcull）は、PC のブラウザで全部の方式・こま数を流すと 20 分を超えるので、
 * 画面とこま数を小さくし、正式版で使う M-2 と、全部を入れた形だけにする（確かめる項目は同じ）
 */
const ENV = {
  'e2e-magcull': { MAG_LIGHT: '1', MAG_FRAMES: '8', MAG_ONLY: 'm2,all' },
};

const run = (cmd, args, opts, limitMs = 0) => new Promise((resolve) => {
  const child = spawn(cmd, args, { ...opts, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' });
  let out = '', err = '', timedOut = false;
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { err += d; });
  const timer = limitMs ? setTimeout(() => {
    timedOut = true;
    // ブラウザなどの子も残さないよう、まとめて止める
    try { if (process.platform !== 'win32') process.kill(-child.pid, 'SIGKILL'); else child.kill(); } catch { /* もう終わっている */ }
  }, limitMs) : null;
  child.on('error', (e) => { err += String(e); });
  child.on('close', (code) => { if (timer) clearTimeout(timer); resolve({ code: code ?? -1, out, err, timedOut }); });
});

const vite = path.join(root, 'node_modules', 'vite', 'bin', 'vite.js');
const mustRun = async (what, cmd, args, cwd) => {
  console.log(`用意：${what}`);
  const r = await run(cmd, args, { cwd });
  if (r.code !== 0) { console.error(`${what}に失敗した\n${r.out}\n${r.err}`); process.exit(2); }
};
// 本番ビルドを開く検査のために、今のソースで作り直す（古い dist を調べて合格にしない）
if (list.some((c) => /preview: true|'dist'/.test(readFileSync(path.join(tools, c.file), 'utf8')))) {
  await mustRun('本番ビルド', process.execPath, [vite, 'build', '--logLevel', 'error'], root);
}
// 公開中の版（origin/main）からの更新の検査のために、前の版も作る
const base = path.join(work, 'base');
const baseDist = path.join(base, 'dist');
if (list.some((c) => c.name === 'e2e-upgrade')) {
  mkdirSync(base);
  await mustRun('公開中の版（origin/main）の取り出し', 'git', ['archive', '-o', path.join(work, 'base.tar'), 'origin/main'], root);
  await mustRun('公開中の版の展開', 'tar', ['-xf', path.join(work, 'base.tar'), '-C', base], root);
  symlinkSync(path.join(root, 'node_modules'), path.join(base, 'node_modules'), 'junction');
  await mustRun('公開中の版の本番ビルド', process.execPath, [vite, 'build', '--logLevel', 'error'], base);
}

// ---------- 検査の出力から、項目ごとの合否を読む ----------
/** 回によって変わる数（時間・差の大きさなど）を # にして、同じ項目を同じ名前にする（かっこの中の数は、どれも #）。JSON の付け足しは落とす */
const itemName = (s) => s.replace(/\s*(\{.*\}|\[.*\])\s*$/, '')
  .replace(/（[^（）]*\d[^（）]*）/g, (m) => m.replace(/\d[\d,.]*/g, '#'))
  .replace(/\d[\d,]*\.\d+/g, '#').replace(/\d+(?=\s?(ms|秒|MB|KB))/g, '#').trim();

function readItems(out) {
  const items = [];
  let inJson = false;
  // 結果を JSON で最後に出す検査
  const at = out.search(/^\{\s*$/m);
  if (at >= 0) {
    for (let end = out.length; end > at; end = out.lastIndexOf('}', end - 1)) {
      let j;
      try { j = JSON.parse(out.slice(at, end)); } catch { if (out.lastIndexOf('}', end - 1) < at) break; continue; }
      const rows = j.results ?? j.checks;
      if (Array.isArray(rows)) {
        for (const r of rows) items.push({ name: itemName(String(r.name)), ok: !!r.ok });
        inJson = true;
      }
      break;
    }
  }
  if (!inJson) {
    for (const l of out.split('\n')) {
      const m = /^\s*(OK|NG|SKIP)\s*[:：]?\s+(.+)$/.exec(l) ?? /^\s*(OK|NG|SKIP)[:：]\s*(.+)$/.exec(l);
      if (m) { items.push({ name: itemName(m[2]), ok: m[1] === 'OK' ? true : m[1] === 'NG' ? false : null }); continue; }
      const tail = /^(.{2,}?)[:：]\s*(OK|NG)\b/.exec(l);
      if (tail) items.push({ name: itemName(tail[1]), ok: tail[2] === 'OK' });
    }
  }
  // 同じ名前の項目は、1 つでも落ちていれば落ちた扱いにまとめる
  const by = new Map();
  for (const it of items) {
    const cur = by.get(it.name);
    if (!cur) by.set(it.name, { ...it, n: 1 });
    else { cur.n++; if (it.ok === false || cur.ok === null) cur.ok = it.ok; }
  }
  return { items: [...by.values()], total: items.length };
}

// ---------- 流す ----------
const STOPPED = '（検査が途中で止まった）';
const TIMEOUT = '（時間切れ）';
const FEWER = '（項目が減った）';

async function runOne(c, slot, round) {
  const cwd = path.join(work, 'out', `${c.name}-${round}`);
  mkdirSync(cwd, { recursive: true });
  const args = c.file.endsWith('.ts') ? ['--experimental-transform-types', '--no-warnings'] : [];
  args.push(path.join(tools, c.file));
  args.push(...(ARGS[c.name]?.() ?? []));
  const t0 = Date.now();
  const r = await run(process.execPath, args, {
    cwd,
    env: {
      ...process.env,
      JWW_SAMPLES_DIR: samplesDir,
      JWW_SAMPLE: path.join(samplesDir, 'c-room.jww'),
      E2E_VITE_CACHE: path.join(work, `vite-${slot}`),
      ...ENV[c.name],
    },
  }, LIMIT_MIN[c.kind] * 60000);
  const sec = Math.round((Date.now() - t0) / 1000);
  writeFileSync(path.join(logs, `${c.name}-${round}.log`), `${r.out}\n---- stderr ----\n${r.err}\n---- 終了コード ${r.code} ----\n`);
  const { items, total } = readItems(r.out);
  const failed = items.filter((i) => i.ok === false).map((i) => i.name);
  if (r.timedOut) failed.push(TIMEOUT);
  else if (r.code !== 0 && !failed.length) failed.push(STOPPED);
  const want = known.counts[c.name];
  // 切り替え「切」（VITE_NEARBY=off）で流すとき、近くへ送る画面の検査は「入口が出ないこと」だけを見るので、項目の数は比べない
  const nearOff = process.env.VITE_NEARBY === 'off' && c.name === 'e2e-near';
  if (!update && !nearOff && want !== undefined && total < want) failed.push(`${FEWER}`);
  return { name: c.name, code: r.code, sec, total, names: items.map((i) => i.name), failed, skipped: items.filter((i) => i.ok === null).map((i) => i.name), why: failed.includes(STOPPED) ? r.err.trim().split('\n').slice(0, 6).join('\n') : '' };
}

const queue = [];
for (let k = 1; k <= repeat; k++) for (const c of list) queue.push({ c, round: k });
const done = [];
const busy = new Set();
const t0 = Date.now();
const jobs = jobsArg > 0 ? jobsArg : group === 'calc' ? 4 : 2;
console.log(`検査 ${list.length} 本${repeat > 1 ? ` × ${repeat} 回` : ''}（同時に ${jobs} 本）`);

async function worker(slot) {
  for (;;) {
    const i = queue.findIndex(({ c }) => ![...c.ports].some((p) => busy.has(p)));
    if (i < 0) {
      if (!queue.length) return;
      await new Promise((r) => setTimeout(r, 300)); // 同じポートの検査が終わるのを待つ
      continue;
    }
    const [{ c, round }] = queue.splice(i, 1);
    c.ports.forEach((p) => busy.add(p));
    const r = await runOne(c, slot, round);
    c.ports.forEach((p) => busy.delete(p));
    done.push(r);
    console.log(`  ${r.failed.length ? '×' : '○'} ${r.name}：${r.total} 項目${r.failed.length ? `・不合格 ${r.failed.length}` : ''}（${r.sec} 秒）`);
  }
}
await Promise.all(Array.from({ length: jobs }, (_, i) => worker(i)));

// ---------- 比べる ----------
const find = (check, item) => known.items.find((k) => k.check === check && k.item === item);
const groups = { new: [], fixed: [], still: [], flaky: [] };
for (const r of done) {
  for (const item of r.failed) {
    const k = find(r.name, item);
    if (!k) groups.new.push({ check: r.name, item, why: r.why });
    else (k.sometimes ? groups.flaky : groups.still).push({ check: r.name, item, cause: k.cause, state: '落ちた' });
  }
  for (const k of known.items.filter((x) => x.check === r.name && !r.failed.includes(x.item))) {
    // 途中で止まった検査では、調べていないだけかもしれないので「直った」にしない
    if (r.failed.some((f) => [STOPPED, TIMEOUT, FEWER].includes(f))) continue;
    (k.sometimes ? groups.flaky : groups.fixed).push({ check: r.name, item: k.item, cause: k.cause, state: '通った' });
  }
}
const sortKey = (x) => `${x.check}\0${x.item}\0${x.state ?? ''}`;
const show = (title, rows, line) => {
  const count = new Map();
  for (const x of rows.sort((a, b) => (sortKey(a) < sortKey(b) ? -1 : 1))) {
    const s = line(x);
    count.set(s, (count.get(s) ?? 0) + 1);
  }
  console.log(`\n${title}：${count.size} 件`);
  for (const [s, n] of count) console.log(`  ${s}${repeat > 1 ? `　${n}/${repeat} 回` : ''}`);
};
show('■ 新しく落ちた', groups.new, (x) => `${x.check}：${x.item}${x.why ? `\n      ${x.why.replace(/\n/g, '\n      ')}` : ''}`);
show('■ 直った（一覧から外してよいかを見る）', groups.fixed, (x) => `${x.check}：${x.item}`);
show('■ 前から（合格ではない）', groups.still, (x) => `${x.check}：${x.item}［原因：${x.cause}］`);
show('■ ときどき落ちる', groups.flaky, (x) => `${x.check}：${x.item}［原因：${x.cause}］${x.state}`);
const skipped = done.flatMap((r) => r.skipped.map((s) => `${r.name}：${s}`));
if (skipped.length) console.log(`\n■ 確かめていない（SKIP）：${new Set(skipped).size} 件\n  ${[...new Set(skipped)].sort().join('\n  ')}`);

const total = done.reduce((n, r) => n + r.total, 0);
console.log(`\n${done.length} 本・${total} 項目、${Math.round((Date.now() - t0) / 1000)} 秒。くわしい出力：${path.relative(root, logs)}`);
if (update) {
  for (const r of done) if (r.code === 0 || r.total) known.counts[r.name] = r.total;
  known.counts = Object.fromEntries(Object.entries(known.counts).sort(([a], [b]) => (a < b ? -1 : 1)));
  writeFileSync(knownFile, `${JSON.stringify(known, null, 2)}\n`);
  console.log('項目の数を check-known.json に書いた');
}
if (jsonOut) {
  done.sort((a, b) => (a.name < b.name ? -1 : 1));
  writeFileSync(jsonOut, `${JSON.stringify({ ...groups, checks: done }, null, 2)}\n`);
}
console.log(groups.new.length ? '新しく落ちた項目がある' : '新しく落ちた項目はない');
process.exit(groups.new.length ? 1 : 0);
