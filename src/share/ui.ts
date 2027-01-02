/**
 * 共有の画面（1.7.0 段階 B、D-236・D-240・D-247）。下から出る 1 枚のシートの中身を、場面ごとに入れ替える：
 * 渡すものを選ぶ → 用意 → 渡す／届いた → 取り込む前の確認 → 取り込み／受け取った記録の一覧。
 *
 * 守ること：
 * - 押すまで、開いている図面・自分の記録・起点・設定は何も変えない
 * - 取り込む前に、増える数・入れない分をいつも見せる（重なりも、前に消した分も、50 件を超える分も無いときだけ、
 *   「受け取って開く」の 1 回で入れる。そのときも、まとめて元に戻せる）
 * - 入れなかった分は「受け取った記録」に置く。置けなかったら「受け取りました」と言わない
 */
import './share.css';
import { isNative } from '../native.ts';
import { MODE_NAME, NAME_MAX, RECORDS_MAX, cleanName, type DocSummary, type SavedRecord } from '../records/doc.ts';
import { nativeFiles, FileRecordStore } from '../records/filestore.ts';
import { drawingId, sha256 } from '../records/identity.ts';
import { TRASH } from '../records/icons.ts';
import { rowBody } from '../records/panel.ts';
import type { LiveRecord, RecordsSession } from '../records/session.ts';
import { circled, dateTime, recordLines } from '../records/text.ts';
import { WebRecordStore } from '../records/webstore.ts';
import type { RecentFile } from '../storage.ts';
import { BOX_ALL, BoxFull, Inbox, type BoxDrawing, type BoxRecord } from './inbox.ts';
import { cleanShared, cleanText, makePack, packName, safeName, type Pack, type Sender, type SharedRecord } from './pack.ts';
import { drawingNote, keepText, nearDeps, recordsNote } from './near.ts';
import { NearUi, type NearPart } from './nearui.ts';
import { callName, loadMe, marksOf, myId, saveMe } from './people.ts';
import { asFile, clearShared, download, nativeShare, webCanShare, webShare, type Sent } from './send.ts';
import { sortIncoming, type Sorted } from './sort.ts';
import { Cancelled } from './zipwrite.ts';

/** 画面の側（main.ts）にしてもらうこと */
export interface ShareHost {
  /** いま開いている図面（無ければ null）。key は「最近開いた図面」の鍵、sample は見本の図面、partial は「読めた所だけ見る」で開いたもの */
  current(): { id: string | null; name: string; size: number; key: string | null; sample: boolean; partial?: boolean } | null;
  records(): LiveRecord[];
  recent(): RecentFile[];
  /** 図面の中身を端末から読む（無ければ null） */
  drawing(key: string | null, sample: boolean): Promise<ArrayBuffer | null>;
  /** 図面を開く。開き終える（失敗・中止でも）と決着する */
  load(buffer: ArrayBuffer, name: string): Promise<void>;
  openRecent(key: string): void;
  whenDiscardOk(then: () => void): void;
  /** 共有のシートを出す／しまう（図面を開いていなければ、しまったあとに最初の画面を出す） */
  open(): void;
  close(): void;
  openFiles(): void;
  openRecords(): void;
  /** 読み込み中を出す（null ならしまう） */
  loading(name: string | null): void;
  fail(message: string): void;
  hint(text: string, ms?: number): void;
  notice(text: string, ms: number): void;
  confirm(text: { title: string; text: string; ok: string }, action: () => void): void;
  copy(text: string, message: string): void;
  /** 入れた記録の 1 件目の場所を見せる。図面に出せるものが無ければ一覧を開く */
  show(list: readonly LiveRecord[]): void;
  /** 一覧のいちばん上に「元に戻す」を出す */
  took(text: string, undo: () => Promise<void>): void;
  /** 「ファイル」の一覧を書き直す（記録の数が分かった） */
  refreshFiles(): void;
}

/** 渡す図面 */
interface Target {
  id: string | null;
  name: string;
  size: number;
  key: string | null;
  sample: boolean;
  count: number;
  /** 図面の中身が端末にあるか */
  stored: boolean;
  /** 途中で切れた図面を「読めた所だけ見る」で開いている（端末には残さないので、図面は渡せない） */
  partial?: boolean;
  from: 'files' | 'records';
}
type What = 'both' | 'drawing' | 'records';
type Way = 'share' | 'line' | 'save' | 'near';

/** 届いた（または「受け取った記録」から入れようとしている）ひとまとまり */
interface Batch {
  id: string;
  name: string;
  size: number;
  from: Sender;
  at: number;
  list: SharedRecord[];
  bad: number;
  /** 「受け取った記録」に置いてあるか */
  boxed: boolean;
}

const el = (id: string): HTMLElement => document.getElementById(id)!;
const esc = (s: string): string => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!));
const sizeText = (b: number): string => (b >= 1048576 ? `${(b / 1048576).toFixed(1)}MB` : `${Math.max(1, Math.round(b / 1024))}KB`);
/** これより大きい図面は、メールに付けても届かないことが多い（iCloud メールは 1 通 20MB まで） */
const MAIL_MAX = 18 * 1048576;
const LATER = '「受け取った記録」に残しました（「ファイル」の一覧の下から入れられます）';
const saved = (r: SharedRecord): SavedRecord => ({ ...r, no: r.byNo });

interface Page {
  title: string;
  body: string;
  foot?: string;
  /** 右上のボタン（無ければ「閉じる」） */
  close?: string;
  on?: Record<string, (arg: string) => void>;
  /** 閉じた（閉じるボタン・下へずらす・別のシートを開いた）とき */
  leave?: () => void;
  /** 右上のボタンで、閉じる代わりにすること（一覧へ戻るなど） */
  back?: () => void;
}

const btn = (act: string, label: string, main = false, off = false): string => `<button class="pill${main ? ' on' : ''}" data-act="${act}"${off ? ' disabled' : ''}>${label}</button>`;
const line = (main: string, sub: string, end = ''): string => `<div class="share-row"><div class="share-text"><span class="share-main">${main}</span>${sub ? `<span class="share-sub">${sub}</span>` : ''}</div>${end}</div>`;
const head = (text: string): string => `<div class="recent-caption sub">${text}</div>`;
const note = (text: string): string => `<p class="sub share-note">${text}</p>`;
/** 種類ごとの数（「距離 11・面積 5・角度 2」） */
function kinds(list: readonly { mode: SavedRecord['mode'] }[]): string {
  return (Object.keys(MODE_NAME) as SavedRecord['mode'][]).map((m) => [MODE_NAME[m], list.filter((r) => r.mode === m).length] as const).filter(([, n]) => n > 0).map(([t, n]) => `${t} ${n}`).join('・');
}

