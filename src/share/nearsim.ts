/**
 * シミュレーターの中の本体と、Mac の上の相手役（tools/linkpeer）の間で、「近くのミテハカールへ」を本物の橋渡しと通信の部品で確かめる手順
 * （VITE_NEARSIM=on のビルドだけに入る。tools/nearby-sim.sh が動かす。製品のビルドには入らない）。
 * 外側（シェル）が Documents/nearsim-mode.txt に何をするかを書いて起動し、アプリは結果を Documents/nearsim-<名前>.json に書く。
 *
 * - ui-send／ui-recv／ui-recv-hold：画面を人の代わりに押して、見本の図面と記録 3 件を送る・受け取る
 *   （6 桁は両方が「同じ」と答える。本当に同じだったかは、外側が両方の結果を比べる）
 * - big-send／big-recv：大きなデータ（決まった模様）を橋渡しに直接渡す。途中で外側がアプリを強制終了したり、
 *   ほかのアプリに切り替えたりする。起動し直したときは、送りかけ・受け取りかけがあれば続きから
 */
import { Directory, Encoding, Filesystem } from '@capacitor/filesystem';
import { nearDeps, type NearEvent } from './near.ts';

/** 画面の側（検査だけなので、要る所だけを写す） */
export interface NearSimApp {
  records: Array<{ no: number; value: string; name?: string }>;
  points: Array<{ x: number; y: number; glayer: number; kind: 'free'; scale: null }>;
  scene: unknown;
  info: { name: string } | null;
  updateReadout(): void;
  recordMeasure(): void;
  openSample(): void;
  openFiles(): void;
}

const docs = { directory: Directory.Documents, encoding: Encoding.UTF8 } as const;
const put = (name: string, v: unknown): Promise<unknown> => Filesystem.writeFile({ ...docs, path: `nearsim-${name}.json`, data: JSON.stringify(v) });
let lines = Promise.resolve();
/** 起きたことを 1 行ずつ残す（強制終了をはさんでも、順番が分かるように） */
const note = (mode: string, v: unknown): void => {
  const row = `${JSON.stringify({ t: Date.now(), mode, ...(typeof v === 'string' ? { say: v } : v as object) })}\n`;
  lines = lines.then(() => Filesystem.appendFile({ ...docs, path: 'nearsim-log.txt', data: row }).then(() => {}, () => Filesystem.writeFile({ ...docs, path: 'nearsim-log.txt', data: row }).then(() => {}, () => {})));
};
const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const q = <T extends HTMLElement = HTMLElement>(sel: string): T | null => document.querySelector<T>(sel);
const text = (id: string): string => document.getElementById(id)?.textContent ?? '';
const open = (): boolean => !document.getElementById('share-panel')!.classList.contains('hidden');
const setMe = (name: string): void => localStorage.setItem('jww-viewer:share-me', JSON.stringify({ name, asked: true }));
async function until(ok: () => boolean, sec: number, what: string): Promise<void> {
  for (let i = 0; i < sec * 10; i++) {
    if (ok()) return;
    await wait(100);
  }
  throw new Error(`待っても来ない：${what}`);
}

// ---------- 画面を押して送る・受け取る ----------

interface Seen { digits: string; offer: string; states: string[]; paths: string[]; titles: string[]; reconfirmed: boolean }
const seen = (): Seen => ({ digits: '', offer: '', states: [], paths: [], titles: [], reconfirmed: false });
const add = (list: string[], v: string): void => { if (v !== '' && list[list.length - 1] !== v) list.push(v); };
function look(s: Seen): void {
  if (!open()) return;
  add(s.titles, text('share-title'));
  add(s.states, text('near-state'));
  add(s.paths, text('near-path'));
}
const view = (app: NearSimApp): unknown => app.records.map((r) => ({ no: r.no, value: r.value, name: r.name ?? '' }));

async function uiSend(app: NearSimApp, mode: string): Promise<unknown> {
  setMe('佐藤');
  app.openSample();
  await until(() => !!app.scene, 30, '見本の図面');
  await wait(2500);
  if (app.records.length === 0) {
    for (const i of [0, 1, 2]) {
      app.points = [{ x: 0, y: i * 10, glayer: 0, kind: 'free', scale: null }, { x: 80 + i, y: i * 10, glayer: 0, kind: 'free', scale: null }];
      app.updateReadout();
      app.recordMeasure();
    }
    app.points = [];
    await wait(1500);
  }
  const mine = view(app);
  q('#btn-records')!.click();
  await wait(500);
  q('#rec-share')!.click();
  await until(() => !!q('#share-panel [data-act="go"][data-arg="near"]'), 20, '「近くのミテハカールへ」');
  const entry = text('share-body');
  q('#share-panel [data-act="go"][data-arg="near"]')!.click();
  const s = seen();
  let answered = false;
  for (let i = 0; i < 1800; i++) {
    look(s);
    const d = q('#share-panel .near-digits');
    if (d && !answered && q('#share-panel [data-act="yes"]')) {
      s.digits = d.textContent ?? '';
      answered = true;
      await put(`${mode}-digits`, { digits: s.digits });
      note(mode, { digits: s.digits });
      q('#share-panel [data-act="yes"]')!.click();
    }
    const title = text('share-title');
    if (open() && (title === '送れました' || title === '送れませんでした' || title === '続きから送れません')) {
      return { ...s, mine, entry: entry.includes('近くのミテハカールへ'), result: title, body: text('share-body') };
    }
    await wait(100);
  }
  return { ...s, mine, error: '時間切れ', body: text('share-body') };
}

