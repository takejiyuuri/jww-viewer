/**
 * 近くのミテハカールへ直接送る画面（1.7.0 段階 D、D-255 の画面案 12 場面）。共有のシート（ui.ts）の中身として出す。
 *
 * 守ること：
 * - 頼む文は 1 度に 1 つ。頼んだ操作が済んだら消すか「そのままお待ちください」に変える（段階 C の失敗から）
 * - 自動で進むこと（つなぎ直し・続きから）にはボタンを出さない
 * - いまの道（直接・ルーター経由）は、橋渡しが知らせた実際の道だけを出す。分からない間は出さない
 * - 「相手の画面が閉じています」と言うのは、相手が「休みます」と知らせてから閉じたときだけ。ほかは「途切れた」だけ
 * - 6 桁の見比べ・受け取りの同意・空き容量・図面の指紋・記録の上限の確かめは省かない
 * - 受け取りの同意は 1 回。届いた中身が、先に見せた内容と違うときだけ、段階 B の確かめの画面をもう一度出す
 */
import { PackError, type Pack } from './pack.ts';
import { loadMe } from './people.ts';
import {
  keepText, leftText, offerKinds, readArrival, readOffer, shownName, sizeMB, whyText,
  type NearDeps, type NearEvent, type NearItem, type NearKept, type NearOut, type NearPeer, type NearStatus, type Offer,
} from './near.ts';

/** シートの 1 場面（ui.ts の Page と同じ形） */
export interface NearPage {
  title: string;
  body: string;
  foot?: string;
  close?: string;
  on?: Record<string, (arg: string) => void>;
  leave?: () => void;
  back?: () => void;
}

/** 共有の画面（ui.ts）にしてもらうこと */
export interface NearHost {
  show(p: NearPage, keepScroll?: boolean): void;
  /** シートをしまう（後始末はしない） */
  leave(): void;
  close(): void;
  /** いま出している場面（ほかの場面に替わっていないかを見る） */
  page(): NearPage | null;
  hint(text: string, ms?: number): void;
  notice(text: string, ms: number): void;
  fail(message: string): void;
  confirm(text: { title: string; text: string; ok: string }, action: () => void): void;
  whenDiscardOk(then: () => void): void;
  /** いま開いている図面の指紋 */
  currentId(): string | null;
  /** 端末にある、同じ中身の図面（「最近開いた図面」の鍵）。名前では決めない */
  find(b: { id: string; size: number }): Promise<string | null>;
  openFiles(): void;
  askName(then: () => void): void;
  /** 送りかけの一覧が変わった（渡し方を選ぶ画面を出していれば、書き直す） */
  changed(): void;
  /** 届いた包みを、段階 B の入口へ渡す。consented：受け取ることに、もう同意している */
  arrived(pack: Pack, consented: boolean): Promise<void>;
}

/** 送る品 1 つ（まだファイルにしていない） */
export interface NearPart {
  kind: 'drawing' | 'records';
  name: string;
  note: string;
  data: Blob;
}

const esc = (s: string): string => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!));
const btn = (act: string, label: string, main = false, off = false): string => `<button class="pill${main ? ' on' : ''}" data-act="${act}"${off ? ' disabled' : ''}>${label}</button>`;
const line = (main: string, sub: string, end = '', cls = ''): string => `<div class="share-row${cls}"><div class="share-text"><span class="share-main">${main}</span>${sub ? `<span class="share-sub">${sub}</span>` : ''}</div>${end}</div>`;
const head = (text: string): string => `<div class="recent-caption sub">${text}</div>`;
const note = (text: string): string => `<p class="sub share-note">${text}</p>`;
const ask = (text: string): string => `<p class="near-ask" role="status">${text}</p>`;
const chip = (act: string, arg: string, label: string): string => `<button class="chip small" data-act="${act}" data-arg="${arg}">${label}</button>`;
const kindName = (k: string): string => (k === 'pad' ? 'iPad' : 'iPhone');
const who = (name: string): string => (name === '' ? '相手' : `${esc(name)}さん`);
const byId = (id: string): HTMLElement | null => document.getElementById(id);

/** 運ぶものを、画面に出す 1 行にする（「1階平面図.jww（96.4MB）＋ 記録 12件」） */
function offerLabel(o: Offer | null): string {
  if (!o) return '';
  const name = o.drawing?.name ?? o.records?.name ?? '';
  const d = o.drawing ? `${esc(name)}（${sizeMB(o.drawing.size)}）` : `${esc(name)} の記録`;
  return o.records ? `${d}${o.drawing ? '＋ 記録' : ''} ${o.records.count}件` : d;
}
/** 品の一覧から。読めない形なら空 */
const label = (items: readonly NearItem[]): string => offerLabel(readOffer(items));

const DENIED = ask('近くの端末を探すことが、この端末の設定で許可されていません')
  + note('「設定」アプリ →「アプリ」→「ミテハカール」→「ローカルネットワーク」をオンにしてから、もう一度お試しください。');
const TIPS = note('見つからないときは、次を確かめてください。')
  + note('・相手の画面に「近くから受け取る」が出ている<br>・2 台とも Wi-Fi と Bluetooth が入っている（Wi-Fi は、つながっていなくてもかまいません）<br>・2 台が近くにある');