export class ShareUi {
  readonly box: Inbox;
  private readonly host: ShareHost;
  private readonly session: RecordsSession;
  private page: Page | null = null;
  /** いま進めている仕事の印。場面が替わったら、前の仕事の続きは画面に出さない */
  private work: object | null = null;
  /** 図面を開き終えたら入れる分 */
  private pending: Batch | null = null;
  /** 届いたファイルを扱い終えたと知らせる（渡されたときの写しを、それまで消さない） */
  private settle: (() => void) | null = null;
  /** 「受け取った記録」の件数（まだ数えていなければ 0） */
  private boxed = 0;
  /** 「最近開いた図面」の鍵 → 残した記録の図面と件数 */
  private docs = new Map<string, DocSummary>();
  /** ゴミ箱で消した受け取った記録（一覧を閉じるまで戻せる） */
  private dropped: { d: BoxDrawing; list: BoxRecord[] }[] = [];
  /** 近くのミテハカールへ直接送る画面（段階 D）。使えない（Web 版・切り替えが「切」）なら null のまま */
  private near: NearUi | null = null;
  /** 渡し方を選ぶ画面を出しているとき、その出し直し方 */
  private choosing: (() => void) | null = null;

  constructor(host: ShareHost, session: RecordsSession, box?: Inbox) {
    this.host = host;
    this.session = session;
    this.box = box ?? new Inbox((async () => (isNative ? new FileRecordStore(await nativeFiles('ReceivedRecords')) : new WebRecordStore('jww-received')))());
    this.build();
    void clearShared();
    void this.refresh();
    void nearDeps().then((deps) => {
      if (!deps) return;
      const h = this.host;
      this.near = new NearUi(deps, {
        show: (p, keep) => this.show(p, keep),
        leave: () => this.leave(),
        close: () => h.close(),
        page: () => this.page,
        hint: (t, ms) => h.hint(t, ms),
        notice: (t, ms) => h.notice(t, ms),
        fail: (m) => h.fail(m),
        confirm: (t, a) => h.confirm(t, a),
        whenDiscardOk: (then) => h.whenDiscardOk(then),
        currentId: () => h.current()?.id ?? null,
        find: (b) => this.find(b),
        openFiles: () => h.openFiles(),
        askName: (then) => this.askName(then),
        changed: () => this.choosing?.(),
        arrived: (pack, consented) => this.arrived(pack, true, consented),
      });
      el('btn-near-recv').classList.remove('hidden');
    }, () => {});
  }

  /** 近くのミテハカールから受け取れるか（「ファイル」の一覧に入口を出すか） */
  canReceiveNear(): boolean {
    return this.near !== null;
  }

  /** 「近くから受け取る」を開く（段階 D の場面 3） */
  receiveNear(): void {
    void this.near?.receive();
  }

  // ---------- シート ----------

  private build(): void {
    el('height-dialog').insertAdjacentHTML('afterend', '<div id="share-name-dialog" class="dialog-wrap name-dialog hidden"><div class="dialog" role="dialog" aria-modal="true" aria-labelledby="share-name-title">'
      + '<div id="share-name-title" class="dialog-title">あなたの名前</div><div class="sub">受け取った人の画面に「○○さんの記録」と出ます。付けなくてもかまいません</div>'
      + `<label class="dialog-input rec-name-input"><input id="share-name-input" type="text" enterkeyhint="done" autocomplete="off" maxlength="${NAME_MAX * 2}" aria-label="あなたの名前"></label>`
      + '<div class="dialog-actions"><button id="share-name-none" class="pill">付けない</button><button id="share-name-ok" class="pill on">決定</button></div></div></div>');
    const input = el('share-name-input') as HTMLInputElement;
    const done = (name: string): void => {
      el('share-name-dialog').classList.add('hidden');
      input.blur();
      saveMe(cleanName(cleanText(name)));
      this.named?.();
    };
    el('share-name-none').addEventListener('click', () => done(''));
    el('share-name-ok').addEventListener('click', () => done(input.value));
    input.addEventListener('keydown', (e) => {
      // 変換を決める Enter では閉じない
      if (e.key === 'Enter' && !e.isComposing) done(input.value);
    });
    for (const [after, id] of [['rec-saved', 'box-entry'], ['records-list', 'rec-box']] as const) {
      el(after).insertAdjacentHTML('afterend', `<button id="${id}" class="rec-saved hidden"><span>受け取った記録</span><span class="sub" data-n></span></button>`);
      el(id).addEventListener('click', () => void this.openBox(id === 'rec-box' ? 'records' : 'files'));
    }
    // 近くのミテハカールから受け取る入口（段階 D）。使えるときだけ出す
    el('btn-pick-file').insertAdjacentHTML('afterend', '<button id="btn-near-recv" class="near-entry hidden"><span>近くから受け取る</span><span class="sub">近くのミテハカールから、図面と記録を直接受け取ります</span></button>');
    el('btn-near-recv').addEventListener('click', () => this.receiveNear());
    el('share-panel').addEventListener('click', (e) => {
      const b = (e.target as HTMLElement).closest<HTMLElement>('[data-act]');
      if (b && !(b as HTMLButtonElement).disabled) this.page?.on?.[b.dataset.act!]?.(b.dataset.arg ?? '');
    });
    el('btn-share-close').addEventListener('click', () => (this.page?.back ? this.page.back() : this.host.close()));
  }

  private named: (() => void) | null = null;

  private askName(then: () => void): void {
    this.named = then;
    const input = el('share-name-input') as HTMLInputElement;
    input.value = loadMe().name;
    el('share-name-dialog').classList.remove('hidden');
    input.focus({ preventScroll: true });
    input.select();
  }

  private show(p: Page, keepScroll = false): void {
    this.page = p;
    this.choosing = null;
    el('share-title').textContent = p.title;
    el('btn-share-close').textContent = p.close ?? '閉じる';
    const body = el('share-body');
    const top = body.scrollTop;
    body.innerHTML = p.body;
    body.scrollTop = keepScroll ? top : 0;
    const foot = el('share-foot');
    foot.innerHTML = p.foot ?? '';
    foot.classList.toggle('hidden', !p.foot);
    this.host.open();
  }

