/**
 * 確かめ用：長い結果を分けてコピーする（D-142 3）。LINE などは 1 回に約 1 万字までなので、9,000 字以内ずつに分ける。
 * - 区切りは行の切れ目（■ で始まる段落の頭を優先）。1 行が長すぎるときだけ行の途中で切る
 * - 各分の頭に【k/n】・結果の名前・結果番号・版を付ける。結果番号は本文から作る短い印で、同じ結果の分どうしは同じ番号になる
 *   （図面の名前などは入らない）
 * - 9,000 字以内に収まるときは分けず、そのまま返す
 */
export const COPY_MAX = 9000;

/** 結果番号：本文から作る短い印（FNV-1a）。同じ本文なら同じ番号 */
export function resultId(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36).toUpperCase().padStart(7, '0');
}

export function splitForCopy(text: string, version: string, max = COPY_MAX): string[] {
  if (text.length <= max) return [text];
  const id = resultId(text);
  const title = (text.split('\n', 1)[0] ?? '').replace(/^■\s*/, '').slice(0, 60);
  const head = (k: number, n: number): string => `【${k}/${n}】${title}・結果番号 ${id}・版 ${version}`;
  const tail = (k: number, n: number): string => `（続きは【${k + 1}/${n}】）`;
  // 頭と終わりの行は、分の数が 2 けたでも入るだけ空けておく
  const budget = max - head(99, 99).length - tail(99, 99).length - 2;
  const chunks: string[] = [];
  let cur: string[] = [];
  let len = 0;
  const flush = (): void => {
    if (cur.length) chunks.push(cur.join('\n'));
    cur = [];
    len = 0;
  };
  for (const raw of text.split('\n')) {
    let line = raw;
    // 段落の頭（■）は、いまの分がもう 6 割を超えていたら次の分に回す
    if (line.startsWith('■') && len > budget * 0.6) flush();
    while (line.length > budget) {
      flush();
      chunks.push(line.slice(0, budget));
      line = line.slice(budget);
    }
    const add = (cur.length ? 1 : 0) + line.length;
    if (len + add > budget) flush();
    len += (cur.length ? 1 : 0) + line.length;
    cur.push(line);
  }
  flush();
  const n = chunks.length;
  return chunks.map((c, i) => [head(i + 1, n), c, ...(i + 1 < n ? [tail(i + 1, n)] : [])].join('\n'));
}
