// 描画を速くする試作のうち、確かめ用ビルドの検査だけで使うもの（ふだんの描画には入れない）。
// - CompactDraw（詰めた写し）：見えている線分だけを、番号の順のまま GPU の別の置き場に詰めて描く
//   ・GPU の中で写す形（prepareCopy）：いま描いている線分の GPU の置き場から copyBufferSubData で写す。本体側で線分を作らない
//   ・本体側で詰める形（prepare）：ひと続きが多すぎて写す回数が増えすぎる（散らばった図面）ときだけ使う
// - FullViewCache（全体表示の絵の作り置き）：全体表示を描いた画面をそのまま絵に写して取っておき、
//   **表示の状態が完全に同じ**（図面・表示の位置・倍率・レイヤ・線色・画面の大きさ・背景など）ときだけ、その絵を置く。
//   状態が 1 つでも違えば使わない（呼ぶ側が今の描き方で描く）
// 描く順番・シェーダ・線の太さ・色・破線は今と同じ（描かない線分を減らすだけ／同じ絵を置くだけ）
import type { Scene } from '../render/builder.ts';
import { segsOf } from '../render/segs.ts';
import { JOIN_MAX_TURN, NOT_JOINED, joinAt, joinTangentsRange, type Renderer, type View } from '../render/renderer.ts';

/** 詰めた写しが使う索引（第3段階の何段かの升目の索引の markRect） */
export interface MarkIndex {
  markRect(x0: number, y0: number, x1: number, y1: number, bits: Uint32Array): number;
  /** markRect を分けて進める形（D-138 3 の試作。無ければ範囲を選ぶ所は分けない） */
  markRectStep?(x0: number, y0: number, x1: number, y1: number, bits: Uint32Array,
    cur: { L: number; gy: number; q: number } | null, maxItems: number): { L: number; gy: number; q: number } | null;
}

export class CompactDraw {
  /** GPU の中で写すときの、ひと続きの数の上限（これを超えたら本体側で詰める形にする） */
  static MAX_RUNS = 8192;
  /**
   * 使い分け（D-129 の試作）の目安。**どちらも暫定値**。
   * ひと続きの数が SWITCH_RUNS を超える、または「写す本数」の SWITCH_RATIO 倍を超えるなら、図面の配列から直接詰める。
   * PC の測定（10 図面・359 表示）では、本数の 0.5% で切り替えるのがいちばん無駄が少なかった（8,192 で切り替えると最大 51ms 余計）
   */
  static SWITCH_RUNS = Infinity;
  static SWITCH_RATIO = 0.005;
  private readonly gl: WebGL2RenderingContext;
  private readonly g: ReturnType<typeof segsOf>;
  readonly n: number;
  private readonly bits: Uint32Array;
  readonly vao: WebGLVertexArrayObject;
  private readonly bufs: WebGLBuffer[];
  private readonly corner: WebGLBuffer;
  /** 詰めた本数 */
  count = 0;
  /** 作った範囲と、そのときの倍率 */
  rect: [number, number, number, number] | null = null;
  zoom = 0;
  /** GPU の置き場の大きさ（本数）。足りなくなったときだけ 1.5 倍に取り直す */
  capacity = 0;
  /** GPU の追加（いまの置き場の大きさ、バイト） */
  gpuBytes = 0;
  /** 直近に作り直したときのひと続きの数 */
  runCount = 0;
  /** 直近の写す形で、ひと続きが多すぎて作らなかったか */
  tooManyRuns = false;
  /** 直近の作り直しの形と時間（ms） */
  lastHow: '写す' | '詰める' | '直接' | '' = '';
  lastMs = 0;
  /** 本体側で詰める形の一時の置き場（使ったときだけ作る。バイト） */
  tempBytes = 0;
  /**
   * 作り直しの間にいちばん多く持った量（数えた量。端末の実測ではない）：GPU の置き場を取り直すときは古い置き場と新しい置き場の両方、
   * それに本体側の印の表と一時の置き場を足したもの
   */
  peakBytes = 0;
  private stage: { pos: Float32Array; color: Uint16Array; layer: Uint8Array; join: Int16Array; style: Uint8Array; dist: Float32Array } | null = null;
  private win: { pos: Float32Array; color: Uint16Array; layer: Uint8Array; style: Uint8Array; dist: Float32Array; join: Int16Array } | null = null;