  /** シートが閉じた（main.ts の openSheet から）。閉じたときの後始末は 1 回だけ */
  closed(): void {
    const p = this.page;
    if (!p) return;
    this.page = null;
    this.choosing = null;
    this.work = null;
    this.dropped = [];
    el('share-name-dialog').classList.add('hidden');
    if (p.leave) p.leave();
    else this.end();
  }

  /** 後始末をせずに、次のことへ進む */
  private leave(): void {
    this.page = null;
    this.choosing = null;
    this.work = null;
    this.host.close();
  }

  private end(): void {
    this.settle?.();
    this.settle = null;
  }

  /** 後始末が済むまで待たせる（そのあいだに次のファイルが届いても、取り違えない） */
  private hold(): () => void {
    const done = this.settle;
    this.settle = null;
    return () => done?.();
  }

  /** 「ファイル」の一覧に出す記録の数と、「受け取った記録」の入口を新しくする */
  async refresh(): Promise<void> {
    const [docs, n] = await Promise.all([this.session.list().catch(() => null), this.box.count().catch(() => null)]);
    if (docs) this.docs = new Map(docs.filter((d) => d.recent !== null).map((d) => [d.recent!, d]));
    if (n !== null) this.boxed = n;
    for (const id of ['box-entry', 'rec-box']) {
      el(id).classList.toggle('hidden', this.boxed === 0);
      el(id).querySelector('[data-n]')!.textContent = `${this.boxed} 件 ›`;
    }
    this.host.refreshFiles();
  }

  /** 最近開いた図面の、残した記録の数 */
  countOf(key: string): number {
    const now = this.host.current();
    return now?.key === key ? this.host.records().length : this.docs.get(key)?.count ?? 0;
  }

  hasBox(): boolean {
    return this.boxed > 0;
  }

  // ---------- 渡す ----------

  /** いま開いている図面を渡す（「計測の記録」の「共有」） */
  sendHere(from: Target['from'] = 'records'): void {
    const c = this.host.current();
    if (!c) return;
    this.choose({ ...c, count: this.host.records().length, stored: c.sample || this.host.recent().some((r) => r.key === c.key), from });
  }

  /** 最近開いた図面を、開かずに渡す（「ファイル」の一覧の「共有」）。いまの図面と記録には触れない */
  sendRecent(key: string): void {
    if (this.host.current()?.key === key) {
      this.sendHere('files');
      return;
    }
    const r = this.host.recent().find((x) => x.key === key);
    const d = this.docs.get(key);
    if (r) this.choose({ id: d?.id ?? null, name: r.name, size: r.size, key, sample: false, count: d?.count ?? 0, stored: true, from: 'files' });
  }

  private choose(t: Target, what: What = t.count === 0 ? 'drawing' : t.stored ? 'both' : 'records'): void {
    // 用意している途中で「やめる」を押して戻ったときは、その用意の続きをしない
    this.work = null;
    const noDrawing = t.partial ? '図面の一部だけを表示しているので、ここからは渡せません。元の図面のファイルを渡してください' : '図面が端末に残っていません。同じ図面を「ファイルから選ぶ」で開き直すと渡せます';
    const noRecords = 'この図面には、まだ計測の記録がありません';
    const pick = (v: What, main: string, sub: string, off: string): string => `<button class="share-row share-pick${what === v ? ' on' : ''}" data-act="what" data-arg="${v}" role="radio" aria-checked="${what === v}"${off ? ' disabled' : ''}>`
      + `<span class="rec-check" aria-hidden="true"></span><span class="share-text"><span class="share-main">${main}</span><span class="share-sub">${off || sub}</span></span></button>`;
    const way = (v: Way, main: string, sub: string): string => `<button class="share-row share-way" data-act="go" data-arg="${v}"><span class="share-text"><span class="share-main">${main}</span><span class="share-sub">${sub}</span></span><span class="share-go" aria-hidden="true">›</span></button>`;
    const file = `${esc(t.name)}（${sizeText(t.size)}）`;
    const ways: string[] = [];
    const can = isNative || webCanShare('a.zip');
    const near = this.near?.entry() ?? null;
    const again = (): void => this.choose(t, what);
    if (near) ways.push(way('near', '近くのミテハカールへ', '相手にも、ミテハカールの「近くから受け取る」を開いてもらいます'));
    if (what === 'drawing') {
      if (isNative || webCanShare(safeName(t.name))) ways.push(way('share', 'AirDrop・メールなど', '図面のファイルをそのまま渡します'));
      if (can) ways.push(way('line', 'LINE', 'LINE で送れるように、ZIP にして渡します'));
    } else if (can) ways.push(way('share', 'AirDrop・LINE・メールなど', '1 つのファイル（ZIP）にして渡します'));
    if (!isNative) ways.push(way('save', 'ファイルとして保存', '保存したファイルを、メールや LINE などに付けて渡してください'));
    const me = loadMe();
    // 送っている途中・送りかけ（段階 D の場面 10）
    const busy = near?.sending ? line('近くのミテハカールへ送っている途中です', near.sending, '<button class="chip small" data-act="watch">見る</button>') : '';
    const kept = (near?.pending ?? []).map((p) => line(`${p.peer === '' ? '相手' : `${esc(p.peer)}さん`}への送りかけがあります`, `${sizeText(p.total)}・${keepText(p.left, '送れます')}`,
      `<button class="chip small" data-act="resume" data-arg="${p.tid}">続きから送る</button><button class="icon-btn recent-remove rec-act" data-act="forget" data-arg="${p.tid}" aria-label="送りかけを消す">${TRASH}</button>`).replace('class="share-row"', 'class="share-row near-kept"')).join('');
    this.show({
      title: '共有',
      body: busy + kept + head('渡すもの') + '<div role="radiogroup" aria-label="渡すもの">'
        + (t.count > 0 ? pick('both', '図面と記録', `${file}＋ 記録 ${t.count}件`, t.stored ? '' : noDrawing) : '')
        + pick('drawing', '図面だけ', t.count > 0 ? '記録は付けません' : file, t.stored ? '' : noDrawing)
        + pick('records', '記録だけ', '同じ図面を持っている人へ', t.count > 0 ? '' : noRecords) + '</div>'
        + head('渡し方') + ways.join('')
        + (what !== 'records' && t.size > MAIL_MAX ? note(`大きい図面（${sizeText(t.size)}）なので、メールでは届かないことがあります。近くの人には${near ? '「近くのミテハカールへ」' : ' AirDrop '}がおすすめです`) : '')
        + (what !== 'drawing' && me.asked ? `<div class="share-row"><div class="share-text"><span class="share-sub">受け取った人に出る名前</span><span class="share-main">${me.name === '' ? '名前なし' : esc(me.name)}</span></div><button class="chip small" data-act="name">変える</button></div>` : ''),
      close: t.from === 'files' ? '戻る' : undefined,
      back: t.from === 'files' ? () => this.host.openFiles() : undefined,
      on: {
        what: (v) => this.choose(t, v as What),
        name: () => this.askName(() => this.choose(t, what)),
        go: (v) => {
          if (what !== 'drawing' && !loadMe().asked) this.askName(() => void this.go(t, what, v as Way));
          else void this.go(t, what, v as Way);
        },
        watch: () => this.near?.showSending(again),
        resume: (tid) => {
          const p = near?.pending.find((x) => x.tid === tid);
          if (p) this.near?.resume(p, again);
        },
        forget: (tid) => this.host.confirm({ title: '送りかけを消しますか？', text: '相手の端末に届いた分は、期限が来ると消えます。あとで続きから送ることはできなくなります。', ok: '消す' }, () => void this.near?.drop(tid).then(again)),
      },
    });
    this.choosing = again;
  }