interface Sending {
  tid: string;
  what: string;
  total: number;
  peer: string;
  /** find：相手を探す・選ぶ／digits：6 桁／wait：相手の返事待ち／go：送っている／done／stopped／restart：最初から送り直すかを聞く */
  stage: 'find' | 'digits' | 'wait' | 'go' | 'done' | 'stopped' | 'restart';
  status: string;
  /** 送り始めたことがあるか（あれば、次からは「続きから」） */
  begun: boolean;
  sent: number;
  left: number | null;
  direct: boolean | null;
  /** 止まっている（つなぎ直し・相手の休み）。進んでいるときと色を変える */
  held: boolean;
  advice: string;
  digits: string;
  why: string;
  resumable: boolean;
  already: boolean;
  /** 相手を自分で選ぶ（1 台だけでも自動で選ばない） */
  manual: boolean;
  slow: boolean;
  /** 渡し方を選ぶ画面へ戻る／最初から用意し直す */
  again: (() => void) | null;
  retry: (() => void) | null;
}

interface Receiving {
  tid: string;
  peer: string;
  stage: 'digits' | 'wait' | 'offer' | 'go' | 'check';
  status: string;
  digits: string;
  offer: Offer | null;
  /** 端末にもうある図面（「最近開いた図面」の鍵） */
  have: string | null;
  need: number;
  free: number;
  total: number;
  got: number;
  direct: boolean | null;
  held: boolean;
  begun: boolean;
  marks: { t: number; got: number }[];
}

export class NearUi {
  private readonly deps: NearDeps;
  private readonly host: NearHost;
  private peers: NearPeer[] = [];
  private denied = false;
  private out: Sending | null = null;
  private in: Receiving | null = null;
  private desk: 'closed' | 'opening' | 'open' | 'denied' | 'failed' = 'closed';
  /** 受け取る画面を開いているか */
  private recvOn = false;
  private kept: NearKept[] = [];
  private left: { tid: string; dir: string }[] = [];
  private allowed = new Set<string>();
  private wants = new Set<string>();
  private offers = new Map<string, Offer>();
  private pendingList: NearOut[] = [];
  private activeTid = '';
  private auto: number | null = null;
  private slowTimer: number | null = null;
  /** いま出している自分の場面と、その形（同じ形なら、数字と帯だけを書き換える） */
  private shown: NearPage | null = null;
  private shape = '';

  constructor(deps: NearDeps, host: NearHost) {
    this.deps = deps;
    this.host = host;
    void Promise.resolve(deps.bridge.addListener('nearby', (e) => this.on(e))).catch(() => {});
    void this.start();
  }

  private get b(): NearDeps['bridge'] {
    return this.deps.bridge;
  }

  private async start(): Promise<void> {
    const s = await this.refresh();
    if (!s) return;
    // 6 桁まで進まなかった送りかけは、続きから送れないので片付ける
    for (const p of s.pending ?? []) if (!p.paired && p.tid !== s.active) void this.b.sendCancel({ tid: p.tid }).catch(() => {});
    void this.deps.files.clear().catch(() => {});
    if ((s.arrived ?? []).length > 0) this.host.notice('近くから受け取ったものが、まだ開かれずに残っています。「ファイル」→「近くから受け取る」で開けます', 8000);
  }

  private async refresh(): Promise<NearStatus | null> {
    const s = await this.b.status().catch(() => null);
    if (!s?.available) return null;
    const before = this.pendingList.map((p) => p.tid).join();
    this.pendingList = (s.pending ?? []).filter((p) => p.paired);
    if (before !== this.pendingList.map((p) => p.tid).join()) this.host.changed();
    // 一覧に出すのは、受け取ることに同意したものだけ（同意の前のものは、つながり直したときにもう一度聞く）
    this.kept = (s.kept ?? []).filter((k) => k.consented);
    this.left = s.arrived ?? [];
    this.activeTid = s.active ?? '';
    return s;
  }

  private setName(): Promise<void> {
    return this.b.setName({ name: shownName(loadMe().name) }).catch(() => {});
  }

  // ---------- 共有の画面（渡し方を選ぶ所）に出すもの ----------

  /** 渡し方を選ぶ画面に出すもの：いま送っているもの（無ければ空）と、送りかけ（場面 1・10）。前に調べた分を返し、裏で調べ直す */
  entry(): { sending: string; pending: NearOut[] } {
    void this.refresh();
    const o = this.out;
    const sending = o && (o.stage === 'go' || o.stage === 'wait' || o.stage === 'digits') ? o.what : '';
    return { sending, pending: this.pendingList.filter((p) => p.tid !== this.activeTid && p.tid !== o?.tid) };
  }

  /** 送っている途中の画面を出し直す */
  showSending(again: () => void): void {
    if (!this.out) return;
    this.out.again = again;
    this.paintSend(true);
  }

  // ---------- 送る ----------

