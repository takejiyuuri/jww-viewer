/**
 * 手放した図面の大きな配列を、ごみ集め（GC）を待たずにその場で解放する。
 *
 * 参照を外しただけでは、配列の中身は次にごみ集めが走るまで残る。図面の解析は裏の作業場（別のヒープ）で進むので、
 * 画面側ではごみ集めがなかなか走らず、前の図面の分（数百 MB）を持ったまま次の図面を読むことになる。
 * そこで、中身を MessageChannel へ「移して」（transfer）から、受け取らずにチャネルを閉じる。
 * 移した時点で元の配列は空（長さ 0）になり、受け取られなかった中身はチャネルと一緒に捨てられる。
 *
 * 渡した物から辿れる配列を全部空にするので、ほかで使い続ける配列が混じっていないことを呼び出し側で保証すること。
 */

/** 辿る深さ（Scene → entities → 列、SnapIndex → 格子 → 配列 くらいまで） */
const MAX_DEPTH = 4;

function collect(v: unknown, out: Set<ArrayBuffer>, seen: Set<object>, depth: number, min: number): void {
  if (!v || typeof v !== 'object' || seen.has(v)) return;
  seen.add(v);
  if (ArrayBuffer.isView(v)) {
    const b = v.buffer;
    if (b instanceof ArrayBuffer && b.byteLength >= min) out.add(b);
    return;
  }
  if (v instanceof ArrayBuffer) {
    if (v.byteLength >= min) out.add(v);
    return;
  }
  if (depth >= MAX_DEPTH) return;
  if (Array.isArray(v)) {
    for (const x of v) collect(x, out, seen, depth + 1, min);
    return;
  }
  // Map・Set・関数などは辿らない（配列と素のオブジェクト、クラスの持ち物だけ）
  if (v instanceof Map || v instanceof Set || typeof v === 'function') return;
  for (const x of Object.values(v)) collect(x, out, seen, depth + 1, min);
}

/**
 * roots から辿れる配列のうち min バイト以上の中身を解放し、解放したバイト数を返す（解放できない配列は飛ばす）。
 * 小さい配列は、移す手間に見合わないので残す（ごみ集めに任せる）
 */
export function freeArrays(roots: unknown[], min: number): number {
  const buffers = new Set<ArrayBuffer>();
  const seen = new Set<object>();
  for (const r of roots) collect(r, buffers, seen, 0, min);
  let freed = 0;
  let channel: MessageChannel;
  try {
    channel = new MessageChannel();
  } catch {
    return 0;
  }
  for (const b of buffers) {
    const n = b.byteLength;
    try {
      // 1 つずつ移す（どれかが移せなくても、ほかは解放する）
      channel.port1.postMessage(null, [b]);
      freed += n;
    } catch {
      // 移せない配列（ほかで固定されているなど）はごみ集めに任せる
    }
  }
  channel.port1.close();
  channel.port2.close();
  return freed;
}
