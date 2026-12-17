/**
 * 段階 B-1（D-170）：K で描くとき、画面（と少し外）にかかる線分の番号だけを詰めた表（K 版の詰めた番号表）。
 *
 * - 画面にかかる線分は、吸着の索引（3-1・3-2 の何段かの升目、measure/snap.ts の markRectStep）で選ぶ。新しい大きな索引は作らない
 * - 選んだ線分の番号（＝K の仮の番号＝gl_InstanceID）を、**小さい順**（＝描く順番のまま）に 4 バイトずつ詰めて GPU に置き、
 *   K のシェーダは gl_InstanceID の代わりにその番号で描く。線分 1 本の描き方（位置・色・太さ・線種・破線・つながり・円弧）は
 *   K の表をそのまま引くので今と同じ。描かないのは、画面の外にあって画素に届かない線分だけ
 * - 範囲には線の太さ・継ぎ目の張り出し・縁のぼかしの分（strokeMargin）を足す。升の単位で選ぶので、範囲の外の線分も少し入る（多めに描くだけ）
 * - 隠したレイヤ・色の線分も表に入れる（隠す・出すは今と同じくシェーダで決める）。表示を切り替えても表を作り直さない
 * - 表を作るのは数こまに分ける（1 回 STEP_MS ほど）。作っている間は、今の表が画面を覆っていればそれを、覆っていなければ全部を描く
 *   （今と同じ描き方）。表が古いまま画面の外へ出ても、覆っていない表は使わないので欠けない
 * - 作りかけの表と使っている表の 2 つを GPU に持つ（作り終えたら入れ替える）。量は gpuBytes・cpuBytes で数え、上限 cap 本を超える範囲は作らない
 *
 * 開発用の切り替え kCull（既定 OFF、D-170）。切ってあれば作らず、今と同じく全部を描く。
 */

/** 表を作るのに使う索引（SnapIndex の一部） */
export interface CullIndex {
  /** 何段かの升目の索引か（でなければ使えない） */
  readonly levels: number;
  markRectStep(x0: number, y0: number, x1: number, y1: number, bits: Uint32Array,
    cur: { L: number; gy: number; q: number } | null, maxItems: number): { L: number; gy: number; q: number } | null;
}

export type Rect = [number, number, number, number];

/** 線の太さ・点の大きさ・継ぎ目の張り出し・なめらかにする縁の分だけ、図面座標で広げる量（画面の外の線が太さでかかる分を落とさないため） */
export function strokeMargin(zoom: number, dpr: number, widthScale = 1): number {
  return ((0.8 * widthScale * dpr) / 2 + 1.25 * dpr * widthScale + 1.1 * dpr * widthScale + 2) / zoom;
}

/** ビューポート（w × h デバイスピクセル）に見える図面の範囲に、線の太さの分を足したもの */
export function needRect(cx: number, cy: number, zoom: number, w: number, h: number, dpr: number, widthScale = 1): Rect {
  const m = strokeMargin(zoom, dpr, widthScale);
  const hw = w / 2 / zoom + m, hh = h / 2 / zoom + m;
  return [cx - hw, cy - hh, cx + hw, cy + hh];
}

const inside = (a: Rect, b: Rect): boolean => a[0] >= b[0] && a[1] >= b[1] && a[2] <= b[2] && a[3] <= b[3];

interface Slot {
  buf: WebGLBuffer;
  vao: WebGLVertexArrayObject;
  /** GPU に確保した本数 */
  cap: number;
  count: number;
  rect: Rect | null;
  zoom: number;
  /** 表を頼んだときに見える範囲の外へ足した幅（左・下・右・上、図面座標）。拡大鏡の M-1 が作り直しの時期を決めるのに使う */
  pads: Rect | null;
}

/** 表を頼む範囲。pads は見える範囲の外へ足した幅（左・下・右・上） */
export interface CullAsk { rect: Rect; pads: Rect }