  /**
   * 品をファイルにして置き場に入れ、相手を探す画面へ進む（場面 2）。
   * progress・cancelled は「用意しています」の画面のもの。again は渡し方を選ぶ画面へ戻る、retry は最初から用意し直す
   */
  async send(parts: NearPart[], progress: (rate: number) => void, cancelled: () => boolean, again: () => void, retry: () => void): Promise<void> {
    if (this.out && this.out.stage !== 'done' && this.out.stage !== 'stopped') {
      again();
      this.host.hint('いま送っているものが終わってから、もう一度お試しください', 5000);
      return;
    }
    await this.setName();
    await this.deps.files.clear().catch(() => {});
    const total = parts.reduce((n, p) => n + p.data.size, 0);
    let done = 0;
    const items: { kind: string; name: string; note: string; path: string }[] = [];
    for (const [i, p] of parts.entries()) {
      const path = await this.deps.files.write(`item${i}`, p.data, (r) => progress((done + r * p.data.size) / Math.max(1, total)), cancelled);
      if (path === null || cancelled()) return;
      done += p.data.size;
      items.push({ kind: p.kind, name: p.name, note: p.note, path });
    }
    const o = await this.b.sendPrepare({ items });
    if (cancelled()) {
      void this.b.sendCancel({ tid: o.tid }).catch(() => {});
      return;
    }
    this.out = this.fresh(o, label(o.items), again, retry);
    this.find();
  }

  private fresh(o: NearOut, what: string, again: (() => void) | null, retry: (() => void) | null): Sending {
    return {
      tid: o.tid, what, total: o.total, peer: o.peer, stage: 'find', status: '', begun: o.paired, sent: 0, left: null, direct: null, held: false, advice: '',
      digits: '', why: '', resumable: false, already: false, manual: false, slow: false, again, retry,
    };
  }

  /** 相手を探す（場面 2 の前半） */
  private find(): void {
    const o = this.out;
    if (!o) return;
    o.stage = 'find';
    o.slow = false;
    this.peers = [];
    void this.b.sendBrowse().catch(() => {});
    this.clearTimers();
    // 20 秒たっても見つからなければ、確かめることを出す
    this.slowTimer = window.setTimeout(() => {
      if (this.out === o && o.stage === 'find' && this.peers.length === 0) {
        o.slow = true;
        this.paintSend();
      }
    }, 20000);
    this.paintSend(true);
    this.maybeAuto();
  }

  private clearTimers(): void {
    if (this.auto !== null) window.clearTimeout(this.auto);
    if (this.slowTimer !== null) window.clearTimeout(this.slowTimer);
    this.auto = this.slowTimer = null;
  }

  /** 相手が 1 台だけなら、少し待ってから自動でつなぐ（D-240 の判断 ③）。2 台以上なら選んでもらう */
  private maybeAuto(): void {
    const o = this.out;
    if (this.auto !== null) {
      window.clearTimeout(this.auto);
      this.auto = null;
    }
    if (!o || o.stage !== 'find' || o.manual || this.peers.length !== 1) return;
    const only = this.peers[0];
    this.auto = window.setTimeout(() => {
      this.auto = null;
      if (this.out === o && o.stage === 'find' && !o.manual && this.peers.length === 1 && this.peers[0].id === only.id) this.connect(only.id);
    }, 1500);
  }

  private connect(id: string): void {
    const o = this.out;
    const p = this.peers.find((x) => x.id === id);
    if (!o || !p) return;
    this.clearTimers();
    o.peer = p.name;
    o.stage = 'wait';
    o.status = 'つないでいます';
    this.paintSend(true);
    this.b.sendStart({ tid: o.tid, peer: id }).catch(() => {
      if (this.out !== o) return;
      o.stage = 'stopped';
      o.why = 'つながらない';
      o.resumable = false;
      this.paintSend(true);
    });
  }

  /** 送りかけを、続きから送る（場面 10） */
  resume(p: NearOut, again: () => void): void {
    if (this.out && this.out.stage !== 'done' && this.out.stage !== 'stopped') return;
    const o = this.out = this.fresh(p, label(p.items), again, null);
    o.stage = 'go';
    o.held = true;
    o.status = '相手を探しています。相手に「ファイル」→「近くから受け取る」を開いてもらってください';
    void this.setName().then(() => this.b.sendStart({ tid: p.tid })).catch(() => {
      if (this.out !== o) return;
      o.stage = 'stopped';
      o.why = 'つながらない';
      o.resumable = true;
      this.paintSend(true);
    });
    this.paintSend(true);
  }

  /** 送りかけを消す */
  async drop(tid: string): Promise<void> {
    await this.b.sendCancel({ tid }).catch(() => {});
    await this.refresh();
  }

  private stopSend(): void {
    const o = this.out;
    if (!o) return;
    this.clearTimers();
    this.out = null;
    void this.b.sendCancel({ tid: o.tid }).catch(() => {});
    void this.b.sendStopBrowse().catch(() => {});
  }

  private endSend(): void {
    this.clearTimers();
    this.out = null;
    void this.b.sendStopBrowse().catch(() => {});
  }

