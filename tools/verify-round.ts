// 計測値の丸め（I-137・D-245）と、累進寸法の値の丸め（D-247）：表示する最後の桁の 1 つ下で四捨五入し、ちょうど中間（…5）は必ず切り上げる。
// 整数だけの計算（BigInt）で出した答えと比べる。小さい単位・大きい単位・境目のすべて
import { formatArea, formatLength, formatVolume } from '../src/measure/measure.ts';
import { formatValue, type ValueFormat } from '../src/ruishin/ordinate.ts';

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

// 累進寸法：寸法値の書き方（単位・小数の桁数・カンマ）ごとに、正解（整数だけの計算）と比べる。
// 直す前の書き方（toFixed のまま）とも比べ、違うのは「ちょうど中間」だけで、最後の桁が 1 だけ増える（ほかの差は 0）ことを確かめる
const before = (mm: number, f: ValueFormat): string => {
  let s = Math.abs(f.unit === 'm' ? mm / 1000 : mm).toFixed(f.decimals);
  if (Number(s) === 0) return '0';
  if (f.comma) { const [int, frac] = s.split('.'); s = int.replace(/\B(?=(\d{3})+(?!\d))/g, ',') + (frac ? `.${frac}` : ''); }
  return s;
};
for (const unit of ['mm', 'm'] as const) for (let decimals = 0; decimals <= 4; decimals++) {
  const f: ValueFormat = { unit, decimals, comma: decimals % 2 === 0 };
  // 最後の桁の 20 分の 1 を 1 と数えた整数 k から、mm の値を作る（どれも実際の図面にある大きさ：200m まで）
  const per = 20 * 10 ** (decimals - (unit === 'm' ? 3 : 0));
  const top = 200000 * per;
  let mids = 0, changed = 0, same = 0;
  for (let i = 0; i < 60000; i++) {
    let k = i < 20000 ? i : Math.floor(Math.random() * top);
    if (i >= 40000) k = Math.floor(k / 20) * 20 + 10 + (i % 3) - 1;
    const mm = k / per;
    const K = BigInt(k);
    const units = (K + 10n) / 20n;
    const plain = decimals ? fixed(units, decimals) : String(units);
    const want = units === 0n ? '0' : f.comma ? plain.replace(/^\d+/, (n) => n.replace(/\B(?=(\d{3})+$)/g, ',')) : plain;
    const got = formatValue(mm, f), old = before(mm, f);
    ok(got === want, `累進 ${mm}mm（${unit}・${decimals} 桁）`, { got, want });
    ok(formatValue(-mm, f) === want && formatValue(-mm, f, true) === (want === '0' ? '0' : `-${want}`), `累進の負の値 ${mm}`);
    if (K % 20n === 10n) mids++;
    if (got === old) { same++; continue; }
    changed++;
    const digit = (t: string): bigint => BigInt(t.replace(/[.,]/g, '')) ;
    ok(K % 20n === 10n && digit(got) === digit(old) + 1n, '変わったのは「ちょうど中間」だけで、最後の桁が 1 増えただけ', { mm, got, old });
  }
  ok(mids > 6000, '累進：中間を十分に見ている', mids);
  console.log(`ok: 累進 ${unit}・小数 ${decimals} 桁：中間 ${mids}、直す前と違う ${changed}（すべて中間・最後の桁 +1）、同じ ${same}`);
}
ok(formatValue(1820, { unit: 'mm', decimals: 0, comma: false }) === '1820' && formatValue(1234.5, { unit: 'm', decimals: 3, comma: false }) === '1.235', '累進：計測値と同じ数字（1234.5mm → 1.235）');
ok(formatValue(5e12, { unit: 'mm', decimals: 3, comma: false }) === '5000000000000.000', '累進：とても大きい数でもくずれない');
// 起点の右と左・足す順番が違っても、同じ隔たりは同じ数字（0.1mm 刻みの足し算の誤差を含めて）
for (let i = 0; i < 20000; i++) {
  const parts = Array.from({ length: 12 }, () => Math.floor(Math.random() * 40000) / 20);
  const a = parts.reduce((t, v) => t + v, 0), b = [...parts].reverse().reduce((t, v) => t + v, 0);
  for (const f of [{ unit: 'm', decimals: 3, comma: false }, { unit: 'mm', decimals: 1, comma: true }] as ValueFormat[]) {
    ok(formatValue(a, f) === formatValue(b, f) && formatValue(-a, f) === formatValue(b, f), '累進：足す順番・向きで数字が変わらない', { a, b });
  }
}
console.log(failures ? `NG ${failures} / ${checks}` : `全部 OK（${checks} 項目）`);
process.exit(failures ? 1 : 0);
