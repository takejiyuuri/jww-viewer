/**
 * 「計測の記録」の一覧（名前・合計・元に戻す・残した図面の一覧）と、記録した直後の「名前・一覧」の段。
 * 記録を端末に残すとき（index.ts の REC_STORE が入）だけ使う。残す中身は session.ts。ふだんの「測る → 記録」の操作は変えない
 */
import './panel.css';
import { isNative } from '../native.ts';
import { MODE_NAME, RECORDS_MAX, sumRecords, type DocSummary, type RecordDoc, type SavedRecord } from './doc.ts';
import { PEN, TRASH } from './icons.ts';
import { NAME_MAX, type LiveRecord, type RecordsSession } from './session.ts';
import type { LoadResult } from './store.ts';
import { marksOf } from '../share/people.ts';
import { callNo, circled, dateTime, notesOf, recordLines, shortTime, type Marks } from './text.ts';

/** 画面の側（main.ts）にしてもらうこと */
export interface PanelHost {
  records(): LiveRecord[];
  setRecords(list: LiveRecord[], nextNo: number): void;
  nextNo(): number;
  focusNo(): number | null;
  /** 見ていた記録 no を消した。帯を「消しました・元に戻す」にして、そのまま前後の記録へ進めるようにする */
  viewGone(no: number, text: string): void;
  /** 帯に「消しました・元に戻す」を出しているか */
  goneShown(): boolean;
  /** 元に戻した（帯に出していたら、その記録をまた見せる） */
  viewRestored(): void;
  /** もう元に戻せない（帯に出していたら、しまう） */
  goneOver(): void;
  /** 図面のその記録の所へ動く（一覧で押したとき） */
  focus(no: number): void;
  drawingName(): string;
  badges(): boolean;
  toggleBadges(): void;
  /** 写せたら true（写せたときだけ、押したボタンを「✓ コピーしました」にする） */
  copy(text: string, message: string): Promise<boolean>;
  hint(text: string, ms?: number): void;
  /** 図面を開いたときの大事な知らせが出ていれば、それを消さずに足す */
  notice(text: string, ms: number): void;
  confirm(text: { title: string; text: string; ok: string }, action: () => void): void;
  openSheet(id: 'records-panel' | 'files-panel' | null): void;
  openRecent(key: string): void;
  recentKeys(): string[];
  /** 受け取った記録の印 */
  marks(): Marks;
  /** DXF の、いまの単位と縮尺（「m・1/100」）。DXF でなければ undefined */
  unit(): string | undefined;
  /** この図面の記録を渡す */
  share(): void;
}

const el = (id: string): HTMLElement => document.getElementById(id)!;
const esc = (s: string): string => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!));

/** 記録がどこまで残るか（言い切らない） */
const KEPT = isNative
  ? '記録は、この iPhone・iPad のアプリの中に残ります。アプリを消すと記録も消えます。大事な値は「コピー」で控えてください'
  : '記録は、このブラウザの中だけに残ります。ブラウザのデータを消したとき、長期間利用しなかったとき、空き容量が不足したときなどに、消えることがあります。大事な値は「コピー」で控えてください';

/** コピーできたことを、押したボタンに出しておく時間 */
const COPIED_MS = 2000;
/** コピーのボタン。できたら同じ大きさのまま「✓ コピーしました」に変わる（狭いので 2 行にしてよい） */
const copyButton = (attrs: string): string => `<button ${attrs}><span class="rec-copy-text">コピー</span><span class="rec-copied" aria-hidden="true">✓ コピー<wbr>しました</span></button>`;

/** 印・名前・種類と値、その下の内訳 */
export function rowBody(r: LiveRecord | SavedRecord, marks: Marks, unit?: string): string {
  const m = marks.get(r.uid ?? '');
  const meta = [m?.person ?? '', ...notesOf(r, unit), r.detail, r.mode === 'angle' ? '' : r.scaleText, shortTime(r.time)].filter((t) => t !== '');
  return `<span class="recent-name">${m ? `<span class="record-no sq">${esc(m.mark)}</span>` : `<span class="record-no">${circled(r.no)}</span>`}${r.name ? `<span class="rec-name">${esc(r.name)}</span>` : ''}`
    + `<span class="rec-value">${MODE_NAME[r.mode]} ${esc(r.value)}</span></span><span class="recent-meta">${esc(meta.join('・'))}</span>`;
}