  private sendPage(o: Sending): { shape: string; page: NearPage } {
    const again = o.again ?? (() => this.host.close());
    const quit = (): void => {
      this.stopSend();
      this.mine(null);
      again();
    };
    const sure = (): void => this.host.confirm({ title: '送るのをやめますか？', text: '相手の端末に届いた分も消えます。', ok: 'やめる' }, () => {
      this.stopSend();
      this.mine(null);
      this.host.close();
    });
    switch (o.stage) {
      case 'find': {
        const list = this.peers;
        const one = list.length === 1 && !o.manual;
        const body = this.denied ? DENIED
          : list.length === 0 ? ask('近くのミテハカールを探しています') + note('相手に、「ファイル」→「近くから受け取る」を開いてもらってください。') + (o.slow ? TIPS : '')
            : one ? ask(`${who(list[0].name)}（${kindName(list[0].kind)}）が見つかりました。つなぎます`)
              : ask('送る相手を選んでください') + list.map((p) => `<button class="share-row share-way" data-act="peer" data-arg="${esc(p.id)}"><span class="share-text"><span class="share-main">${p.name === '' ? '名前なし' : esc(p.name)}</span><span class="share-sub">${kindName(p.kind)}</span></span><span class="share-go" aria-hidden="true">›</span></button>`).join('')
                + note('このあと、相手の画面と同じ数字が出ているかを確かめます。');
        return {
          shape: `find:${this.denied}:${o.slow}:${one}:${list.map((p) => p.id).join(',')}`,
          page: {
            title: '近くのミテハカールへ', close: '戻る', back: quit, body: line(o.what, '') + body,
            foot: one ? btn('other', 'ほかの相手を選ぶ') : this.denied || o.slow ? btn('file', 'ファイルにして渡す') : undefined,
            on: {
              peer: (id) => this.connect(id),
              other: () => {
                o.manual = true;
                this.maybeAuto();
                this.paintSend();
              },
              file: quit,
            },
            leave: () => this.stopSend(),
          },
        };
      }
      case 'digits':
        return {
          shape: 'digits',
          page: {
            title: `${who(o.peer)}へ送ります`, close: 'やめる', back: quit,
            body: `<div class="near-digits" aria-label="確かめの数字">${esc(o.digits.slice(0, 3))} ${esc(o.digits.slice(3))}</div>` + ask('相手の画面にも、同じ数字が出ていますか') + note('違う数字なら、ほかの人とつながっています。「違う・やめる」を押してください。'),
            foot: btn('no', '違う・やめる') + btn('yes', '同じ数字です', true),
            on: {
              no: () => {
                void this.b.sendDigits({ same: false }).catch(() => {});
                quit();
              },
              yes: () => {
                o.stage = 'wait';
                o.status = '相手が確かめています';
                this.paintSend(true);
                void this.b.sendDigits({ same: true }).catch(() => {});
              },
            },
            leave: () => this.stopSend(),
          },
        };
      case 'wait':
        return {
          shape: `wait:${o.status}`,
          page: {
            title: `${who(o.peer)}へ送ります`, close: 'やめる', back: quit,
            body: line(o.what, '') + ask(esc(o.status)) + note('そのままお待ちください。'),
            leave: () => this.stopSend(),
          },
        };
      case 'go':
        return {
          shape: 'go',
          page: {
            title: `${who(o.peer)}へ送っています`, close: 'やめる', back: sure,
            body: line(o.what, '') + this.progress(), foot: btn('hide', '閉じる（送り続けます）'),
            on: { hide: () => this.host.close(), file: () => sure() },
            leave: () => {
              if (this.out === o && o.stage === 'go') this.host.notice('送り続けています。「共有」を開くと、進み具合が見られます', 6000);
            },
          },
        };
      case 'done':
        return {
          shape: 'done',
          page: {
            title: '送れました', body: line(o.what, '') + ask(`${who(o.peer)}の端末に届きました`) + (o.already ? note('前の回で、もう届いていました。') : ''),
            foot: btn('ok', '閉じる', true), on: { ok: () => this.host.close() }, leave: () => this.endSend(),
          },
        };
      case 'restart':
        return {
          shape: 'restart',
          page: {
            title: '続きから送れません', close: 'やめる', back: quit,
            body: line(o.what, '') + ask('相手の端末に、続きが残っていません') + note('最初から送り直しますか？　相手の画面と同じ数字かを、もう一度確かめます。'),
            foot: btn('no', 'やめる') + btn('yes', '最初から送る', true),
            on: {
              no: quit,
              yes: () => void this.b.sendRestart({ tid: o.tid }).then((n) => {
                if (this.out !== o) return;
                o.tid = n.tid;
                o.begun = false;
                o.sent = 0;
                o.manual = false;
                this.find();
              }, () => {
                o.stage = 'stopped';
                o.why = 'つながらない';
                o.resumable = false;
                this.paintSend(true);
              }),
            },
            leave: () => this.stopSend(),
          },
        };
      default: {
        const can = o.resumable;
        const more = can ? note('届いた所までは、相手の端末に残っています。「もう一度」で続きから送れます。') : '';
        return {
          shape: `stopped:${o.why}:${can}`,
          page: {
            title: '送れませんでした', body: line(o.what, '') + ask(esc(whyText(o.why, 'send'))) + more,
            foot: (can ? btn('later', 'あとで') : o.again ? btn('file', 'ファイルにして渡す') : btn('later', '閉じる')) + (can || o.retry ? btn('retry', 'もう一度', true) : ''),
            on: {
              later: () => this.host.close(),
              file: () => {
                this.endSend();
                this.mine(null);
                again();
              },
              retry: () => {
                if (can) {
                  o.stage = 'go';
                  o.held = true;
                  o.status = '相手を探しています';
                  this.paintSend(true);
                  void this.b.sendStart({ tid: o.tid }).catch(() => {});
                } else {
                  const retry = o.retry;
                  this.endSend();
                  this.mine(null);
                  retry?.();
                }
              },
            },
            leave: () => {
              if (this.out === o && o.stage === 'stopped') this.endSend();
            },
          },
        };
      }
    }
  }

  // ---------- 受け取る ----------

