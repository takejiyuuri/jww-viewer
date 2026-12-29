// 記録の統合（1.7.0 段階 B）：何人かで測る・渡す・受け取る・消す・取り込む・元に戻す・アプリを入れ直すを、製品の部品のまま、でたらめな順で動かす。
// 決まり（設計 3-2〜3-7）を、別に付けた帳面と毎回比べる。端末は作り物のファイル（空き不足も起こす）
import assert from 'node:assert/strict';
import { formatLength } from '../src/measure/measure.ts';
import { GONE_MAX, RECORDS_MAX, type SavedRecord } from '../src/records/doc.ts';
import { FileRecordStore, type FileOps } from '../src/records/filestore.ts';
import { sha256 } from '../src/records/identity.ts';
import { BOX_ALL, BOX_DRAWING, BoxFull, Inbox, type BoxRecord } from '../src/share/inbox.ts';
import { makePack, openPack, type Pack, type SharedRecord } from '../src/share/pack.ts';
import { marksOf } from '../src/share/people.ts';
import { sortIncoming } from '../src/share/sort.ts';

const noop = (): void => {};
Object.assign(globalThis, { document: { addEventListener: noop, visibilityState: 'visible' }, window: { addEventListener: noop } });
const { RecordsSession } = await import('../src/records/session.ts');
type Session = InstanceType<typeof RecordsSession>;
type Live = ReturnType<ConstructorParameters<typeof RecordsSession>[0]['records']>[number];

let checks = 0;
const ok = (c: unknown, m: string, info?: unknown): void => {
  checks++;
  if (!c) { console.log(`NG: ${m}`, info === undefined ? '' : JSON.stringify(info).slice(0, 600)); process.exit(1); }
};
let seed = Number(process.argv[2] ?? 11);
const ri = (n: number): number => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return Math.floor((seed / 2 ** 32) * n); };
const json = JSON.stringify;

class Disk implements FileOps {
  files = new Map<string, string>();
  /** 次から何回の書き込みを失敗させるか */
  fail = 0;
  async list() { return Array.from(this.files, ([name, t]) => ({ name, size: t.length })); }
  async read(name: string, n?: number) { const t = this.files.get(name); if (t === undefined) throw new Error('ありません'); return n ? t.slice(0, n) : t; }
  async write(name: string, text: string) {
    if (this.fail > 0) { this.fail--; this.files.set(name, text.slice(0, ri(text.length))); throw new Error('空きがありません'); }
    this.files.set(name, text);
  }
  async rename(a: string, b: string) { this.files.set(b, this.files.get(a)!); this.files.delete(a); }
  async remove(name: string) { this.files.delete(name); }
}

const ID = 'c3'.repeat(32);
const D = { id: ID, name: '図面.jww', size: 1000 };
let now = 1.7e12;
let uid = 0;
/** 遠い図面（寄せて表示する）の人と、寄せない人を混ぜる */
const SHIFTS = [undefined, [1234567.891, -987654.321] as const];