export class RecordsPanel {
  private readonly host: PanelHost;
  private readonly session: RecordsSession;
  /** 選んでいる記録（選んでいないときは null） */
  private picked: Set<string> | null = null;
  /** 消した直後の記録（一覧を閉じるまで。帯で消したときは、次の記録へ進むか帯をしまうまで戻せる） */
  private removed: { list: LiveRecord[]; at: number } | null = null;
  /** 受け取った記録を入れた直後（一覧を閉じるまで、まとめて元に戻せる） */
  private taken: { text: string; undo: () => Promise<void> } | null = null;
  /** 残した記録の一覧を見ているときの中身。null なら今の図面の記録 */
  private saved: { list: DocSummary[] | null; doc: RecordDoc | null } | null = null;
  /** 残した図面の数（「ファイル」の一覧に入口を出すか） */
  private docs = 0;
  /** 記録した直後の「名前」の相手 */
  private offered: string | null = null;
  /** 名前の窓を開いている記録 */
  private naming: string | null = null;
  /** 「✓ コピーしました」を出しているボタン（残した記録の一覧は書き直すことがあるので、印で覚える） */
  private copied: { id: string; timer: number } | null = null;
  /** 一覧にいま出しているもの（記録・残した図面の一覧・1 枚の中身） */
  private page = '';

  constructor(host: PanelHost, session: RecordsSession) {
    this.host = host;
    this.session = session;
    this.build();
    void this.renderEntry();
  }

  private title(r: LiveRecord): string {
    return `${callNo(r, this.host.marks())} ${MODE_NAME[r.mode]} ${r.value}`;
  }

  // ---------- 図面を開いた・替えた ----------

  /** 図面を開いて、前の記録を読み終えた。同じ名前で中身の違う図面の記録があれば知らせる（いまの図面には出さない） */
  async opened(id: string | null, name: string, read: Promise<LoadResult | null>): Promise<void> {
    const r = await read;
    if (!r || id === null) return;
    const list = await this.session.list().catch(() => []);
    this.docs = list.length;
    if (r.kind === 'none' && this.session.id === id && list.some((d) => d.id !== id && d.name === name)) {
      this.host.notice('同じ名前で中身の違う図面の記録があります。いまの図面には出していません（「ファイル」の「残した計測の記録」で見られます）', 8000);
    }
  }

  /** 図面を画面から外した。選びかけ・元に戻すは、前の図面のものなので忘れる */
  leave(): void {
    this.picked = null;
    this.forget();
    this.taken = null;
    this.endOffer();
    if (this.naming !== null) this.closeName(false);
  }

  /** 残した記録があるか（最近開いた図面が 1 枚もなくても、「ファイル」の一覧に入口を出す） */
  hasSaved(): boolean {
    return this.docs > 0;
  }

  /** 受け取った記録を入れた。一覧のいちばん上に「元に戻す」を出す */
  took(text: string, undo: () => Promise<void>): void {
    this.forget();
    this.picked = null;
    this.taken = { text, undo };
    this.render();
  }

  private async untake(): Promise<void> {
    const t = this.taken;
    if (!t) return;
    this.taken = null;
    this.forget();
    await t.undo();
    this.render();
  }

  // ---------- 記録する・消す・名前 ----------

  /** 記録した直後。「元に戻す」と同じ段に、次の点を置くまで「名前」と「一覧」を出す（押さなくてよい） */
  added(r: LiveRecord): void {
    this.forget();
    this.docs = Math.max(1, this.docs);
    this.offered = r.uid!;
    el('rec-named-main').textContent = this.title(r);
    el('readout').classList.add('rec-named');
  }

  /** 次の点を置いた・別の操作をした */
  endOffer(): void {
    el('readout').classList.remove('rec-named');
    this.offered = null;
  }

  /** 記録を消す。元に戻せるので聞かないが、この図面の記録が 1 件も残らなくなるときだけは確かめる */
  private remove(uids: ReadonlySet<string>, inBar = false): void {
    const list = this.host.records();
    const n = list.filter((r) => uids.has(r.uid!)).length;
    if (n === 0) return;
    if (n < list.length) {
      this.drop(uids);
      return;
    }
    this.host.confirm({
      title: n === 1 ? `最後の記録（${this.title(list[0])}）を消しますか？` : `計測の記録（${n} 件）をすべて消しますか？`,
      text: `${inBar ? '消した直後は「元に戻す」で戻せます。次の操作をすると戻せません。' : '一覧を閉じるまでは元に戻せます。閉じると戻せません。'}ほかの図面の記録は消えません。`,
      ok: '消す',
    }, () => this.drop(uids));
  }