  constructor(gl: WebGL2RenderingContext, scene: Scene, private readonly index: MarkIndex, readonly cap = 1 << 20) {
    this.gl = gl;
    this.g = segsOf(scene);
    this.n = this.g.count;
    this.bits = new Uint32Array(Math.ceil(this.n / 32));
    this.vao = gl.createVertexArray()!;
    this.corner = gl.createBuffer()!;
    gl.bindVertexArray(this.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.corner);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, -1, 0, 1, 1, -1, 1, 1]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    this.bufs = [0, 1, 2, 3, 4, 5].map(() => gl.createBuffer()!);
    const [bp, bc, bl, bj, bs, bd] = this.bufs;
    const at = (buf: WebGLBuffer, loc: number, fn: () => void): void => { gl.bindBuffer(gl.ARRAY_BUFFER, buf); gl.enableVertexAttribArray(loc); fn(); gl.vertexAttribDivisor(loc, 1); };
    at(bp, 1, () => gl.vertexAttribPointer(1, 4, gl.FLOAT, false, 0, 0));
    at(bc, 2, () => gl.vertexAttribIPointer(2, 1, gl.UNSIGNED_SHORT, 0, 0));
    at(bl, 3, () => gl.vertexAttribIPointer(3, 1, gl.UNSIGNED_BYTE, 0, 0));
    at(bj, 4, () => gl.vertexAttribIPointer(4, 2, gl.SHORT, 0, 0));
    at(bs, 5, () => gl.vertexAttribIPointer(5, 1, gl.UNSIGNED_BYTE, 0, 0));
    at(bd, 6, () => gl.vertexAttribPointer(6, 1, gl.FLOAT, false, 0, 0));
    gl.bindVertexArray(null);
  }

  /** 本体側の追加（印の表、バイト）。本体側で詰める形を使ったときは、その一時の置き場も足す */
  get cpuBytes(): number {
    return this.bits.byteLength + this.tempBytes;
  }

  /** 今の写しで、この表示（範囲は線の太さの分を含めたもの）を描けるか */
  covers(x0: number, y0: number, x1: number, y1: number, zoom: number): boolean {
    const r = this.rect;
    return !!r && x0 >= r[0] && y0 >= r[1] && x1 <= r[2] && y1 <= r[3] && zoom <= this.zoom * 4;
  }

  /** 写しを捨てる（次は必ず作り直す） */
  reset(): void {
    this.rect = null;
    this.count = 0;
  }

  /**
   * 範囲（画面より広め）の写しを作る。まず GPU の中で写す形、ひと続きが多すぎれば本体側で詰める形。
   * 印が cap 本を超えたら作らずに false
   */
  build(x0: number, y0: number, x1: number, y1: number, zoom: number, src: WebGLBuffer[]): boolean {
    const t = performance.now();
    let ok = this.prepareCopy(x0, y0, x1, y1, zoom, src);
    this.lastHow = '写す';
    if (!ok && this.runCount > CompactDraw.MAX_RUNS) {
      ok = this.prepare(x0, y0, x1, y1, zoom);
      this.lastHow = '詰める';
    }
    this.lastMs = performance.now() - t;
    return ok;
  }

  /**
   * 使い分け（D-129 の独立試作。ふだんの描画には入れない）：
   * ひと続きが SWITCH_RUNS 以下なら GPU の中で写す。多ければ、図面の配列（arr）があれば直接詰める、
   * 円の線分を持たない形（第2段階）で配列がなければ、本体側で詰める形（prepare）。印は 1 回だけ付ける
   */
  buildAuto(x0: number, y0: number, x1: number, y1: number, zoom: number, src: WebGLBuffer[],
    arr: { pos: Float32Array; color: Uint16Array; layer: Uint8Array; style: Uint8Array; dist: Float32Array } | null,
    limit = CompactDraw.SWITCH_RUNS, ratio = CompactDraw.SWITCH_RATIO): boolean {
    const t = performance.now();
    let ok = this.prepareCopy(x0, y0, x1, y1, zoom, src, limit, ratio);
    this.lastHow = '写す';
    if (!ok && this.tooManyRuns) {
      if (arr) { ok = this.prepareDirect(x0, y0, x1, y1, zoom, arr, true); this.lastHow = '直接'; }
      else { ok = this.prepare(x0, y0, x1, y1, zoom); this.lastHow = '詰める'; }
    }
    this.lastMs = performance.now() - t;
    this.peakBytes = Math.max(this.peakBytes, this.gpuBytes + this.cpuBytes);
    return ok;
  }

  /** 印を付けて、ひと続き [始まり, 終わり) に直す。gap 本以下のすき間はつなぐ */
  private runsOf(x0: number, y0: number, x1: number, y1: number, gap: number): { runs: number[]; total: number } {
    const bits = this.bits, n = this.n;
    bits.fill(0);
    this.index.markRect(x0, y0, x1, y1, bits);
    const runs: number[] = [];
    let total = 0, s = -1, e = -1;
    const close = (a: number, b: number): void => {
      if (runs.length && a - runs[runs.length - 1] <= gap) { total += b - runs[runs.length - 1]; runs[runs.length - 1] = b; }
      else { runs.push(a, b); total += b - a; }
    };
    for (let w = 0; w < bits.length; w++) {
      let v = bits[w];
      if (v === 0) { if (s >= 0) { close(s, e); s = -1; } continue; }
      if (v === 0xffffffff) { if (s < 0) s = w * 32; e = Math.min(n, w * 32 + 32); continue; }
      for (let k = 0; k < 32; k++) {
        const on = (v & 1) === 1; v >>>= 1;
        const i = w * 32 + k;
        if (on) { if (s < 0) s = i; e = i + 1; } else if (s >= 0) { close(s, e); s = -1; }
      }
    }
    if (s >= 0) close(s, Math.min(n, e));
    return { runs, total };
  }

  private ensure(total: number): void {
    if (total <= this.capacity) return;
    const gl = this.gl;
    const sizes = [16, 2, 1, 4, 1, 4];
    const want = Math.min(this.cap, Math.max(total, Math.ceil(this.capacity * 1.5), 1024));
    this.peakBytes = Math.max(this.peakBytes, this.gpuBytes + want * 28 + this.cpuBytes);
    this.bufs.forEach((b, k) => { gl.bindBuffer(gl.ARRAY_BUFFER, b); gl.bufferData(gl.ARRAY_BUFFER, want * sizes[k], gl.DYNAMIC_DRAW); });
    this.capacity = want;
    this.gpuBytes = want * 28;
  }

  /** GPU の中で写す形。ひと続きが MAX_RUNS を超えたら作らずに false */
  prepareCopy(x0: number, y0: number, x1: number, y1: number, zoom: number, src: WebGLBuffer[], maxRuns = CompactDraw.MAX_RUNS, maxRatio = Infinity): boolean {
    const gl = this.gl;
    let { runs, total } = this.runsOf(x0, y0, x1, y1, 64);
    if (total > this.cap) ({ runs, total } = this.runsOf(x0, y0, x1, y1, 16));
    this.runCount = runs.length / 2;
    this.tooManyRuns = this.runCount > maxRuns || this.runCount > maxRatio * total;
    if (total > this.cap || this.tooManyRuns) { this.reset(); return false; }
    this.ensure(total);
    const sizes = [16, 2, 1, 4, 1, 4];
    for (let k = 0; k < 6; k++) {
      gl.bindBuffer(gl.COPY_READ_BUFFER, src[k]);
      gl.bindBuffer(gl.COPY_WRITE_BUFFER, this.bufs[k]);
      const sz = sizes[k];
      let at = 0;
      for (let r = 0; r < runs.length; r += 2) {
        const len = runs[r + 1] - runs[r];
        gl.copyBufferSubData(gl.COPY_READ_BUFFER, gl.COPY_WRITE_BUFFER, runs[r] * sz, at * sz, len * sz);
        at += len;
      }
    }
    gl.bindBuffer(gl.COPY_READ_BUFFER, null);
    gl.bindBuffer(gl.COPY_WRITE_BUFFER, null);
    this.count = total;
    this.rect = [x0, y0, x1, y1];
    this.zoom = zoom;
    return true;
  }

  /** 本体側で詰める形（散らばった図面のとき）。印が cap 本を超えたら作らずに false */
  prepare(x0: number, y0: number, x1: number, y1: number, zoom: number): boolean {
    const gl = this.gl, g = this.g, n = this.n;
    const { runs, total } = this.runsOf(x0, y0, x1, y1, 0);
    this.runCount = runs.length / 2;
    if (total > this.cap) { this.reset(); return false; }
    this.ensure(total);
    const STAGE = 1 << 15;
    if (!this.stage || !this.win) {
      this.stage = { pos: new Float32Array(STAGE * 4), color: new Uint16Array(STAGE), layer: new Uint8Array(STAGE), join: new Int16Array(STAGE * 2), style: new Uint8Array(STAGE), dist: new Float32Array(STAGE) };
      this.win = { pos: new Float32Array((STAGE + 2) * 4), color: new Uint16Array(STAGE + 2), layer: new Uint8Array(STAGE + 2), style: new Uint8Array(STAGE + 2), dist: new Float32Array(STAGE + 2), join: new Int16Array(STAGE * 2) };
      this.tempBytes = Object.values(this.stage).reduce((a, x) => a + x.byteLength, 0) + Object.values(this.win).reduce((a, x) => a + x.byteLength, 0);
    }
    const st = this.stage, wn = this.win;
    let at = 0, used = 0;
    const flush = (): void => {
      if (used === 0) return;
      const put = (k: number, data: ArrayBufferView, bytes: number): void => { gl.bindBuffer(gl.ARRAY_BUFFER, this.bufs[k]); gl.bufferSubData(gl.ARRAY_BUFFER, at * bytes, data); };
      put(0, st.pos.subarray(0, used * 4), 16); put(1, st.color.subarray(0, used), 2); put(2, st.layer.subarray(0, used), 1);
      put(3, st.join.subarray(0, used * 2), 4); put(4, st.style.subarray(0, used), 1); put(5, st.dist.subarray(0, used), 4);
      at += used; used = 0;
    };
    for (let r = 0; r < runs.length; r += 2) {
      for (let from = runs[r]; from < runs[r + 1];) {
        const c = Math.min(runs[r + 1] - from, STAGE - used);
        const to = from + c;
        // 前後の 1 本も作る（つながりは隣の線分を見るため。今の送り方と同じ）
        const lo = Math.max(0, from - 1), hi = Math.min(n, to + 1), m = hi - lo, a = from - lo;
        g.fill(lo, hi, { pos: wn.pos, color: wn.color, layer: wn.layer, style: wn.style, dist: wn.dist });
        joinTangentsRange(wn.pos.subarray(0, m * 4), wn.color.subarray(0, m), wn.layer.subarray(0, m), a, a + c, wn.join);
        st.pos.set(wn.pos.subarray(a * 4, (a + c) * 4), used * 4);
        st.color.set(wn.color.subarray(a, a + c), used);
        st.layer.set(wn.layer.subarray(a, a + c), used);
        st.style.set(wn.style.subarray(a, a + c), used);
        st.dist.set(wn.dist.subarray(a, a + c), used);
        st.join.set(wn.join.subarray(0, c * 2), used * 2);
        used += c; from = to;
        if (used === STAGE) flush();
      }
    }
    flush();
    this.count = total;
    this.rect = [x0, y0, x1, y1];
    this.zoom = zoom;
    return true;
  }

  /**
   * 本体側で詰める形の速い版（D-127 ③の試作）：円の線分を持っている形の図面だけ。
   * 印の付いた線分を 1 本ずつ、図面の配列から直接詰める（ひと続きごとの小分けの配列を作らない）。
   * つながりは今と同じ joinAt で、その線分の前後だけを見て作る。印が cap 本を超えたら作らずに false
   */
  prepareDirect(x0: number, y0: number, x1: number, y1: number, zoom: number,
    arr: { pos: Float32Array; color: Uint16Array; layer: Uint8Array; style: Uint8Array; dist: Float32Array }, marked = false): boolean {
    const gl = this.gl, n = this.n, bits = this.bits;
    if (!marked) { bits.fill(0); this.index.markRect(x0, y0, x1, y1, bits); }
    let total = 0;
    for (let w = 0; w < bits.length; w++) { let v = bits[w]; while (v) { v &= v - 1; total++; } }
    this.runCount = 0;
    if (total > this.cap) { this.reset(); return false; }
    this.ensure(total);
    const STAGE = 1 << 15;
    if (!this.stage) {
      this.stage = { pos: new Float32Array(STAGE * 4), color: new Uint16Array(STAGE), layer: new Uint8Array(STAGE), join: new Int16Array(STAGE * 2), style: new Uint8Array(STAGE), dist: new Float32Array(STAGE) };
      this.tempBytes = Object.values(this.stage).reduce((a, x) => a + x.byteLength, 0);
    }
    const st = this.stage;
    const { pos, color, layer, style, dist } = arr;
    const minCos = Math.cos(JOIN_MAX_TURN);
    let at = 0, used = 0, prevI = -2, prevJoin = NOT_JOINED;
    const flush = (): void => {
      if (used === 0) return;
      const put = (k: number, data: ArrayBufferView, bytes: number): void => { gl.bindBuffer(gl.ARRAY_BUFFER, this.bufs[k]); gl.bufferSubData(gl.ARRAY_BUFFER, at * bytes, data); };
      put(0, st.pos.subarray(0, used * 4), 16); put(1, st.color.subarray(0, used), 2); put(2, st.layer.subarray(0, used), 1);
      put(3, st.join.subarray(0, used * 2), 4); put(4, st.style.subarray(0, used), 1); put(5, st.dist.subarray(0, used), 4);
      at += used; used = 0;
    };
    const one = (i: number): void => {
      const o = used * 4, p = i * 4;
      st.pos[o] = pos[p]; st.pos[o + 1] = pos[p + 1]; st.pos[o + 2] = pos[p + 2]; st.pos[o + 3] = pos[p + 3];
      st.color[used] = color[i]; st.layer[used] = layer[i]; st.style[used] = style[i]; st.dist[used] = dist[i];
      // 始点の側＝i-1 と i のつながり（直前に詰めた線分が i-1 なら、その終点の側の値と同じ）
      st.join[used * 2] = i === 0 ? NOT_JOINED : prevI === i - 1 ? prevJoin : joinAt(pos, color, layer, i, minCos);
      const e = i + 1 < n ? joinAt(pos, color, layer, i + 1, minCos) : NOT_JOINED;
      st.join[used * 2 + 1] = e;
      prevI = i; prevJoin = e;
      if (++used === STAGE) flush();
    };
    for (let w = 0; w < bits.length; w++) {
      let v = bits[w];
      if (v === 0) continue;
      const base = w * 32;
      if (v === 0xffffffff) { const end = Math.min(n, base + 32); for (let i = base; i < end; i++) one(i); continue; }
      while (v) { const low = v & -v; one(base + 31 - Math.clz32(low)); v ^= low; }
    }
    flush();
    this.count = total;
    this.rect = [x0, y0, x1, y1];
    this.zoom = zoom;
    return true;
  }

  // ---------------------------------------------------------------- 分けて作る（D-135 の試作）

  /**
   * 直接詰める形を、何こまかに分けて作るときの途中の状態。作っている間は写しを使わない
   * （rect は null のまま。呼ぶ側はそのこまを今の描き方か A3 で描く。画面は今と同じ）
   */
  private job: {
    rect: [number, number, number, number]; zoom: number; w: number; at: number; used: number; prevI: number; prevJoin: number; total: number;
    arr: { pos: Float32Array; color: Uint16Array; layer: Uint8Array; style: Uint8Array; dist: Float32Array };
    /**
     * 範囲を選ぶ所も分けるとき（D-138 3）の段階：印を付ける（mark）→ ひと続きに直す（runs。gap 64、多すぎれば 16 でもう一度）→
     * 詰める（direct）。startSliced で始めたときは初めから direct
     */
    phase: 'mark' | 'runs' | 'direct';
    cur: { L: number; gy: number; q: number } | null;
    src: WebGLBuffer[] | null; ratio: number; gap: number;
    runs: number[]; rTotal: number; rs: number; re: number;
  } | null = null;
  /** 範囲を選ぶ所も分けたときに、選び終えて GPU の中で写す形で作り切った回数・作れずにやめた回数（D-138 3） */
  splitCount = { copyDone: 0, fail: 0 };
  /** 直近の分けて作る 1 回で、範囲を選ぶ所（印・ひと続き）に使った時間の合計と、こまの数（D-138 3） */
  jobSelectMs = 0;
  jobSelectFrames = 0;
  /** 直近に分けて作った写しの、作り始めから出来上がりまでのこま数と、作るのに使った時間の合計（ms） */
  jobFrames = 0;
  jobMs = 0;
  /**
   * 分けて作る回数（D-136）：始めた（直接詰める形を分けて作り始めた）・出来上がった・取りやめた（出来上がる前に捨てた）。
   * GPU の中で写す形がそのこまで作れたときは copyDone に数える（分けていない）
   */
  sliceCount = { starts: 0, done: 0, cancels: 0, copyDone: 0 };
  /** 写しを作り終えるたびに 1 増える番号（古い写しを使っていないかを呼ぶ側で確かめる） */
  serial = 0;
  /** 直近の startSliced の内訳（ms）：範囲を選ぶ（印を付ける・GPU の中で写す形を試す）・置き場を用意する（配列の確保） */
  lastStart = { select: 0, alloc: 0 };
  /** 作りかけが持つ、ひと続きの表の長さ（範囲を選ぶ所も分けたときだけ。保持データ量を見るため） */
  get pendingRuns(): number {
    return this.job ? this.job.runs.length : 0;
  }
  /** 直近の stepSliced で、範囲を選ぶ所に使った時間（ms。選ぶ段階でなければ 0） */
  lastSelectStep = 0;
  /** 作りかけがあるか */
  get pending(): boolean {
    return this.job !== null;
  }

  /** 作りかけの写しの範囲（無ければ null） */
  get pendingRect(): [number, number, number, number] | null {
    return this.job ? this.job.rect : null;
  }

  /** 作りかけの写しが、この表示（範囲と倍率）を覆うか */
  pendingCovers(x0: number, y0: number, x1: number, y1: number, zoom: number): boolean {
    const r = this.job?.rect;
    return !!r && x0 >= r[0] && y0 >= r[1] && x1 <= r[2] && y1 <= r[3] && zoom <= this.job!.zoom * 4;
  }

  /** 作りかけをやめる（置き場はそのまま。次に作るときに上書きする） */
  cancelJob(): void {
    if (this.job) this.sliceCount.cancels++;
    this.job = null;
  }

  /**
   * 分けて作り始める。まず GPU の中で写す形を試し（速いのでそのこまで作り切る。作れたら 'done'）、
   * ひと続きが多すぎて図面の配列があれば、直接詰める形を分けて作り始める（'started'）。どちらも作れなければ 'fail'
   */
  startSliced(x0: number, y0: number, x1: number, y1: number, zoom: number, src: WebGLBuffer[],
    arr: { pos: Float32Array; color: Uint16Array; layer: Uint8Array; style: Uint8Array; dist: Float32Array } | null,
    ratio = CompactDraw.SWITCH_RATIO): 'done' | 'started' | 'fail' {
    const t = performance.now();
    this.cancelJob();
    this.lastStart = { select: 0, alloc: 0 };
    if (this.prepareCopy(x0, y0, x1, y1, zoom, src, CompactDraw.SWITCH_RUNS, ratio)) {
      this.lastHow = '写す'; this.lastMs = performance.now() - t; this.jobFrames = 1; this.jobMs = this.lastMs;
      this.lastStart.select = this.lastMs;
      this.sliceCount.copyDone++; this.serial++;
      return 'done';
    }
    if (!this.tooManyRuns || !arr) { this.lastMs = performance.now() - t; this.lastStart.select = this.lastMs; return 'fail'; }
    // 印は prepareCopy で付けてある
    const bits = this.bits;
    let total = 0;
    for (let w = 0; w < bits.length; w++) { let v = bits[w]; while (v) { v &= v - 1; total++; } }
    if (total > this.cap) { this.reset(); this.lastMs = performance.now() - t; this.lastStart.select = this.lastMs; return 'fail'; }
    const ta = performance.now();
    this.lastStart.select = ta - t;
    this.ensure(total);
    // 作りかけの間は写しを使わない（範囲を消す。置き場の中身は作り直しで上書きされる）
    this.reset();
    this.lastStart.alloc = performance.now() - ta;
    this.job = {
      rect: [x0, y0, x1, y1], zoom, w: 0, at: 0, used: 0, prevI: -2, prevJoin: NOT_JOINED, total, arr,
      phase: 'direct', cur: null, src: null, ratio, gap: 64, runs: [], rTotal: 0, rs: -1, re: -1,
    };
    this.jobSelectMs = 0; this.jobSelectFrames = 0;
    this.sliceCount.starts++;
    this.lastHow = '直接';
    this.jobFrames = 0;
    this.jobMs = performance.now() - t;
    return 'started';
  }

  /**
   * 範囲を選ぶ所も分けて作り始める（D-138 3 の独立試作）。このこまでは印を消して作りかけを置くだけで、
   * 印を付ける・ひと続きに直す・（写す形なら）写す・（直接詰める形なら）詰める、をこのあとのこまで stepSliced が少しずつ進める。
   * 選ぶ結果・作る写しの中身と順番は startSliced とまったく同じ。索引が分けて印を付けられなければ startSliced と同じ形で始める
   */
  startSplit(x0: number, y0: number, x1: number, y1: number, zoom: number, src: WebGLBuffer[],
    arr: { pos: Float32Array; color: Uint16Array; layer: Uint8Array; style: Uint8Array; dist: Float32Array } | null,
    ratio = CompactDraw.SWITCH_RATIO): 'done' | 'started' | 'fail' {
    if (!this.index.markRectStep) return this.startSliced(x0, y0, x1, y1, zoom, src, arr, ratio);
    const t = performance.now();
    this.cancelJob();
    this.lastStart = { select: 0, alloc: 0 };
    this.reset();
    this.bits.fill(0);
    this.job = {
      rect: [x0, y0, x1, y1], zoom, w: 0, at: 0, used: 0, prevI: -2, prevJoin: NOT_JOINED, total: 0,
      arr: arr ?? { pos: new Float32Array(0), color: new Uint16Array(0), layer: new Uint8Array(0), style: new Uint8Array(0), dist: new Float32Array(0) },
      phase: 'mark', cur: null, src, ratio: arr ? ratio : -1, gap: 64, runs: [], rTotal: 0, rs: -1, re: -1,
    };
    this.sliceCount.starts++;
    this.lastHow = '';
    this.jobFrames = 0;
    this.lastStart.select = performance.now() - t;
    this.jobMs = this.lastStart.select;
    this.jobSelectMs = this.lastStart.select; this.jobSelectFrames = 0;
    return 'started';
  }

  /** 範囲を選ぶ所を budget まで進める。選び終えて写す形で作り切ったら 'done'、作れなければ 'fail'、続くなら 'more'、詰める段階へ進んだら 'direct' */
  private stepSelect(t: number, budget: number, maxWords: number): 'done' | 'fail' | 'more' | 'direct' {
    const j = this.job!, bits = this.bits, n = this.n;
    let words = 0;
    if (j.phase === 'mark') {
      // 升の項目を 2,048 件ずつ進め、そのたびに時間を見る
      do {
        j.cur = this.index.markRectStep!(j.rect[0], j.rect[1], j.rect[2], j.rect[3], bits, j.cur, 2048);
        if (j.cur === null) { j.phase = 'runs'; break; }
      } while (++words < maxWords && performance.now() - t < budget);
      if (j.phase === 'mark') return 'more';
    }
    // ひと続きに直す（runsOf と同じ。gap 本以下のすき間はつなぐ）。印の 1,024 語ごとに時間を見る
    const runs = j.runs, gap = j.gap;
    let total = j.rTotal, s = j.rs, e = j.re, w = j.w;
    const close = (a: number, b: number): void => {
      if (runs.length && a - runs[runs.length - 1] <= gap) { total += b - runs[runs.length - 1]; runs[runs.length - 1] = b; }
      else { runs.push(a, b); total += b - a; }
    };
    for (; w < bits.length; w++) {
      let v = bits[w];
      if (v === 0) { if (s >= 0) { close(s, e); s = -1; } }
      else if (v === 0xffffffff) { if (s < 0) s = w * 32; e = Math.min(n, w * 32 + 32); }
      else {
        for (let k = 0; k < 32; k++) {
          const on = (v & 1) === 1; v >>>= 1;
          const i = w * 32 + k;
          if (on) { if (s < 0) s = i; e = i + 1; } else if (s >= 0) { close(s, e); s = -1; }
        }
      }
      if ((w & 1023) === 1023 && (++words >= maxWords || performance.now() - t >= budget)) { w++; j.w = w; j.rTotal = total; j.rs = s; j.re = e; return 'more'; }
    }
    if (s >= 0) close(s, Math.min(n, e));
    // ここからは prepareCopy・startSliced と同じ決め方
    if (total > this.cap && gap === 64) {
      j.gap = 16; j.runs = []; j.rTotal = 0; j.rs = -1; j.re = -1; j.w = 0;
      return 'more';
    }
    this.runCount = runs.length / 2;
    const ratio = j.ratio < 0 ? CompactDraw.SWITCH_RATIO : j.ratio;
    this.tooManyRuns = this.runCount > CompactDraw.SWITCH_RUNS || this.runCount > ratio * total;
    j.w = 0;
    if (total <= this.cap && !this.tooManyRuns) {
      // GPU の中で写す（prepareCopy と同じ写し方。速いのでこのこまで作り切る）
      const gl = this.gl, src = j.src!;
      this.ensure(total);
      const sizes = [16, 2, 1, 4, 1, 4];
      for (let k = 0; k < 6; k++) {
        gl.bindBuffer(gl.COPY_READ_BUFFER, src[k]);
        gl.bindBuffer(gl.COPY_WRITE_BUFFER, this.bufs[k]);
        const sz = sizes[k];
        let at = 0;
        for (let r = 0; r < runs.length; r += 2) {
          const len = runs[r + 1] - runs[r];
          gl.copyBufferSubData(gl.COPY_READ_BUFFER, gl.COPY_WRITE_BUFFER, runs[r] * sz, at * sz, len * sz);
          at += len;
        }
      }
      gl.bindBuffer(gl.COPY_READ_BUFFER, null);
      gl.bindBuffer(gl.COPY_WRITE_BUFFER, null);
      this.count = total; this.rect = j.rect; this.zoom = j.zoom;
      this.lastHow = '写す';
      return 'done';
    }
    if (!this.tooManyRuns || j.ratio < 0) return 'fail';
    let cnt = 0;
    for (let q = 0; q < bits.length; q++) { let v = bits[q]; while (v) { v &= v - 1; cnt++; } }
    if (cnt > this.cap) return 'fail';
    this.ensure(cnt);
    j.total = cnt; j.phase = 'direct'; j.runs = [];
    this.lastHow = '直接';
    return 'direct';
  }

  /**
   * 作りかけを budget ms ほど進める（印の 32 語＝1,024 本ごとに時間を見る。印の無い語を飛ばすときも同じ間隔で見る）。出来上がったら true（そのこまから写しを使える）。
   * 詰める中身と順番は prepareDirect とまったく同じ
   */
  stepSliced(budget: number, maxWords = Infinity): boolean {
    const j = this.job;
    if (!j) return false;
    const t = performance.now();
    this.lastSelectStep = 0;
    if (j.phase !== 'direct') {
      const r = this.stepSelect(t, budget, maxWords);
      const ms = performance.now() - t;
      this.lastSelectStep = ms;
      this.jobSelectMs += ms; this.jobSelectFrames++;
      this.jobFrames++;
      this.jobMs += ms;
      if (r === 'more' || r === 'direct') return false;
      this.job = null;
      if (r === 'fail') { this.reset(); this.splitCount.fail++; this.lastMs = this.jobMs; return false; }
      this.lastMs = this.jobMs;
      this.splitCount.copyDone++; this.sliceCount.done++; this.serial++;
      return true;
    }
    const gl = this.gl, n = this.n, bits = this.bits;
    const STAGE = 1 << 15;
    if (!this.stage) {
      this.stage = { pos: new Float32Array(STAGE * 4), color: new Uint16Array(STAGE), layer: new Uint8Array(STAGE), join: new Int16Array(STAGE * 2), style: new Uint8Array(STAGE), dist: new Float32Array(STAGE) };
      this.tempBytes = Object.values(this.stage).reduce((a, x) => a + x.byteLength, 0);
    }
    const st = this.stage;
    const { pos, color, layer, style, dist } = j.arr;
    const minCos = Math.cos(JOIN_MAX_TURN);
    let at = j.at, used = j.used, prevI = j.prevI, prevJoin = j.prevJoin;
    const flush = (): void => {
      if (used === 0) return;
      const put = (k: number, data: ArrayBufferView, bytes: number): void => { gl.bindBuffer(gl.ARRAY_BUFFER, this.bufs[k]); gl.bufferSubData(gl.ARRAY_BUFFER, at * bytes, data); };
      put(0, st.pos.subarray(0, used * 4), 16); put(1, st.color.subarray(0, used), 2); put(2, st.layer.subarray(0, used), 1);
      put(3, st.join.subarray(0, used * 2), 4); put(4, st.style.subarray(0, used), 1); put(5, st.dist.subarray(0, used), 4);
      at += used; used = 0;
    };
    const one = (i: number): void => {
      const o = used * 4, p = i * 4;
      st.pos[o] = pos[p]; st.pos[o + 1] = pos[p + 1]; st.pos[o + 2] = pos[p + 2]; st.pos[o + 3] = pos[p + 3];
      st.color[used] = color[i]; st.layer[used] = layer[i]; st.style[used] = style[i]; st.dist[used] = dist[i];
      st.join[used * 2] = i === 0 ? NOT_JOINED : prevI === i - 1 ? prevJoin : joinAt(pos, color, layer, i, minCos);
      const e = i + 1 < n ? joinAt(pos, color, layer, i + 1, minCos) : NOT_JOINED;
      st.join[used * 2 + 1] = e;
      prevI = i; prevJoin = e;
      if (++used === STAGE) flush();
    };
    let w = j.w, words = 0;
    for (; w < bits.length; w++) {
      let v = bits[w];
      if (v !== 0) {
        const base = w * 32;
        if (v === 0xffffffff) { const end = Math.min(n, base + 32); for (let i = base; i < end; i++) one(i); }
        else while (v) { const low = v & -v; one(base + 31 - Math.clz32(low)); v ^= low; }
      }
      // 印の無い語を飛ばすときも、同じ間隔で時間を見る（D-136）
      // maxWords は確かめ用（作りかけの途中で止めて調べるため）。ふだんは使わない
      if (++words >= maxWords || ((w & 31) === 31 && performance.now() - t >= budget)) { w++; break; }
    }
    // 区切りのこまでは、たまった分を送っておく（次のこまで続きから詰める）
    flush();
    j.w = w; j.at = at; j.used = used; j.prevI = prevI; j.prevJoin = prevJoin;
    this.jobFrames++;
    this.jobMs += performance.now() - t;
    if (w < bits.length) return false;
    this.count = j.total;
    this.rect = j.rect;
    this.zoom = j.zoom;
    this.lastMs = this.jobMs;
    this.job = null;
    this.sliceCount.done++; this.serial++;
    return true;
  }

  release(): void {
    const gl = this.gl;
    this.cancelJob();
    for (const b of this.bufs) gl.deleteBuffer(b);
    gl.deleteBuffer(this.corner);
    gl.deleteVertexArray(this.vao);
    this.stage = null;
    this.win = null;
    this.tempBytes = 0;
    this.gpuBytes = 0;
    this.capacity = 0;
  }
}