  /** 「近くから受け取る」を開く（場面 3） */
  async receive(): Promise<void> {
    this.recvOn = true;
    this.in = null;
    this.desk = 'opening';
    this.paintRecv(true);
    await this.refresh();
    await this.setName();
    if (!this.recvOn) return;
    this.paintRecv(true);
    try {
      await this.b.recvOpen();
      if (this.desk === 'opening') this.desk = 'open';
    } catch {
      if (this.desk === 'opening') this.desk = 'failed';
    }
    if (this.recvOn && !this.in) this.paintRecv(true);
  }

  private closeRecv(): void {
    if (!this.recvOn) return;
    this.recvOn = false;
    this.desk = 'closed';
    this.in = null;
    void this.b.recvClose().catch(() => {});
  }

  /** 残りの時間の見込み。はじめの数秒は出さない（当てにならないため） */
  private recvLeft(r: Receiving): number | null {
    const m = r.marks;
    if (m.length < 2) return null;
    const a = m[0];
    const z = m[m.length - 1];
    const dt = (z.t - a.t) / 1000;
    if (dt < 3 || z.got <= a.got) return null;
    return (r.total - z.got) / ((z.got - a.got) / dt);
  }

  private recvPage(): { shape: string; page: NearPage } {
    const r = this.in;
    const shut = (): void => {
      this.closeRecv();
      this.mine(null);
      this.host.openFiles();
    };
    if (!r) {
      const me = loadMe();
      const state = this.desk === 'denied' ? DENIED
        : this.desk === 'failed' ? ask('受け取る用意ができませんでした') + note('Wi-Fi が入っているかを確かめて、もう一度開いてください。')
          : this.desk === 'open' ? ask('待っています') + note('送る人に、「共有」→「近くのミテハカールへ」を押してもらってください。')
            : ask('用意しています');
      const keptRows = this.kept.map((k) => {
        const on = this.allowed.has(k.tid);
        const wants = this.wants.has(k.tid) && !on;
        return line(`${who(k.peer)}から受け取りかけ`, `${label(k.items)}・${sizeMB(k.have)}／${sizeMB(k.total)}・${keepText(k.left, '受け取れます')}${on ? '<br>送る人が「続きから送る」を押すのを待っています' : wants ? '<br>送る人が、続きを送ろうとしています' : ''}`,
          (on ? '' : chip('allow', k.tid, '続きを受け取る')) + chip('forget', k.tid, '消す'), ' near-kept');
      }).join('');
      const leftRows = this.left.map((a) => line('受け取り済み', 'まだ開いていません', chip('open', a.tid, '開く') + chip('discard', a.tid, '消す'))).join('');
      return {
        shape: `idle:${this.desk}:${this.kept.map((k) => `${k.tid}${this.allowed.has(k.tid)}${this.wants.has(k.tid)}`).join()}:${this.left.map((a) => a.tid).join()}:${me.name}`,
        page: {
          title: '近くから受け取る', close: '戻る', back: shut,
          body: (keptRows || leftRows ? head('受け取りかけ') + keptRows + leftRows : '') + state
            + `<div class="share-row"><div class="share-text"><span class="share-sub">相手の画面に出る名前</span><span class="share-main">${esc(shownName(me.name))}</span></div><button class="chip small" data-act="name">変える</button></div>`
            + note('届いたものは、数字を確かめて「受け取る」を押すまで入りません。'),
          on: {
            name: () => this.host.askName(() => {
              // 名前は窓口を開くときに流すので、開き直す
              void this.b.recvClose().catch(() => {}).then(() => this.receive());
            }),
            allow: (tid) => {
              this.allowed.add(tid);
              void this.b.recvAllow({ tid }).catch(() => {});
              this.paintRecv();
            },
            forget: (tid) => this.host.confirm({ title: '受け取りかけを消しますか？', text: '届いた分を消します。あとで続きから受け取ることはできなくなります。', ok: '消す' }, () => {
              void this.b.recvCancel({ tid }).catch(() => {}).then(() => this.refresh()).then(() => this.paintRecv());
            }),
            open: (tid) => {
              const a = this.left.find((x) => x.tid === tid);
              if (a) void this.take(a.tid, a.dir);
            },
            discard: (tid) => this.host.confirm({ title: '受け取ったものを消しますか？', text: 'まだ開いていない図面・記録を消します。', ok: '消す' }, () => {
              void this.b.recvConsumed({ tid }).catch(() => {}).then(() => this.refresh()).then(() => this.paintRecv());
            }),
          },
          leave: () => this.closeRecv(),
        },
      };
    }
    const stop = (): void => {
      if (r.stage === 'digits') void this.b.recvDigits({ same: false }).catch(() => {});
      else if (r.stage === 'offer') void this.b.recvOffer({ accept: false }).catch(() => {});
      else void this.b.recvCancel({ tid: r.tid }).catch(() => {});
      this.in = null;
      void this.refresh().then(() => this.paintRecv(true));
    };
    switch (r.stage) {
      case 'digits':
        return {
          shape: 'r-digits',
          page: {
            title: `${who(r.peer)}から届きます`, close: 'やめる', back: stop,
            body: `<div class="near-digits" aria-label="確かめの数字">${esc(r.digits.slice(0, 3))} ${esc(r.digits.slice(3))}</div>` + ask('送る人の画面にも、同じ数字が出ていますか') + note('違う数字なら、ほかの人とつながっています。「違う・やめる」を押してください。'),
            foot: btn('no', '違う・やめる') + btn('yes', '同じ数字です', true),
            on: {
              no: stop,
              yes: () => {
                r.stage = 'wait';
                r.status = '送る人の返事を待っています';
                this.paintRecv(true);
                void this.b.recvDigits({ same: true }).catch(() => {});
              },
            },
            leave: () => {
              void this.b.recvDigits({ same: false }).catch(() => {});
              this.closeRecv();
            },
          },
        };
      case 'wait':
        return {
          shape: `r-wait:${r.status}`,
          page: { title: `${who(r.peer)}から届きます`, close: 'やめる', back: stop, body: ask(esc(r.status)) + note('そのままお待ちください。'), leave: () => this.closeRecv() },
        };
      case 'offer': {
        const o = r.offer!;
        const short = r.free < r.need + (20 << 20);
        const rows = (o.drawing ? line(esc(o.drawing.name), r.have !== null && o.records ? `${sizeMB(o.drawing.size)}・同じ図面がこの端末にあるので、送ってもらいません` : sizeMB(o.drawing.size)) : '')
          + (o.records ? line(`計測の記録 ${o.records.count}件`, `${offerKinds(o.records)}${o.drawing ? '' : `（図面：${esc(o.records.name)}）`}`) : '')
          + (!o.drawing && o.records ? note(r.have !== null ? 'この図面は端末にあります。図面を開いて、記録を入れられます。' : 'この記録の図面は、この端末にありません。記録は「受け取った記録」に置きます。') : '')
          + (short ? ask(`空きが足りません（あと ${sizeMB(r.need + (20 << 20) - r.free)} 必要です）`) + note('要らないものを消して空けてから、もう一度送ってもらってください。') : note('いま開いている図面の記録は変わりません。'));
        return {
          shape: 'r-offer',
          page: {
            title: `${who(r.peer)}から届きます`, close: 'やめる', back: stop, body: rows,
            foot: btn('no', 'やめる') + (short ? '' : btn('yes', '受け取る', true)),
            on: {
              no: stop,
              yes: () => {
                const go = (): void => {
                  if (this.in !== r || r.stage !== 'offer') return;
                  r.stage = 'go';
                  r.held = false;
                  r.status = 'つないでいます';
                  this.paintRecv(true);
                  void this.b.recvOffer({ accept: true, skip: r.have !== null && o.drawing && o.records ? [o.drawing.index] : [] }).catch(() => {});
                };
                // 別の図面を開くことになるときは、いまの記録が消えないかを先に確かめる（段階 B と同じ）
                if ((o.drawing || r.have !== null) && this.host.currentId() !== (o.drawing ?? o.records)!.id) this.host.whenDiscardOk(go);
                else go();
              },
            },
            leave: () => {
              void this.b.recvOffer({ accept: false }).catch(() => {});
              this.closeRecv();
            },
          },
        };
      }
      case 'check':
        return { shape: 'r-check', page: { title: '受け取りました', body: ask('届いたものを確かめています'), leave: () => this.closeRecv() } };
      default:
        return {
          shape: 'r-go',
          page: {
            title: `${who(r.peer)}から受け取っています`, close: 'やめる',
            back: () => this.host.confirm({ title: '受け取るのをやめますか？', text: '届いた分を消します。', ok: 'やめる' }, stop),
            body: (r.offer ? line(offerLabel(r.offer), '') : '') + this.progress(),
            leave: () => {
              const going = this.in === r && r.stage === 'go';
              this.closeRecv();
              if (going) this.host.notice('受け取りを止めました。「ファイル」→「近くから受け取る」を開くと、続きから受け取れます', 8000);
            },
          },
        };
    }
  }

