// 計測値の丸め（I-137・D-245）：表示する最後の桁の 1 つ下で四捨五入し、ちょうど中間（…5）は必ず切り上げる。
// 整数だけの計算（BigInt）で出した答えと比べる。小さい単位・大きい単位・境目のすべて
import { formatArea, formatLength, formatVolume } from '../src/measure/measure.ts';

let failures = 0;
let checks = 0;
const ok = (cond: boolean, name: string, info?: unknown): void => {
  checks++;
  if (cond) return;
  if (++failures <= 20) console.log(`NG: ${name}`, info ?? '');
};
const fixed = (q: bigint, digits: number): string => {
  const t = String(q).padStart(digits + 1, '0');
  return `${t.slice(0, -digits)}.${t.slice(-digits)}`;
};

/** [式, 小さい単位, 大きい単位, 小さい単位 1 の大きさ（mm・mm²・mm³）, 大きい単位の最後の桁（小さい単位の 1/20 で数えて）, 境目（0.1 単位で）] */
const KINDS = [
  [formatLength, 'mm', 'm', 1, 20n, 10000n, 4e7],
  [formatArea, 'mm²', 'm²', 1, 20000n, 100000n, 4e11],
  [formatVolume, 'cm³', 'm³', 1000, 20000n, 100000n, 4e11],
] as const;
for (const [format, small, big, unit, step, border, top] of KINDS) {
  let mids = 0, up = 0;
  for (let i = 0; i < 700000; i++) {
    // 0.05 刻み：小さい単位の「ちょうど中間」が 2 つに 1 つ。後ろ半分は、大きい単位の中間とその前後
    const k = i < 400000 ? i : Math.floor((Math.random() * top) / Number(step)) * Number(step) + Number(step) / 2 + (i % 3) - 1;
    const raw = (k / 20) * unit;
    const K = BigInt(k);
    const s = (K + 1n) / 2n;
    const want = s >= border ? `${fixed((K + step / 2n) / step, 3)} ${big}` : `${fixed(s, 1)} ${small}`;
    const got = format(raw);
    ok(got === want, `${raw} の表示`, { got, want });
    if (s >= border ? K % step === step / 2n : K % 2n === 1n) {
      mids++;
      const d = s >= border ? raw / (unit * (small === 'mm' ? 1e3 : 1e6)) : raw / unit;
      if (d.toFixed(s >= border ? 3 : 1) !== want.split(' ')[0]) up++;
    }
  }
  ok(mids > 100000 && up > 10000, '中間を十分に見ている', { mids, up });
  console.log(`ok: ${big}：中間 ${mids} 通りはすべて切り上げ（toFixed のままなら切り捨てになっていたもの ${up}）`);
}
ok(formatLength(999.95) === '1.000 m' && formatLength(999.94) === '999.9 mm', '単位の境目（距離）');
ok(formatArea(9999.95) === '0.010 m²' && formatArea(9999.94) === '9999.9 mm²', '単位の境目（面積）');
ok(formatVolume(9999950) === '0.010 m³' && formatVolume(9999940) === '9999.9 cm³', '単位の境目（体積）');
ok(formatLength(0) === '0.0 mm' && formatArea(0) === '0.0 mm²' && formatVolume(0) === '0.0 cm³', '0');
console.log(failures ? `NG ${failures} / ${checks}` : `全部 OK（${checks} 項目）`);
process.exit(failures ? 1 : 0);
