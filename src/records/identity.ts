/**
 * 図面の中身の指紋（試作）。同じ中身なら同じ、1 バイトでも違えば違う 64 文字。
 *
 * - 名前は入れない：名前を変えても同じ図面、同じ名前でも中身が違えば別の図面と分かる
 * - 4MB ずつ区切って SHA-256 を取り、並べたものの SHA-256 を指紋にする。
 *   端末の仕組み（crypto.subtle）は渡した中身を写してから計算するので、丸ごと渡すと 100MB の図面で 100MB 余計に使う。
 *   区切れば、余計に使うのは 4MB だけで済む
 * - crypto.subtle が無い所（http の家庭内 LAN など）では同じ結果を自前で計算する
 */

export const CHUNK = 4 * 1024 * 1024;
const TAG = 'mitehakaru-drawing-1';

type Digest = (data: Uint8Array<ArrayBuffer>) => Promise<Uint8Array>;

const subtleDigest: Digest = async (data) => new Uint8Array(await crypto.subtle.digest('SHA-256', data));

/** 途中でやめるときは cancelled が true を返す（null を返す） */
export async function drawingId(buffer: ArrayBuffer, cancelled: () => boolean = () => false, digest?: Digest): Promise<string | null> {
  const d = digest ?? (globalThis.crypto?.subtle ? subtleDigest : async (b: Uint8Array) => sha256(b));
  const n = Math.max(1, Math.ceil(buffer.byteLength / CHUNK));
  const head = new TextEncoder().encode(`${TAG}|${buffer.byteLength}|`);
  const all = new Uint8Array(head.length + n * 32);
  all.set(head);
  for (let i = 0; i < n; i++) {
    const at = i * CHUNK;
    all.set(await d(new Uint8Array(buffer, at, Math.min(CHUNK, buffer.byteLength - at))), head.length + i * 32);
    if (cancelled()) return null;
  }
  return Array.from(await d(all), (b) => b.toString(16).padStart(2, '0')).join('');
}

const K = new Uint32Array(64);
const H0 = new Uint32Array(8);
{
  // 素数の平方根・立方根の小数部（仕様の定数）を求める
  let n = 2;
  for (let i = 0; i < 64; n++) {
    let prime = true;
    for (let j = 2; j * j <= n; j++) if (n % j === 0) { prime = false; break; }
    if (!prime) continue;
    if (i < 8) H0[i] = (Math.sqrt(n) % 1) * 2 ** 32;
    K[i++] = (Math.cbrt(n) % 1) * 2 ** 32;
  }
}

/** SHA-256（crypto.subtle が無い所だけで使う） */
export function sha256(data: Uint8Array): Uint8Array {
  const len = data.length;
  const total = ((len + 9 + 63) >> 6) << 6;
  const h = H0.slice();
  const w = new Uint32Array(64);
  const tail = new Uint8Array(total - (len & ~63));
  tail.set(data.subarray(len & ~63));
  tail[len & 63] = 0x80;
  const tv = new DataView(tail.buffer);
  tv.setUint32(tail.length - 8, Math.floor(len / 2 ** 29));
  tv.setUint32(tail.length - 4, (len << 3) >>> 0);
  const block = (b: Uint8Array, at: number): void => {
    for (let i = 0; i < 16; i++, at += 4) w[i] = (b[at] << 24) | (b[at + 1] << 16) | (b[at + 2] << 8) | b[at + 3];
    for (let i = 16; i < 64; i++) {
      const x = w[i - 15], y = w[i - 2];
      const s0 = ((x >>> 7) | (x << 25)) ^ ((x >>> 18) | (x << 14)) ^ (x >>> 3);
      const s1 = ((y >>> 17) | (y << 15)) ^ ((y >>> 19) | (y << 13)) ^ (y >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
    }
    let [a, bb, c, dd, e, f, g, hh] = h;
    for (let i = 0; i < 64; i++) {
      const s1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const t1 = (hh + s1 + ((e & f) ^ (~e & g)) + K[i] + w[i]) | 0;
      const s0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const t2 = (s0 + ((a & bb) ^ (a & c) ^ (bb & c))) | 0;
      hh = g; g = f; f = e; e = (dd + t1) | 0; dd = c; c = bb; bb = a; a = (t1 + t2) | 0;
    }
    h[0] += a; h[1] += bb; h[2] += c; h[3] += dd; h[4] += e; h[5] += f; h[6] += g; h[7] += hh;
  };
  for (let at = 0; at + 64 <= len; at += 64) block(data, at);
  for (let at = 0; at < tail.length; at += 64) block(tail, at);
  const out = new Uint8Array(32);
  const v = new DataView(out.buffer);
  h.forEach((x, i) => v.setUint32(i * 4, x));
  return out;
}