  /** 受け取り済みのものを確かめて、段階 B の入口へ渡す。渡し終えたら、置き場から消す */
  private async take(tid: string, dir: string): Promise<void> {
    const shown = this.offers.get(tid) ?? null;
    this.offers.delete(tid);
    let a: Awaited<ReturnType<typeof readArrival>>;
    try {
      a = await readArrival(this.deps.files, dir, shown);
    } catch (e) {
      // 確かめに通らないものは、開かずに消す（同じものを何度も確かめ直さない）
      await this.b.recvConsumed({ tid }).catch(() => {});
      this.closeRecv();
      this.mine(null);
      this.host.close();
      this.host.fail(e instanceof PackError ? `${e.message}${e.reason === 'newer' ? '' : `（${e.reason}）`}` : '受け取ったものを読み取れませんでした');
      return;
    }
    // 窓口を閉じてから、段階 B の画面へ替わる
    this.closeRecv();
    this.mine(null);
    await this.host.arrived(a.pack, a.same).catch(() => {});
    await this.b.recvConsumed({ tid }).catch(() => {});
    void this.refresh();
  }

  // ---------- 進み具合（場面 5〜9） ----------

  private progress(): string {
    return '<div class="share-wait near-go"><div class="share-bar"><i id="near-bar"></i></div>'
      + '<div class="near-nums"><span id="near-amount"></span><span id="near-left"></span></div>'
      + '<p id="near-state" class="near-state" role="status"></p><p id="near-path" class="sub near-path"></p><p id="near-advice" class="sub share-note"></p></div>';
  }