/** hold：届くものを見せた所で止まる（「受け取る」を押さない。外側がここで強制終了する） */
async function uiRecv(app: NearSimApp, mode: string, hold: boolean): Promise<unknown> {
  setMe('田中');
  await wait(1500);
  app.openFiles();
  await until(() => !!q('#btn-near-recv') && !q('#btn-near-recv')!.classList.contains('hidden'), 20, '「近くから受け取る」');
  q('#btn-near-recv')!.click();
  const deps = await nearDeps();
  const s = seen();
  let answered = false;
  let agreed = false;
  let waiting = '';
  for (let i = 0; i < 2400; i++) {
    look(s);
    const title = text('share-title');
    if (open() && title === '近くから受け取る' && waiting === '') waiting = text('share-body');
    const d = q('#share-panel .near-digits');
    const yes = q('#share-panel [data-act="yes"]');
    if (d && !answered && yes) {
      s.digits = d.textContent ?? '';
      answered = true;
      await put(`${mode}-digits`, { digits: s.digits });
      note(mode, { digits: s.digits });
      yes.click();
    } else if (!d && open() && yes && title.endsWith('から届きます') && !agreed) {
      // 何が届くかを見せる画面
      s.offer = text('share-body');
      note(mode, { offer: s.offer });
      if (hold) return { ...s, held: true, records: view(app), scene: !!app.scene, status: await deps?.bridge.status() };
      agreed = true;
      yes.click();
    } else if (open() && yes && title.endsWith('から届きました')) {
      // 段階 B の確かめの画面（受け取る前に見せたものと違ったとき・開き直したあと）
      s.reconfirmed = true;
      yes.click();
    }
    if (agreed && app.scene && app.records.length >= 3) {
      await wait(1500);
      return { ...s, waiting, records: view(app), name: app.info?.name ?? '', status: await deps?.bridge.status(), hint: text('hint') };
    }
    await wait(100);
  }
  return { ...s, waiting, error: '時間切れ', records: view(app), body: text('share-body'), hint: text('hint'), status: await deps?.bridge.status() };
}

// ---------- 大きなデータを、橋渡しに直接渡す ----------

/** 決まった模様の 4MB（外側が同じものを作って、届いたファイルと比べる） */
function pattern(): Uint8Array<ArrayBuffer> {
  const b = new Uint8Array(new ArrayBuffer(4 << 20));
  for (let i = 0; i < b.length; i++) b[i] = (i * 31 + (i >> 8) * 17 + 7) & 0xff;
  return b;
}
const short = (e: NearEvent): unknown => {
  const o = { ...e } as Record<string, unknown>;
  delete o.items;
  delete o.peers;
  if ('peers' in e) o.n = e.peers.length;
  return o;
};

/** chunks：品 1 つの大きさ（4MB の個数）。品は 2 つ */
async function bigSend(mode: string, chunks: number): Promise<unknown> {
  const deps = await nearDeps();
  if (!deps) return { error: '橋渡しが無い' };
  const { bridge, files } = deps;
  const log: unknown[] = [];
  let tid = '';
  let started = false;
  let finish: (v: unknown) => void = () => {};
  const done = new Promise<unknown>((r) => { finish = r; });
  let lastProgress = 0;
  await bridge.addListener('nearby', (e) => {
    if (e.side === 'recv') return;
    if (e.type === 'progress') {
      if (Date.now() - lastProgress < 400) return;
      lastProgress = Date.now();
    }
    log.push(short(e));
    note(mode, short(e) as object);
    if (e.side !== 'send') return;
    if (e.type === 'peers' && e.peers.length > 0 && tid !== '' && !started) {
      started = true;
      void bridge.sendStart({ tid, peer: e.peers[0].id }).catch((x) => finish({ error: `sendStart ${String(x)}` }));
    } else if (e.type === 'digits') {
      void put(`${mode}-digits`, { digits: e.digits }).then(() => bridge.sendDigits({ same: true }));
    } else if (e.type === 'done') finish({ done: true, already: e.already });
    else if (e.type === 'stopped') finish({ error: `stopped ${e.why}`, resumable: e.resumable });
    else if (e.type === 'needRestart') finish({ error: 'needRestart' });
  });
  await bridge.setName({ name: '佐藤' });
  const st = await bridge.status();
  const kept = (st.pending ?? []).find((p) => p.paired);
  note(mode, { start: kept ? '続きから' : '最初から', pending: (st.pending ?? []).map((p) => ({ tid: p.tid, paired: p.paired, left: Math.round(p.left) })) });
  if (kept) {
    tid = kept.tid;
    started = true;
    await bridge.sendStart({ tid });
  } else {
    for (const p of st.pending ?? []) await bridge.sendCancel({ tid: p.tid }).catch(() => {});
    await files.clear();
    const one = pattern();
    const items: { kind: string; name: string; note: string; path: string }[] = [];
    for (const [i, kind] of ['drawing', 'records'].entries()) {
      const blob = new Blob(Array.from({ length: chunks }, () => one));
      const path = await files.write(`item${i}`, blob, () => {}, () => false);
      if (path === null) return { error: '書けない' };
      items.push({ kind, name: i === 0 ? 'big.jww' : 'big.zip', note: 'sim', path });
      note(mode, { wrote: i, size: blob.size });
    }
    const o = await bridge.sendPrepare({ items });
    tid = o.tid;
    note(mode, { prepared: o.tid, total: o.total });
    await bridge.sendBrowse();
  }
  const r = await done;
  return { ...(r as object), tid, resumed: !!kept, log, status: await bridge.status() };
}

