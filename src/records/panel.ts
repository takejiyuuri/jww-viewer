/**
 * 計測の記録を端末に残す試作の、画面との受け渡しと「計測の記録」の一覧（既定は切。index.ts の REC_STORE が入のときだけ読み込む）。
 * 今の一覧（main.ts の renderRecords）の代わりに出す。ふだんの「測る → 記録」の操作は変えない
 */
import './panel.css';
import type { MeasureMode, MeasurePoint } from '../measure/measure.ts';
import type { OriginMemory } from '../ruishin/memory.ts';
import { isNative } from '../native.ts';
import {
  MODE_NAME, NAME_MAX, RECORDS_MAX, cleanName, emptyDoc, mergeRecords, newOrigins, newUid, shiftOrigins, shiftPoints, sumRecords,
  type DocSummary, type RecordDoc, type SavedRecord,
} from './doc.ts';
import { drawingId } from './identity.ts';
import { FileRecordStore, nativeFiles } from './filestore.ts';
import { RecordKeeper } from './keeper.ts';
import type { RecordStore } from './store.ts';
import { WebRecordStore } from './webstore.ts';

/** 画面の側（main.ts）の記録。残すための欄は、この試作が入のときだけ付く */
export interface LiveRecord {
  no: number;
  mode: MeasureMode;
  value: string;
  detail: string;
  points: MeasurePoint[];
  scale: number;
  fixedScale: boolean;
  scaleText: string;
  color: string;
  height: number;
  time: number;
  outside?: boolean;
  uid?: string;
  name?: string;
  raw?: number;
}

/** 画面の側にしてもらうこと */
export interface PanelHost {
  records(): LiveRecord[];
  setRecords(list: LiveRecord[], nextNo: number): void;
  nextNo(): number;
  focusNo(): number | null;
  /** 図面のその記録の所へ動く（一覧で押したとき） */
  focus(no: number): void;
  origins(): OriginMemory[];
  /** 前に残した起点の覚えを、いまの覚えより古いものとして足す */
  addOrigins(list: OriginMemory[]): void;
  /** 開いたときに寄せた量（JWW は今は寄せていないので undefined） */
  shift(): [number, number] | undefined;
  /** DXF の単位と縮尺（DXF でなければ null）。chosen：今回この図面を開いてから、利用者が自分で選んだ */
  dxf(): { unit: number | null; scale: number; chosen: boolean } | null;
  setDxf(unit: number | null, scale: number): void;
  /** 単位と縮尺の言い方（「m・1/100」） */
  dxfLabel(unit: number | null, scale: number): string;
  /** その点が、いま表示している図形の上にあるか */
  shown(points: MeasurePoint[][]): boolean[];
  /** 丸める前の値 */
  raw(r: LiveRecord): number;
  drawingName(): string;
  badges(): boolean;
  toggleBadges(): void;
  copy(text: string, message: string): void;
  hint(text: string, ms?: number): void;
  confirm(text: { title: string; text: string; ok: string }, action: () => void): void;
  openSheet(id: 'records-panel' | 'files-panel' | null): void;
  openRecent(key: string): void;
  recentKeys(): string[];
}

const el = (id: string): HTMLElement => document.getElementById(id)!;
const esc = (s: string): string => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!));
const pad = (n: number): string => String(n).padStart(2, '0');