  /** 帯のゴミ箱。いま見ている記録を消す（決まりは一覧と同じ） */
  removeShown(): void {
    const r = this.host.records().find((x) => x.no === this.host.focusNo());
    if (r) this.remove(new Set([r.uid!]), true);
  }

  private drop(uids: ReadonlySet<string>): void {
    const h = this.host;
    const list = h.records();
    const gone = list.filter((r) => uids.has(r.uid!));
    if (gone.length === 0) return;
    this.picked = null;
    this.removed = { list: gone, at: list.indexOf(gone[0]) };
    if (this.offered && uids.has(this.offered)) this.endOffer();
    const seen = gone.find((r) => r.no === h.focusNo());
    if (seen) h.viewGone(seen.no, gone.length === 1 ? this.title(seen) : `${gone.length} 件`);
    // 元に戻したときに番号が重ならないよう、番号の続きは、一覧を閉じるまで戻さない
    h.setRecords(list.filter((r) => !uids.has(r.uid!)), h.nextNo());
    this.session.removed(gone);
    this.render();
  }

  /** 消した記録を、もう元に戻せないものとして忘れる */
  private forget(): void {
    if (!this.removed) return;
    this.removed = null;
    this.host.goneOver();
  }

  /** 消したままで次へ進む（一覧を閉じた・帯をしまった） */
  private settle(): void {
    if (!this.removed) return;
    this.forget();
    // すべて消してあれば、次の記録は ① から（これまでと同じ）
    if (this.host.records().length === 0) {
      this.host.setRecords([], 1);
      this.session.renumbered();
    }
  }

  /** 帯の「消しました・元に戻す」をしまった。一覧を開いていれば、そこではまだ戻せる */
  goneClosed(): void {
    if (el('records-panel').classList.contains('hidden')) this.settle();
  }

  /** 消した直後の記録を元に戻す（一覧と帯の「元に戻す」） */
  undo(): void {
    const r = this.removed;
    if (!r) return;
    this.removed = null;
    const h = this.host;
    h.setRecords([...h.records(), ...r.list].sort((a, b) => a.no - b.no), h.nextNo());
    this.session.undone(r.list);
    h.viewRestored();
    this.render();
  }

  private openName(uid: string): void {
    const r = this.host.records().find((x) => x.uid === uid);
    if (!r) return;
    this.naming = uid;
    el('rec-name-title').textContent = this.title(r);
    const input = el('rec-name-input') as HTMLInputElement;
    input.value = r.name ?? '';
    // この図面で前に付けた名前（新しい順に 6 つまで）。押せばそのまま入る
    const seen = Array.from(new Set(this.host.records().slice().sort((a, b) => b.time - a.time).map((x) => x.name ?? '').filter((n) => n && n !== r.name))).slice(0, 6);
    el('rec-name-chips').innerHTML = seen.map((n) => `<button class="chip small" data-name="${esc(n)}">${esc(n)}</button>`).join('');
    this.countName();
    el('rec-name-dialog').classList.remove('hidden');
    input.focus({ preventScroll: true });
    input.select();
  }

  private countName(): void {
    el('rec-name-count').textContent = `${Array.from((el('rec-name-input') as HTMLInputElement).value).length}/${NAME_MAX}`;
  }

  private closeName(accept: boolean): void {
    const uid = this.naming;
    const input = el('rec-name-input') as HTMLInputElement;
    el('rec-name-dialog').classList.add('hidden');
    input.blur();
    this.naming = null;
    if (accept && uid) {
      this.session.rename(uid, input.value);
      const r = this.host.records().find((x) => x.uid === uid);
      if (r && uid === this.offered) el('rec-named-main').textContent = r.name ? `${callNo(r, this.host.marks())} ${r.name}　${r.value}` : this.title(r);
      this.render();
    }
  }

  // ---------- 一覧 ----------

