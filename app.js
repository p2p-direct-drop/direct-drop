'use strict';

/* Direct Drop
   1. The sender's page registers a 6-digit code with a PeerJS server, which only introduces the two browsers.
   2. A small "control" connection carries messages such as "start from byte X" and "saved up to byte Y".
   3. Several "lanes" (separate WebRTC connections) carry the file in numbered pieces, straight between browsers.
   4. The receiver puts pieces in order and streams them to disk through the service worker (sw.js). */

const KB = 1024;
const MB = 1024 * KB;

const CONFIG = {
  lanes: 6,                  // parallel connections; more than about 8 rarely helps
  piece: 128 * KB,           // size of one numbered piece
  window: 64 * MB,           // how far the sender may run ahead of what the receiver has saved
  laneBuffer: 2 * MB,        // how much may queue inside each lane
  codeMinutes: 10,           // an unused code stops working after this long
  prefix: 'direct-drop-v1-', // keeps our codes apart from other apps on the same server
  signal: {},                // {} = PeerJS's free public server; or { host, port, path, secure } for your own
  iceServers: null,          // null = PeerJS defaults; or a list with your own STUN/TURN relay
};
const HEADER = 8;
const DEAD_AFTER = 10_000;   // no word from the other side for this long = connection lost

// Local testing only: http://localhost:8080/?signal=9000 uses a PeerJS server on that port.
const localSignal = new URLSearchParams(location.search).get('signal');
if (localSignal && ['localhost', '127.0.0.1'].includes(location.hostname)) {
  CONFIG.signal = { host: location.hostname, port: Number(localSignal), path: '/', secure: false };
  CONFIG.iceServers = [];
}

/* ---------- small helpers ---------- */

const $ = (selector, root = document) => root.querySelector(selector);

function formatSize(bytes) {
  if (bytes < KB) return `${bytes} bytes`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes / KB;
  let i = 0;
  while (value >= 1000 && i < units.length - 1) { value /= KB; i += 1; }
  return `${value < 10 ? value.toFixed(2) : value < 100 ? value.toFixed(1) : Math.round(value)} ${units[i]}`;
}