  private async go(t: Target, what: What, way: Way): Promise<void> {
    const work = this.work = {};
    const off = (): boolean => this.work !== work;
    const again = (): void => this.choose(t, what);
    this.show({
      title: '用意しています', close: 'やめる', back: again,
      body: '<div class="share-wait"><div class="share-bar"><i></i></div><p class="sub" role="status">図面と記録は変わりません</p></div>',
    });
    this.work = work;
    const bar = el('share-body').querySelector<HTMLElement>('.share-bar i')!;
    const progress = (n: number): void => { bar.style.width = `${Math.round(n * 100)}%`; };
    let file: File = null!;
    let parts: NearPart[] = [];
    let lost = 0;
    try {
      const drawing = what === 'records' ? null : await this.host.drawing(t.key, t.sample);
      if (off()) return;
      if (what !== 'records' && !drawing) throw new Error('図面を端末から読み出せませんでした。同じ図面を開き直してから、もう一度お試しください');
      if (what === 'drawing' && way === 'near') {
        // 元の図面のファイルそのままを、1 つの品として運ぶ。覚え書きに図面の指紋を付ける
        const id = t.id ?? await drawingId(drawing!, off);
        if (off() || !id) return;
        parts = [{ kind: 'drawing', name: safeName(t.name), note: drawingNote(id), data: new Blob([drawing!]) }];
      } else if (what === 'drawing') {
        const name = safeName(t.name);
        file = way === 'line' ? asFile(await makePack({ id: '', name, size: t.size, drawing, records: [], from: { name: '', id: '' } }, progress, off), packName({ name, drawing, records: [] })) : asFile(drawing!, name);
      } else {
        const id = t.id ?? (drawing ? await drawingId(drawing) : null);
        if (!id) throw new Error('この図面の記録は、いまは渡せません');
        // 図面の中身が、記録を測った図面と同じものかを、渡す前にも確かめる
        if (drawing && await drawingId(drawing) !== id) throw new Error('端末に残っている図面が、記録を測った図面と違います。同じ図面を開き直してから、もう一度お試しください');
        const from: Sender = { name: loadMe().name, id: await myId(id, sha256) };
        const list = await this.session.stamp(id, null, from);
        // 受け取る側と同じ確かめを通る形だけを入れる（渡したのに読めない、とならないように）
        const records = list.map((r) => {
          const { no: _no, got: _got, outside: _out, unsure: _unsure, ...rest } = r;
          return cleanShared({ ...rest, name: cleanText(rest.name), ...(rest.by !== undefined ? { by: cleanText(rest.by) } : {}) });
        }).filter((r): r is SharedRecord => r !== null);
        lost = list.length - records.length;
        if (records.length === 0) throw new Error('渡せる記録がありません');
        if (off()) return;
        const p = { id, name: t.name, size: t.size, drawing, records, from };
        if (way === 'near') {
          // 図面と記録を 1 つの ZIP にまとめず、2 つの品で運ぶ（図面は包み直さない。相手が同じ図面を持っていれば、図面は送らない）
          const only = { ...p, drawing: null };
          parts = [
            ...(drawing ? [{ kind: 'drawing' as const, name: safeName(t.name), note: drawingNote(id), data: new Blob([drawing]) }] : []),
            { kind: 'records', name: packName(only), note: recordsNote(p, records), data: await makePack(only, undefined, off) },
          ];
        } else file = asFile(await makePack(p, progress, off), packName(p));
      }
    } catch (e) {
      if (off() || e instanceof Cancelled) return;
      again();
      this.host.hint(e instanceof Error && /[ぁ-ん]/.test(e.message) ? e.message : 'ファイルを用意できませんでした。もう一度お試しください', 6000);
      return;
    }
    if (off()) return;
    const lostText = lost > 0 ? `。渡せない形の記録が ${lost}件あったので、入れていません` : '';
    if (way === 'near') {
      const near = this.near;
      if (!near) return again();
      try {
        await near.send(parts, progress, off, again, () => void this.go(t, what, way));
        if (!off() && lost > 0) this.host.hint(`渡せない形の記録が ${lost}件あったので、入れていません`, 5000);
      } catch {
        if (off()) return;
        again();
        this.host.hint('送る用意ができませんでした。空き容量をご確認のうえ、もう一度お試しください', 6000);
      }
      return;
    }
    if (way === 'save') {
      download(file);
      this.leave();
      this.host.hint(`「${file.name}」を保存しました${lostText}`, 5000);
      return;
    }
    const finish = (r: Sent): void => {
      if (off()) return;
      if (r === 'done') {
        this.leave();
        this.host.hint(`渡しました。届いたかどうかは、相手の画面で確かめてください${lostText}`, 5000);
      } else if (r === 'cancel') again();
      else {
        // ブラウザは、押したその場でないと共有の画面を出せない（用意に時間がかかったとき）
        this.show({
          title: '用意できました', close: 'やめる', back: again, body: line(esc(file.name), sizeText(file.size)), foot: btn('send', '渡す', true),
          on: { send: () => void webShare(file).then(finish, failed) },
        });
        this.work = work;
      }
    };
    const failed = (): void => {
      if (off()) return;
      again();
      this.host.hint('渡す画面を出せませんでした。空き容量をご確認のうえ、もう一度お試しください', 6000);
    };
    await (isNative ? nativeShare(file, file.name, progress, off) : webShare(file)).then(finish, failed);
  }