  private fill(done: number, total: number, left: number | null, status: string, held: boolean, direct: boolean | null, advice: string): void {
    const bar = byId('near-bar');
    if (!bar) return;
    bar.style.width = `${Math.min(100, Math.round((done / Math.max(1, total)) * 1000) / 10)}%`;
    bar.parentElement!.classList.toggle('held', held);
    byId('near-amount')!.textContent = `${sizeMB(done)} ／ ${sizeMB(total)}`;
    byId('near-left')!.textContent = !held && left !== null ? leftText(left) : '';
    const s = byId('near-state')!;
    s.textContent = status;
    s.classList.toggle('held', held);
    byId('near-path')!.textContent = held || direct === null ? '' : direct ? '直接つながっています' : 'Wi-Fi ルーター経由です';
    const a = byId('near-advice')!;
    a.innerHTML = advice === 'comeCloser' ? '遅い道で送っています。2 台を近づけると、速くなることがあります。'
      : advice === 'offerFile' ? '時間がかかっています。急ぐときは、やめて「ファイルにして渡す」（AirDrop など）こともできます。' : '';
  }

  /** いま出している場面が自分のものかを覚える（ほかの場面に替わったら、書き換えない） */
  private mine(p: NearPage | null): void {
    this.shown = p;
    this.shape = '';
  }

  private paint(view: { shape: string; page: NearPage }, force: boolean): boolean {
    const visible = this.shown !== null && this.host.page() === this.shown;
    if (!force && !visible) return false;
    if (!visible || view.shape !== this.shape) {
      this.shown = view.page;
      this.host.show(view.page, visible);
      this.shape = view.shape;
    }
    return true;
  }

  private paintSend(force = false): void {
    const o = this.out;
    if (!o || (this.recvOn && !force)) return;
    if (!this.paint(this.sendPage(o), force)) return;
    if (o.stage === 'go') this.fill(o.sent, o.total, o.left, o.status, o.held, o.direct, o.advice);
  }

  private paintRecv(force = false): void {
    if (!this.recvOn) return;
    if (!this.paint(this.recvPage(), force)) return;
    const r = this.in;
    if (r?.stage === 'go') this.fill(r.got, r.total, this.recvLeft(r), r.status, r.held, r.direct, '');
  }

  // ---------- 橋渡しからの知らせ ----------

  private on(e: NearEvent): void {
    if (e.side === 'send') this.onSend(e);
    else if (e.side === 'recv') this.onRecv(e);
    else if (e.type === 'back') {
      // 戻ったら、自動でつなぎ直す（ボタンは出さない）
      const o = this.out;
      if (o?.stage === 'go') {
        o.held = true;
        o.status = 'つなぎ直しています（届いた所までは残っています）';
        this.paintSend();
      }
      const r = this.in;
      if (r?.stage === 'go') {
        r.held = true;
        r.status = 'つなぎ直しています（届いた所までは残っています）';
        this.paintRecv();
      }
    }
  }

  private onSend(e: Extract<NearEvent, { side: 'send' }>): void {
    if (e.type === 'peers') {
      this.peers = e.peers;
      if (this.out?.stage === 'find') {
        if (e.peers.length > 0) this.out.slow = false;
        this.maybeAuto();
        this.paintSend();
      }
      return;
    }
    if (e.type === 'denied') {
      this.denied = e.denied;
      if (this.out?.stage === 'find') this.paintSend();
      return;
    }
    const o = this.out;
    if (!o || e.tid !== o.tid) return;
    const hold = (status: string): void => {
      o.stage = 'go';
      o.held = true;
      o.status = status;
    };
    switch (e.type) {
      case 'state':
        if (e.state === 'sending') {
          o.stage = 'go';
          o.held = false;
          o.status = o.begun ? '続きから送っています' : '送っています';
          o.begun = true;
        } else if (e.state === 'closing') {
          o.held = false;
          o.status = '届いたことを確かめています';
        } else if (e.state === 'answer') {
          if (o.stage !== 'go') o.status = '相手が確かめています';
        } else if (e.state === 'offered') {
          if (o.begun) hold('つなぎ直しています（届いた所までは残っています）');
          else {
            o.stage = 'wait';
            o.status = '相手が「受け取る」を押すのを待っています';
          }
        } else if (e.state === 'waitingAllow') hold('相手が「続きを受け取る」を押すのを待っています');
        else if (e.state === 'waitingTurn') hold('相手が、ほかの人から受け取っています。終わるまで待ちます');
        else if (e.state === 'switching') hold('速い道につなぎ直しています');
        else if ((e.state === 'searching' || e.state === 'connecting') && o.stage === 'go' && !o.held) hold('つなぎ直しています（届いた所までは残っています）');
        break;
      case 'digits':
        o.stage = 'digits';
        o.digits = e.digits;
        if (e.peer !== '') o.peer = e.peer;
        break;
      case 'path':
        o.direct = e.direct;
        break;
      case 'progress':
        o.sent = e.sent;
        o.total = e.total;
        o.left = e.left ?? null;
        break;
      case 'advice':
        o.advice = e.advice === 'comeCloser' || e.advice === 'offerFile' ? e.advice : o.advice;
        break;
      case 'lost':
        if (o.stage === 'go') hold('つなぎ直しています（届いた所までは残っています）');
        break;
      case 'peerPaused':
        hold('相手の画面が閉じています。相手が戻ると、自動で続きから送ります');
        break;
      case 'done':
        o.stage = 'done';
        o.already = e.already;
        o.sent = o.total;
        break;
      case 'needRestart':
        o.stage = 'restart';
        break;
      case 'stopped':
        o.stage = 'stopped';
        o.why = e.why;
        o.resumable = e.resumable;
        break;
    }
    const shownNow = this.shown !== null && this.host.page() === this.shown && !this.recvOn;
    this.paintSend();
    // シートを閉じている間に終わったら、ひとこと知らせる
    if (!shownNow && !this.recvOn) {
      if (o.stage === 'done') {
        this.host.notice(`${o.peer === '' ? '相手' : `${o.peer}さん`}に送れました`, 6000);
        this.endSend();
      } else if (o.stage === 'stopped') {
        this.host.notice(`送れませんでした（${whyText(o.why, 'send')}）${o.resumable ? '。「共有」から、続きを送れます' : ''}`, 8000);
        this.endSend();
      } else if (o.stage === 'restart' || o.stage === 'digits') this.paintSend(true);
    }
  }

