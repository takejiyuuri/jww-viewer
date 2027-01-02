// 画面の検査（e2e-near.mjs）用：iPhone 側の橋渡しと通信の部品の「代わり」。ブラウザのページに先に入れておくと、
// アプリ（src/share/near.ts の nearDeps）が本物の橋渡しの代わりにこれを使う（開発中だけ。本番の build では使われない）。
//
// 本物（ios/App/App/NearbyPlugin.swift と ios/LinkKit）と同じ順番で、同じ知らせを出す模型。2 つのページの間は
// 検査が用意した線（window.__wireOut / __wireIn）でつなぐ。通信そのものの確かめは、ここではなく Mac の検査（部品 58 本）と
// シミュレーター 2 台の検査で行う。ここで確かめるのは画面と、届いた品を段階 B の確かめに渡す所。
(() => {
  const KEY = '__nearfake';
  const st = { pending: [], kept: [], keys: [], arrived: [], files: {}, ...(JSON.parse(localStorage.getItem(KEY) ?? 'null') ?? {}) };
  const save = () => localStorage.setItem(KEY, JSON.stringify(st));
  const b64 = (u8) => { let s = ''; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode(...u8.subarray(i, i + 0x8000)); return btoa(s); };
  const bytes = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
  const join = (a, b) => { const o = new Uint8Array(a.length + b.length); o.set(a); o.set(b, a.length); return o; };
  const hex = (n) => [...crypto.getRandomValues(new Uint8Array(n))].map((b) => b.toString(16).padStart(2, '0')).join('');
  const LIFE = 86400;
  const left = (x) => Math.max(0, Math.round(LIFE - (Date.now() - x.at) / 1000));

  // 検査が動かす所
  const ctl = {
    /** 出した知らせ・呼ばれた操作の控え */
    log: [], calls: [],
    id: hex(4), kind: 'phone',
    /** 近くの端末を探す許可が無い */
    denied: false,
    free: 5e9, direct: true, digits: null,
    /** 1 つの品を何切れで送るか、1 切れごとの間（ミリ秒）、何切れ目で止めておくか */
    slices: 8, pace: 30, stopAt: null,
    /** 送る図面の中身を 1 バイト変える（覚え書きの指紋はそのまま） */
    corrupt: false,
    /** 受け取り終えたことを、送る側に知らせない（知らせが届かなかったとき） */
    dropFin: false,
    /** 受け取り終えた所で、アプリが終わった（画面には知らせない） */
    dieAtEnd: false,
    /** アプリが前にいなくなる・戻る */
    rest() { resting = true; emit({ side: 'app', type: 'rest' }); down(true); },
    back() {
      resting = false;
      emit({ side: 'app', type: 'back' });
      if (deskOpen) wire({ t: 'ad', on: true, ...card() });
      retry();
    },
    /** 知らせなしに切れる・またつながる（両方のページで呼ぶ） */
    cut() { down(false); },
    mend() { if (deskOpen && !resting) wire({ t: 'ad', on: true, ...card() }); retry(); },
    /** もう 1 台、近くに見えることにする */
    addPeer(p) { known.set(p.id, p); if (browsing) emit({ side: 'send', type: 'peers', peers: [...known.values()] }); },
    advise(advice) { if (tx) emit({ side: 'send', type: 'advice', tid: tx.tid, advice }); },
    /** 期限までの残りを、秒で決める */
    age(tid, sec) { for (const x of [...st.pending, ...st.kept]) if (x.tid === tid) x.at = Date.now() - (LIFE - sec) * 1000; save(); },
    state: () => ({ pending: st.pending.map((p) => ({ tid: p.tid, paired: p.paired })), kept: st.kept.map((k) => ({ tid: k.tid, consented: k.consented, have: k.have })), arrived: st.arrived.map((a) => a.tid), tx: tx && { tid: tx.tid, stage: tx.stage, skip: tx.skip }, rx: rx && { tid: rx.tid, stage: rx.stage }, deskOpen }),
  };
  window.__nearCtl = ctl;

  const listeners = [];
  const emit = (e) => { ctl.log.push(e); for (const f of listeners) setTimeout(() => f(e), 0); };
  const wire = (m) => { void window.__wireOut?.(JSON.stringify(m)); };

  let name = '';
  let resting = false;
  let deskOpen = false;
  let browsing = false;
  const known = new Map();
  /** 送る側のいまの転送／つなぎ直したい転送／受け取る側のいまの転送／このアプリを開いてから同意した転送／許しを待っている続き */
  let tx = null;
  let want = null;
  let rx = null;
  const agreedNow = new Set();
  let waitingAllow = null;
  const card = () => ({ id: ctl.id, name, kind: ctl.kind });
  const pend = (tid) => st.pending.find((p) => p.tid === tid);
  const keep = (tid) => st.kept.find((k) => k.tid === tid);
  const dropPending = (tid) => { st.pending = st.pending.filter((p) => p.tid !== tid); save(); };
  const dropKept = (tid) => { st.kept = st.kept.filter((k) => k.tid !== tid); st.keys = st.keys.filter((k) => k !== tid); save(); };

  /** つながりが切れた。told：相手に「休みます」と知らせてから */
  function down(told) {
    if (tx && tx.stage !== 'hello') {
      if (told) wire({ t: 'pause', tid: tx.tid });
      else if (tx.stage === 'sending' || tx.stage === 'closing') emit({ side: 'send', type: 'lost', tid: tx.tid });
      want = pend(tx.tid)?.paired ? tx.tid : null;
      tx = null;
    }
    if (rx) {
      if (told) wire({ t: 'pause', tid: rx.tid });
      else if (rx.stage === 'go') emit({ side: 'recv', type: 'lost', tid: rx.tid });
      else emit({ side: 'recv', type: 'withdrawn', tid: rx.tid });
      rx = null;
    }
  }
  /** 送りかけの続きを、つなぎ直して頼む */
  function retry() {
    if (!want || resting) return;
    emit({ side: 'send', type: 'state', tid: want, state: 'connecting' });
    wire({ t: 'resume', tid: want, name });
  }

  function slicesOf(p, skip) {
    const out = [];
    p.items.forEach((it, i) => {
      if (skip.includes(i)) return;
      const data = bytes(p.data[i]);
      if (ctl.corrupt && it.kind === 'drawing') data[Math.min(100, data.length - 1)] ^= 1;
      const n = Math.max(1, Math.min(ctl.slices, data.length));
      const step = Math.ceil(data.length / n);
      for (let o = 0; o < data.length; o += step) out.push({ item: i, data: data.subarray(o, o + step) });
    });
    return out;
  }
  function pump(t) {
    if (!t || tx !== t || t.stage !== 'sending') return;
    if (ctl.stopAt !== null && t.cursor >= ctl.stopAt) { setTimeout(() => pump(t), 40); return; }
    const s = t.list[t.cursor];
    wire({ t: 'slice', tid: t.tid, k: t.cursor, item: s.item, data: b64(s.data) });
    t.cursor++;
    t.sent += s.data.length;
    const rate = 1000 * (s.data.length / Math.max(1, ctl.pace));
    emit({ side: 'send', type: 'progress', tid: t.tid, sent: t.sent, total: t.total, rate, left: (t.total - t.sent) / rate });
    if (t.cursor >= t.list.length) {
      t.stage = 'closing';
      emit({ side: 'send', type: 'state', tid: t.tid, state: 'closing' });
      wire({ t: 'end', tid: t.tid });
    } else setTimeout(() => pump(t), ctl.pace);
  }
  function startSending(tid, next, skip) {
    const p = pend(tid);
    if (!p) return;
    const list = slicesOf(p, skip);
    const total = list.reduce((n, s) => n + s.data.length, 0);
    tx = { tid, stage: 'sending', skip, list, cursor: next, total, sent: list.slice(0, next).reduce((n, s) => n + s.data.length, 0) };
    want = null;
    emit({ side: 'send', type: 'state', tid, state: 'sending' });
    emit({ side: 'send', type: 'path', tid, direct: ctl.direct });
    emit({ side: 'send', type: 'progress', tid, sent: tx.sent, total });
    const t = tx;
    setTimeout(() => pump(t), ctl.pace);
  }
  const needOf = (k) => k.items.reduce((n, it, i) => n + (k.skip.includes(i) ? 0 : it.size), 0);
  function startReceiving(k) {
    rx = { tid: k.tid, stage: 'go' };
    emit({ side: 'recv', type: 'receiving', tid: k.tid, got: k.have, total: needOf(k), direct: ctl.direct });
    wire({ t: 'go', tid: k.tid, next: k.next, skip: k.skip });
  }
  function offerTo(k) {
    rx = { tid: k.tid, stage: 'offer' };
    emit({ side: 'recv', type: 'offer', tid: k.tid, peer: k.peer, items: k.items, total: k.total, free: ctl.free });
  }

  window.__wireIn = (json) => {
    const m = JSON.parse(json);
    switch (m.t) {
      // ----- 受け取る側に届くもの -----
      case 'who':
        if (deskOpen && !resting) wire({ t: 'ad', on: true, ...card() });
        break;
      case 'hello': {
        if (!deskOpen || resting) break;
        const digits = ctl.digits ?? String(Math.floor(Math.random() * 1e6)).padStart(6, '0');
        rx = { tid: m.tid, stage: 'digits', peer: m.name, mine: false, theirs: false };
        emit({ side: 'recv', type: 'digits', tid: m.tid, digits, peer: m.name });
        wire({ t: 'digits', tid: m.tid, digits, name });
        break;
      }
      case 'offer': {
        if (!st.keys.includes(m.tid) || !deskOpen) break;
        let k = keep(m.tid);
        if (!k) {
          k = { tid: m.tid, peer: m.name, consented: false, have: 0, next: 0, skip: [], at: Date.now(), items: m.items, total: m.total, parts: {} };
          st.kept.push(k);
          save();
        }
        offerTo(k);
        break;
      }
      case 'resume': {
        if (!deskOpen || resting) break;
        if (st.arrived.some((a) => a.tid === m.tid) || st.doneTids?.includes(m.tid)) { wire({ t: 'fin', tid: m.tid, already: true }); break; }
        const k = keep(m.tid);
        if (!st.keys.includes(m.tid)) { wire({ t: 'unknown', tid: m.tid }); break; }
        // 6 桁までは済んでいるが、まだ同意していない：同意をもう一度聞く（省かない）
        if (!k) { wire({ t: 'again', tid: m.tid }); break; }
        if (!k.consented) { offerTo(k); wire({ t: 'offered', tid: m.tid }); break; }
        if (!agreedNow.has(m.tid)) {
          waitingAllow = m.tid;
          emit({ side: 'recv', type: 'wantsResume', tid: m.tid, peer: k.peer });
          wire({ t: 'waitAllow', tid: m.tid });
          break;
        }
        startReceiving(k);
        break;
      }
      case 'slice': {
        const k = keep(m.tid);
        if (!rx || rx.tid !== m.tid || rx.stage !== 'go' || !k || m.k !== k.next) break;
        const data = bytes(m.data);
        k.parts[m.item] = b64(join(bytes(k.parts[m.item] ?? ''), data));
        k.have += data.length;
        k.next = m.k + 1;
        save();
        emit({ side: 'recv', type: 'progress', tid: m.tid, got: k.have, total: needOf(k) });
        break;
      }
      case 'end': {
        const k = keep(m.tid);
        if (!rx || rx.tid !== m.tid || !k) break;
        const dir = `fake://in/done/${m.tid}/`;
        const rows = k.items.map((it, i) => ({ kind: it.kind, name: it.name, note: it.note, file: String(i), peer: k.peer, ...(k.skip.includes(i) ? { skipped: '1' } : {}) }));
        st.files[`${dir}items.json`] = b64(new TextEncoder().encode(JSON.stringify(rows)));
        k.items.forEach((_, i) => { if (!k.skip.includes(i)) st.files[`${dir}${i}`] = k.parts[i] ?? ''; });
        st.arrived.push({ tid: m.tid, dir });
        st.kept = st.kept.filter((x) => x !== k);
        save();
        rx = null;
        if (!ctl.dropFin) wire({ t: 'fin', tid: m.tid, already: false });
        if (!ctl.dieAtEnd) emit({ side: 'recv', type: 'arrived', tid: m.tid, dir });
        break;
      }
      // ----- 送る側に届くもの -----
      case 'ad':
        if (m.on) known.set(m.id, { id: m.id, name: m.name, kind: m.kind });
        else known.delete(m.id);
        if (browsing) emit({ side: 'send', type: 'peers', peers: [...known.values()] });
        if (m.on) retry();
        break;
      case 'digits':
        if (!tx || tx.tid !== m.tid) break;
        tx.stage = 'digits';
        tx.peer = m.name;
        emit({ side: 'send', type: 'digits', tid: m.tid, digits: m.digits, peer: m.name });
        break;
      case 'again': {
        const p = pend(m.tid);
        if (!p) break;
        tx = { tid: m.tid, stage: 'offered' };
        want = null;
        emit({ side: 'send', type: 'state', tid: m.tid, state: 'offered' });
        wire({ t: 'offer', tid: m.tid, name, items: p.items, total: p.total });
        break;
      }
      case 'offered':
        tx = { tid: m.tid, stage: 'offered' };
        want = null;
        emit({ side: 'send', type: 'state', tid: m.tid, state: 'offered' });
        break;
      case 'waitAllow':
        emit({ side: 'send', type: 'state', tid: m.tid, state: 'waitingAllow' });
        break;
      case 'unknown':
        want = null;
        emit({ side: 'send', type: 'needRestart', tid: m.tid });
        break;
      case 'go':
        startSending(m.tid, m.next, m.skip);
        break;
      case 'decline':
        if (!tx || tx.tid !== m.tid) break;
        tx = null;
        dropPending(m.tid);
        emit({ side: 'send', type: 'stopped', tid: m.tid, why: '受け取らない', resumable: false });
        break;
      case 'fin':
        if (!pend(m.tid)) break;
        tx = null;
        want = null;
        dropPending(m.tid);
        emit({ side: 'send', type: 'done', tid: m.tid, already: m.already });
        break;
      // ----- どちらにも届くもの -----
      case 'digitsAns':
        if (tx && tx.tid === m.tid) {
          if (!m.same) {
            tx = null;
            dropPending(m.tid);
            emit({ side: 'send', type: 'stopped', tid: m.tid, why: '断られた：数字が合わない', resumable: false });
            break;
          }
          tx.theirs = true;
          paired();
        } else if (rx && rx.tid === m.tid) {
          if (!m.same) {
            rx = null;
            emit({ side: 'recv', type: 'withdrawn', tid: m.tid });
            break;
          }
          rx.theirs = true;
          if (rx.mine && !st.keys.includes(m.tid)) { st.keys.push(m.tid); save(); }
        }
        break;
      case 'pause':
        if (tx && tx.tid === m.tid) {
          want = pend(m.tid)?.paired ? m.tid : null;
          tx = null;
          emit({ side: 'send', type: 'peerPaused', tid: m.tid });
        } else if (rx && rx.tid === m.tid) {
          // 同意する前に送る人がいなくなったら、届きかけた話は無かったことにする
          const going = rx.stage === 'go';
          rx = null;
          emit(going ? { side: 'recv', type: 'peerPaused', tid: m.tid, switching: false } : { side: 'recv', type: 'withdrawn', tid: m.tid });
        }
        break;
      case 'bye':
        if (tx?.tid === m.tid || want === m.tid) {
          tx = null;
          want = null;
          dropPending(m.tid);
          emit({ side: 'send', type: 'stopped', tid: m.tid, why: m.why, resumable: false });
        } else if (keep(m.tid) || rx?.tid === m.tid) {
          const agreed = keep(m.tid)?.consented;
          dropKept(m.tid);
          if (rx?.tid === m.tid) rx = null;
          emit(agreed ? { side: 'recv', type: 'ended', tid: m.tid, why: m.why } : { side: 'recv', type: 'withdrawn', tid: m.tid });
        }
        break;
    }
  };
  /** 6 桁を両方が「同じ」と答えた：続きの鍵を書いて、目録を送る */
  function paired() {
    if (!tx || !tx.mine || !tx.theirs) return;
    const p = pend(tx.tid);
    p.paired = true;
    p.peer = tx.peer ?? '';
    save();
    tx.stage = 'offered';
    emit({ side: 'send', type: 'state', tid: tx.tid, state: 'offered' });
    wire({ t: 'offer', tid: tx.tid, name, items: p.items, total: p.total });
  }

  const call = (n, o) => { ctl.calls.push([n, o]); };
  const bridge = {
    addListener: (_n, fn) => { listeners.push(fn); },
    status: async () => ({
      available: true,
      active: tx?.tid ?? want ?? '',
      pending: st.pending.map((p) => ({ tid: p.tid, peer: p.peer, paired: p.paired, left: left(p), items: p.items, total: p.total })),
      kept: st.kept.map((k) => ({ tid: k.tid, peer: k.peer, consented: k.consented, have: k.have, left: left(k), items: k.items, total: k.total })),
      arrived: st.arrived,
    }),
    setName: async (o) => { call('setName', o); name = o.name; },
    recvOpen: async () => {
      call('recvOpen');
      if (ctl.denied) { emit({ side: 'recv', type: 'desk', state: 'denied' }); return; }
      deskOpen = true;
      emit({ side: 'recv', type: 'desk', state: 'open' });
      wire({ t: 'ad', on: true, ...card() });
    },
    recvClose: async () => {
      call('recvClose');
      if (rx) wire({ t: 'pause', tid: rx.tid });
      rx = null;
      deskOpen = false;
      wire({ t: 'ad', on: false, ...card() });
      emit({ side: 'recv', type: 'desk', state: 'closed' });
    },
    recvDigits: async (o) => {
      call('recvDigits', o);
      if (!rx || rx.stage !== 'digits') return;
      wire({ t: 'digitsAns', tid: rx.tid, same: o.same });
      if (!o.same) { rx = null; return; }
      rx.mine = true;
      // 続きの鍵は、6 桁を両方が確かめた時点で書く
      if (rx.theirs && !st.keys.includes(rx.tid)) { st.keys.push(rx.tid); save(); }
    },
    recvOffer: async (o) => {
      call('recvOffer', o);
      if (!rx || rx.stage !== 'offer') return;
      const k = keep(rx.tid);
      if (!o.accept) {
        wire({ t: 'decline', tid: rx.tid });
        dropKept(rx.tid);
        rx = null;
        return;
      }
      k.consented = true;
      k.skip = o.skip ?? [];
      agreedNow.add(k.tid);
      save();
      startReceiving(k);
    },
    recvAllow: async (o) => {
      call('recvAllow', o);
      agreedNow.add(o.tid);
      if (waitingAllow === o.tid) { waitingAllow = null; startReceiving(keep(o.tid)); }
    },
    recvCancel: async (o) => {
      call('recvCancel', o);
      dropKept(o.tid);
      if (rx?.tid === o.tid) { wire({ t: 'bye', tid: o.tid, why: 'やめた' }); rx = null; }
    },
    recvConsumed: async (o) => {
      call('recvConsumed', o);
      const a = st.arrived.find((x) => x.tid === o.tid);
      st.arrived = st.arrived.filter((x) => x !== a);
      if (a) for (const k of Object.keys(st.files)) if (k.startsWith(a.dir)) delete st.files[k];
      st.doneTids = [...(st.doneTids ?? []), o.tid];
      save();
    },
    sendBrowse: async () => {
      call('sendBrowse');
      browsing = true;
      if (ctl.denied) { emit({ side: 'send', type: 'denied', denied: true }); return; }
      emit({ side: 'send', type: 'peers', peers: [...known.values()] });
      wire({ t: 'who' });
    },
    sendStopBrowse: async () => { call('sendStopBrowse'); browsing = false; },
    sendPrepare: async (o) => {
      call('sendPrepare', o);
      const items = o.items.map((it) => ({ kind: it.kind, name: it.name, note: it.note, size: bytes(st.files[it.path]).length }));
      const p = { tid: hex(16), peer: '', paired: false, at: Date.now(), items, total: items.reduce((n, it) => n + it.size, 0), data: o.items.map((it) => st.files[it.path]) };
      for (const it of o.items) delete st.files[it.path];
      st.pending.push(p);
      save();
      return { tid: p.tid, peer: '', paired: false, left: LIFE, items, total: p.total };
    },
    sendStart: async (o) => {
      call('sendStart', o);
      const p = pend(o.tid);
      if (!p) throw new Error('no');
      if (p.paired) {
        want = o.tid;
        emit({ side: 'send', type: 'state', tid: o.tid, state: 'searching' });
        wire({ t: 'resume', tid: o.tid, name });
        return;
      }
      if (!known.has(o.peer)) throw new Error('no peer');
      tx = { tid: o.tid, stage: 'hello', mine: false, theirs: false };
      emit({ side: 'send', type: 'state', tid: o.tid, state: 'connecting' });
      wire({ t: 'hello', tid: o.tid, name });
    },
    sendRestart: async (o) => {
      call('sendRestart', o);
      const p = pend(o.tid);
      p.tid = hex(16);
      p.paired = false;
      p.peer = '';
      p.at = Date.now();
      save();
      return { tid: p.tid, peer: '', paired: false, left: LIFE, items: p.items, total: p.total };
    },
    sendDigits: async (o) => {
      call('sendDigits', o);
      if (!tx || tx.stage !== 'digits') return;
      wire({ t: 'digitsAns', tid: tx.tid, same: o.same });
      if (!o.same) return;
      tx.mine = true;
      emit({ side: 'send', type: 'state', tid: tx.tid, state: 'answer' });
      paired();
    },
    sendCancel: async (o) => {
      call('sendCancel', o);
      if (tx?.tid === o.tid) { wire({ t: 'bye', tid: o.tid, why: 'やめた' }); tx = null; }
      if (want === o.tid) want = null;
      dropPending(o.tid);
    },
  };
  const files = {
    clear: async () => { for (const k of Object.keys(st.files)) if (k.startsWith('fake://out/')) delete st.files[k]; save(); },
    write: async (n, data, progress, cancelled) => {
      if (cancelled()) return null;
      const uri = `fake://out/${n}`;
      st.files[uri] = b64(new Uint8Array(await data.arrayBuffer()));
      save();
      progress(1);
      return uri;
    },
    read: async (uri) => { if (!(uri in st.files)) throw new Error('read'); return bytes(st.files[uri]).buffer; },
    size: async (uri) => { if (!(uri in st.files)) throw new Error('stat'); return bytes(st.files[uri]).length; },
  };
  window.__near = { bridge, files };
})();