// ---------------------------------------------------------------- 全体表示の絵の作り置き

const QUAD_VS = `#version 300 es
void main() {
  vec2 p = vec2(gl_VertexID == 1 ? 3.0 : -1.0, gl_VertexID == 2 ? 3.0 : -1.0);
  gl_Position = vec4(p, 0.0, 1.0);
}`;
const FV_FS = `#version 300 es
precision highp float;
uniform sampler2D uTex;
out vec4 fragColor;
void main() {
  fragColor = texelFetch(uTex, ivec2(floor(gl_FragCoord.xy)), 0);
}`;

/** 作り置きの絵を使ってよいかを決める、表示の状態（どれか 1 つでも違えば使わない） */
export interface FullViewState {
  /** 図面を見分ける印（開くたびに変わる番号など） */
  drawing: string;
  view: View;
  width: number;
  height: number;
  dpr: number;
  /** レイヤの表示（256 個の 0/1） */
  layers: Uint8Array;
  /** 色の表（線色・白黒・背景を含む） */
  palette: Uint8Array;
  background: [number, number, number];
}

const sameBytes = (a: Uint8Array, b: Uint8Array): boolean => {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
};

/** 2 つの表示の状態が完全に同じか。違うなら、違う所の名前を返す（同じなら null） */
export function fullViewDiffers(a: FullViewState, b: FullViewState): string | null {
  if (a.drawing !== b.drawing) return '図面';
  if (a.view.cx !== b.view.cx || a.view.cy !== b.view.cy) return '表示の位置';
  if (a.view.zoom !== b.view.zoom) return '倍率';
  if (a.width !== b.width || a.height !== b.height || a.dpr !== b.dpr) return '画面の大きさ';
  if (!sameBytes(a.layers, b.layers)) return 'レイヤ';
  if (!sameBytes(a.palette, b.palette)) return '線色';
  if (a.background.some((v, k) => v !== b.background[k])) return '背景';
  return null;
}