class Person {
  readonly name: string;
  readonly me: { name: string; id: string };
  readonly shift: readonly [number, number] | undefined;
  readonly disk = new Disk();
  readonly boxDisk = new Disk();
  records: Live[] = [];
  next = 1;
  session!: Session;
  box!: Inbox;
  store!: FileRecordStore;
  /** 帳面：消した記録（uid → 時刻） */
  deleted = new Map<string, number>();
  constructor(i: number, name: string) {
    this.name = name;
    this.me = { name, id: sha256(new Uint8Array([i])).slice(0, 6).reduce((s, b) => s + b.toString(16).padStart(2, '0'), '') };
    this.shift = SHIFTS[i % 2];
  }
  async boot(): Promise<void> {
    this.records = [];
    this.next = 1;
    this.store = new FileRecordStore(this.disk);
    this.session = new RecordsSession({
      records: () => this.records, setRecords: (l, n) => { this.records = l; this.next = n; }, nextNo: () => this.next,
      origins: () => [], addOrigins: noop, ready: () => true, shift: () => this.shift, dxf: () => null, setDxf: noop, dxfLabel: () => '',
      shown: (p) => p.map(() => true), placed: (l) => l.map((r) => !r.name?.startsWith('ずれ')), raw: (r) => Math.hypot(r.points[1].x - r.points[0].x, r.points[1].y - r.points[0].y) * r.scale, notice: noop, changed: noop,
    }, this.store);
    this.box = new Inbox(Promise.resolve(new FileRecordStore(this.boxDisk)));
    await this.session.open(ID, D.name, D.size, null);
  }
  measure(): void {
    if (this.records.length >= RECORDS_MAX) return;
    now += 1 + ri(50);
    const [ox, oy] = this.shift ?? [0, 0];
    const x = ri(4000) / 7 - ox, y = ri(4000) / 7 - oy;
    const points = [{ x, y }, { x: x + ri(500) / 3 + 1, y: y + ri(500) / 3 }].map((p) => ({ ...p, glayer: 0, kind: 'endpoint' as const, scale: 100 }));
    const r: Live = { no: this.next++, mode: 'length', value: formatLength(Math.hypot(points[1].x - points[0].x, points[1].y - points[0].y) * 100), detail: '', points, scale: 100, fixedScale: false, scaleText: '1/100', color: 'green', height: 0, time: now, ...(ri(9) ? {} : { partial: true }) };
    this.records.push(r);
    this.session.added(r);
    if (!ri(3)) this.session.rename(r.uid!, ri(8) ? `名${uid++ % 7}` : 'ずれ');
  }
  drop(list: Live[]): void {
    this.records = this.records.filter((r) => !list.includes(r));
    for (const r of list) this.deleted.set(r.uid!, r.time);
    this.session.removed(list);
  }
}

const view = (p: Person): string => json(p.records.map((r) => [r.uid, r.no, r.name, r.value, r.raw, r.points, r.by, r.byNo, r.byId, r.got]));
const stat = { 共有: 0, 又渡し: 0, 取り込み: 0, 元に戻した: 0, 前に消した: 0, 超えて断った: 0, 残せず戻した: 0, 起動し直し: 0, 名前を入れた: 0 };
const T0 = Date.now();
let rounds = 0;
/** 帳面：初めて共有したときの人・番号 */
const truth = new Map<string, string>();

/** 「受け取った記録」から選んで取り込む。names は、届いたファイルで名前が付いていた、もう持っている記録 */
async function take(p: Person, names: ReadonlyMap<string, string>): Promise<void> {
    const box = await p.box.get(ID);
    if (box.length === 0 && names.size === 0) return;
    const k = await p.session.known(ID);
    const s = sortIncoming<BoxRecord>(k.records, k, box);
    const deleted = ri(3) ? [] : [...s.deleted, ...s.maybe].filter(() => ri(2));
    const pick = [...s.add.filter(() => ri(5)), ...deleted];
    const before = view(p), own = p.records.map((r) => [r.uid, r.no, r.name]), gone = json([...k.gone].sort());
    const over = p.records.length + pick.length > RECORDS_MAX;
    if (!over && !ri(6)) p.disk.fail = 1 + ri(2);
    const failing = p.disk.fail > 0;
    const r = await p.session.take(pick, names, p.me.id);
    if (over) { ok(r === false && view(p) === before, '50 件を超えるときは何も変わらない'); stat.超えて断った++; return; }
    if (r === false) {
      ok(failing && view(p) === before, '残せなければ、取り込む前のまま', p.records.length);
      p.disk.fail = 0;
      await p.session.idle();
      const m = await p.session.known(ID);
      ok(json([...m.gone].sort()) === gone, '消した印も前のまま', [gone.length, m.gone.length]);
      stat.残せず戻した++;
      return;
    }
    p.disk.fail = 0;
    stat.取り込み++;
    ok(p.records.length === own.length + pick.length && p.records.length <= RECORDS_MAX && new Set(p.records.map((x) => x.no)).size === p.records.length && new Set(p.records.map((x) => x.uid)).size === p.records.length, '件数・番号・見分けが重ならない');
    own.forEach(([u, no, name], i) => {
      const x = p.records[i];
      ok(x.uid === u && x.no === no && (x.name === name || (name === '' && names.get(u as string) === x.name)), '自分の記録と番号と付けた名前は変わらない');
      if (x.name !== name) stat.名前を入れた++;
    });
    for (const x of p.records.slice(own.length)) {
      ok((x.byId === p.me.id) === !x.got && truth.get(x.uid!) === `${x.by ?? ''}/${x.byNo}/${x.byId}`, '入れた記録の人・番号・受け取った印');
      ok(!!x.unsure === (x.got === true && x.name === 'ずれ') && !!x.outside === !!x.unsure, '位置を確かめられない記録は、図面に出さない');
    }
    const uids = new Set(pick.map((x) => x.uid));
    const taken = box.filter((x) => uids.has(x.uid));
    await p.box.remove(ID, uids);
    if (ri(3)) { for (const u of uids) p.deleted.delete(u); }
    else {
      await r.undo();
      await p.box.putBack(D, taken);
      ok(view(p) === before && (await p.box.get(ID)).length === box.length, '元に戻すと、取り込む前と同じ');
      const m = await p.session.known(ID);
      ok(json([...m.gone].sort()) === gone, '元に戻すと、消した印も前と同じ');
      stat.元に戻した++;
    }
}