async function bigRecv(mode: string): Promise<unknown> {
  const deps = await nearDeps();
  if (!deps) return { error: '橋渡しが無い' };
  const { bridge, files } = deps;
  const log: unknown[] = [];
  let finish: (v: unknown) => void = () => {};
  const done = new Promise<unknown>((r) => { finish = r; });
  let lastProgress = 0;
  await bridge.addListener('nearby', (e) => {
    if (e.side === 'send') return;
    if (e.type === 'progress') {
      if (Date.now() - lastProgress < 400) return;
      lastProgress = Date.now();
    }
    log.push(short(e));
    note(mode, short(e) as object);
    if (e.side !== 'recv') return;
    if (e.type === 'digits') void put(`${mode}-digits`, { digits: e.digits }).then(() => bridge.recvDigits({ same: true }));
    else if (e.type === 'offer') void bridge.recvOffer({ accept: true });
    else if (e.type === 'wantsResume') void bridge.recvAllow({ tid: e.tid });
    else if (e.type === 'arrived') finish({ arrived: true, tid: e.tid, dir: e.dir });
    else if (e.type === 'ended') finish({ error: `ended ${e.why}` });
  });
  await bridge.setName({ name: '田中' });
  const st = await bridge.status();
  note(mode, { start: (st.kept ?? []).length > 0 ? '受け取りかけあり' : 'なし', kept: (st.kept ?? []).map((k) => ({ tid: k.tid, consented: k.consented, have: k.have, left: Math.round(k.left) })), arrived: (st.arrived ?? []).length });
  // 前の回に受け取り済みで残っているものは、片付ける（外側が中身を比べ終えている）
  for (const a of st.arrived ?? []) await bridge.recvConsumed({ tid: a.tid }).catch(() => {});
  await bridge.recvOpen();
  // 開き直したあとの続きは、人が「続きを受け取る」を押したことにする
  for (const k of st.kept ?? []) if (k.consented) await bridge.recvAllow({ tid: k.tid }).catch(() => {});
  const r = await done as { arrived?: boolean; dir?: string };
  let sizes: number[] = [];
  let rows: unknown = null;
  if (r.arrived && r.dir) {
    rows = JSON.parse(new TextDecoder().decode(await files.read(`${r.dir}items.json`)));
    sizes = [await files.size(`${r.dir}0`), await files.size(`${r.dir}1`)];
  }
  // 置き場からは消さない（外側が、届いたファイルの中身を比べる）
  return { ...r, sizes, rows, resumed: (st.kept ?? []).length > 0, log, status: await bridge.status() };
}

export async function runNearSim(app: NearSimApp): Promise<void> {
  const mode = await Filesystem.readFile({ ...docs, path: 'nearsim-mode.txt' }).then((r) => String(r.data).trim(), () => '');
  if (!mode) return;
  const [name, arg] = mode.split(':');
  note(name, 'launched');
  try {
    const r = name === 'ui-send' ? await uiSend(app, name)
      : name === 'ui-recv' ? await uiRecv(app, name, false)
        : name === 'ui-recv-hold' ? await uiRecv(app, name, true)
          : name === 'big-send' ? await bigSend(name, Number(arg) || 64)
            : name === 'big-recv' ? await bigRecv(name)
              : { error: `知らない手順 ${name}` };
    await lines;
    await put(name, r);
  } catch (e) {
    await put(name, { error: String(e), stack: e instanceof Error ? e.stack : null });
  }
}
