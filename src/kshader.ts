/**
 * 確かめ用ビルドだけの検査：シェーダ（GPU で動く描き方のプログラム）を前もって作っておくと、最初の 1 枚がどれだけ速くなるかを調べる。
 * - ビルド22の実機では、順番の表の最初の 1 枚 548 ms のうち 524 ms がシェーダを作る時間で、2 回目は 6 ms だった
 * - ここでは普段の描画とは別の描画面を作り、次の順に作る時間を測る（図面は使わない）
 *   1. この描画面で初めて作る（この起動で初めてなら「冷えた」状態）
 *   2. 同じ描画面でもう一度作る（同じものを使い回したとき）
 *   3. 描画面を作り直してから作る（裏から戻って描画面を作り直したときに相当）
 *   4. 並行して作れる機能（KHR_parallel_shader_compile）があれば、作り始めてから手が空くまでと、できあがるまで
 * - 今の描き方（線分）のシェーダも同じ順に測り、比べの基準にする
 * - 終わったら作ったものを消し、描画面を閉じる。どの止まり方でも閉じる
 * - GPU のメモリはブラウザからは測れないので、作ったシェーダの数だけを出す
 */
import { LINE_FS, LINE_VS, link } from './render/renderer.ts';
import { kPullVertexSource } from './proto/kpull2.ts';

export interface ShaderTimes {
  /** 1：この描画面で初めて作った時間（ms） */
  first: number;
  /** 2：同じ描画面でもう一度 */
  again: number;
  /** 3：描画面を作り直してから */
  newCanvas: number;
  /** 4：並行して作る機能での、作り始めから手が空くまで／できあがるまで（機能がなければ -1） */
  parallelCall: number;
  parallelReady: number;
}

export interface ShaderReport {
  /** この起動で何回目の検査か（1 回目だけが「冷えた」状態を測れる） */
  run: number;
  /** アプリを開いてからこの検査までの時間（秒） */
  sinceLaunchS: number;
  parallelAvailable: boolean;
  table: ShaderTimes;
  now: ShaderTimes;
  made: number;
  released: boolean;
  error?: string;
  totalMs: number;
}

let runs = 0;
const r1 = (x: number): number => Math.round(x * 10) / 10;

function newContext(): { canvas: HTMLCanvasElement; gl: WebGL2RenderingContext } {
  const canvas = document.createElement('canvas');
  canvas.width = 8; canvas.height = 8;
  const gl = canvas.getContext('webgl2', { antialias: false, preserveDrawingBuffer: false });
  if (!gl) throw new Error('WebGL2 を使えませんでした');
  return { canvas, gl };
}

/** 作って、GPU がそれを使える所まで待った時間（リンクの結果を聞くと、できあがるまで待つ） */
function timeLink(gl: WebGL2RenderingContext, vs: string, progs: WebGLProgram[]): number {
  const t = performance.now();
  const p = link(gl, vs, LINE_FS);
  // 1 回使ってみる（ドライバによっては初めて使うときに仕上げをするので、その分も入れる）
  gl.useProgram(p);
  const one = new Uint8Array(4);
  gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, one);
  progs.push(p);
  return performance.now() - t;
}

async function timeParallel(gl: WebGL2RenderingContext, vsSrc: string, progs: WebGLProgram[]): Promise<[number, number]> {
  const ext = gl.getExtension('KHR_parallel_shader_compile') as { COMPLETION_STATUS_KHR: number } | null;
  if (!ext) return [-1, -1];
  const t = performance.now();
  const mk = (type: number, src: string): WebGLShader => {
    const s = gl.createShader(type)!;
    gl.shaderSource(s, src); gl.compileShader(s);
    return s;
  };
  const p = gl.createProgram()!;
  gl.attachShader(p, mk(gl.VERTEX_SHADER, vsSrc));
  gl.attachShader(p, mk(gl.FRAGMENT_SHADER, LINE_FS));
  gl.linkProgram(p);
  progs.push(p);
  const call = performance.now() - t;
  // できあがるまで、画面に返しながら待つ（そのあいだアプリは別の仕事ができる）
  for (let i = 0; i < 2000; i++) {
    if (gl.getProgramParameter(p, ext.COMPLETION_STATUS_KHR)) break;
    await new Promise((r) => setTimeout(r, 1));
  }
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(`シェーダを作れませんでした: ${gl.getProgramInfoLog(p)}`);
  return [call, performance.now() - t];
}