  // ---------- 届いた ----------

  /** 共有のファイルが届いた。返す Promise は、受け取り終えた・やめたときに決着する */
  arrived(pack: Pack, agreed = false, consented = false): Promise<void> {
    // 前に届いて、まだ答えていないものがあれば、それは「閉じた」にする
    if (this.page) this.closed();
    this.end();
    const settled = new Promise<void>((done) => { this.settle = done; });
    void this.receive(pack, agreed, consented);
    return settled;
  }

  /** consented：受け取ることに、もう同意している（近くのミテハカールから。「届きました」の画面をもう一度は出さない） */
  private async receive(pack: Pack, agreed: boolean, consented = false): Promise<void> {
    const h = this.host;
    const b: Batch = { id: pack.id, name: pack.name, size: pack.size, from: pack.from, at: Date.now(), list: pack.placeable ? pack.records : [], bad: pack.bad, boxed: false };
    const work = this.work = {};
    const who = callName(b.from.name);
    const old = !pack.placeable && pack.records.length > 0;
    if (b.list.length === 0 && !pack.drawing) {
      h.fail(old ? '新しい版のミテハカールで作った記録です。アプリを新しくすると受け取れます' : '読める記録がありません');
      this.end();
      return;
    }
    if (h.current()?.id === b.id && b.list.length > 0) {
      // 同じ図面をもう開いているので、図面は開き直さずに、取り込む前の確認から始める
      await this.proceed(b, consented);
      return;
    }
    const cur = h.current();
    const here = pack.drawing ? null : await this.find(b);
    if (this.work !== work) return;
    if (consented) {
      if (pack.drawing) void this.accept(b, pack.drawing);
      else if (here) void this.acceptHere(b, here);
      else void this.other(b);
      return;
    }
    const what = [
      pack.drawing ? line(esc(b.name), sizeText(b.size)) : '',
      b.list.length > 0 ? line(`計測の記録 ${b.list.length}件`, `${kinds(b.list)}${pack.drawing ? '' : `（図面：${esc(b.name)}）`}`) : '',
      b.bad > 0 ? line(`読めない記録 ${b.bad}件`, 'こわれているか、決まりに合わないので入れません') : '',
      old ? line('計測の記録は受け取れません', '新しい版のミテハカールで作った記録です。アプリを新しくすると受け取れます') : '',
      !pack.drawing ? note(here ? 'この図面は端末にあります。図面を開いて、記録を入れられます。' : cur ? `いま開いている ${esc(cur.name)} とは、中身が違う図面の記録です。` : 'この記録の図面は、この端末にありません。') : '',
      cur ? note(b.list.length > 0 ? 'いま開いている図面の記録は変わりません。' : '') : '',
    ].join('');
    this.show({
      title: `${who}から届きました`, close: 'やめる', body: what,
      foot: btn('no', 'やめる') + btn('yes', pack.drawing ? '受け取って開く' : here ? '図面を開いて入れる' : '受け取る', true),
      on: {
        no: () => h.close(),
        yes: () => {
          if (!pack.drawing && !here) {
            void this.other(b);
            return;
          }
          const open = (): void => void (pack.drawing ? this.accept(b, pack.drawing) : this.acceptHere(b, here!));
          if (agreed) open();
          else h.whenDiscardOk(open);
        },
      },
    });
  }

  /** 図面を取り出して確かめ、記録を「受け取った記録」に置いてから、図面を開く */
  private async accept(b: Batch, drawing: () => Promise<ArrayBuffer>): Promise<void> {
    const h = this.host;
    this.leave();
    const work = this.work = {};
    h.loading(b.name);
    let data: ArrayBuffer;
    try {
      data = await drawing();
      if (this.work !== work) return;
      if (b.list.length > 0) await this.keep(b);
    } catch (e) {
      h.loading(null);
      h.fail(e instanceof Error && e.message ? e.message : 'ファイルを読み取れませんでした');
      this.end();
      return;
    }
    if (this.work !== work) return;
    this.pending = b.list.length > 0 ? b : null;
    await h.load(data, b.name);
    // 図面を開けなかったとき：記録は「受け取った記録」にある
    if (this.pending === b) {
      this.pending = null;
      if (b.boxed) h.notice(`記録は${LATER}`, 8000);
    }
    this.end();
  }

  /** 端末にある図面を開いて入れる */
  private async acceptHere(b: Batch, key: string): Promise<void> {
    this.leave();
    if (!b.boxed) await this.keep(b);
    this.pending = b;
    this.host.openRecent(key);
    this.end();
  }

  /** 端末にない（または中身の違う）図面の記録。置いて、値だけ見られるようにする */
  private async other(b: Batch): Promise<void> {
    const cur = this.host.current();
    const full = !await this.keep(b);
    if (full) return;
    void this.refresh();
    this.show({
      title: cur ? 'この図面の記録ではありません' : '記録を受け取りました',
      body: (cur ? note(`届いた記録は、いま開いている <b>${esc(cur.name)}</b> とは中身が違う図面${cur.name === b.name ? '' : `（<b>${esc(b.name)}</b>）`}で測ったものです。${cur.name === b.name ? '改訂の前か後の図面かもしれません。' : ''}`) + note('位置がずれるおそれがあるので、図面には出しません。') : note(`<b>${esc(b.name)}</b> の記録です。`))
        + note('記録は「受け取った記録」に残しました。同じ図面を開くと入れられます。図面が無いときは、「図面と記録」で送り直してもらってください。'),
      foot: btn('see', '値だけ見る') + btn('ok', '閉じる', true),
      on: { ok: () => this.host.close(), see: () => void this.values(b.id, b.from.id, () => this.host.close()) },
    });
  }

  /** 確かめた図面の指紋（鍵には中身の指紋も入っているので、同じ鍵なら中身も同じ） */
  private readonly ids = new Map<string, string>();

  /** 端末にある、同じ中身の図面（「最近開いた図面」の鍵）。名前では決めない */
  private async find(b: { id: string; size: number }): Promise<string | null> {
    const recent = this.host.recent();
    const docs = await this.session.list().catch(() => [] as DocSummary[]);
    const known = docs.find((d) => d.id === b.id && recent.some((r) => r.key === d.recent));
    if (known) return known.recent;
    for (const r of recent.filter((x) => x.size === b.size)) {
      let id = this.ids.get(r.key);
      if (id === undefined) {
        const data = await this.host.drawing(r.key, false).catch(() => null);
        if (!data) continue;
        id = await drawingId(data) ?? '';
        this.ids.set(r.key, id);
      }
      if (id === b.id) return r.key;
    }
    return null;
  }