function formatTime(seconds) {
  if (seconds < 60) return `${Math.max(1, Math.round(seconds))} sec`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min`;
  return `${Math.floor(minutes / 60)} hr ${minutes % 60} min`;
}

const describe = (files) => (files.length === 1 ? files[0].name : `${files.length} files`);
const sum = (files) => files.reduce((total, file) => total + file.size, 0);

// Lets one async loop sleep until something it cares about happens.
function makeBell() {
  let ring;
  let promise = new Promise((resolve) => { ring = resolve; });
  return {
    wait: () => promise,
    ring: () => { const old = ring; promise = new Promise((resolve) => { ring = resolve; }); old(); },
  };
}

// Browsers slow timers down in background tabs, but not inside a worker.
const everyHalfSecond = new Set();
{
  const tick = () => everyHalfSecond.forEach((fn) => fn());
  try {
    const source = new Blob(['setInterval(() => postMessage(0), 500)'], { type: 'text/javascript' });
    new Worker(URL.createObjectURL(source)).onmessage = tick;
  } catch { setInterval(tick, 500); }
}

const keepAwake = {
  lock: null,
  wanted: false,
  async on() {
    this.wanted = true;
    try { this.lock = await navigator.wakeLock?.request('screen'); } catch { /* not allowed, carry on */ }
  },
  off() { this.wanted = false; this.lock?.release().catch(() => {}); this.lock = null; },
};
document.addEventListener('visibilitychange', () => {
  if (keepAwake.wanted && document.visibilityState === 'visible') keepAwake.on();
});

/* ---------- connections ---------- */

const rtcConfig = () => (CONFIG.iceServers
  ? { iceServers: CONFIG.iceServers }
  : { iceServers: peerjs.util.defaultConfig.iceServers });

const newPeer = (id) => {
  const options = { ...CONFIG.signal, config: rtcConfig(), debug: 0 };
  return id ? new peerjs.Peer(id, options) : new peerjs.Peer(options);
};

// A set of parallel WebRTC connections. The sender offers, the receiver answers.
class Lanes {
  constructor({ epoch, say, onOpen, onData, onRoom, onLost }) {
    Object.assign(this, { epoch, say, onOpen, onData, onRoom, onLost });
    this.lanes = [];
    this.closed = false;
  }

  offer(count) {
    for (let i = 0; i < count; i += 1) {
      const lane = this.make(i);
      this.wire(lane, lane.pc.createDataChannel('lane', { ordered: false }));
      lane.pc.createOffer()
        .then((d) => lane.pc.setLocalDescription(d))
        .then(() => this.say({ t: 'sdp', e: this.epoch, i, d: lane.pc.localDescription.toJSON() }))
        .catch(() => this.lost());
    }
  }

  make(i) {
    const pc = new RTCPeerConnection(rtcConfig());
    const lane = { i, pc, channel: null, early: [] };
    pc.onicecandidate = ({ candidate }) => {
      if (candidate) this.say({ t: 'ice', e: this.epoch, i, c: candidate.toJSON() });
    };
    pc.onconnectionstatechange = () => { if (pc.connectionState === 'failed') this.lost(); };
    pc.ondatachannel = ({ channel }) => this.wire(lane, channel);
    this.lanes[i] = lane;
    return lane;
  }

  wire(lane, channel) {
    lane.channel = channel;
    channel.binaryType = 'arraybuffer';
    channel.bufferedAmountLowThreshold = CONFIG.laneBuffer / 2;
    channel.onopen = () => { if (!this.closed) this.onOpen?.(lane); };
    channel.onmessage = ({ data }) => { if (!this.closed) this.onData?.(data); };
    channel.onbufferedamountlow = () => this.onRoom?.();
    channel.onclose = () => this.lost();
  }

  async hear(message) {
    if (this.closed || message.e !== this.epoch) return;
    let lane = this.lanes[message.i];
    try {
      if (message.t === 'sdp') {
        if (!lane) lane = this.make(message.i);
        await lane.pc.setRemoteDescription(message.d);
        for (const c of lane.early.splice(0)) await lane.pc.addIceCandidate(c);
        if (message.d.type === 'offer') {
          await lane.pc.setLocalDescription(await lane.pc.createAnswer());
          this.say({ t: 'sdp', e: this.epoch, i: message.i, d: lane.pc.localDescription.toJSON() });
        }
      } else {
        if (!lane) lane = this.make(message.i);
        if (lane.pc.remoteDescription) await lane.pc.addIceCandidate(message.c);
        else lane.early.push(message.c);
      }
    } catch { if (!this.closed) this.lost(); }
  }

  // The open lane with the shortest queue, or null when all are full.
  pick() {
    let best = null;
    for (const { channel } of this.lanes) {
      if (channel?.readyState !== 'open' || channel.bufferedAmount >= CONFIG.laneBuffer) continue;
      if (!best || channel.bufferedAmount < best.bufferedAmount) best = channel;
    }
    return best;
  }

  async route() {
    for (const { pc, channel } of this.lanes) {
      if (channel?.readyState !== 'open') continue;
      const stats = await pc.getStats();
      let pair;
      stats.forEach((s) => { if (s.type === 'transport' && s.selectedCandidatePairId) pair = stats.get(s.selectedCandidatePairId); });
      if (!pair) stats.forEach((s) => { if (s.type === 'candidate-pair' && s.nominated && s.state === 'succeeded') pair = s; });
      if (!pair) return null;
      const kinds = [stats.get(pair.localCandidateId)?.candidateType, stats.get(pair.remoteCandidateId)?.candidateType];
      if (kinds.includes('relay')) return 'Relay (slower)';
      return kinds.every((k) => k === 'host') ? 'Direct, same network' : 'Direct';
    }
    return null;
  }

  lost() {
    if (this.closed) return;
    this.close();
    this.onLost?.();
  }

  close() {
    this.closed = true;
    for (const lane of this.lanes) {
      if (!lane) continue;
      if (lane.channel) lane.channel.onclose = null;
      lane.pc.close();
    }
  }
}

/* ---------- sending ---------- */

class Sender {
  constructor(files, ui) {
    this.files = files;
    this.ui = ui;
    this.total = sum(files);
    this.sent = 0;
    this.saved = 0;
    this.token = null;     // given to the first receiver, so only they can reconnect
    this.control = null;
    this.lanes = null;
    this.started = false;
    this.over = false;
    this.bell = makeBell();
    this.tick = this.tick.bind(this);
    everyHalfSecond.add(this.tick);
    this.register();
  }

  register() {
    const digits = crypto.getRandomValues(new Uint32Array(1))[0] % 1_000_000;
    this.code = String(digits).padStart(6, '0');
    const peer = newPeer(CONFIG.prefix + this.code);
    this.peer = peer;
    peer.on('open', () => {
      if (this.over || this.expires) return;
      this.expires = Date.now() + CONFIG.codeMinutes * 60_000;
      this.ui.code(this.code);
    });
    peer.on('connection', (connection) => this.greet(connection));
    peer.on('error', (error) => {
      if (this.over) return;
      if (error.type === 'unavailable-id' && !this.expires) { peer.destroy(); this.register(); return; }
      if (!this.expires) {
        this.finish();
        this.ui.failed('Could not get a code. Check your internet connection and try again.');
      }
    });
  }

  greet(connection) {
    connection.on('data', (message) => {
      if (this.over || !message) return;
      if (message.t === 'hello') { this.hello(connection, message); return; }
      if (connection !== this.control) return;
      this.heard = Date.now();
      if (message.t === 'start') this.start(message);
      else if (message.t === 'sdp' || message.t === 'ice') this.lanes?.hear(message);
      else if (message.t === 'saved') { this.saved = Math.max(this.saved, message.at); this.bell.ring(); }
      else if (message.t === 'done') this.done();
      else if (message.t === 'stop') { this.finish(); this.ui.stopped('The other person stopped the transfer.'); }
    });
    connection.on('close', () => {
      if (connection !== this.control || this.over) return;
      if (this.started) this.pause();
      else { this.control = null; this.token = null; this.ui.waiting(); } // left before downloading: the code works again
    });
  }

  hello(connection, message) {
    const returning = this.token && message.token === this.token;
    if (this.token && !returning) {
      connection.send({ t: 'no', why: 'used' });
      setTimeout(() => connection.close(), 1000);
      return;
    }
    if (returning && this.control !== connection) { const old = this.control; this.control = null; old?.close(); }
    this.control = connection;
    this.heard = Date.now();
    this.token ??= crypto.randomUUID();
    const list = this.files.map((f) => ({ name: f.name, size: f.size }));
    // Long file lists are split up, because one control message has a size limit.
    for (let i = 0; i < list.length; i += 25) connection.send({ t: 'files', part: list.slice(i, i + 25) });
    connection.send({ t: 'welcome', token: this.token, count: list.length });
    if (!this.started) this.ui.joined();
  }

  start({ from, e }) {
    this.lanes?.close();
    if (!this.started) { this.started = true; keepAwake.on(); this.ui.moving(this); }
    this.sent = from;
    this.saved = from;
    this.paused = false;
    this.progressAt = Date.now();
    const lanes = new Lanes({
      epoch: e,
      say: (m) => this.say(m),
      onOpen: () => { if (!lanes.pumping) { lanes.pumping = true; this.pump(lanes); } this.bell.ring(); },
      onRoom: () => this.bell.ring(),
      onLost: () => { this.say({ t: 'lanes-lost', e }); this.pause(); },
    });
    this.lanes = lanes;
    lanes.offer(CONFIG.lanes);
  }

  // Reads the files a few blocks ahead, cuts them into numbered pieces and keeps every lane fed.
  async pump(lanes) {
    const blocks = readAhead(this.files, this.sent);
    try {
      for (;;) {
        const block = await blocks.next();
        if (!block) return;
        for (let p = 0; p < block.data.byteLength; p += CONFIG.piece) {
          const length = Math.min(CONFIG.piece, block.data.byteLength - p);
          const at = block.at + p;
          let channel = null;
          for (;;) {
            if (lanes.closed || this.over) return;
            if (at + length - this.saved <= CONFIG.window && (channel = lanes.pick())) break;
            await this.bell.wait();
          }
          const piece = new Uint8Array(HEADER + length);
          new DataView(piece.buffer).setFloat64(0, at);
          piece.set(new Uint8Array(block.data, p, length), HEADER);
          try { channel.send(piece); } catch { lanes.lost(); return; }
          this.sent = at + length;
        }
      }
    } catch {
      if (lanes.closed || this.over) return;
      this.say({ t: 'gone' });
      setTimeout(() => this.finish(), 500);
      this.over = true;
      this.ui.failed('The file could not be read any more. It was probably moved, renamed or deleted while sending. Put it back and send it again.');
    }
  }

  say(message) { if (this.control?.open) this.control.send(message); }

  pause() {
    if (this.over) return;
    this.lanes?.close();
    this.paused = true;
    this.bell.ring();
  }

  tick() {
    if (this.over) return;
    if (this.expires && !this.token && Date.now() > this.expires) {
      this.finish();
      this.ui.failed('The code ran out because nobody used it. Choose the files again to get a new one.');
      return;
    }
    this.beat = !this.beat;
    if (this.beat) this.say({ t: 'beat' });
    if (this.control && Date.now() - this.heard > DEAD_AFTER) {
      const old = this.control;
      this.control = null;
      old.close();
      if (this.started) this.pause(); else { this.token = null; this.ui.waiting(); }
    }
    // The introduction server also has to be reachable, so the receiver can find us again.
    if (this.peer.disconnected && !this.peer.destroyed && Date.now() - (this.triedAt ?? 0) > 3000) {
      this.triedAt = Date.now();
      this.peer.reconnect();
    }
  }

  done() { this.saved = this.total; this.finish(); this.ui.finished(this.files); }

  stop() { this.say({ t: 'stop' }); this.over = true; setTimeout(() => this.finish(), 300); }

  finish() {
    this.over = true;
    everyHalfSecond.delete(this.tick);
    keepAwake.off();
    this.lanes?.close();
    this.bell.ring();
    setTimeout(() => this.peer.destroy(), 500);
  }
}

// Yields { at, data } blocks in order, keeping a few disk reads running ahead of the network.
function readAhead(files, from) {
  const BLOCK = 4 * MB;
  const AHEAD = 4;
  const queue = [];
  let base = 0;
  let index = 0;
  while (index < files.length && base + files[index].size <= from) { base += files[index].size; index += 1; }
  let offset = from - base;

  const fill = () => {
    while (queue.length < AHEAD && index < files.length) {
      const file = files[index];
      if (offset >= file.size) { base += file.size; index += 1; offset = 0; continue; }
      const end = Math.min(offset + BLOCK, file.size);
      const at = base + offset;
      const read = file.slice(offset, end).arrayBuffer().then((data) => ({ at, data }));
      read.catch(() => {}); // reported when its turn comes
      queue.push(read);
      offset = end;
    }
  };
  return { next: async () => { fill(); const block = await queue.shift(); fill(); return block ?? null; } };
}

/* ---------- receiving ---------- */

class Receiver {
  constructor(code, ui) {
    this.code = code;
    this.ui = ui;
    this.files = [];
    this.next = 0;          // every byte before this has arrived
    this.early = new Map(); // pieces that arrived ahead of their turn
    this.epoch = 0;
    this.token = null;
    this.started = false;
    this.over = false;
    this.connectAt = Date.now();
    this.tick = this.tick.bind(this);
    everyHalfSecond.add(this.tick);
    this.connect();
  }

  get saved() { return this.saver?.saved ?? 0; }

  connect() {
    this.tryingSince = Date.now();
    if (!this.peer || this.peer.destroyed) {
      this.peer = newPeer();
      this.peer.on('open', () => this.dial());
      this.peer.on('error', (error) => {
        if (this.over || this.token) return; // while reconnecting, tick() simply tries again
        if (error.type === 'peer-unavailable') this.giveUp('No files under that code. Check the digits, or ask for a new code.');
        else if (!this.control?.open) this.giveUp('Could not connect. Check your internet connection and try again.');
      });
    } else if (this.peer.disconnected) this.peer.reconnect();
    else this.dial();
  }

  dial() {
    if (this.over || this.control?.open) return;
    const connection = this.peer.connect(CONFIG.prefix + this.code, { reliable: true, serialization: 'json' });
    this.control = connection;
    let list = [];
    connection.on('open', () => {
      if (this.control !== connection) { connection.close(); return; }
      this.heard = Date.now();
      connection.send({ t: 'hello', token: this.token });
    });
    connection.on('data', (message) => {
      if (this.over || this.control !== connection || !message) return;
      this.heard = Date.now();
      if (message.t === 'files') list = list.concat(message.part);
      else if (message.t === 'welcome') this.welcome(message, list);
      else if (message.t === 'no') this.giveUp('Someone else already used that code. Ask for a new one.');
      else if (message.t === 'sdp' || message.t === 'ice') this.lanes?.hear(message);
      else if (message.t === 'lanes-lost') { if (this.lanes?.epoch === message.e) this.restart(); }
      else if (message.t === 'gone') { this.end(); this.ui.failed('The sender\'s file was moved, renamed or deleted, so the download is incomplete.'); }
      else if (message.t === 'stop') { this.end(); this.ui.stopped('The sender stopped the transfer.'); }
    });
    connection.on('close', () => { if (this.control === connection && !this.over) this.dropped(); });
  }

  welcome({ token, count }, list) {
    this.token = token;
    if (this.started) { this.restart(); return; }
    this.files = list.slice(0, count).map(({ name, size }) => ({ name: cleanName(name), size: Number(size) }));
    this.total = sum(this.files);
    this.ui.found(this);
  }

  async begin() {
    this.started = true;
    keepAwake.on();
    this.saver = new Saver(this.files, {
      onSaved: () => this.report(),
      onDone: () => this.complete(),
      onCancel: () => { if (!this.over) { this.say({ t: 'stop' }); setTimeout(() => this.end(), 300); this.over = true; this.ui.stopped('The download was cancelled in the browser.'); } },
    });
    this.ui.moving(this);
    this.restart();
  }

  // Ask the sender to (re)start from the first byte we don't have yet.
  restart() {
    if (this.over || !this.control?.open) return;
    this.lanes?.close();
    this.early.clear();
    this.epoch += 1;
    this.paused = false;
    this.lastPiece = Date.now();
    this.lanes = new Lanes({
      epoch: this.epoch,
      say: (m) => this.say(m),
      onOpen: () => { this.lastPiece = Date.now(); },
      onData: (data) => this.take(data),
      onLost: () => { if (this.next < this.total) { this.paused = true; this.retryAt = Date.now() + 1000; } },
    });
    this.reported = this.saved;
    this.say({ t: 'start', from: this.next, e: this.epoch });
  }

  take(piece) {
    this.lastPiece = Date.now();
    const at = new DataView(piece).getFloat64(0);
    if (at < this.next) return; // already have it
    if (at > this.next) { this.early.set(at, piece); return; }
    let current = piece;
    while (current) {
      this.saver.add(current);
      this.next += current.byteLength - HEADER;
      current = this.early.get(this.next);
      this.early.delete(this.next);
    }
  }

  report() {
    if (this.saved - (this.reported ?? 0) < 4 * MB && this.saved < this.total) return;
    this.reported = this.saved;
    this.say({ t: 'saved', at: this.saved });
  }

  say(message) { if (this.control?.open) this.control.send(message); }

  dropped() {
    const old = this.control;
    this.control = null;
    old?.close();
    this.lanes?.close();
    if (!this.started) { this.giveUp('The sender closed the page or lost connection.'); return; }
    this.paused = true;
    this.retryAt = Date.now() + 1000;
  }

  tick() {
    if (this.over) return;
    const now = Date.now();
    this.saver?.keepAlive();
    this.beat = !this.beat;
    if (this.beat) { this.say({ t: 'beat' }); if (this.saver && this.saved > this.reported) { this.reported = this.saved; this.say({ t: 'saved', at: this.saved }); } }

    if (!this.token) { // first connection
      if (now - this.connectAt > 25_000) {
        this.giveUp('Found no way through to the sender. One of the two networks may block direct connections. Try a different Wi-Fi or a phone hotspot.');
      }
      return;
    }
    if (this.control?.open && now - this.heard > DEAD_AFTER) { this.dropped(); return; }
    if (!this.started || this.next >= this.total) return;

    if (this.control?.open) {
      const lanesQuiet = now - this.lastPiece > 12_000 && !this.saver.backlog;
      if ((this.paused && now > this.retryAt) || lanesQuiet) this.restart();
    } else if (now > this.retryAt) {
      if (now - this.tryingSince > 8000) { const old = this.control; this.control = null; old?.close(); this.connect(); }
      this.retryAt = now + 1000;
    }
  }

  complete() {
    if (this.over) return;
    this.say({ t: 'saved', at: this.total });
    this.say({ t: 'done' });
    this.over = true;
    setTimeout(() => this.end(), 1500); // give the last message time to leave
    this.ui.finished(this.files);
  }

  giveUp(reason) { this.end(); this.ui.notFound(reason); }

  stop() { this.say({ t: 'stop' }); this.over = true; this.saver?.abort(); setTimeout(() => this.end(), 300); }

  end() {
    this.over = true;
    everyHalfSecond.delete(this.tick);
    keepAwake.off();
    this.saver?.abort();
    this.lanes?.close();
    this.peer?.destroy();
  }
}

function cleanName(name) {
  const cleaned = String(name).replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, '').replace(/[\\/:*?"<>|]/g, '_').trim().slice(0, 200);
  return cleaned || 'file';
}

/* ---------- saving to disk ---------- */

const diskReady = (async () => {
  if (!('serviceWorker' in navigator)) return null;
  try {
    await navigator.serviceWorker.register('sw.js');
    return (await navigator.serviceWorker.ready).active;
  } catch { return null; }
})();

// Takes pieces in order and turns them into one browser download per file.
class Saver {
  constructor(files, { onSaved, onDone, onCancel }) {
    this.files = files;
    this.saved = 0;
    this.queue = [];
    this.bell = makeBell();
    this.stopped = false;
    this.run(onSaved, onDone).catch(() => { if (!this.stopped) { this.stopped = true; onCancel(); } });
  }

  get backlog() { return this.queue.length > 0; }

  add(piece) { this.queue.push(piece); this.bell.ring(); }

  async run(onSaved, onDone) {
    const worker = await diskReady;
    for (const file of this.files) {
      const output = worker ? await diskOutput(worker, file, this.bell) : memoryOutput(file);
      this.output = output;
      let left = file.size;
      while (left > 0) {
        while (!output.hungry || !this.queue.length) {
          if (output.cancelled || this.stopped) throw new Error('cancelled');
          await this.bell.wait();
        }
        const batch = [];
        let bytes = 0;
        while (this.queue.length && bytes < 4 * MB && bytes < left) {
          const piece = this.queue.shift();
          batch.push(piece);
          bytes += piece.byteLength - HEADER;
        }
        output.write(batch);
        left -= bytes;
        this.saved += bytes;
        onSaved();
      }
      await output.close();
      if (output.cancelled) throw new Error('cancelled');
      this.output = null;
    }
    this.stopped = true;
    onDone();
  }

  keepAlive() {
    if (this.stopped) return;
    diskReady.then((worker) => worker?.postMessage({ t: 'ping' }));
  }

  abort() {
    if (this.stopped) return;
    this.stopped = true;
    this.output?.abort();
    this.queue = [];
    this.bell.ring();
  }
}

async function diskOutput(worker, file, bell) {
  const id = crypto.randomUUID();
  const { port1: port, port2 } = new MessageChannel();
  const closed = makeBell();
  const output = {
    hungry: false,
    cancelled: false,
    write(batch) { this.hungry = false; port.postMessage(batch, batch); },
    async close() { const wait = closed.wait(); port.postMessage('end'); await wait; setTimeout(() => frame.remove(), 5000); port.close(); },
    abort() { port.postMessage('abort'); setTimeout(() => { frame.remove(); port.close(); }, 1000); closed.ring(); },
  };
  const ready = new Promise((resolve) => {
    port.onmessage = ({ data }) => {
      if (data === 'ready') resolve();
      else if (data === 'pull') { output.hungry = true; bell.ring(); }
      else if (data === 'cancel') { output.cancelled = true; closed.ring(); bell.ring(); }
      else if (data === 'saved') closed.ring();
    };
  });
  worker.postMessage({ t: 'open', id, name: file.name, size: file.size }, [port2]);
  await ready;
  const frame = document.createElement('iframe');
  frame.className = 'offscreen';
  frame.title = 'Download';
  frame.src = `dl/${id}/${encodeURIComponent(file.name)}`;
  document.body.append(frame);
  return output;
}

// Fallback when service workers are off (some private windows): fine for small files only.
function memoryOutput(file) {
  const parts = [];
  return {
    hungry: true,
    cancelled: false,
    write(batch) { for (const piece of batch) parts.push(new Uint8Array(piece, HEADER)); },
    async close() {
      const link = document.createElement('a');
      link.href = URL.createObjectURL(new Blob(parts, { type: 'application/octet-stream' }));
      link.download = file.name;
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 60_000);
    },
    abort() { parts.length = 0; },
  };
}

/* ---------- the page ---------- */

const split = $('#split');
const views = { send: $('#send'), receive: $('#receive') };
let active = null; // the Sender or Receiver in use

function show(side, view) {
  for (const element of views[side].querySelectorAll('.view')) element.hidden = element.dataset.view !== view;
  if (view === 'idle') delete split.dataset.focus;
  else split.dataset.focus = side;
  if (view === 'idle') document.title = 'Direct Drop: send files browser to browser';
}

function listFiles(target, files) {
  target.replaceChildren(...files.map((file) => {
    const row = document.createElement('li');
    const name = document.createElement('span');
    const size = document.createElement('span');
    name.textContent = file.name;
    size.textContent = formatSize(file.size);
    row.append(name, size);
    return row;
  }));
}

function showEnd(side, title, text, button) {
  const view = $('[data-view="end"]', views[side]);
  const heading = document.createElement('h2');
  heading.textContent = title;
  heading.tabIndex = -1;
  const body = document.createElement('p');
  body.className = 'lede';
  body.textContent = text;
  const row = document.createElement('div');
  row.className = 'row';
  const again = document.createElement('button');
  again.className = 'btn';
  again.textContent = button;
  again.onclick = () => { active = null; show(side, 'idle'); };
  row.append(again);
  view.replaceChildren(heading, body, row);
  stopDrawing?.();
  show(side, 'end');
  document.title = title;
  heading.focus({ preventScroll: true });
}

let stopDrawing = null;

function showMoving(side, transfer) {
  const view = $('[data-view="moving"]', views[side]);
  view.replaceChildren($('#moving-template').content.cloneNode(true));
  const part = (name) => $(`.${name}`, view);
  const sending = side === 'send';
  const verb = sending ? 'Sending' : 'Receiving';
  part('moving-title').textContent = verb;
  part('moving-name').textContent = describe(transfer.files);
  part('stop').onclick = () => {
    transfer.stop();
    showEnd(side, 'Transfer stopped', sending ? 'The other person may have an incomplete file.' : 'The unfinished file was not kept.', sending ? 'Send files' : 'Receive files');
  };
  show(side, 'moving');

  const samples = [];
  const map = part('map');
  const style = getComputedStyle(views[side]);
  const colours = { empty: style.getPropertyValue('--cell'), done: style.getPropertyValue('--cell-done'), flying: style.getPropertyValue('--amber') };
  let route = null;
  let routeAskedAt = 0;

  const update = () => {
    const { total } = transfer;
    const done = transfer.saved;
    const ahead = sending ? transfer.sent : transfer.next;
    const share = total ? done / total : 1;
    const now = performance.now();
    samples.push([now, done]);
    while (samples.length > 2 && now - samples[0][0] > 5000) samples.shift();
    const [firstTime, firstDone] = samples[0];
    const speed = now > firstTime ? Math.max(0, (done - firstDone) / ((now - firstTime) / 1000)) : 0;

    const percent = Math.floor(share * 100);
    part('percent').textContent = `${percent}%`;
    part('amount').textContent = `${formatSize(done)} of ${formatSize(total)}`;
    map.setAttribute('aria-valuenow', percent);
    document.title = `${percent}% ${verb.toLowerCase()} ${describe(transfer.files)}`;

    if (transfer.paused) {
      samples.length = 0;
      route = null;
      part('speed').textContent = 'Paused';
      part('left').textContent = 'Paused';
      part('route').textContent = 'Reconnecting';
      part('status').textContent = `Connection dropped. It will carry on from ${formatSize(ahead > done && !sending ? ahead : done)} when both sides are back online. Keep this tab open. If the other person closed their page, stop and send again.`;
    } else {
      part('speed').textContent = speed ? `${formatSize(speed)}/s` : 'Starting';
      part('left').textContent = speed ? formatTime((total - done) / speed) : 'Working it out';
      part('status').textContent = 'Keep this tab open until it finishes.';
      if (now - routeAskedAt > 3000 || !route) {
        routeAskedAt = now;
        transfer.lanes?.route().then((r) => { route = r ?? route; if (route && !transfer.paused) part('route').textContent = route; }).catch(() => {});
      }
    }
    drawMap(map, share, total ? ahead / total : 1, colours);
  };
  everyHalfSecond.add(update);
  const onResize = () => update();
  addEventListener('resize', onResize);
  stopDrawing = () => { everyHalfSecond.delete(update); removeEventListener('resize', onResize); stopDrawing = null; };
  update();
}

// The file as a wall of pieces: saved, travelling, still to go.
function drawMap(canvas, done, ahead, colours) {
  const ratio = devicePixelRatio || 1;
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  if (!width) return;
  if (canvas.width !== Math.round(width * ratio)) canvas.width = Math.round(width * ratio);
  if (canvas.height !== Math.round(height * ratio)) canvas.height = Math.round(height * ratio);
  const g = canvas.getContext('2d');
  g.setTransform(ratio, 0, 0, ratio, 0, 0);
  g.clearRect(0, 0, width, height);
  const gap = 3;
  const columns = Math.max(12, Math.floor((width + gap) / 20));
  const cell = (width + gap) / columns - gap;
  const rows = Math.max(4, Math.floor((height + gap) / (cell + gap)));
  const count = columns * rows;
  const full = Math.floor(done * count + 1e-9);
  const flying = Math.ceil(ahead * count - 1e-9);
  for (let i = 0; i < count; i += 1) {
    g.fillStyle = i < full ? colours.done : i < flying ? colours.flying : colours.empty;
    g.fillRect((i % columns) * (cell + gap), Math.floor(i / columns) * (cell + gap), cell, cell);
  }
}

/* sending */

let expiryTimer = null;

function startSending(fileList) {
  const files = [...fileList];
  if (!files.length || active) return;
  $('#send-error').textContent = '';
  $('#code').textContent = '\u2007\u2007\u2007\u2007\u2007\u2007';
  $('#copy-link').disabled = true;
  $('#expiry').textContent = 'Getting a code';
  listFiles($('#send-files'), files);
  show('send', 'code');

  const sender = new Sender(files, {
    code(code) {
      $('#code').textContent = `${code.slice(0, 3)} ${code.slice(3)}`;
      $('#copy-link').disabled = false;
      $('#copy-link').onclick = async () => {
        const link = `${location.origin}${location.pathname}${location.search}#${code}`;
        try { await navigator.clipboard.writeText(link); $('#copy-link').textContent = 'Link copied'; }
        catch { prompt('Copy this link:', link); }
        setTimeout(() => { $('#copy-link').textContent = 'Copy link'; }, 2000);
      };
      this.waiting();
    },
    waiting() {
      const draw = () => {
        const left = Math.max(0, Math.round((sender.expires - Date.now()) / 1000));
        $('#expiry').textContent = `Works for one person. Runs out in ${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}.`;
      };
      everyHalfSecond.delete(expiryTimer);
      expiryTimer = draw;
      everyHalfSecond.add(draw);
      draw();
    },
    joined() {
      everyHalfSecond.delete(expiryTimer);
      $('#expiry').textContent = 'The other person is connected. Waiting for them to press Download.';
    },
    moving(s) { showMoving('send', s); },
    finished(list) { active = null; showEnd('send', 'Sent', `${describe(list)}, ${formatSize(sum(list))}, is now on the other person's device. You can close this tab.`, 'Send more files'); },
    stopped(text) { active = null; showEnd('send', 'Transfer stopped', text, 'Send files'); },
    failed(text) { everyHalfSecond.delete(expiryTimer); active = null; showEnd('send', 'Not sent', text, 'Choose files'); },
  });
  active = sender;
}

