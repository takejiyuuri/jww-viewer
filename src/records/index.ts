/**
 * 計測の記録を端末に残す（1.7.0 段階 A、D-245）を入れるか。
 * やめるときは、この行だけを false にすれば 1.6.1 と同じ動き（記録は図面を替えると消える）に戻る。
 * 端末に残した記録には触らないので、また入れれば戻る。自動検査では VITE_RECSTORE=off で切れる
 */
export const REC_STORE: boolean = import.meta.env.VITE_RECSTORE !== 'off';