  /** コピーする文 */
  copyText(list: readonly LiveRecord[], withSum: boolean): string {
    const lines = recordLines(this.host.drawingName(), list, this.host.marks(), this.host.unit());
    if (withSum) {
      const { sums, angles } = sumRecords(list as SavedRecord[]);
      if (sums.length > 0) lines.push(`合計　${sums.map((s) => `${MODE_NAME[s.mode]}（${s.count} 件）${s.text}`).join('　')}${angles > 0 ? `　※角度（${angles} 件）は合計しません` : ''}${sums.some((s) => s.rounded) ? '　※合計は丸め前の値で計算' : ''}`);
    }
    return lines.join('\n');
  }

  private build(): void {
    const panel = el('records-panel');
    panel.classList.add('rec-plus');
    panel.querySelector('.sheet-head')!.innerHTML = '<strong id="rec-title">計測の記録</strong><span class="sheet-head-end">'
      + '<button id="rec-share" class="chip">共有</button><button id="rec-pick" class="chip">選ぶ</button><button id="btn-records-close" class="chip">閉じる</button></span>';
    panel.querySelector('.sheet-body')!.innerHTML = '<div id="rec-tools" class="sheet-toolbar"><div id="records-summary" class="sub"></div><div class="section-actions">'
      + copyButton('id="btn-records-copy" class="chip small rec-copy"')
      + '<button id="btn-records-badges" class="chip small toggle" aria-pressed="true"><span class="tgl" aria-hidden="true"></span>札を表示</button></div></div>'
      + '<div id="rec-alert" class="rec-alert hidden" role="status"></div><div id="records-list" class="recent-list"></div>'
      + '<div id="rec-end" class="rec-end"><button id="btn-records-clear" class="chip small danger">この図面の記録をすべて消す</button></div>'
      + `<p id="rec-kept" class="sub rec-kept">${KEPT}</p>`;
    // 選んでいるあいだの合計と操作は、親指の届く下の端に置いたままにする（一覧だけが動く）
    panel.insertAdjacentHTML('beforeend', '<div id="rec-foot" class="rec-foot hidden"><div id="rec-sum" class="rec-sum" aria-live="polite"></div>'
      + `<div class="rec-foot-acts">${copyButton('id="rec-pick-copy" class="pill rec-copy"')}` + '<button id="rec-pick-del" class="pill danger-fill">消す</button></div></div>');
    el('readout').querySelector('.readout-undo')!.insertAdjacentHTML('afterend', '<div class="readout-undo rec-named-row"><div class="undo-text">'
      + '<span id="rec-named-main" class="undo-main"></span><span class="undo-sub">記録しました</span></div>'
      + '<button id="rec-named-btn" class="pill restore-btn" aria-label="いまの記録に名前を付ける">名前</button><button id="rec-named-list" class="pill restore-btn" aria-label="計測の記録の一覧を開く">一覧</button></div>');
    el('height-dialog').insertAdjacentHTML('afterend', '<div id="rec-name-dialog" class="dialog-wrap name-dialog hidden"><div class="dialog" role="dialog" aria-modal="true" aria-labelledby="rec-name-title">'
      + '<div id="rec-name-title" class="dialog-title"></div><div class="sub">名前（付けなくてもかまいません）</div>'
      + `<label class="dialog-input rec-name-input"><input id="rec-name-input" type="text" enterkeyhint="done" autocomplete="off" maxlength="${NAME_MAX * 2}" aria-label="記録の名前"><span id="rec-name-count"></span></label>`
      + '<div id="rec-name-chips" class="rec-name-chips"></div>'
      + '<div class="dialog-actions"><button id="rec-name-cancel" class="pill">やめる</button><button id="rec-name-ok" class="pill on">決定</button></div></div></div>');
    el('recent-list').insertAdjacentHTML('afterend', '<button id="rec-saved" class="rec-saved hidden"><span>残した計測の記録</span><span class="sub" id="rec-saved-n"></span></button>');

    const on = (id: string, fn: () => void): void => el(id).addEventListener('click', fn);
    on('btn-records-close', () => (this.saved || this.picked ? this.back() : this.host.openSheet(null)));
    on('rec-pick', () => {
      if (!this.picked) this.picked = new Set();
      else {
        // 「すべて選ぶ」。すべて選んであれば外す
        const all = this.host.records().map((r) => r.uid!);
        this.picked = this.picked.size === all.length ? new Set() : new Set(all);
      }
      this.uncopied();
      this.forget();
      this.render();
    });
    on('btn-records-copy', () => {
      const list = this.host.records();
      this.copy('btn-records-copy', this.copyText(list, false), `${list.length} 件の記録をコピーしました`);
    });
    on('rec-share', () => this.host.share());
    on('btn-records-badges', () => this.host.toggleBadges());
    on('btn-records-clear', () => this.remove(new Set(this.host.records().map((r) => r.uid!))));
    on('rec-pick-copy', () => {
      const list = this.host.records().filter((r) => this.picked?.has(r.uid!));
      if (list.length > 0) this.copy('rec-pick-copy', this.copyText(list, true), `${list.length} 件と合計をコピーしました`);
    });
    on('rec-pick-del', () => {
      if (this.picked && this.picked.size > 0) this.remove(this.picked);
    });
    on('rec-named-btn', () => { if (this.offered) this.openName(this.offered); });
    on('rec-named-list', () => {
      this.host.openSheet('records-panel');
      this.render();
      // いま記録したものは最後に並ぶので、見える所まで送る
      const rows = el('records-list').querySelectorAll('.record-row');
      rows[rows.length - 1]?.scrollIntoView({ block: 'nearest' });
    });
    on('rec-name-ok', () => this.closeName(true));
    on('rec-name-cancel', () => this.closeName(false));
    el('rec-name-input').addEventListener('input', () => this.countName());
    el('rec-name-input').addEventListener('keydown', (e) => {
      // 変換を決める Enter では閉じない
      if ((e as KeyboardEvent).key === 'Enter' && !(e as KeyboardEvent).isComposing) this.closeName(true);
    });
    el('rec-name-chips').addEventListener('click', (e) => {
      const n = (e.target as HTMLElement).closest<HTMLElement>('[data-name]')?.dataset.name;
      if (n === undefined) return;
      (el('rec-name-input') as HTMLInputElement).value = n;
      this.closeName(true);
    });
    el('rec-alert').addEventListener('click', (e) => {
      if ((e.target as HTMLElement).closest('[data-retry]')) void this.session.retry();
    });
    on('rec-saved', () => void this.openSaved());
    el('records-list').addEventListener('click', (e) => this.click(e.target as HTMLElement));
  }