/**
 * 全体表示の絵の作り置き（確かめ用の検査だけ）。
 * - 今の描き方で画面に描き、その画面をそのまま絵に写して取っておく（別の置き場に描き直さないので、画面と 1 画素も違わない）
 * - show は、表示の状態が取っておいたときと完全に同じときだけ絵を置いて true。違えば何もせず false と、違う所の名前
 */
export class FullViewCache {
  private readonly gl: WebGL2RenderingContext;
  private readonly prog: WebGLProgram;
  private readonly vao: WebGLVertexArrayObject;
  private readonly uTex: WebGLUniformLocation | null;
  private tex: WebGLTexture | null = null;
  private fbo: WebGLFramebuffer | null = null;
  private state: FullViewState | null = null;
  tw = 0;
  th = 0;
  /** 写したときの GL のエラー（0 なら写せた） */
  blitError = 0;
  /** 直近に作ったときの時間（描く＋写す、ms） */
  captureMs = 0;
  /** 直近に使わなかった理由 */
  missed: string | null = null;

  constructor(gl: WebGL2RenderingContext) {
    this.gl = gl;
    const sh = (t: number, s: string): WebGLShader => {
      const x = gl.createShader(t)!;
      gl.shaderSource(x, s);
      gl.compileShader(x);
      if (!gl.getShaderParameter(x, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(x) ?? '');
      return x;
    };
    const p = gl.createProgram()!;
    const vs = sh(gl.VERTEX_SHADER, QUAD_VS), fs = sh(gl.FRAGMENT_SHADER, FV_FS);
    gl.attachShader(p, vs);
    gl.attachShader(p, fs);
    gl.linkProgram(p);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    this.prog = p;
    this.uTex = gl.getUniformLocation(p, 'uTex');
    this.vao = gl.createVertexArray()!;
  }

  /** 取っておく絵の GPU のバイト数（色 3 バイトでも、4 バイトで数える） */
  get bytes(): number {
    return this.tw * this.th * 4;
  }

  /** 今の描き方で画面に描いて、その画面を絵に写して取っておく。keepOld なら新しい絵を作り終えるまで古い絵を残す */
  capture(renderer: Renderer, state: FullViewState, keepOld = false): void {
    const gl = this.gl;
    const t0 = performance.now();
    const old = keepOld ? { tex: this.tex, fbo: this.fbo } : null;
    if (!keepOld) this.release();
    renderer.draw(state.view, state.dpr);
    const tw = gl.drawingBufferWidth, th = gl.drawingBufferHeight;
    const tex = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    // 画面（アルファなし）と同じ形式にしないと、なめらかにした画面からは写せない
    const attrs = gl.getContextAttributes();
    gl.texStorage2D(gl.TEXTURE_2D, 1, attrs && attrs.alpha === false ? gl.RGB8 : gl.RGBA8, tw, th);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    const fbo = gl.createFramebuffer()!;
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.DRAW_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
    gl.blitFramebuffer(0, 0, tw, th, 0, 0, tw, th, gl.COLOR_BUFFER_BIT, gl.NEAREST);
    this.blitError = gl.getError();
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    if (old) { if (old.fbo) gl.deleteFramebuffer(old.fbo); if (old.tex) gl.deleteTexture(old.tex); }
    this.tex = tex; this.fbo = fbo; this.tw = tw; this.th = th;
    this.state = { ...state, view: { ...state.view }, layers: state.layers.slice(), palette: state.palette.slice(), background: [...state.background] as [number, number, number] };
    this.captureMs = performance.now() - t0;
  }

  /** 表示の状態が完全に同じなら絵を置いて true。違えば何もしないで false（missed に違う所） */
  show(state: FullViewState): boolean {
    this.missed = !this.state || !this.tex ? '作っていない' : fullViewDiffers(this.state, state);
    if (this.missed) return false;
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, this.tw, this.th);
    gl.useProgram(this.prog);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.tex);
    gl.uniform1i(this.uTex, 0);
    gl.disable(gl.BLEND);
    gl.bindVertexArray(this.vao);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.bindVertexArray(null);
    gl.enable(gl.BLEND);
    return true;
  }

  /** 絵を手放す（裏へ回ったとき・図面を閉じたときなど） */
  release(): void {
    const gl = this.gl;
    if (this.fbo) gl.deleteFramebuffer(this.fbo);
    if (this.tex) gl.deleteTexture(this.tex);
    this.fbo = null;
    this.tex = null;
    this.tw = this.th = 0;
    this.state = null;
  }

  /** 絵と、絵を置く仕組みを全部消す */
  dispose(): void {
    this.release();
    this.gl.deleteProgram(this.prog);
    this.gl.deleteVertexArray(this.vao);
  }
}