  private async sort(b: { id: string; list: SharedRecord[] }): Promise<Sorted<SavedRecord> & { have: number }> {
    const k = await this.session.known(b.id);
    return { ...sortIncoming(k.records, k, b.list.map(saved)), have: k.records.length };
  }

  /** 入れていない分を「受け取った記録」に置く。置けなければ知らせて false */
  private async keep(b: Batch, except: ReadonlySet<string> = new Set()): Promise<boolean> {
    if (b.boxed) return true;
    let list = b.list;
    try {
      const s = await this.sort(b);
      const want = new Set([...s.add, ...s.deleted, ...s.maybe].map((r) => r.uid));
      list = b.list.filter((r) => want.has(r.uid));
    } catch {
      // いまの記録を読めないときは、仕分けずに全部置いておく（入れるときにもう一度仕分ける）
    }
    list = list.filter((r) => !except.has(r.uid));
    try {
      if (list.length > 0) await this.box.receive(b, list, b.from, b.at);
      b.boxed = true;
      return true;
    } catch (e) {
      this.host.notice(e instanceof BoxFull
        ? `「受け取った記録」がいっぱい（${e.limit}件まで）なので、${list.length}件を残せませんでした。「ファイル」の一覧の下の「受け取った記録」で要らないものを消してから、もう一度ファイルを開いてください`
        : `${list.length}件の記録を端末に残せませんでした（空き容量をご確認ください）。もう一度ファイルを開いてください`, 10000);
      return false;
    }
  }

  /** 図面を開いて、前の記録を読み終えた。入れる分があれば続け、無ければ「受け取った記録」があるかを見る */
  async opened(id: string | null, read: Promise<unknown>): Promise<void> {
    const b = this.pending;
    this.pending = null;
    await read;
    void this.refresh();
    if (!id || this.host.current()?.id !== id) return;
    if (b && b.id === id) {
      await this.proceed(b, true);
      return;
    }
    if (this.boxed === 0 && await this.box.count().catch(() => 0) === 0) return;
    try {
      const list = await this.box.get(id);
      if (list.length === 0) return;
      const s = await this.sort({ id, list: list as unknown as SharedRecord[] });
      if (this.host.current()?.id !== id) return;
      // もう自分の記録にある分は、ここから外す（入れた直後にアプリが終わったときなど）
      if (s.same.length > 0) await this.box.remove(id, new Set(s.same.map((r) => r.uid)));
      if (s.add.length > 0) this.host.notice(`この図面の「受け取った記録」が ${s.add.length}件あります（「ファイル」の一覧の下から入れられます）`, 6000);
      void this.refresh();
    } catch {
      // 知らせられなくても、記録は置いたまま
    }
  }

  // ---------- 取り込む ----------

  /** 入れる前の確認へ進む。direct：「受け取って開く」を押したあと。重なりも残す分も無ければ、そのまま入れる */
  private async proceed(b: Batch, direct: boolean): Promise<void> {
    const work = this.work = {};
    let s: Awaited<ReturnType<ShareUi['sort']>>;
    try {
      s = await this.sort(b);
    } catch {
      if (await this.keep(b)) this.host.notice(`前の記録を読み終えていないので、まだ入れていません。届いた記録は${LATER}`, 8000);
      this.end();
      return;
    }
    if (this.work !== work || this.host.current()?.id !== b.id) {
      await this.keep(b);
      this.end();
      return;
    }
    const clean = b.bad === 0 && s.same.length + s.mismatch.length + s.deleted.length + s.maybe.length === 0;
    if (direct && clean && s.add.length > 0 && s.have + s.add.length <= RECORDS_MAX) await this.apply(b, s, s.add);
    else this.confirmTake(b, s, new Set());
  }

  private later(b: Batch, told = true): () => void {
    return () => void (async () => {
      const done = this.hold();
      const had = b.boxed;
      const ok = await this.keep(b);
      done();
      void this.refresh();
      if (ok && !had && told) this.host.hint(`届いた記録は${LATER}`, 5000);
    })();
  }

  /** 場面 5：取り込む前。extra は、前に消した・消したかもしれない記録のうち、選んで入れるもの */
  private confirmTake(b: Batch, s: Awaited<ReturnType<ShareUi['sort']>>, extra: ReadonlySet<string>): void {
    const asked = [...s.deleted, ...s.maybe];
    const list = [...s.add, ...asked.filter((r) => extra.has(r.uid))];
    const over = s.have + list.length > RECORDS_MAX;
    const names = s.names.size;
    const pick = asked.length > 0 ? '<button class="chip small" data-act="pick">選ぶ</button>' : '';
    const left = asked.length - (list.length - s.add.length);
    const rows = [
      s.add.length > 0 ? line(`新しく入る　${s.add.length}件`, `いまの記録 ${s.have}件 → ${over ? `${s.have + list.length}件（${RECORDS_MAX}件まで）` : `${s.have + list.length}件`}`) : line('新しく入る記録はありません', `いまの記録 ${s.have}件`),
      s.same.length > 0 ? line(`もう入っている　${s.same.length}件`, names > 0 ? `そのままにします（名前のない ${names}件には、届いた名前を入れます）` : 'そのままにします') : '',
      asked.length > 0 ? line(`${s.deleted.length > 0 ? '前に消した' : '消したかもしれない'}記録　${asked.length}件`, list.length === s.add.length ? '入れません' : `${list.length - s.add.length}件を入れます${left > 0 ? `（${left}件は入れません）` : ''}`, pick) : '',
      s.mismatch.length > 0 ? line(`値の違う同じ記録　${s.mismatch.length}件`, '入れません。あなたの記録はそのままです') : '',
      b.bad > 0 ? line(`読めない記録　${b.bad}件`, 'こわれているか、決まりに合わないので入れません') : '',
      note('あなたの記録・番号・付けた名前は変わりません。'),
    ].join('');
    const nothing = list.length === 0 && names === 0;
    const later = this.later(b, s.add.length > 0);
    this.show({
      title: `${callName(b.from.name)}の記録 ${b.list.length}件`, body: rows,
      foot: nothing ? btn('later', '閉じる', true) : btn('later', 'あとで') + btn('take', over ? '入れる記録を選ぶ' : list.length > 0 ? `${list.length}件を取り込む` : '名前だけ入れる', true),
      on: {
        later: () => this.host.close(),
        pick: () => this.pickAsked(b, s, extra),
        take: () => (over ? this.pickRoom(b, s, list) : void this.apply(b, s, list)),
      },
      leave: later,
    });
  }