  private click(t: HTMLElement): void {
    const at = (name: string): string | undefined => t.closest<HTMLElement>(`[data-${name}]`)?.dataset[name];
    const uid = at('pick');
    if (uid && this.picked) {
      const on = !this.picked.delete(uid);
      // 写したときと選んだ記録が変わった
      this.uncopied();
      if (on) this.picked.add(uid);
      // 押した行と合計だけを直す（一覧を毎回書き直さない）
      const row = t.closest<HTMLElement>('[data-pick]')!;
      row.classList.toggle('on', on);
      row.setAttribute('aria-checked', String(on));
      const list = this.host.records();
      el('rec-pick').textContent = this.picked.size === list.length ? 'すべて外す' : 'すべて選ぶ';
      this.renderSum(list.filter((r) => this.picked!.has(r.uid!)));
      return;
    }
    const edit = at('edit');
    const del = at('delete');
    const drawing = at('drawing');
    const drop = at('drop');
    const open = at('recent');
    const focus = at('focus');
    if (t.closest('[data-untake]')) void this.untake();
    else if (t.closest('[data-undo]')) this.undo();
    else if (focus) this.host.focus(Number(focus));
    else if (edit) this.openName(edit);
    else if (del) this.remove(new Set(this.host.records().filter((r) => r.no === Number(del)).map((r) => r.uid!)));
    else if (drop) this.dropSaved(drop);
    else if (drawing) void this.openSavedDoc(drawing);
    else if (open) this.host.openRecent(open);
    else if (t.closest('[data-copy-doc]') && this.saved?.doc) {
      const d = this.saved.doc;
      this.copy('rec-doc-copy', recordLines(d.name, d.records, marksOf(d.records)).join('\n'), `${d.records.length} 件の記録をコピーしました`);
    }
  }

  /** 写して、できたときだけ押したボタンを「✓ コピーしました」にする */
  private async copy(id: string, text: string, message: string): Promise<void> {
    this.uncopied();
    if (!await this.host.copy(text, message)) return;
    this.uncopied();
    document.getElementById(id)?.classList.add('done');
    this.copied = { id, timer: window.setTimeout(() => this.uncopied(), COPIED_MS) };
  }