$('#picker').addEventListener('change', (event) => { startSending(event.target.files); event.target.value = ''; });
$('#cancel-send').addEventListener('click', () => { everyHalfSecond.delete(expiryTimer); active?.stop(); active = null; show('send', 'idle'); });

let dragDepth = 0;
const hasFiles = (event) => event.dataTransfer?.types.includes('Files');
addEventListener('dragenter', (event) => { if (hasFiles(event) && !active) { dragDepth += 1; document.body.classList.add('dragging'); } });
addEventListener('dragleave', () => { dragDepth = Math.max(0, dragDepth - 1); if (!dragDepth) document.body.classList.remove('dragging'); });
addEventListener('dragover', (event) => { if (hasFiles(event)) event.preventDefault(); });
addEventListener('drop', (event) => {
  if (!hasFiles(event)) return;
  event.preventDefault();
  dragDepth = 0;
  document.body.classList.remove('dragging');
  if (active) return;
  const items = [...event.dataTransfer.items];
  if (items.some((item) => item.webkitGetAsEntry?.()?.isDirectory)) {
    $('#send-error').textContent = 'Folders can\'t be sent directly. Zip the folder first, then drop the zip here.';
    return;
  }
  startSending(event.dataTransfer.files);
});

/* receiving */

const codeInput = $('#code-input');
codeInput.addEventListener('input', () => {
  const digits = codeInput.value.replace(/\D/g, '').slice(0, 6);
  codeInput.value = digits.length > 3 ? `${digits.slice(0, 3)} ${digits.slice(3)}` : digits;
  $('#code-error').textContent = '';
});