/** 作り直しの時間などの記録（確かめ用の画面と検査に出す。図面の中身は持たない） */
export interface KCullStats {
  /** 作り始めた・作り終えた・取りやめた・多すぎて作らなかった回数 */
  starts: number;
  done: number;
  cancels: number;
  tooBig: number;
  /** 表を使って描いたこま・覆っていなくて全部を描いたこま（表が無い・作っている間） */
  usedFrames: number;
  fullFrames: number;
  /** 作り直しの 1 回分（作り始めから作り終えるまで）の、こま数と時間（ms）の直近 */
  lastJob: { frames: number; ms: number; count: number };
  /** 作り直しの 1 回の作業（1 こまの中で使った時間、ms）。直近 2,000 回 */
  steps: number[];
  /** 作り直しの 1 回分の合計時間（ms）。直近 500 回 */
  jobs: number[];
  /** 1 回の作業で、頼まれた時間（budget）をどれだけ超えたか（ms）のいちばん大きい値（D-177：上限を守れる作りかの確かめ） */
  maxOver: number;
  /** 多すぎたので、頼まれた小さい方の範囲で作り直した回数（拡大鏡の M-1：広い範囲が上限を超えたとき） */
  fallbacks: number;
  /** 前に広い範囲が多すぎた倍率なので、広い方を試さず初めから小さい方で作った回数（印の付け直しの無駄を省く） */
  wideSkips: number;
}

/** 1 回の作業で印を付ける升の項目の数（このたびに時間を見る） */
const MARK_ITEMS = 2048;
/** 印から番号を詰めるときの一時の置き場（本数） */
const STAGE = 1 << 16;

export class KCull {
  private readonly bits: Uint32Array;
  private readonly stage = new Uint32Array(STAGE);
  private readonly corner: WebGLBuffer;
  private slots: Slot[] = [];
  /** いま使っている表（slots の番号、無ければ -1） */
  private active = -1;
  private disposed = false;
  private job: {
    rect: Rect; pads: Rect | null; zoom: number; phase: 'mark' | 'count' | 'emit'; fallback: CullAsk | null;
    cur: { L: number; gy: number; q: number } | null; w: number; total: number; at: number; used: number;
    slot: number; frames: number; ms: number;
  } | null = null;
  /** この倍率以下では、多すぎて作れなかった（倍率を上げるまで頼まない） */
  private failZoom = 0;
  /** この倍率以下では、広い範囲（M-1）が多すぎた。小さい方の範囲から作る（倍率を上げたらまた広い方を試す） */
  private wideFailZoom = 0;
  readonly stats: KCullStats = {
    starts: 0, done: 0, cancels: 0, tooBig: 0, usedFrames: 0, fullFrames: 0, lastJob: { frames: 0, ms: 0, count: 0 }, steps: [], jobs: [],
    maxOver: 0, fallbacks: 0, wideSkips: 0,
  };
  /** GPU に置いた量（表 2 つ）のいちばん大きかった値（バイト。作りかけと使っている表の両方、取り直しの途中も含む） */
  peakGpuBytes = 0;

