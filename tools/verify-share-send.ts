// iPhone で渡すファイルの書き出し（src/share/send.ts の nativeShare）：少しずつ書いても 1 バイトも変わらない、途中でやめる、失敗、片付け。
// 端末の部品は作り物（本物はシミュレーターの検査と実機で見る）
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { clearShared, nativeShare, type ShareFiles } from '../src/share/send.ts';

let checks = 0;
const ok = (c: unknown, m: string): void => { checks++; assert.ok(c, m); };

function phone(o: { failAt?: number; share?: () => Promise<void>; noFolder?: boolean } = {}) {
  const disk = new Map<string, Buffer[]>();
  const log = { puts: 0, clears: 0, shared: [] as string[], most: 0 };
  const ops: ShareFiles = {
    async clear() { log.clears++; if (o.noFolder && disk.size === 0) throw new Error('ありません'); disk.clear(); },
    async put(name, b64, first) {
      if (++log.puts === o.failAt) throw new Error('空きがありません');
      log.most = Math.max(log.most, b64.length);
      const b = Buffer.from(b64, 'base64');
      assert.equal(b.toString('base64'), b64);
      if (first) disk.set(name, [b]);
      else disk.get(name)!.push(b);
      return first ? `file:///Caches/Share/${encodeURIComponent(name)}` : null;
    },
    async share(uri) { log.shared.push(uri); await o.share?.(); },
  };
  return { disk, log, ops };
}
const never = (): boolean => false;
const M = 1 << 20;
const name = '1階平面図_図面と記録3件.zip';

for (const n of [0, 1, 2, 3, 3 * M - 1, 3 * M, 3 * M + 1, 6 * M, 20 * M + 5]) {
  const p = phone({ noFolder: true });
  const b = randomBytes(n);
  const rates: number[] = [];
  const r = await nativeShare(new Blob([b]), name, (x) => rates.push(x), never, p.ops);
  ok(r === 'done' && Buffer.concat(p.disk.get(name)!).equals(b), `${n} バイトが同じ`);
  ok(p.log.shared.length === 1 && decodeURIComponent(p.log.shared[0]).endsWith(name), '日本語の名前の場所をそのまま渡す');
  ok(rates.at(-1) === 1 && rates.every((x, i) => x <= 1 && x >= (rates[i - 1] ?? 0)), '進み具合');
  ok(p.log.most <= 4 * M, '1 度に渡すのは 3MB まで');
}
{
  // やめたら残さず、共有の画面も出さない
  const p = phone();
  let n = 0;
  ok(await nativeShare(new Blob([randomBytes(10 * M)]), name, () => {}, () => ++n > 2, p.ops) === 'cancel' && p.disk.size === 0 && p.log.shared.length === 0, '途中でやめる');
  // 書けなければ投げる
  const q = phone({ failAt: 2 });
  ok(await nativeShare(new Blob([randomBytes(10 * M)]), name, () => {}, never, q.ops).then(() => false, () => true) && q.log.shared.length === 0, '書けない');
  // iOS の共有の画面を閉じた・失敗した
  const small = new Blob([randomBytes(10)]);
  ok(await nativeShare(small, name, () => {}, never, phone({ share: async () => { throw new Error('Share canceled'); } }).ops) === 'cancel', '閉じただけなら失敗にしない');
  ok(await nativeShare(small, name, () => {}, never, phone({ share: async () => { throw new Error('Error sharing item'); } }).ops).then(() => false, () => true), '失敗は失敗と伝える');
  // 次に渡すときと起動したときに、前のファイルを片付ける
  const r = phone();
  await nativeShare(small, 'a.zip', () => {}, never, r.ops);
  await nativeShare(small, 'b.zip', () => {}, never, r.ops);
  ok([...r.disk.keys()].join() === 'b.zip', '前のファイルは残らない');
  await clearShared(r.ops);
  ok(r.disk.size === 0, '起動したときに片付ける');
  await clearShared(phone({ noFolder: true }).ops);
}
console.log(`${checks} 項目 全部 OK`);