for (; rounds < 400 && Date.now() - T0 < 40000; rounds++) {
  const names = ['佐藤', '佐藤', '鈴木', ''];
  const all = names.slice(0, 2 + ri(3)).map((n, i) => new Person(i, n));
  for (const p of all) { await p.boot(); for (let k = ri(22); k > 0; k--) p.measure(); }
  for (let step = 0; step < 30; step++) {
    const p = all[ri(all.length)], q = all[ri(all.length)], a = ri(12);
    if (a < 2) {
      for (let k = ri(5); k > 0; k--) p.measure();
      for (const r of p.records) if (!ri(6) && r.name !== 'ずれ') p.session.rename(r.uid!, `あとで${ri(5)}`);
    }
    else if (a < 4) {
      const list = p.records.filter(() => !ri(4));
      const at = p.records.slice();
      if (list.length) p.drop(list);
      if (list.length && !ri(3)) { p.records = at; for (const r of list) p.deleted.delete(r.uid!); p.session.undone(list); }
    } else if (a === 4) {
      await p.session.idle();
      const v = view(p);
      await p.boot();
      ok(view(p) === v, 'アプリを開き直しても同じ', [p.name, v.length, view(p).length]);
      stat.起動し直し++;
    } else if (a < 9 && p !== q && p.records.length > 0) {
      // 渡す：ファイルを作って読むところまで製品の部品で
      const pick = new Set(p.records.filter(() => ri(4)).map((r) => r.uid!));
      if (pick.size === 0) continue;
      const others = json(p.records.map((r) => [r.uid, r.no, r.name]));
      const list = await p.session.stamp(ID, pick, p.me);
      ok(json(p.records.map((r) => [r.uid, r.no, r.name])) === others, '共有しても、自分の番号と名前は変わらない');
      const shared = list.map(({ no: _, got: _g, unsure: _u, outside: _o, ...r }) => r as SharedRecord);
      const pack = await openPack(await makePack({ ...D, drawing: null, records: shared, from: p.me })) as Pack;
      ok(pack.bad === 0 && pack.records.length === pick.size, '渡した分が全部読める', pack.bad);
      stat.共有++;
      for (const r of pack.records) {
        const who = `${r.by ?? ''}/${r.byNo}/${r.byId}`;
        if (truth.has(r.uid)) { if (r.byId !== p.me.id) stat.又渡し++; ok(truth.get(r.uid) === who, '又渡しでも、初めて測った人と番号のまま', [truth.get(r.uid), who]); }
        else { ok(r.byId === p.me.id && (r.by ?? '') === p.name, '初めて共有する人が、測った人'); truth.set(r.uid, who); }
      }
      // 受け取る
      const before = view(q), box = (await q.box.get(ID)).map((r) => r.uid);
      const s = sortIncoming((await q.session.known(ID)).records, await q.session.known(ID), pack.records);
      ok(s.mismatch.length === 0, '同じ記録が「値が違う」にならない（座標の補正の有無が違っても）', s.mismatch[0]);
      for (const r of s.add) ok(!q.deleted.has(r.uid), '消した記録が「新しい記録」に混ざらない', r.uid);
      ok(s.deleted.every((r) => q.deleted.has(r.uid)), '前に消した記録');
      stat.前に消した += s.deleted.length;
      const put = [...s.add, ...s.deleted, ...s.maybe];
      await q.box.receive(D, put, p.me);
      await q.box.receive(D, put, p.me);
      const after = await q.box.get(ID);
      ok(view(q) === before && box.every((u) => after.some((r) => r.uid === u)) && put.every((r) => after.some((x) => x.uid === r.uid)) && new Set(after.map((r) => r.uid)).size === after.length, '受け取っただけでは記録は変わらず、置いてある分は消えず、2 度受け取っても増えない');
      if (!ri(2)) await take(q, s.names);
    } else await take(p, new Map());
  }
  // 最後に、端末に残っているものが画面と同じ
  for (const p of all) {
    await p.session.idle();
    const r = await new FileRecordStore(p.disk).load(ID);
    ok(p.records.length === 0 || (r.kind === 'ok' && json(r.doc.records.map((x) => [x.uid, x.no, x.name, x.by, x.byNo, x.got])) === json(p.records.map((x) => [x.uid, x.no, x.name ?? '', x.by, x.byNo, x.got]))), '端末と画面が同じ');
    ok(r.kind !== 'ok' || r.doc.records.every((x) => !r.doc.gone.some((g) => g[0] === x.uid)), 'ある記録に消した印は付いていない');
    // 印：人と番号の組が 1 つに決まる
    const m = marksOf(p.records as SavedRecord[]);
    ok(new Set(Array.from(m.values(), (x) => x.mark)).size === m.size && p.records.every((x) => m.has(x.uid!) === !!x.got), '受け取った記録の印は重ならない', Array.from(m.values()));
  }
}
console.log('ok: でたらめな順の共有と取り込み', { 回: rounds, ...stat });
ok(Object.values(stat).every((n) => n > 0), 'どの場面も 1 回は起きている', stat);