  /**
   * gl：描画面、n：描く線分（仮の番号）の数、index：吸着の索引、cap：表に入れる本数の上限（これを超える範囲は作らない）。
   * K の頂点シェーダは location 1 に番号（aIdx）を受ける
   */
  constructor(private readonly gl: WebGL2RenderingContext, readonly n: number, private readonly index: CullIndex, readonly cap: number) {
    this.bits = new Uint32Array(Math.ceil(n / 32));
    this.corner = gl.createBuffer()!;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.corner);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, -1, 0, 1, 1, -1, 1, 1]), gl.STATIC_DRAW);
    gl.bindBuffer(gl.ARRAY_BUFFER, null);
  }

  /** GPU の量（表 2 つの確保した大きさ、バイト） */
  get gpuBytes(): number {
    return this.slots.reduce((a, s) => a + s.cap * 4, 0);
  }

  /** 本体側の量（印の表と詰める一時の置き場、バイト） */
  get cpuBytes(): number {
    return this.bits.byteLength + this.stage.byteLength;
  }

  /** 作りかけがあるか */
  get pending(): boolean {
    return this.job !== null;
  }

  /** いまの表（無ければ null） */
  get current(): { vao: WebGLVertexArrayObject; count: number; rect: Rect; zoom: number; pads: Rect | null } | null {
    const s = this.active >= 0 ? this.slots[this.active] : null;
    return s && s.rect ? { vao: s.vao, count: s.count, rect: s.rect, zoom: s.zoom, pads: s.pads } : null;
  }

  /** いまの表で need（線の太さの分を足した見える範囲）を描けるか */
  covers(need: Rect): boolean {
    const c = this.current;
    return !!c && inside(need, c.rect);
  }

  /** 作りかけが出来上がったら need を覆うか */
  pendingCovers(need: Rect): boolean {
    return !!this.job && inside(need, this.job.rect);
  }

  /** この倍率では多すぎて作れないと分かっているか */
  tooBigAt(zoom: number): boolean {
    return zoom <= this.failZoom * 1.2;
  }

  /**
   * 範囲 rect（図面座標）の表を作り始める（前の作りかけはやめる）。そのこまでは何もしない（step で進める）。
   * opt.pads：見える範囲の外へ足した幅（記録するだけ）。opt.fallback：rect が多すぎて作れないとき、代わりに作る小さい範囲
   * （拡大鏡の M-1。無ければ今までどおり、その倍率では作らない）
   */
  request(rect: Rect, zoom: number, opt?: { pads?: Rect; fallback?: CullAsk }): void {
    if (this.disposed) return;
    if (this.job) this.cancel();
    this.bits.fill(0);
    // 使っていない方の置き場に作る
    const slot = this.active === 0 ? 1 : 0;
    let fallback = opt?.fallback ?? null, pads = opt?.pads ?? null;
    if (fallback && zoom <= this.wideFailZoom) {
      rect = fallback.rect; pads = fallback.pads; fallback = null;
      this.stats.wideSkips++;
    }
    this.job = { rect, pads, zoom, phase: 'mark', fallback, cur: null, w: 0, total: 0, at: 0, used: 0, slot, frames: 0, ms: 0 };
    this.stats.starts++;
  }

  /** 作りかけをやめる */
  cancel(): void {
    if (!this.job) return;
    this.job = null;
    this.stats.cancels++;
  }

  /** 表を捨てる（図面の表示はそのまま。次は作り直す）。clear なら「多すぎた倍率」と時間の記録も忘れる（確かめ用の比べ、D-177） */
  reset(clear = false): void {
    this.cancel();
    if (clear) {
      this.failZoom = 0;
      this.wideFailZoom = 0;
      this.stats.jobs.length = 0;
      this.stats.maxOver = 0;
      this.peakGpuBytes = this.gpuBytes;
    }
    this.active = -1;
    for (const s of this.slots) { s.rect = null; s.count = 0; s.pads = null; }
  }

  /**
   * 作りかけを budget ms ほど進める。出来上がって入れ替えたら true。
   * 選ぶ中身（印）と詰める順番は、分けずに作ったときとまったく同じ（印は「または」で付け、番号は小さい順に詰める）
   */
  step(budget: number): boolean {
    const j = this.job;
    if (!j || this.disposed) return false;
    const t0 = performance.now();
    const deadline = t0 + budget;
    const bits = this.bits;
    let finished = false;
    try {
      if (j.phase === 'mark') {
        do {
          j.cur = this.index.markRectStep(j.rect[0], j.rect[1], j.rect[2], j.rect[3], bits, j.cur, MARK_ITEMS);
          if (j.cur === null) { j.phase = 'count'; j.w = 0; break; }
        } while (performance.now() < deadline);
      }
      if (j.phase === 'count') {
        // 印の数を数える（4,096 語ごとに時間を見る）
        let total = j.total, w = j.w;
        const nw = bits.length;
        while (w < nw) {
          const end = Math.min(nw, w + 4096);
          for (; w < end; w++) { let v = bits[w]; while (v) { v &= v - 1; total++; } }
          if (w < nw && performance.now() >= deadline) break;
        }
        j.total = total; j.w = w;
        if (w >= nw) {
          if (total > this.cap && j.fallback) {
            // 広い範囲では多すぎる（拡大鏡の M-1）。頼まれた小さい方の範囲で、印を付け直す
            this.stats.fallbacks++;
            this.wideFailZoom = Math.max(this.wideFailZoom, j.zoom);
            bits.fill(0);
            j.rect = j.fallback.rect; j.pads = j.fallback.pads; j.fallback = null;
            j.phase = 'mark'; j.cur = null; j.w = 0; j.total = 0;
            this.record(j, t0, budget);
            return false;
          }
          if (total > this.cap) {
            // 多すぎる（全部を描くのと大きく変わらない・GPU の量の上限）。この倍率では作らない
            this.failZoom = Math.max(this.failZoom, j.zoom);
            this.stats.tooBig++;
            this.job = null;
            this.record(j, t0, budget);
            return false;
          }
          this.ensure(j.slot, total);
          j.phase = 'emit'; j.w = 0; j.at = 0; j.used = 0;
        }
      }
      if (j.phase === 'emit' && performance.now() < deadline) {
        const gl = this.gl, s = this.slots[j.slot], st = this.stage, nw = bits.length;
        let w = j.w, used = j.used;
        const flush = (): void => {
          if (!used) return;
          gl.bindBuffer(gl.ARRAY_BUFFER, s.buf);
          gl.bufferSubData(gl.ARRAY_BUFFER, j.at * 4, st.subarray(0, used));
          j.at += used; used = 0;
        };
        while (w < nw) {
          const end = Math.min(nw, w + 1024);
          for (; w < end; w++) {
            let v = bits[w];
            if (v === 0) continue;
            const base = w << 5;
            while (v) {
              const low = v & -v;
              st[used++] = base + 31 - Math.clz32(low);
              v ^= low;
              if (used === STAGE) flush();
            }
          }
          if (w < nw && performance.now() >= deadline) break;
        }
        flush();
        gl.bindBuffer(gl.ARRAY_BUFFER, null);
        j.w = w; j.used = used;
        if (w >= nw) {
          s.count = j.at; s.rect = j.rect; s.zoom = j.zoom; s.pads = j.pads;
          this.active = j.slot;
          this.job = null;
          this.stats.done++;
          finished = true;
        }
      }
    } catch (e) {
      // 作れなかった（GPU のメモリなど）。表は使わない（全部を描く）
      this.job = null;
      this.reset();
      throw e;
    }
    this.record(j, t0, budget);
    if (finished) {
      this.stats.lastJob = { frames: j.frames, ms: j.ms, count: this.slots[j.slot].count };
      push(this.stats.jobs, j.ms, 500);
    }
    return finished;
  }

  private record(j: { frames: number; ms: number }, t0: number, budget: number): void {
    const ms = performance.now() - t0;
    j.frames++; j.ms += ms;
    push(this.stats.steps, ms, 2000);
    if (ms - budget > this.stats.maxOver) this.stats.maxOver = ms - budget;
  }

  /** 置き場 k を total 本が入る大きさにする（足りなければ 1.25 倍で取り直す。上限 cap） */
  private ensure(k: number, total: number): void {
    const gl = this.gl;
    while (this.slots.length <= k) {
      const buf = gl.createBuffer()!;
      const vao = gl.createVertexArray()!;
      gl.bindVertexArray(vao);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.corner);
      gl.enableVertexAttribArray(0);
      gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
      gl.bindBuffer(gl.ARRAY_BUFFER, buf);
      gl.bufferData(gl.ARRAY_BUFFER, 4, gl.DYNAMIC_DRAW);
      gl.enableVertexAttribArray(1);
      gl.vertexAttribIPointer(1, 1, gl.UNSIGNED_INT, 0, 0);
      gl.vertexAttribDivisor(1, 1);
      gl.bindVertexArray(null);
      gl.bindBuffer(gl.ARRAY_BUFFER, null);
      this.slots.push({ buf, vao, cap: 1, count: 0, rect: null, zoom: 0, pads: null });
    }
    const s = this.slots[k];
    if (total <= s.cap) return;
    const want = Math.min(this.cap, Math.max(total, Math.ceil(s.cap * 1.25), 65536));
    // 取り直しの間は古い置き場と新しい置き場が両方あるかもしれないので、両方の分を最大の量に数える
    this.peakGpuBytes = Math.max(this.peakGpuBytes, this.gpuBytes + want * 4);
    gl.bindBuffer(gl.ARRAY_BUFFER, s.buf);
    gl.bufferData(gl.ARRAY_BUFFER, want * 4, gl.DYNAMIC_DRAW);
    gl.bindBuffer(gl.ARRAY_BUFFER, null);
    s.cap = want;
  }

  /** GPU の置き場を消す。描画面が失われたあとでも呼んでよい */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.job = null;
    const gl = this.gl;
    if (gl.isContextLost()) return;
    for (const s of this.slots) { gl.deleteBuffer(s.buf); gl.deleteVertexArray(s.vao); }
    gl.deleteBuffer(this.corner);
    this.slots = [];
  }
}

function push(a: number[], v: number, max: number): void {
  a.push(v);
  if (a.length > max) a.splice(0, a.length - max);
}

/** 並べた時間の平均・95%・最大（ms、小数 1 桁） */
export function timeStats(t: number[]): { n: number; avg: number; p95: number; max: number } {
  if (!t.length) return { n: 0, avg: 0, p95: 0, max: 0 };
  const s = [...t].sort((a, b) => a - b);
  const r1 = (x: number): number => Math.round(x * 10) / 10;
  return { n: t.length, avg: r1(t.reduce((a, b) => a + b, 0) / t.length), p95: r1(s[Math.min(s.length - 1, Math.floor(s.length * 0.95))]), max: r1(s[s.length - 1]) };
}