  private uncopied(): void {
    if (!this.copied) return;
    clearTimeout(this.copied.timer);
    document.getElementById(this.copied.id)?.classList.remove('done');
    this.copied = null;
  }

  /** 一覧を閉じた */
  closed(): void {
    this.uncopied();
    this.picked = null;
    this.saved = null;
    this.taken = null;
    // 帯に「元に戻す」を出しているあいだは、一覧を閉じても戻せる
    if (!this.host.goneShown()) this.settle();
  }

  private back(): void {
    this.uncopied();
    if (this.saved?.doc) this.saved.doc = null;
    else if (this.saved) {
      this.host.openSheet('files-panel');
      return;
    }
    this.picked = null;
    this.render();
  }

  private row(r: LiveRecord): string {
    const no = callNo(r, this.host.marks());
    const body = rowBody(r, this.host.marks(), this.host.unit());
    if (this.picked) {
      const on = this.picked.has(r.uid!);
      return `<button class="recent-row record-row rec-pick-row${on ? ' on' : ''}" data-pick="${r.uid}" role="checkbox" aria-checked="${on}"><span class="rec-check" aria-hidden="true"></span><span class="recent-open">${body}</span></button>`;
    }
    return `<div class="recent-row record-row${r.no === this.host.focusNo() ? ' current' : ''}"><button class="recent-open" data-focus="${r.no}">${body}</button>`
      + `<button class="icon-btn rec-act" data-edit="${r.uid}" aria-label="${no} の名前">${PEN}</button>`
      + `<button class="icon-btn recent-remove rec-act" data-delete="${r.no}" aria-label="${no} を消す">${TRASH}</button></div>`;
  }

  render(): void {
    this.mark();
    const panel = el('records-panel');
    if (panel.classList.contains('hidden')) return;
    const list = this.host.records();
    if (this.picked) {
      // 選んでいるあいだに、ほかの窓で消えた記録があれば外す
      const here = new Set(list.map((r) => r.uid!));
      for (const uid of this.picked) if (!here.has(uid)) this.picked.delete(uid);
      if (list.length === 0) this.picked = null;
    }
    const view = this.saved ? 'saved' : this.picked ? 'pick' : 'list';
    panel.dataset.view = view;
    // 一覧の中身が入れ替わったら、いちばん上から見せる（選び始め・やめたときは、見ていた所のまま）
    const page = this.saved ? `saved ${this.saved.doc?.id ?? ''}` : 'list';
    if (page !== this.page) panel.querySelector('.sheet-body')!.scrollTop = 0;
    this.page = page;
    el('rec-tools').classList.toggle('hidden', view !== 'list');
    el('rec-foot').classList.toggle('hidden', view !== 'pick');
    el('rec-end').classList.toggle('hidden', view !== 'list' || list.length === 0);
    el('rec-kept').classList.toggle('hidden', view === 'pick' || (view === 'list' ? list.length === 0 : this.saved!.doc !== null || (this.saved!.list?.length ?? 0) === 0));
    el('rec-pick').classList.toggle('hidden', view === 'saved' || list.length === 0);
    el('rec-share').classList.toggle('hidden', view !== 'list' || list.length === 0);
    el('rec-pick').textContent = view !== 'pick' ? '選ぶ' : this.picked!.size === list.length ? 'すべて外す' : 'すべて選ぶ';
    el('btn-records-close').textContent = view === 'pick' ? 'やめる' : view === 'saved' ? '戻る' : '閉じる';
    this.renderAlert();
    if (this.saved) {
      this.renderSaved();
      return;
    }
    if (view === 'list') el('rec-title').textContent = '計測の記録';
    el('records-summary').textContent = list.length === 0 ? '' : `${list.length} 件${list.length >= RECORDS_MAX ? '（上限）' : ''}・押すとその場所を表示`;
    const badges = el('btn-records-badges');
    badges.setAttribute('aria-pressed', String(this.host.badges()));
    badges.classList.toggle('on', this.host.badges());
    (el('btn-records-copy') as HTMLButtonElement).disabled = list.length === 0;
    const rows = list.map((r) => this.row(r));
    if (this.removed && !this.picked) {
      const g = this.removed.list;
      rows.splice(Math.min(this.removed.at, rows.length), 0, '<div class="recent-row recent-undo"><div class="recent-open">'
        + `<span class="recent-name">${g.length === 1 ? esc(this.title(g[0])) : `${g.length} 件`}</span>`
        + '<span class="recent-meta">消しました（一覧を閉じるまで戻せます）</span></div><button class="chip small" data-undo>元に戻す</button></div>');
    }
    if (this.taken && !this.picked) {
      rows.unshift(`<div class="recent-row recent-undo rec-taken" role="status"><div class="recent-open"><span class="recent-name">${esc(this.taken.text)}</span>`
        + '<span class="recent-meta">一覧を閉じるまで、まとめて元に戻せます</span></div><button class="chip small" data-untake>元に戻す</button></div>');
    }
    el('records-list').innerHTML = rows.length > 0 ? rows.join('') : '<p class="sub">記録はありません。計測の値の横の「記録」を押すと、ここに残ります</p>';
    if (this.picked) this.renderSum(list.filter((r) => this.picked!.has(r.uid!)));
  }