function startReceiving(code) {
  if (active) return;
  $('#code-error').textContent = '';
  $('#find').disabled = true;
  $('#find').textContent = 'Looking';
  const reset = () => { $('#find').disabled = false; $('#find').textContent = 'Find files'; };

  active = new Receiver(code, {
    async found(receiver) {
      reset();
      listFiles($('#receive-files'), receiver.files);
      $('#found-title').textContent = receiver.files.length === 1 ? 'One file is ready' : `${receiver.files.length} files are ready`;
      $('#download').textContent = `Download ${formatSize(receiver.total)}`;
      $('#download').onclick = () => receiver.begin();
      show('receive', 'found');
      const toDisk = await diskReady;
      const warning = $('#memory-warning');
      warning.hidden = Boolean(toDisk) || receiver.total < 500 * MB;
      warning.textContent = 'This browser window can\'t save straight to disk, so a file this big may fail. Private windows often cause this. Try a normal window in Chrome, Edge, Brave or Firefox.';
    },
    notFound(reason) { reset(); active = null; show('receive', 'idle'); $('#code-error').textContent = reason; codeInput.focus(); },
    moving(r) { showMoving('receive', r); },
    finished(list) { active = null; codeInput.value = ''; showEnd('receive', 'Downloaded', `${describe(list)}, ${formatSize(sum(list))}, is in your downloads folder.`, 'Receive more files'); },
    stopped(text) { active = null; showEnd('receive', 'Transfer stopped', text, 'Receive files'); },
    failed(text) { active = null; showEnd('receive', 'Not finished', text, 'Receive files'); },
  });
}

$('#code-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const digits = codeInput.value.replace(/\D/g, '');
  if (digits.length !== 6) { $('#code-error').textContent = 'The code has 6 digits.'; codeInput.focus(); return; }
  startReceiving(digits);
});
$('#cancel-receive').addEventListener('click', () => { active?.end(); active = null; show('receive', 'idle'); });

function openFromLink() {
  const match = location.hash.match(/^#(\d{6})$/);
  if (!match) return;
  history.replaceState(null, '', location.pathname + location.search);
  codeInput.value = `${match[1].slice(0, 3)} ${match[1].slice(3)}`;
  startReceiving(match[1]);
}
addEventListener('hashchange', openFromLink);
openFromLink();

addEventListener('beforeunload', (event) => { if (active?.started && !active.over) event.preventDefault(); });