/** 年月日と時刻 */
function dateTime(t: number): string {
  const d = new Date(t);
  return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()} ${d.getHours()}:${pad(d.getMinutes())}`;
}

/** 時刻。きょうの記録は時刻だけ、前の日の記録は日付も、前の年なら年も */
function when(t: number): string {
  const d = new Date(t);
  const now = new Date();
  const full = dateTime(t);
  if (d.getFullYear() !== now.getFullYear()) return full;
  return d.toDateString() === now.toDateString() ? full.slice(full.indexOf(' ') + 1) : full.slice(full.indexOf('/') + 1);
}

/** 記録がどこまで残るか（言い切らない） */
const KEPT = isNative
  ? '記録は、この iPhone・iPad のアプリの中に残ります。アプリを消すと記録も消えます。大事な値は「コピー」で控えてください'
  : '記録は、このブラウザの中だけに残ります。ブラウザのデータを消したとき、長期間利用しなかったとき、空き容量が不足したときなどに、消えることがあります。大事な値は『コピー』で控えてください';

function circled(n: number): string {
  if (n >= 1 && n <= 20) return String.fromCharCode(0x2460 + n - 1);
  if (n >= 21 && n <= 35) return String.fromCharCode(0x3251 + n - 21);
  if (n >= 36 && n <= 50) return String.fromCharCode(0x32b1 + n - 36);
  return `(${n})`;
}

function lineOf(r: Pick<LiveRecord, 'no' | 'mode' | 'name' | 'value' | 'detail' | 'scaleText' | 'outside'>): string {
  const scale = r.mode === 'angle' ? '' : r.scaleText;
  const detail = r.detail ? `（${r.detail}）` : scale ? ' ' : '';
  return `${circled(r.no)} ${r.name ? `${r.name}　` : ''}${MODE_NAME[r.mode]} ${r.value}${detail}${scale}${r.outside ? '（表示していない図形の計測）' : ''}`;
}

type RowHtml = { html: string; edit?: boolean };

export class RecordsPanel {
  readonly max = RECORDS_MAX;
  private readonly host: PanelHost;
  private store: RecordStore | null = null;
  private keeper: RecordKeeper | null = null;
  private readonly ready: Promise<void>;
  /** いま開いている図面（指紋がまだなら null） */
  private cur: { id: string; name: string; size: number; recent: string | null } | null = null;
  private opened = 0;
  /** 選んでいる記録（選んでいないときは null） */
  private picked: Set<string> | null = null;
  /** 消した直後の記録（一覧を閉じるまで戻せる） */
  private removed: { list: LiveRecord[]; at: number } | null = null;
  /** 同じ名前で中身が違う図面の記録の数（あれば一覧に案内を出す） */
  private others = 0;
  /** 保存した記録の一覧を見ているときの中身。null なら今の図面の記録 */
  private saved: { list: DocSummary[]; doc: RecordDoc | null } | null = null;
  /** 記録した直後の「名前を付ける」の相手 */
  private offered: string | null = null;
  /** 名前の窓を開いている記録 */
  private naming: string | null = null;
  /** 端末に残っている起点と DXF の縮尺（変わったときだけ書く） */
  private keptView = '';
  /** 一覧にいま出しているもの（記録・残した図面の一覧・1 枚の中身） */
  private page = '';

  constructor(host: PanelHost, store?: RecordStore) {
    this.host = host;
    this.ready = (async () => {
      this.store = store ?? (isNative ? new FileRecordStore(await nativeFiles()) : new WebRecordStore());
      this.keeper = new RecordKeeper(this.store, (id, state) => {
        if (id === this.cur?.id) this.render();
        this.mark();
        // 別の図面へ移ったあとで残せなかったとき。書けるまで持ち続けて、アプリに戻ったときなどに書き直す
        if (id !== this.cur?.id && (state === 'failed' || state === 'unread') && this.keeper!.dirty(id)) this.host.hint('前の図面の計測の記録を、まだ端末に残せていません（空き容量をご確認ください）', 8000);
      });
    })();
    this.build();
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') void this.retry();
      else void this.keeper?.flush();
    });
    window.addEventListener('pagehide', () => void this.keeper?.flush());
  }

  // ---------- 開く・残す ----------

  /** 図面の中身の指紋（解析の作業場へ中身を渡す前に呼ぶ） */
  identify(buffer: ArrayBuffer, cancelled: () => boolean): Promise<string | null> {
    return drawingId(buffer, cancelled).catch(() => null);
  }

  /** 図面を表示した。前の記録を読み、あれば戻す */
  async open(id: string | null, name: string, size: number, recent: string | null): Promise<void> {
    const seq = ++this.opened;
    this.cur = id ? { id, name, size, recent } : null;
    this.picked = null;
    this.removed = null;
    this.saved = null;
    this.others = 0;
    this.keptView = '';
    const before = this.view();
    await this.ready;
    if (!this.cur || seq !== this.opened) return;
    const cur = this.cur;
    let r;
    let clash = false;
    try {
      r = await this.keeper!.load(cur.id);
    } catch {
      if (seq === this.opened) this.host.hint('前の計測の記録を読み出せませんでした。記録はそのまま残っています（あとで読み直します）', 6000);
      return;
    }
    if (seq !== this.opened) return;
    if (r.kind === 'newer') {
      this.host.hint('この図面の記録は新しい版のアプリで残したものなので、この版では読めません（消していません）', 8000);
    } else if (r.kind === 'broken') {
      this.host.hint('この図面の前の記録はこわれていて読めませんでした。新しい記録はこれまでどおり残します', 8000);
    } else if (r.kind === 'ok') {
      clash = this.restore(r.doc, r.recovered);
    }
    // 読むあいだに起点・縮尺を変えていたら（戻した分は別として）ここで残す
    const now = this.view();
    // DXF の単位・縮尺を、読むあいだに利用者が選んでいたら、戻さずに、選んだほうを残す
    this.keptView = r.kind === 'none' || r.kind === 'broken' || clash ? before : now;
    if (this.keptView !== now || clash) this.changed([]);
    const list = await this.store!.list().catch(() => []);
    if (seq !== this.opened) return;
    this.others = list.filter((d) => d.id !== cur.id && d.name === cur.name).length;
    if (r.kind === 'none' && this.others > 0) {
      this.host.hint('同じ名前で中身の違う図面の記録があります。いまの図面には出していません（「ファイル」の「残した計測の記録」で見られます）', 8000);
    }
    this.render();
  }

  /** 前の記録・起点・DXF の単位と縮尺を戻して知らせる。単位・縮尺が今回選んだものと違い、戻さなかったら true */
  private restore(doc: RecordDoc, recovered: boolean): boolean {
    const h = this.host;
    const dxf = h.dxf();
    let clash = false;
    let dxfPart = '';
    if (dxf && doc.dxfScale !== null) {
      const label = h.dxfLabel(doc.dxfUnit, doc.dxfScale);
      const differs = dxf.unit !== doc.dxfUnit || dxf.scale !== doc.dxfScale;
      // 今回、利用者が自分で選んだものは変えない
      clash = differs && dxf.chosen;
      if (differs && !clash) h.setDxf(doc.dxfUnit, doc.dxfScale);
      // 図面の指定のまま（単位を選ばず 1/1）なら、わざわざ知らせない
      if (!clash && (differs || doc.dxfUnit !== null || doc.dxfScale !== 1)) dxfPart = `計測の単位・縮尺（${label}）`;
    }
    const shift = h.shift();
    const live = doc.records.map((r): LiveRecord => ({ ...r, points: shiftPoints(r.points, shift, -1) }));
    const ok = h.shown(live.map((r) => r.points));
    live.forEach((r, i) => { r.outside = !ok[i]; });
    // 読み終えるまでに記録したもの（あれば）を後ろに足す
    const fresh = h.records();
    const m = mergeRecords(live as SavedRecord[], fresh as SavedRecord[], doc.nextNo);
    const extra = m.records.length - live.length;
    h.setRecords(m.records as LiveRecord[], m.nextNo);
    const old = newOrigins(shiftOrigins(doc.origins, shift, -1), h.origins());
    const moved = old.filter((o) => o.origin).length;
    if (old.length > 0) h.addOrigins(old);
    const here = new Set(fresh.map((r) => r.uid));
    const back = live.filter((r) => !here.has(r.uid)).length;
    if (extra > 0) this.changed(m.records.slice(live.length).map((r) => r.uid));
    const parts = [back > 0 ? `前回の計測の記録 ${back} 件` : '', moved > 0 ? '動かした起点' : '', dxfPart].filter((t) => t);
    const kept = clash ? `単位・縮尺は、いま選んだ ${h.dxfLabel(dxf!.unit, dxf!.scale)} のままです（前回は ${h.dxfLabel(doc.dxfUnit, doc.dxfScale!)}）` : '';
    if (parts.length > 0 || kept) {
      const back = parts.length > 0 ? `${parts.join('と')}を戻しました${recovered ? '（前回、保存の途中で終わったため、最後の 1 回の変更が入っていないことや、消した記録が戻っていることがあります）' : ''}` : '';
      h.hint([back, kept].filter((t) => t).join('。'), recovered || kept ? 8000 : dxfPart ? 6000 : 4000);
    }
    return clash;
  }

  private doc(): RecordDoc | null {
    if (!this.cur) return null;
    const h = this.host;
    const shift = h.shift();
    const dxf = h.dxf();
    return {
      ...emptyDoc(this.cur.id, this.cur.name, this.cur.size, this.cur.recent),
      savedAt: Date.now(), nextNo: h.nextNo(), dxfUnit: dxf?.unit ?? null, dxfScale: dxf?.scale ?? null,
      records: h.records().map((r): SavedRecord => ({
        uid: r.uid!, no: r.no, mode: r.mode, name: r.name ?? '', value: r.value, detail: r.detail, raw: r.raw ?? h.raw(r),
        points: shiftPoints(r.points, shift, 1).map((p) => ({ x: p.x, y: p.y, glayer: p.glayer, kind: p.kind, scale: p.scale })),
        scale: r.scale, fixedScale: r.fixedScale, scaleText: r.scaleText, color: r.color, height: r.height, time: r.time,
        ...(r.outside ? { outside: true } : {}),
      })),
      origins: shiftOrigins(h.origins(), shift, 1),
    };
  }

  /** 変わった分を端末に残す */
  private changed(put: Iterable<string>, del: Iterable<string> = []): void {
    const d = this.doc();
    if (d) {
      if (this.keptView !== '') this.keptView = this.view();
      this.keeper?.save(d, put, del);
    }
    this.render();
  }

  /** 起点・DXF の縮尺が変わった */
  touched(): void {
    // 読み終えるまでは見ない（読み終えたら restore のあとで比べる）。列を作り直しただけなら書かない
    if (this.cur && this.keptView !== '' && this.view() !== this.keptView) this.changed([]);
  }

  /** 起点と DXF の縮尺（記録とは別に、変わったかどうかを比べるもの） */
  private view(): string {
    const dxf = this.host.dxf();
    return JSON.stringify([this.host.origins().map((o) => [o.offset, o.spans.length, o.origin, o.seq]), dxf?.unit ?? null, dxf?.scale ?? null]);
  }

  /**
   * 別の図面を開いたら、いまの記録はどうなるか。
   * safe：端末に入っている（読んでいる・書いている途中も、終わりしだい入る）
   * held：残せていないが、アプリを閉じるまでは覚えていて、書けるようになったら残す
   * lost：残す先がないので消える
   */
  fate(): 'safe' | 'held' | 'lost' {
    if (this.host.records().length === 0) return 'safe';
    const s = this.cur ? this.keeper?.state(this.cur.id) : undefined;
    if (s === 'failed' || s === 'unread') return 'held';
    return s === 'saved' || s === 'saving' || s === 'loading' ? 'safe' : 'lost';
  }

  /** 図面を画面から外した。このあと画面の記録・起点が空になっても、端末に残した分は変えない */
  leave(): void {
    this.opened++;
    this.cur = null;
    this.keptView = '';
    this.picked = null;
    this.removed = null;
  }

  private async retry(): Promise<void> {
    if (!this.keeper) return;
    if (this.cur && this.keeper.state(this.cur.id) === 'unread') await this.open(this.cur.id, this.cur.name, this.cur.size, this.cur.recent);
    else await this.keeper.flush();
  }

  /** いまの記録を全部書き直す（検査用） */
  touchAll(): void {
    this.changed(this.host.records().map((r) => r.uid!));
  }

  /** 書き終わるのを待つ（検査用） */
  async idle(): Promise<void> {
    await this.ready;
    await this.keeper!.flush();
  }

  // ---------- 記録する・消す・名前 ----------

  /** 記録した直後 */
  added(r: LiveRecord): void {
    r.uid = newUid();
    r.name = '';
    r.raw = this.host.raw(r);
    this.removed = null;
    this.changed([r.uid]);
    this.offerName(r);
  }

  /** 計測のパネルの「元に戻す」と同じ段に、次の点を置くまで「名前」を出す（付けなくてよい） */
  private offerName(r: LiveRecord): void {
    this.offered = r.uid!;
    el('rec-named-main').textContent = `${circled(r.no)} ${MODE_NAME[r.mode]} ${r.value}`;
    // パネルは記録して少したつと縮むので、出しておくあいだは縮めない
    el('readout').classList.add('rec-named');
  }

  /** 次の点を置いた・別の操作をした */
  endOffer(): void {
    el('readout').classList.remove('rec-named');
    this.offered = null;
  }

  /** 記録を消す。元に戻せるので聞かないが、どこから押しても、この図面の記録が 1 件も残らなくなるときだけは確かめる */
  private remove(uids: ReadonlySet<string>): void {
    const h = this.host;
    const list = h.records();
    const n = list.filter((r) => uids.has(r.uid!)).length;
    if (n === 0) return;
    if (n < list.length) {
      this.drop(uids);
      return;
    }
    h.confirm({
      title: n === 1 ? `最後の記録（${circled(list[0].no)} ${MODE_NAME[list[0].mode]} ${list[0].value}）を消しますか？` : `この図面の記録（${n} 件）をすべて消しますか？`,
      text: '一覧を閉じるまでは元に戻せます。閉じると戻せません。ほかの図面の記録は消えません。',
      ok: '消す',
    }, () => this.drop(uids));
  }

  private drop(uids: ReadonlySet<string>): void {
    const h = this.host;
    const list = h.records();
    const gone = list.filter((r) => uids.has(r.uid!));
    if (gone.length === 0) return;
    this.picked = null;
    this.removed = { list: gone, at: list.indexOf(gone[0]) };
    const rest = list.filter((r) => !uids.has(r.uid!));
    // 元に戻したときに番号が重ならないよう、番号の続きは、一覧を閉じるまで戻さない
    h.setRecords(rest, h.nextNo());
    this.changed([], gone.map((r) => r.uid!));
  }

  private undo(): void {
    const r = this.removed;
    if (!r) return;
    this.removed = null;
    const h = this.host;
    h.setRecords([...h.records(), ...r.list].sort((a, b) => a.no - b.no), h.nextNo());
    this.changed(r.list.map((x) => x.uid!));
  }

  private rename(uid: string, name: string): void {
    const h = this.host;
    const list = h.records().map((r) => (r.uid === uid ? { ...r, name: cleanName(name) } : r));
    h.setRecords(list, h.nextNo());
    this.changed([uid]);
  }

  private openName(uid: string): void {
    const r = this.host.records().find((x) => x.uid === uid);
    if (!r) return;
    this.naming = uid;
    el('rec-name-title').textContent = `${circled(r.no)} ${MODE_NAME[r.mode]} ${r.value}`;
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
    this.endOffer();
    this.naming = null;
    if (accept && uid) this.rename(uid, input.value);
  }

  // ---------- 一覧 ----------

  /** コピーする文 */
  copyText(list: readonly LiveRecord[], withSum: boolean): string {
    const lines = [`${this.host.drawingName()} 計測の記録`, ...list.map(lineOf)];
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
      + '<button id="rec-pick" class="chip">選ぶ</button><button id="rec-close" class="chip">閉じる</button></span>';
    panel.querySelector('.sheet-body')!.innerHTML = '<div id="rec-tools" class="sheet-toolbar"><div id="rec-sub" class="sub"></div><div class="section-actions">'
      + '<button id="rec-copy" class="chip small">コピー</button>'
      + '<button id="rec-badges" class="chip small toggle" aria-pressed="true"><span class="tgl" aria-hidden="true"></span>札を表示</button></div></div>'
      + '<div id="rec-alert" class="rec-alert hidden" role="status"></div><div id="rec-list" class="recent-list"></div>'
      + '<div id="rec-end" class="rec-end"><button id="rec-clear" class="chip small danger">この図面の記録をすべて消す</button></div>'
      + `<p id="rec-kept" class="sub rec-kept">${KEPT}</p>`;
    // 選んでいるあいだの合計と操作は、親指の届く下の端に置いたままにする（一覧だけが動く）
    panel.insertAdjacentHTML('beforeend', '<div id="rec-foot" class="rec-foot hidden"><div id="rec-sum" class="rec-sum" aria-live="polite"></div>'
      + '<div class="rec-foot-acts"><button id="rec-pick-copy" class="pill">コピー</button><button id="rec-pick-del" class="pill danger-fill">消す</button></div></div>');
    el('readout').querySelector('.readout-top')!.insertAdjacentHTML('afterend', '<div class="readout-undo rec-named-row"><div class="undo-text">'
      + '<span id="rec-named-main" class="undo-main"></span><span class="undo-sub">記録しました</span></div>'
      + '<button id="rec-named-btn" class="pill restore-btn">名前を付ける</button></div>');
    el('height-dialog').insertAdjacentHTML('afterend', '<div id="rec-name-dialog" class="dialog-wrap hidden"><div class="dialog" role="dialog" aria-modal="true" aria-labelledby="rec-name-title">'
      + '<div id="rec-name-title" class="dialog-title"></div><div class="sub">名前（付けなくてもかまいません）</div>'
      + `<label class="dialog-input rec-name-input"><input id="rec-name-input" type="text" enterkeyhint="done" autocomplete="off" maxlength="${NAME_MAX * 2}" aria-label="記録の名前"><span id="rec-name-count"></span></label>`
      + '<div id="rec-name-chips" class="rec-name-chips"></div>'
      + '<div class="dialog-actions"><button id="rec-name-cancel" class="pill">やめる</button><button id="rec-name-ok" class="pill on">決定</button></div></div></div>');
    el('recent-list').insertAdjacentHTML('afterend', '<button id="rec-saved" class="rec-saved hidden"><span>残した計測の記録</span><span class="sub" id="rec-saved-n"></span></button>');

    const on = (id: string, fn: () => void): void => el(id).addEventListener('click', fn);
    on('rec-close', () => (this.saved || this.picked ? this.back() : this.host.openSheet(null)));
    on('rec-pick', () => {
      if (!this.picked) this.picked = new Set();
      else {
        // 「すべて選ぶ」。すべて選んであれば外す
        const all = this.host.records().map((r) => r.uid!);
        this.picked = this.picked.size === all.length ? new Set() : new Set(all);
      }
      this.removed = null;
      this.render();
    });
    on('rec-copy', () => {
      const list = this.host.records();
      this.host.copy(this.copyText(list, false), `${list.length} 件の記録をコピーしました`);
    });
    on('rec-badges', () => this.host.toggleBadges());
    on('rec-clear', () => this.remove(new Set(this.host.records().map((r) => r.uid!))));
    on('rec-pick-copy', () => {
      const list = this.host.records().filter((r) => this.picked?.has(r.uid!));
      if (list.length > 0) this.host.copy(this.copyText(list, true), `${list.length} 件と合計をコピーしました`);
    });
    on('rec-pick-del', () => {
      const uids = this.picked;
      if (uids && uids.size > 0) this.remove(uids);
    });
    on('rec-named-btn', () => { if (this.offered) this.openName(this.offered); });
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
      if ((e.target as HTMLElement).closest('[data-retry]')) void this.retry();
    });
    on('rec-saved', () => void this.openSaved());
    el('rec-list').addEventListener('click', (e) => this.click(e.target as HTMLElement));
  }

  private click(t: HTMLElement): void {
    const at = (name: string): string | undefined => t.closest<HTMLElement>(`[data-${name}]`)?.dataset[name];
    const uid = at('pick');
    if (uid && this.picked) {
      const on = !this.picked.delete(uid);
      if (on) this.picked.add(uid);
      // 押した行と合計だけを直す（200 件の一覧を毎回書き直さない）
      const row = t.closest<HTMLElement>('[data-pick]')!;
      row.classList.toggle('on', on);
      row.setAttribute('aria-checked', String(on));
      const list = this.host.records();
      el('rec-pick').textContent = this.picked.size === list.length ? 'すべて外す' : 'すべて選ぶ';
      this.renderSum(list.filter((r) => this.picked!.has(r.uid!)));
      return;
    }
    const edit = at('edit');
    const del = at('del');
    const drawing = at('drawing');
    const drop = at('drop');
    const open = at('recent');
    const focus = at('focus');
    if (t.closest('[data-undo]')) this.undo();
    else if (focus) this.host.focus(Number(focus));
    else if (edit) this.openName(edit);
    else if (del) this.remove(new Set([del]));
    else if (drop) this.dropSaved(drop);
    else if (drawing) void this.openSavedDoc(drawing);
    else if (open) this.host.openRecent(open);
    else if (t.closest('[data-copy-doc]') && this.saved?.doc) {
      const d = this.saved.doc;
      this.host.copy([`${d.name} 計測の記録`, ...d.records.map(lineOf)].join('\n'), `${d.records.length} 件の記録をコピーしました`);
    }
  }

  /** 一覧を閉じた */
  closed(): void {
    this.picked = null;
    this.saved = null;
    if (this.removed) {
      this.removed = null;
      // すべて消してあれば、次の記録は ① から（これまでと同じ）
      if (this.host.records().length === 0) this.host.setRecords([], 1);
    }
  }

  private back(): void {
    if (this.saved?.doc) this.saved.doc = null;
    else if (this.saved) {
      this.saved = null;
      this.host.openSheet('files-panel');
      return;
    }
    this.picked = null;
    this.render();
  }

  private row(r: LiveRecord): RowHtml {
    const no = circled(r.no);
    const name = r.name ? `<span class="rec-name">${esc(r.name)}</span>` : '';
    const meta = [r.outside ? '表示していない図形の計測' : '', r.detail, r.mode === 'angle' ? '' : r.scaleText, when(r.time)].filter((x) => x !== '');
    const body = `<span class="recent-name"><span class="record-no">${no}</span>${name}<span class="rec-value">${MODE_NAME[r.mode]} ${esc(r.value)}</span></span><span class="recent-meta">${esc(meta.join('・'))}</span>`;
    if (this.picked) {
      const on = this.picked.has(r.uid!);
      return { html: `<button class="recent-row record-row rec-pick-row${on ? ' on' : ''}" data-pick="${r.uid}" role="checkbox" aria-checked="${on}"><span class="rec-check" aria-hidden="true"></span><span class="recent-open">${body}</span></button>` };
    }
    return {
      html: `<div class="recent-row record-row${r.no === this.host.focusNo() ? ' current' : ''}"><button class="recent-open" data-focus="${r.no}">${body}</button>`
        + `<button class="icon-btn rec-act" data-edit="${r.uid}" aria-label="${no} の名前"><svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 20h4L19 9l-4-4L4 16zM13 7l4 4"/></svg></button>`
        + `<button class="icon-btn recent-remove rec-act" data-del="${r.uid}" aria-label="${no} を消す">×</button></div>`,
    };
  }

  render(): void {
    this.mark();
    if (el('records-panel').classList.contains('hidden')) return;
    const sum = el('rec-foot');
    const list = this.host.records();
    const view = this.saved ? 'saved' : this.picked ? 'pick' : 'list';
    el('records-panel').dataset.view = view;
    // 一覧の中身が入れ替わったら、いちばん上から見せる（選び始め・やめたときは、見ていた所のまま）
    const page = this.saved ? `saved ${this.saved.doc?.id ?? ''}` : 'list';
    if (page !== this.page) el('records-panel').querySelector('.sheet-body')!.scrollTop = 0;
    this.page = page;
    el('rec-tools').classList.toggle('hidden', view !== 'list');
    sum.classList.toggle('hidden', view !== 'pick');
    el('rec-end').classList.toggle('hidden', view !== 'list' || list.length === 0);
    el('rec-kept').classList.toggle('hidden', view === 'pick' || (view === 'list' ? list.length === 0 : this.saved!.doc !== null || this.saved!.list.length === 0));
    el('rec-pick').classList.toggle('hidden', view === 'saved' || list.length === 0);
    el('rec-pick').textContent = view !== 'pick' ? '選ぶ' : this.picked!.size === list.length ? 'すべて外す' : 'すべて選ぶ';
    el('rec-close').textContent = view === 'pick' ? 'やめる' : view === 'saved' ? '戻る' : '閉じる';
    this.renderAlert(view === 'saved');
    if (this.saved) {
      this.renderSaved();
      return;
    }
    if (view === 'list') el('rec-title').textContent = '計測の記録';
    el('rec-sub').textContent = list.length === 0 ? '' : `${list.length} 件${list.length >= this.max ? `（上限 ${this.max} 件）` : ''}${!this.cur ? '・別の図面を開くと消えます' : this.fate() === 'safe' ? `・この${isNative ? '端末' : 'ブラウザ'}に残ります` : ''}`;
    const badges = el('rec-badges');
    badges.setAttribute('aria-pressed', String(this.host.badges()));
    badges.classList.toggle('on', this.host.badges());
    (el('rec-copy') as HTMLButtonElement).disabled = list.length === 0;
    const rows = list.map((r) => this.row(r).html);
    if (this.removed && !this.picked) {
      const g = this.removed.list;
      rows.splice(Math.min(this.removed.at, rows.length), 0, '<div class="recent-row recent-undo"><div class="recent-open">'
        + `<span class="recent-name">${g.length === 1 ? `${circled(g[0].no)} ${MODE_NAME[g[0].mode]} ${esc(g[0].value)}` : `${g.length} 件`}</span>`
        + '<span class="recent-meta">消しました（一覧を閉じるまで戻せます）</span></div><button class="chip small" data-undo>元に戻す</button></div>');
    }
    el('rec-list').innerHTML = rows.length > 0 ? rows.join('') : '<p class="sub">記録はありません。計測の値の横の「記録」を押すと、ここに残ります</p>';
    if (this.picked) this.renderSum(list.filter((r) => this.picked!.has(r.uid!)));
  }

  private renderSum(list: LiveRecord[]): void {
    const { sums, angles } = sumRecords(list as SavedRecord[]);
    const parts = sums.map((s) => `<span class="rec-sum-item">${MODE_NAME[s.mode]}<span class="rec-sum-n">（${s.count}）</span><b>${s.text}</b></span>`);
    if (angles > 0) parts.push(`<span class="rec-sum-item sub">角度（${angles}）は合計なし</span>`);
    if (sums.some((s) => s.rounded)) parts.push('<span class="rec-sum-item sub">合計は丸め前の値で計算</span>');
    el('rec-title').textContent = list.length === 0 ? '記録を選ぶ' : `${list.length} 件を選択`;
    el('rec-sum').innerHTML = list.length === 0 ? '<span class="sub">押した記録を合計・コピー・消去できます</span>' : parts.join('');
    for (const id of ['rec-pick-copy', 'rec-pick-del']) (el(id) as HTMLButtonElement).disabled = list.length === 0;
  }

  /** 上のバーの「記録 N」に、残せていないときだけ印を付ける */
  mark(): void {
    const s = this.cur ? this.keeper?.state(this.cur.id) : undefined;
    // 消したことを残せていないときも（消した記録が次に戻ってくるので）知らせる。1 件も無くても、そのあいだだけボタンを出す
    const n = this.host.records().length;
    const bad = (this.keeper?.heldOthers(this.cur?.id ?? null) ?? false)
      || ((n > 0 || (this.cur !== null && (this.keeper?.dirty(this.cur.id) ?? false))) && (s === 'failed' || s === 'unread' || s === 'blocked'));
    el('btn-records').classList.toggle('rec-bad', bad);
    el('btn-records').classList.toggle('hidden', n === 0 && !bad);
  }

  private renderAlert(saved: boolean): void {
    const box = el('rec-alert');
    const s = this.cur ? this.keeper?.state(this.cur.id) : undefined;
    const others = this.keeper?.heldOthers(this.cur?.id ?? null) ? '⚠ 前に開いた図面の計測の記録を、まだ端末に残せていません（空き容量をご確認ください）。アプリを閉じるまでは覚えています' : '';
    const text = saved ? others : s === 'failed' ? '⚠ 最後の変更を端末に残せていません（空き容量をご確認ください）。このままアプリを閉じると、前に残した内容に戻ります'
      : s === 'unread' ? '⚠ 前の記録を読み出せませんでした。前の記録は消していません'
        : s === 'blocked' ? '⚠ 新しい版のアプリで残した記録があるため、この版では残せません' : others;
    box.classList.toggle('hidden', text === '');
    box.innerHTML = text === '' ? '' : `<span>${text}</span>${s === 'blocked' && text !== others ? '' : '<button class="chip small" data-retry>もう一度</button>'}`;
  }

  // ---------- 残した計測の記録（図面ごと） ----------

  /** 「図面を開く」の一覧のいちばん下に、残した記録への入口を出す（あるときだけ） */
  async renderEntry(): Promise<void> {
    await this.ready;
    const list = await this.store!.list().catch(() => null);
    el('rec-saved').classList.toggle('hidden', !list || list.length === 0);
    el('rec-saved-n').textContent = list ? `図面 ${list.length} 枚 ›` : '';
  }

  private async openSaved(): Promise<void> {
    await this.ready;
    this.saved = { list: await this.store!.list().catch(() => []), doc: null };
    this.host.openSheet('records-panel');
    this.render();
  }

  private async openSavedDoc(id: string): Promise<void> {
    const r = await this.store!.load(id).catch(() => null);
    if (!this.saved) return;
    if (r?.kind !== 'ok') {
      this.host.hint('この記録は読み出せませんでした');
      return;
    }
    this.saved.doc = r.doc;
    this.render();
  }

  private dropSaved(id: string): void {
    const d = this.saved?.list.find((x) => x.id === id);
    if (!d) return;
    this.host.confirm({ title: `「${d.name}」の記録（${d.count} 件）を消しますか？`, text: '元に戻せません。図面と、ほかの図面の記録は消えません。', ok: '消す' }, () => void (async () => {
      try {
        // いま開いている図面なら、画面の記録も消す
        if (id === this.cur?.id) {
          const uids = this.host.records().map((r) => r.uid!);
          this.host.setRecords([], 1);
          this.changed([], uids);
          await this.keeper!.flush();
        } else {
          await this.store!.remove(id);
        }
      } catch {
        this.host.hint('消せませんでした。もう一度お試しください');
      }
      if (this.saved) this.saved = { list: await this.store!.list().catch(() => []), doc: null };
      this.render();
    })());
  }

  private renderSaved(): void {
    const s = this.saved!;
    const recent = new Set(this.host.recentKeys());
    if (s.doc) {
      const d = s.doc;
      el('rec-title').textContent = d.name;
      const now = d.id === this.cur?.id;
      const canOpen = !now && d.recent !== null && recent.has(d.recent);
      el('rec-list').innerHTML = `<div class="rec-doc-acts"><button class="chip small" data-copy-doc>コピー</button>${canOpen ? `<button class="chip small" data-recent="${esc(d.recent!)}">この図面を開く</button>` : ''}`
        + `<span class="sub">${now ? '表示中の図面' : canOpen ? '' : '図面は端末に残っていません。同じ図面を開くと、図面の上に戻ります'}</span><span class="sub">図面の大きさ ${d.size >= 1048576 ? `${(d.size / 1048576).toFixed(1)}MB` : `${Math.max(1, Math.round(d.size / 1024))}KB`}</span></div>`
        + d.records.map((r) => `<div class="recent-row record-row"><div class="recent-open"><span class="recent-name"><span class="record-no">${circled(r.no)}</span>${r.name ? `<span class="rec-name">${esc(r.name)}</span>` : ''}<span class="rec-value">${MODE_NAME[r.mode]} ${esc(r.value)}</span></span><span class="recent-meta">${esc([r.detail, r.mode === 'angle' ? '' : r.scaleText, when(r.time)].filter((x) => x).join('・'))}</span></div></div>`).join('');
      return;
    }
    el('rec-title').textContent = '残した計測の記録';
    const names = new Map<string, number>();
    for (const d of s.list) names.set(d.name, (names.get(d.name) ?? 0) + 1);
    el('rec-list').innerHTML = s.list.length === 0 ? '<p class="sub">残した記録はありません</p>' : s.list.map((d) => {
      const now = d.id === this.cur?.id;
      const meta = [`${d.count} 件`, now ? '表示中' : '', names.get(d.name)! > 1 ? '同じ名前の別の図面あり' : ''].filter((x) => x);
      return `<div class="recent-row${now ? ' current' : ''}"><button class="recent-open" data-drawing="${d.id}"><span class="recent-name">${esc(d.name)}</span>`
        + `<span class="rec-doc-when">${dateTime(d.lastAt)}　<span class="rec-doc-label">${esc(d.label)}</span></span><span class="recent-meta">${esc(meta.join('・'))}</span></button>`
        + `<button class="icon-btn recent-remove rec-act" data-drop="${d.id}" aria-label="${esc(d.name)} の記録を消す">×</button></div>`;
    }).join('');
  }
}
