// 通信の決まりの模型（本体用・決まりの名前 mitehakaru-link-2）。製品のコードではない。
// Swift の部品（Sources/LinkKit）と別に書いたもので、同じ答えになることを RulesTests.testAnswersMatchModel が見る。
// 使い方：node model.mjs
import { createHash, createHmac, createPrivateKey, createPublicKey, diffieHellman, hkdfSync } from 'node:crypto';
const L = 'mitehakaru-link-2';
const sha = (b) => createHash('sha256').update(b).digest();
const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; }, u64 = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(n)); return b; };
const pack = (...p) => Buffer.concat(p.flatMap((x) => { const b = Buffer.isBuffer(x) ? x : Buffer.from(x); return [u32(b.length), b]; }));
const PK = Buffer.from('302e020100300506032b656e04220420', 'hex'), PB = Buffer.from('302a300506032b656e032100', 'hex');
function keyFrom(raw) { const priv = createPrivateKey({ key: Buffer.concat([PK, raw]), type: 'pkcs8', format: 'der' }); return { priv, pub: createPublicKey(priv).export({ type: 'spki', format: 'der' }).subarray(12) }; }
const commit = (pub, nonce) => sha(pack(L + ' commit', pub, nonce));
function session(mine, their, aPub, bPub, space = 1e6) {
  const s = diffieHellman({ privateKey: mine.priv, publicKey: createPublicKey({ key: Buffer.concat([PB, their]), type: 'spki', format: 'der' }) });
  const salt = sha(pack(L + ' salt', aPub, bPub)), k = (i, n) => Buffer.from(hkdfSync('sha256', s, salt, L + ' ' + i, n));
  return { digits: String(Number(k('digits', 8).readBigUInt64BE() % BigInt(space))).padStart(String(space - 1).length, '0'), psk: k('psk', 32), resume: k('resume', 32), sid: k('sid', 8) };
}
function item(kind, name, note, buf, chunk) {
  const sums = []; for (let i = 0; i < buf.length || i === 0; i += chunk) sums.push(sha(buf.subarray(i, i + chunk)));
  return { kind, name, note, size: buf.length, sums, whole: sha(buf) };
}
const bind = (c) => sha(pack(L + ' catalog', c.tid, u32(c.chunk), u32(c.items.length), ...c.items.map((i) => pack(i.kind, i.name, i.note, u64(i.size), i.whole, ...i.sums))));
const prove = (key, role, na, nb, c) => createHmac('sha256', key).update(pack(L + ' ' + role, na, nb, bind(c))).digest();
const resumePsk = (key, na, nb) => createHmac('sha256', key).update(pack(L + ' resume-psk', na, nb)).digest();
const resumeSid = (na, nb) => sha(pack(L + ' resume-sid', na, nb)).subarray(0, 8);

const rep = (b, n) => Buffer.alloc(n, b);
const a = keyFrom(rep(1, 32)), b = keyFrom(rep(2, 32));
const sa = session(a, b.pub, a.pub, b.pub), sb = session(b, a.pub, a.pub, b.pub);
if (!sa.psk.equals(sb.psk) || sa.digits !== sb.digits) throw Error('2 台で同じにならない');
const c = { tid: rep(4, 16), chunk: 64, items: [item('drawing', '見本.jww', 'fp:0123456789ab', rep(5, 200), 64), item('record', '記録', '', Buffer.from('{"見本":1}'), 64)] };
const out = {
  aPub: a.pub.toString('hex'), bPub: b.pub.toString('hex'), commit: commit(a.pub, rep(3, 32)).toString('hex'),
  digits: sa.digits, psk: sa.psk.toString('hex'), resume: sa.resume.toString('hex'), sid: sa.sid.toString('hex'),
  bind: bind(c).toString('hex'), prove: prove(sa.resume, 'send', rep(6, 32), rep(7, 32), c).toString('hex'),
  proveRecv: prove(sa.resume, 'recv', rep(6, 32), rep(7, 32), c).toString('hex'),
  resumePsk: resumePsk(sa.resume, rep(6, 32), rep(7, 32)).toString('hex'), resumeSid: resumeSid(rep(6, 32), rep(7, 32)).toString('hex'),
};
console.log(JSON.stringify(out, null, 1));