// ---- 消した印を外したあと（消したかもしれない） ----
{
  const r = (u: string, time: number): SavedRecord => ({ uid: u, no: 1, mode: 'length', name: '', value: '', detail: '', raw: 1, points: [], scale: 1, fixedScale: false, scaleText: '', color: 'green', height: 0, time });
  const s = sortIncoming([], { gone: [['a', 5]], goneEdge: 10 }, [r('a', 5), r('b', 10), r('c', 11), r('c', 11)]);
  ok(s.deleted.length === 1 && s.maybe.length === 1 && s.add.length === 1, '印を外した時期の知らない記録は「消したかもしれない」');
  ok(GONE_MAX === 2000, '印は 2,000 件まで');
  const mine = { ...r('a', 5), points: [{ x: 1, y: 2, glayer: 0, kind: 'endpoint' as const, scale: 100 }] };
  for (const o of [{ raw: 1.001 }, { time: 6 }, { scale: 2 }, { points: [{ ...mine.points[0], x: 1.001 }] }, { partial: true }, { mode: 'area' as const }]) ok(sortIncoming([mine], { gone: [], goneEdge: 0 }, [{ ...mine, ...o }]).mismatch.length === 1, `値や点が違えば入れない ${json(o)}`);
}

// ---- 「受け取った記録」の上限と失敗 ----
{
  const disk = new Disk();
  const box = new Inbox(Promise.resolve(new FileRecordStore(disk)));
  const mk = (n: number, p: string): SharedRecord[] => Array.from({ length: n }, (_, i) => ({ uid: `${p}${i}`.padEnd(20, 'x'), mode: 'length', name: '', value: '1.0 mm', detail: '', raw: 1, points: [{ x: 0, y: 0, glayer: 0, kind: 'free', scale: 1 }, { x: 1, y: 0, glayer: 0, kind: 'free', scale: 1 }], scale: 1, fixedScale: false, scaleText: '1/1', color: 'green', height: 0, time: 1.7e12, byNo: i + 1, byId: '0'.repeat(12) }));
  const me = { name: '佐藤', id: '0'.repeat(12) };
  const full = async (f: Promise<unknown>): Promise<number> => f.then(() => 0, (e: unknown) => (e instanceof BoxFull ? e.limit : -1));
  for (let i = 0; i < 4; i++) ok(await box.receive({ ...D, id: `${i}`.repeat(64) }, mk(BOX_DRAWING, `d${i}`), me) === BOX_DRAWING, '500 件まで入る');
  const files = json(Array.from(disk.files));
  ok(await full(box.receive({ ...D, id: '0'.repeat(64) }, mk(1, 'z'), me)) === BOX_DRAWING && await full(box.receive(D, mk(1, 'z'), me)) === BOX_ALL && json(Array.from(disk.files)) === files, '上限に届いたら断り、前からある分は 1 バイトも変わらない');
  ok(await box.count() === BOX_ALL && (await box.all()).length === 4, '数と一覧');
  await box.remove('0'.repeat(64), new Set(mk(BOX_DRAWING, 'd0').map((r) => r.uid)));
  ok(await box.count() === BOX_ALL - BOX_DRAWING && (await box.all()).length === 3 && !Array.from(disk.files).some(([n, t]) => n.startsWith('000') && /"uid"|図面/.test(t)), '消した分は、端末のファイルにも残らない');
  ok(await box.receive({ ...D, id: '0'.repeat(64) }, mk(3, 'd0'), me) === 3, '× で消したものを、また受け取れる（消した印は付かない）');
  disk.fail = 1;
  ok(await box.receive(D, mk(2, 'q'), me).then(() => false, () => true) && (await new Inbox(Promise.resolve(new FileRecordStore(disk))).get(ID).catch(() => [])).length === 0, '残せなければ投げ、半端に残らない');
  ok(await box.receive(D, mk(2, 'q'), me) === 2, '空きができれば入る');
}