export async function runShaderCheck(): Promise<ShaderReport> {
  const t00 = performance.now();
  const rep: ShaderReport = {
    run: ++runs, sinceLaunchS: Math.round(performance.now() / 100) / 10, parallelAvailable: false,
    table: { first: 0, again: 0, newCanvas: 0, parallelCall: -1, parallelReady: -1 },
    now: { first: 0, again: 0, newCanvas: 0, parallelCall: -1, parallelReady: -1 },
    made: 0, released: true, totalMs: 0,
  };
  const ctxs: { canvas: HTMLCanvasElement; gl: WebGL2RenderingContext; progs: WebGLProgram[] }[] = [];
  const open = (): { gl: WebGL2RenderingContext; progs: WebGLProgram[] } => {
    const c = { ...newContext(), progs: [] as WebGLProgram[] };
    ctxs.push(c);
    return c;
  };
  const close = (c: { canvas: HTMLCanvasElement; gl: WebGL2RenderingContext; progs: WebGLProgram[] }): void => {
    for (const p of c.progs) c.gl.deleteProgram(p);
    rep.made += c.progs.length;
    c.progs.length = 0;
    c.gl.getExtension('WEBGL_lose_context')?.loseContext();
    if (!c.gl.isContextLost()) rep.released = false;
    c.canvas.width = 1; c.canvas.height = 1;
  };
  try {
    const kvs = kPullVertexSource();
    // 順番の表を先に（ビルド22の実機で遅かったほう）。今の描き方のシェーダは普段の描画がすでに作っているので「冷えて」いない
    const a = open();
    rep.table.first = r1(timeLink(a.gl, kvs, a.progs));
    rep.table.again = r1(timeLink(a.gl, kvs, a.progs));
    rep.now.first = r1(timeLink(a.gl, LINE_VS, a.progs));
    rep.now.again = r1(timeLink(a.gl, LINE_VS, a.progs));
    close(ctxs[0]);
    await new Promise((r) => setTimeout(r, 0));
    const b = open();
    rep.table.newCanvas = r1(timeLink(b.gl, kvs, b.progs));
    rep.now.newCanvas = r1(timeLink(b.gl, LINE_VS, b.progs));
    close(ctxs[1]);
    await new Promise((r) => setTimeout(r, 0));
    const c = open();
    rep.parallelAvailable = !!c.gl.getExtension('KHR_parallel_shader_compile');
    // 同じ元のシェーダは使い回されることがあるので、1 文字（コメント）を足して別のものとして作る
    const [tc, tr] = await timeParallel(c.gl, `${kvs}\n// p${rep.run}`, c.progs);
    rep.table.parallelCall = r1(tc); rep.table.parallelReady = r1(tr);
    const [nc, nr] = await timeParallel(c.gl, `${LINE_VS}\n// p${rep.run}`, c.progs);
    rep.now.parallelCall = r1(nc); rep.now.parallelReady = r1(nr);
  } catch (e) {
    rep.error = String((e as Error)?.message ?? e).slice(0, 200);
  } finally {
    for (const c of ctxs) if (!c.gl.isContextLost()) close(c);
  }
  rep.totalMs = Math.round(performance.now() - t00);
  return rep;
}

export function shaderReportText(r: ShaderReport): string {
  const f = (t: ShaderTimes): string =>
    `初めて ${t.first} ms・同じ描画面でもう一度 ${t.again} ms・描画面を作り直して ${t.newCanvas} ms・並行して作る ${t.parallelCall < 0 ? '使えない' : `手が空くまで ${t.parallelCall} ms／できあがるまで ${t.parallelReady} ms`}`;
  return [
    `■ シェーダの作り置きの検査・この起動で ${r.run} 回目（アプリを開いてから ${r.sinceLaunchS} 秒）`,
    r.run === 1 ? '（この起動で 1 回目なので「初めて」は冷えた状態の時間です）' : '（この起動で 2 回目以降なので「初めて」も使い回しの時間かもしれません。冷えた状態はアプリを閉じて開き直してから測ってください）',
    r.error ? `調べられませんでした：${r.error}` : '',
    `順番の表（K）：${f(r.table)}`,
    `今の描き方：${f(r.now)}`,
    `並行して作る機能：${r.parallelAvailable ? 'あり' : 'なし'}`,
    `後片付け：${r.released ? '済み（検査用の描画面を閉じた）' : '要確認'}・作って消したシェーダ ${r.made}・全体 ${r.totalMs} ms`,
  ].filter(Boolean).join('\n');
}