  private renderSum(list: LiveRecord[]): void {
    const { sums, angles } = sumRecords(list as SavedRecord[]);
    const parts = sums.map((s) => `<span class="rec-sum-item">${MODE_NAME[s.mode]}<span class="rec-sum-n">（${s.count}）</span><b>${s.text}</b></span>`);
    if (angles > 0) parts.push(`<span class="rec-sum-item sub">角度（${angles}）は合計なし</span>`);
    if (sums.some((s) => s.rounded)) parts.push('<span class="rec-sum-item sub">合計は丸め前の値で計算</span>');
    // 単位・縮尺の違う記録（DXF）は、そのまま足すと意味のない合計になるので知らせる（JWW の縮尺の違いは、値に入っている）
    if (sums.length > 0 && new Set(list.filter((r) => r.unit !== undefined && r.mode !== 'angle').map((r) => r.unit)).size > 1) parts.push('<span class="rec-sum-item sub rec-sum-warn">⚠ 単位・縮尺の違う記録が入っています</span>');
    el('rec-title').textContent = list.length === 0 ? '記録を選ぶ' : `${list.length} 件を選択`;
    el('rec-sum').innerHTML = list.length === 0 ? '<span class="sub">押した記録を合計・コピー・消去できます</span>' : parts.join('');
    for (const id of ['rec-pick-copy', 'rec-pick-del']) (el(id) as HTMLButtonElement).disabled = list.length === 0;
  }

  /** 上のバーの「記録 N」に、残せていないときだけ印を付ける */
  private mark(): void {
    const s = this.session.state();
    // 消したことを残せていないときも（消した記録が次に戻ってくるので）知らせる。1 件も無くても、そのあいだだけボタンを出す
    const n = this.host.records().length;
    const bad = this.session.heldOthers() || ((n > 0 || this.session.dirty()) && (s === 'failed' || s === 'unread' || s === 'blocked'));
    el('btn-records').classList.toggle('rec-bad', bad);
    el('btn-records').classList.toggle('hidden', n === 0 && !bad);
  }

  private renderAlert(): void {
    const box = el('rec-alert');
    const s = this.session.state();
    const others = this.session.heldOthers() ? '⚠ 前に開いた図面の計測の記録を、まだ端末に残せていません（空き容量をご確認ください）。アプリを閉じるまでは覚えています' : '';
    let text = others;
    let retry = others !== '';
    if (!this.saved) {
      if (s === 'failed') [text, retry] = ['⚠ 最後の変更を端末に残せていません（空き容量をご確認ください）。このままアプリを閉じると、前に残した内容に戻ります', true];
      else if (s === 'unread') [text, retry] = ['⚠ 前の記録を読み出せませんでした。前の記録は消していません', true];
      else if (s === 'blocked') [text, retry] = ['⚠ 新しい版のアプリで残した記録があるため、この版では残せません。別の図面を開くと消えます', false];
      else if (s === undefined && this.host.records().length > 0) [text, retry] = ['⚠ この図面の記録は端末に残せません。別の図面を開くと消えます', false];
    }
    box.classList.toggle('hidden', text === '');
    box.innerHTML = text === '' ? '' : `<span>${text}</span>${retry ? '<button class="chip small" data-retry>もう一度</button>' : ''}`;
  }