// ---- 印 ----
{
  const g = (no: number, by: string, byNo: number, id: string): { uid: string; no: number; by?: string; byNo: number; byId: string; got: boolean } => ({ uid: `u${no}`, no, ...(by ? { by } : {}), byNo, byId: id, got: true });
  const m = (...l: ReturnType<typeof g>[]): string[] => Array.from(marksOf(l).values(), (x) => `${x.mark}/${x.person}`);
  ok(json(m(g(1, '佐藤', 5, 'a'), g(2, '鈴木', 5, 'b'))) === json(['佐5/佐藤さん', '鈴5/鈴木さん']), '頭文字と番号');
  ok(json(m(g(1, '佐藤', 5, 'a'), g(2, '佐々木', 5, 'b'))) === json(['佐藤5/佐藤さん', '佐々5/佐々木さん']), '同じ頭文字は 2 文字目まで');
  ok(json(m(g(1, '佐藤', 5, 'a'), g(2, '佐藤', 5, 'b'))) === json(['佐藤A5/佐藤さん(A)', '佐藤B5/佐藤さん(B)']), '同じ名前の別の人');
  ok(json(m(g(1, '佐藤一', 5, 'a'), g(2, '佐藤二', 5, 'b'), g(3, '佐', 1, 'c'))) === json(['佐藤A5/佐藤一さん', '佐藤B5/佐藤二さん', '佐1/佐さん']), '2 文字目まで同じ・1 文字の名前');
  ok(json(m(g(1, '', 1, 'a'))) === json(['他1/名前なしの人']) && json(m(g(1, '', 1, 'a'), g(2, '', 1, 'b'))) === json(['他A1/名前なしの人(A)', '他B1/名前なしの人(B)']), '名前なし');
  ok(json(m(g(1, '2班', 5, 'a'), g(2, '👷‍♂️山田', 3, 'b'), g(3, 'Sato', 4, 'c'))) === json(['2-5/2班さん', '👷‍♂️3/👷‍♂️山田さん', 'S4/Satoさん']), '数字・絵文字・英字');
  ok(json(m(g(1, '佐藤', 1, 'a'), g(2, '佐藤', 1, 'a'))) === json(['佐1/佐藤さん', '佐1-2/佐藤さん']), '同じ人の同じ番号が 2 つ');
}
console.log(`全部 OK（${checks} 項目）`);
process.exit(0);