  private pickRow(r: SavedRecord, on: boolean, sub: string): string {
    return `<button class="share-row share-pick${on ? ' on' : ''}" data-act="pick" data-arg="${r.uid}" role="checkbox" aria-checked="${on}"><span class="rec-check" aria-hidden="true"></span>`
      + `<span class="share-text"><span class="share-main">${r.name ? `${esc(r.name)}　` : ''}<span class="rec-value">${MODE_NAME[r.mode]} ${esc(r.value)}</span></span><span class="share-sub">${esc(sub)}</span></span></button>`;
  }

  private who(r: SavedRecord): string {
    return `${callName(r.by ?? '')}の ${circled(r.byNo ?? r.no)}`;
  }

  /** 場面 6：50 件を超えるとき、入れる記録を選ぶ */
  private pickRoom(b: Batch, s: Awaited<ReturnType<ShareUi['sort']>>, list: SavedRecord[], chosen?: Set<string>): void {
    const room = Math.max(0, RECORDS_MAX - s.have);
    const on = chosen ?? new Set(list.slice(0, room).map((r) => r.uid));
    const later = this.later(b);
    if (room === 0) {
      this.show({
        title: `記録がいっぱいです（${s.have}／${RECORDS_MAX}件）`,
        body: note(`1 枚の図面に残せる記録は ${RECORDS_MAX}件までです。要らない記録を消して空けると、「受け取った記録」から入れられます。`) + note('あなたの記録は変わりません。'),
        foot: btn('later', '閉じる', true), on: { later: () => this.host.close() }, leave: later,
      });
      return;
    }
    this.show({
      title: `あと ${room}件 入ります（${s.have}／${RECORDS_MAX}件）`, close: '戻る', back: () => this.confirmTake(b, s, new Set(list.filter((r) => !s.add.includes(r)).map((r) => r.uid))),
      body: note(`届いた ${list.length}件から選んでください。残りは「受け取った記録」に取っておきます。`) + list.map((r) => this.pickRow(r, on.has(r.uid), this.who(r))).join(''),
      foot: btn('later', 'あとで') + btn('take', `${on.size}件を取り込む`, true, on.size === 0),
      on: {
        later: () => this.host.close(),
        pick: (uid) => {
          if (!on.delete(uid)) {
            if (on.size >= room) {
              this.host.hint(`入るのは、あと ${room}件までです。ほかの記録を外してから選んでください`);
              return;
            }
            on.add(uid);
          }
          this.tick(uid, on.has(uid));
          const take = el('share-foot').querySelector<HTMLButtonElement>('[data-act="take"]')!;
          take.textContent = `${on.size}件を取り込む`;
          take.disabled = on.size === 0;
        },
        take: () => void this.apply(b, s, list.filter((r) => on.has(r.uid))),
      },
      leave: later,
    });
  }

  private tick(uid: string, on: boolean): void {
    const row = el('share-body').querySelector<HTMLElement>(`[data-arg="${uid}"]`);
    row?.classList.toggle('on', on);
    row?.setAttribute('aria-checked', String(on));
  }

  /** 場面 12：前に消した記録・消したかもしれない記録。何も選ばないのが初めの状態 */
  private pickAsked(b: Batch, s: Awaited<ReturnType<ShareUi['sort']>>, extra: ReadonlySet<string>): void {
    const on = new Set(extra);
    const row = (r: SavedRecord): string => this.pickRow(r, on.has(r.uid), `${this.who(r)}・${dateTime(r.time)} に計測`);
    this.show({
      title: '入れていない記録', close: '戻る', back: () => this.confirmTake(b, s, extra),
      body: (s.deleted.length > 0 ? head(`前に消した記録　${s.deleted.length}件`) + s.deleted.map(row).join('') : '')
        + (s.maybe.length > 0 ? head(`消したかもしれない記録　${s.maybe.length}件`) + s.maybe.map(row).join('') + note('古い計測なので、前に消したものかどうか確かめられません。入れるときだけ選んでください。') : ''),
      foot: btn('none', '入れない', on.size === 0) + btn('some', '選んで入れる', on.size > 0, on.size === 0),
      on: {
        none: () => this.confirmTake(b, s, new Set()),
        some: () => this.confirmTake(b, s, on),
        pick: (uid) => {
          if (!on.delete(uid)) on.add(uid);
          this.tick(uid, on.has(uid));
          const [none, some] = el('share-foot').querySelectorAll<HTMLButtonElement>('button');
          some.disabled = on.size === 0;
          some.classList.toggle('on', on.size > 0);
          none.classList.toggle('on', on.size === 0);
        },
      },
      leave: this.later(b),
    });
  }

  /** 取り込む。全部入るか、何も変わらないか */
  private async apply(b: Batch, s: Awaited<ReturnType<ShareUi['sort']>>, list: SavedRecord[]): Promise<void> {
    const h = this.host;
    this.leave();
    const who = callName(b.from.name);
    const inside = new Set([...list, ...s.same].map((x) => x.uid));
    // 入れない分を先に置く（取り込んだ直後にアプリが終わっても、残りが黙って消えないように）
    if (!b.boxed) await this.keep(b, inside);
    let r: Awaited<ReturnType<RecordsSession['take']>> = false;
    try {
      if (h.current()?.id === b.id) r = await this.session.take(list, s.names, await myId(b.id, sha256));
    } catch {
      r = false;
    }
    if (!r) {
      b.boxed = false;
      const ok = await this.keep(b);
      h.notice(`記録を入れられませんでした（空き容量をご確認ください）。いまの記録は変わっていません${ok ? `。届いた記録は${LATER}` : ''}`, 8000);
      this.end();
      return;
    }
    await this.box.remove(b.id, inside).catch(() => {});
    void this.refresh();
    const text = list.length > 0 ? `${who}の記録を ${list.length}件 入れました` : `${s.names.size}件の記録に、届いた名前を入れました`;
    const { undo, added } = r;
    h.took(text, async () => {
      await undo();
      const back = new Set(list.map((x) => x.uid));
      await this.box.putBack(b, b.list.filter((x) => back.has(x.uid)).map((x) => ({ ...saved(x), at: b.at, from: b.from.name, fromId: b.from.id }))).catch(() => {});
      await this.refresh();
      h.hint(list.length > 0 ? '元に戻しました（「受け取った記録」にあります）' : '元に戻しました');
    });
    if (added.length > 0) h.show(added);
    h.hint(`${text}（一覧で元に戻せます）`, 5000);
    this.end();
  }