  // ---------- 残した計測の記録（図面ごと） ----------

  /** 「図面を開く」の一覧のいちばん下に、残した記録への入口を出す（あるときだけ） */
  async renderEntry(): Promise<void> {
    const list = await this.session.list().catch(() => null);
    if (list) this.docs = list.length;
    el('rec-saved').classList.toggle('hidden', !list || list.length === 0);
    el('rec-saved-n').textContent = list ? `図面 ${list.length} 枚 ›` : '';
  }

  private async openSaved(): Promise<void> {
    this.saved = { list: await this.session.list().catch(() => null), doc: null };
    this.host.openSheet('records-panel');
    this.render();
  }

  private async openSavedDoc(id: string): Promise<void> {
    const r = await this.session.peek(id).catch(() => null);
    if (!this.saved) return;
    if (r?.kind !== 'ok') {
      this.host.hint('この記録は読み出せませんでした');
      return;
    }
    this.saved.doc = r.doc;
    this.render();
    if (r.dropped > 0) this.host.hint(`読めない記録が ${r.dropped} 件あり、一覧には出していません（消さずに取ってあります）`, 8000);
  }

  private dropSaved(id: string): void {
    const d = this.saved?.list?.find((x) => x.id === id);
    if (!d) return;
    this.host.confirm({ title: `「${d.name}」の記録（${d.count} 件）を消しますか？`, text: '元に戻せません。図面と、ほかの図面の記録は消えません。', ok: '消す' }, () => void (async () => {
      try {
        await this.session.drop(id);
      } catch {
        this.host.hint('消せませんでした。もう一度お試しください');
      }
      const list = await this.session.list().catch(() => null);
      if (this.saved) this.saved = { list, doc: null };
      if (list) this.docs = list.length;
      this.render();
    })());
  }

  private renderSaved(): void {
    const s = this.saved!;
    const here = this.session.id;
    if (s.doc) {
      const d = s.doc;
      el('rec-title').textContent = d.name;
      const marks = marksOf(d.records);
      const now = d.id === here;
      const canOpen = !now && d.recent !== null && this.host.recentKeys().includes(d.recent);
      el('records-list').innerHTML = `<div class="rec-doc-acts">${copyButton(`id="rec-doc-copy" class="chip small rec-copy${this.copied?.id === 'rec-doc-copy' ? ' done' : ''}" data-copy-doc`)}${canOpen ? `<button class="chip small" data-recent="${esc(d.recent!)}">この図面を開く</button>` : ''}`
        + `<span class="sub">${now ? '表示中の図面' : canOpen ? '' : '図面は端末に残っていません。同じ図面を開くと、図面の上に戻ります'}</span><span class="sub">図面の大きさ ${d.size >= 1048576 ? `${(d.size / 1048576).toFixed(1)}MB` : `${Math.max(1, Math.round(d.size / 1024))}KB`}</span></div>`
        + d.records.map((r) => `<div class="recent-row record-row"><div class="recent-open">${rowBody(r, marks)}</div></div>`).join('');
      return;
    }
    el('rec-title').textContent = '残した計測の記録';
    if (!s.list) {
      el('records-list').innerHTML = '<p class="sub">残した記録を読み出せませんでした。記録は消していません。少し待ってから開き直してください</p>';
      return;
    }
    const names = new Map<string, number>();
    for (const d of s.list) names.set(d.name, (names.get(d.name) ?? 0) + 1);
    el('records-list').innerHTML = s.list.length === 0 ? '<p class="sub">残した記録はありません</p>' : s.list.map((d) => {
      const now = d.id === here;
      const meta = [`${d.count} 件`, now ? '表示中' : '', names.get(d.name)! > 1 ? '同じ名前の別の図面あり' : ''].filter((x) => x);
      return `<div class="recent-row${now ? ' current' : ''}"><button class="recent-open" data-drawing="${d.id}"><span class="recent-name">${esc(d.name)}</span>`
        + `<span class="rec-doc-when">${dateTime(d.lastAt)}　<span class="rec-doc-label">${esc(d.label)}</span></span><span class="recent-meta">${esc(meta.join('・'))}</span></button>`
        + `<button class="icon-btn recent-remove rec-act" data-drop="${d.id}" aria-label="${esc(d.name)} の記録を消す">${TRASH}</button></div>`;
    }).join('');
  }
}
