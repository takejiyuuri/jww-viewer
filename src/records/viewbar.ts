/**
 * 記録を見ているあいだだけ、計測の値の段の所に出す帯（印・種類と値・名前・前へ・次へ・消す）。
 * 消したら、その場所で「消しました・元に戻す」に変わり、そのまま前後の記録へ進める。見終わるのは「前の範囲」か、図面の空いた所を押したとき。
 * 見た目だけを受け持つ。どの記録を見せるか・図面を動かすのは main.ts
 */
import { MODE_NAME } from './doc.ts';
import { TRASH } from './icons.ts';
import type { LiveRecord } from './session.ts';
import { NO_MARKS, notesOf, type Marks } from './text.ts';

export class ViewBar {
  private readonly box: HTMLElement;
  private readonly mark: HTMLElement;
  private readonly value: HTMLElement;
  private readonly meta: HTMLElement;
  private readonly prev: HTMLButtonElement;
  private readonly next: HTMLButtonElement;

  constructor(on: { step(by: -1 | 1): void; remove(): void; undo(): void }) {
    const box = document.createElement('div');
    box.className = 'rec-view hidden';
    box.setAttribute('role', 'group');
    box.setAttribute('aria-label', '見ている記録');
    box.innerHTML = '<span class="rec-view-no"></span><div class="rec-view-text" aria-live="polite"><div class="rec-view-value"></div><div class="rec-view-meta"></div></div><button class="pill rec-view-undo" data-undo>元に戻す</button>'
      + '<div class="rec-view-acts"><button class="rec-view-btn" data-by="-1" aria-label="前の記録"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m14.5 5-7 7 7 7"/></svg></button>'
      + '<button class="rec-view-btn" data-by="1" aria-label="次の記録"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m9.5 5 7 7-7 7"/></svg></button>'
      + `<button class="rec-view-btn rec-view-del" data-del aria-label="この記録を消す">${TRASH}</button></div>`;
    const q = <T extends HTMLElement>(s: string): T => box.querySelector<T>(s)!;
    this.box = box;
    this.mark = q('.rec-view-no');
    this.value = q('.rec-view-value');
    this.meta = q('.rec-view-meta');
    this.prev = q('[data-by="-1"]');
    this.next = q('[data-by="1"]');
    this.prev.addEventListener('click', () => on.step(-1));
    this.next.addEventListener('click', () => on.step(1));
    q('[data-del]').addEventListener('click', () => on.remove());
    q('[data-undo]').addEventListener('click', () => on.undo());
  }

  /**
   * r を見せる（null ならしまう）。host は帯を置くパネル（計測ならその値の段の所、ほかの操作のときは帯だけのパネル）。
   * at は見せられる記録の中の何番目か、count はその数
   */
  show(r: LiveRecord | null, host: HTMLElement, at = 0, count = 0, marks: Marks = NO_MARKS, unit?: string): void {
    this.box.classList.toggle('hidden', r === null);
    if (!r) return;
    this.box.classList.remove('gone');
    if (this.box.parentElement !== host) host.prepend(this.box);
    // 受け取った記録は、図面の札と同じ四角の印にする
    const m = marks.get(r.uid ?? '');
    this.mark.textContent = m ? m.mark : String(r.no);
    this.mark.classList.toggle('sq', m !== undefined);
    this.value.textContent = `${MODE_NAME[r.mode]} ${r.value}`;
    this.meta.textContent = [...notesOf(r, unit), m?.person ?? '', r.name || r.detail, `${at + 1}/${count} 件目`].filter((t) => t).join('・');
    this.prev.disabled = at <= 0;
    this.next.disabled = at >= count - 1;
    this.fit();
  }

  /**
   * 見ていた記録を消した。text は消したもの。「前へ」「次へ」は同じ所に置いたまま（続けて押しても、ほかのボタンに当たらない）、
   * ゴミ箱の所は空けて、もう一度押しても何も起きないようにする
   */
  showGone(text: string, host: HTMLElement, prev: boolean, next: boolean): void {
    this.box.classList.remove('hidden');
    this.box.classList.add('gone');
    if (this.box.parentElement !== host) host.prepend(this.box);
    this.value.textContent = '消しました';
    this.meta.textContent = text;
    this.prev.disabled = !prev;
    this.next.disabled = !next;
    // 段の数は、消す前のままにする（ボタンの高さを動かさない）。入らないときだけ 2 段にする
    if (this.value.scrollWidth > this.value.clientWidth + 1) this.box.classList.add('tall');
  }

  /** 値がボタンと並んで入らない幅では、値と内訳を上の段、ボタンを下の段に分ける（値は必ず全部見せる） */
  fit(): void {
    if (this.box.classList.contains('hidden')) return;
    this.box.classList.remove('tall');
    this.box.classList.toggle('tall', this.value.scrollWidth > this.value.clientWidth + 1);
  }
}