  // ---------- 受け取った記録 ----------

  /** 場面 11：図面ごと・送った人ごと */
  private async openBox(from: 'files' | 'records', keepScroll = false): Promise<void> {
    const h = this.host;
    const list = await this.box.all().catch(() => null);
    if (!list) {
      h.hint('受け取った記録を読み出せませんでした。記録は消していません');
      return;
    }
    const here = h.current()?.id;
    const stored = new Set<string>();
    for (const d of list) if (d.id !== here && await this.find(d) !== null) stored.add(d.id);
    const people = (d: BoxDrawing): { id: string; name: string; list: BoxRecord[] }[] => {
      const m = new Map<string, { id: string; name: string; list: BoxRecord[] }>();
      for (const r of d.records) {
        const p = m.get(r.fromId) ?? { id: r.fromId, name: r.from, list: [] };
        p.list.push(r);
        m.set(r.fromId, p);
      }
      return Array.from(m.values());
    };
    const total = list.reduce((n, d) => n + d.records.length, 0);
    const undo = this.dropped;
    const gone = undo.reduce((n, x) => n + x.list.length, 0);
    const x = (arg: string, label: string): string => `<button class="icon-btn recent-remove rec-act" data-act="drop" data-arg="${arg}" aria-label="${label} を消す">${TRASH}</button>`;
    const body = (gone > 0 ? line(`${gone}件を消しました`, 'この一覧を閉じるまで戻せます', '<button class="chip small" data-act="undo">元に戻す</button>') : '')
      + list.map((d) => {
        const p = people(d);
        const at = d.id === here ? '表示中' : stored.has(d.id) ? '図面を開くと入れられます' : '図面は端末にありません';
        return `<div class="share-group"><div class="recent-caption sub">${esc(d.name)}（${at}）</div>${p.length > 1 ? x(d.id, `${esc(d.name)} の受け取った記録`) : ''}</div>`
          + p.map((q) => line(`${esc(callName(q.name))}の記録 ${q.list.length}件`, `${dateTime(Math.max(...q.list.map((r) => r.at)))} に受け取り`,
            `<button class="chip small" data-act="${d.id === here ? 'in' : 'see'}" data-arg="${d.id}|${q.id}">${d.id === here ? '入れる' : '見る'}</button>${x(`${d.id}|${q.id}`, `${esc(callName(q.name))}の記録`)}`)).join('');
      }).join('')
      + (total === 0 ? note('受け取った記録はありません') : `<div class="share-total"><span class="sub">全部で ${total}件（${BOX_ALL.toLocaleString()}件まで）</span><button class="chip small danger" data-act="all">すべて消す</button></div>`)
      + note('まだあなたの記録ではありません。「入れる」を押すまで、図面にも一覧にも出ません。自動では消えません。');
    const drop = async (what: { d: BoxDrawing; list: BoxRecord[] }[]): Promise<void> => {
      try {
        for (const w of what) {
          await this.box.remove(w.d.id, new Set(w.list.map((r) => r.uid)));
          this.dropped.push(w);
        }
      } catch {
        h.hint('消せませんでした。もう一度お試しください');
      }
      void this.refresh();
      await this.openBox(from, true);
    };
    const of = (arg: string): { d: BoxDrawing; list: BoxRecord[] } => {
      const [id, person] = arg.split('|');
      const d = list.find((y) => y.id === id)!;
      return { d, list: person === undefined ? d.records : d.records.filter((r) => r.fromId === person) };
    };
    this.show({
      title: '受け取った記録', body, close: '戻る', back: () => (from === 'files' ? h.openFiles() : h.openRecords()),
      on: {
        in: (arg) => {
          const { d, list: rs } = of(arg);
          void this.proceed({ id: d.id, name: d.name, size: d.size, from: { name: rs[0].from, id: rs[0].fromId }, at: rs[0].at, list: rs as unknown as SharedRecord[], bad: 0, boxed: true }, false);
        },
        see: (arg) => void this.values(arg.split('|')[0], arg.split('|')[1], () => void this.openBox(from)),
        drop: (arg) => void drop([of(arg)]),
        all: () => h.confirm({ title: `受け取った記録（${total}件）をすべて消しますか？`, text: 'あなたの計測の記録と図面は消えません。この一覧を閉じるまでは元に戻せます。', ok: '消す' }, () => void drop(list.map((d) => ({ d, list: d.records })))),
        undo: () => void (async () => {
          this.dropped = [];
          for (const w of undo) await this.box.putBack(w.d, w.list).catch(() => h.hint('元に戻せませんでした'));
          void this.refresh();
          await this.openBox(from, true);
        })(),
      },
    }, keepScroll);
    this.dropped = undo;
  }

  /** 値だけ見る（図面には出さない） */
  private async values(id: string, person: string, back: () => void): Promise<void> {
    const me = await myId(id, sha256);
    const all = await this.box.get(id).catch(() => [] as BoxRecord[]);
    const list = all.filter((r) => r.fromId === person).map((r) => ({ ...r, no: r.byId === me ? r.byNo ?? r.no : r.no, got: r.byId !== me }));
    if (list.length === 0) return;
    const d = (await this.box.all()).find((x) => x.id === id)!;
    const marks = marksOf(list);
    const key = await this.find(d);
    this.show({
      title: `${callName(list[0].from)}の記録 ${list.length}件`, close: '戻る', back,
      body: note(`${esc(d.name)}（${sizeText(d.size)}）で測った値です。図面には出していません。`)
        + list.map((r) => `<div class="recent-row record-row"><div class="recent-open">${rowBody(r, marks)}</div></div>`).join(''),
      foot: btn('copy', 'コピー', key === null) + (key !== null ? btn('open', '図面を開いて入れる', true) : ''),
      on: {
        copy: () => this.host.copy(recordLines(d.name, list, marks).join('\n'), `${list.length} 件の記録をコピーしました`),
        open: () => this.host.whenDiscardOk(() => void this.acceptHere({
          id, name: d.name, size: d.size, from: { name: list[0].from, id: person }, at: list[0].at, list: all.filter((r) => r.fromId === person) as unknown as SharedRecord[], bad: 0, boxed: true,
        }, key!)),
      },
    });
  }
}