  private onRecv(e: Extract<NearEvent, { side: 'recv' }>): void {
    if (e.type === 'desk') {
      if (!this.recvOn) return;
      if (e.state === 'denied') this.desk = 'denied';
      else if (e.state === 'open' && this.desk !== 'denied') this.desk = 'open';
      if (!this.in) this.paintRecv();
      return;
    }
    if (e.type === 'wantsResume') {
      this.wants.add(e.tid);
      if (this.recvOn && !this.in) void this.refresh().then(() => this.paintRecv());
      return;
    }
    if (!this.recvOn) return;
    let r = this.in;
    const blank = (tid: string, peer: string): Receiving => ({
      tid, peer, stage: 'wait', status: '', digits: '', offer: null, have: null, need: 0, free: 0, total: 0, got: 0, direct: null, held: false, begun: false, marks: [],
    });
    switch (e.type) {
      case 'digits':
        r = this.in = blank(e.tid, e.peer);
        r.stage = 'digits';
        r.digits = e.digits;
        this.paintRecv(true);
        return;
      case 'offer': {
        if (!r || r.tid !== e.tid) r = this.in = blank(e.tid, e.peer);
        r.status = '届くものを確かめています';
        const o = readOffer(e.items);
        if (!o) {
          // 決まりに合わない形のものは受け取らない
          void this.b.recvOffer({ accept: false }).catch(() => {});
          this.in = null;
          this.paintRecv(true);
          this.host.hint('受け取れない形のものだったので、受け取りませんでした', 6000);
          return;
        }
        const now = r;
        now.offer = o;
        now.total = e.total;
        now.free = e.free;
        this.offers.set(e.tid, o);
        void this.host.find({ id: (o.drawing ?? o.records)!.id, size: (o.drawing ?? o.records)!.size }).catch(() => null).then((key) => {
          if (this.in !== now) return;
          now.have = key;
          now.need = e.total - (key !== null && o.drawing && o.records ? o.drawing.size : 0);
          now.stage = 'offer';
          this.paintRecv(true);
        });
        return;
      }
      case 'withdrawn':
        if (r && r.tid === e.tid && (r.stage === 'digits' || r.stage === 'wait' || r.stage === 'offer')) {
          this.in = null;
          void this.refresh().then(() => this.paintRecv(true));
          this.host.hint('つながりが切れました。送る人に、もう一度送ってもらってください', 6000);
        }
        return;
      case 'receiving':
        if (!r || r.tid !== e.tid) {
          // 続きから（受け取りかけ）。目録は前に見せたもの
          r = this.in = blank(e.tid, this.kept.find((k) => k.tid === e.tid)?.peer ?? '');
          const k = this.kept.find((x) => x.tid === e.tid);
          r.offer = this.offers.get(e.tid) ?? (k ? readOffer(k.items) : null);
          r.begun = true;
        }
        r.stage = 'go';
        r.held = false;
        r.status = r.begun || e.got > 0 ? '続きから受け取っています' : '受け取っています';
        r.begun = true;
        r.got = e.got;
        r.total = e.total;
        r.direct = e.direct;
        r.marks = [{ t: Date.now(), got: e.got }];
        this.paintRecv(true);
        return;
      case 'progress':
        if (!r || r.tid !== e.tid) return;
        r.got = e.got;
        r.total = e.total;
        r.marks.push({ t: Date.now(), got: e.got });
        // 直近 5 秒ほどの速さで見込む
        while (r.marks.length > 2 && r.marks[r.marks.length - 1].t - r.marks[0].t > 5000) r.marks.shift();
        this.paintRecv();
        return;
      case 'peerPaused':
        if (!r || r.tid !== e.tid || r.stage !== 'go') return;
        r.held = true;
        r.status = e.switching ? '速い道につなぎ直しています' : '送る人の画面が閉じています。戻ると、自動で続きから受け取ります';
        this.paintRecv();
        return;
      case 'lost':
        if (!r || r.tid !== e.tid || r.stage !== 'go') return;
        r.held = true;
        r.status = 'つなぎ直しています（届いた所までは残っています）';
        this.paintRecv();
        return;
      case 'ended':
        if (!r || r.tid !== e.tid) return;
        this.in = null;
        this.offers.delete(e.tid);
        void this.refresh().then(() => this.paintRecv(true));
        this.host.notice(`受け取れませんでした（${whyText(e.why, 'recv')}）`, 8000);
        return;
      case 'arrived':
        if (r && r.tid === e.tid) {
          r.stage = 'check';
          this.paintRecv(true);
        }
        void this.take(e.tid, e.dir);
        return;
    }
  }
}
