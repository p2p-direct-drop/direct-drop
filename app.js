'use strict';

/* Direct Drop
   1. The sender's page registers a 6-digit code with a PeerJS server, which only introduces the two browsers.
   2. The receiver asks to join. Both pages show the same check number, and nothing about the files is sent
      until the sender presses Allow (and the password matches, if there is one).
   3. A small "control" connection carries messages such as "start from byte X" and "saved up to byte Y".
   4. Several "lanes" (separate WebRTC connections) carry the file in numbered pieces, straight between browsers.
   5. The receiver puts pieces in order and streams them to disk through the service worker (sw.js). */

const KB = 1024;
const MB = 1024 * KB;

const CONFIG = {
  // Every lane slows down by itself when a packet is lost, and recovers more slowly the farther apart the two
  // people are. Many lanes keep the total up.
  // window = how far the sender may run ahead of what the receiver has saved.
  lanes: 48,
  farLanes: 120,             // used instead when a round trip takes longer than farDelay
  farDelay: 80,              // ms
  relayTcpLanes: 8,          // how many may also try the relay over TCP, for networks that block UDP
  scoutEvery: 30_000,        // while on the relay, look this often for a direct path
  window: 128 * MB,
  piece: 32 * KB,            // size of one numbered piece
  laneBuffer: 128 * KB,      // how much may queue inside each lane; short, so a slow lane never holds much back
  directTry: 8000,           // give up on a local or direct path after this long, and allow everything again
  codeMinutes: 10,           // an unused code stops working after this long
  blockedAfter: 22_000,      // someone found us but no connection opened for this long = blocked
  passwordTries: 5,          // wrong passwords allowed before the code stops working
  prefix: 'direct-drop-v2-', // keeps our codes apart from other apps on the same server
  signal: {},                // {} = PeerJS's free public server; or { host, port, path, secure } for your own
  iceServers: [
    { urls: 'stun:stun.l.google.com:19302' }, // tells each side its own public address
    {
      // The relay, used only when there is no direct path. Anyone can read these details here, so the
      // account behind them is used for nothing else. Files stay encrypted on the way through.
      urls: ['turn:free.expressturn.com:3478', 'turn:free.expressturn.com:3478?transport=tcp'],
      username: '000000002113504768',
      credential: 'o1gfEWrYIRGyz6bDBKtXI3xdbqw=',
    },
  ],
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

/* ---------- history and logs ---------- */

// One record per transfer, kept only in this browser. The log never holds codes, passwords, addresses,
// file names or people's names, so it can be sent to someone for help.
const VERSION = '5';
const STORE = 'direct-drop:transfer:';
const KEEP_RECORDS = 50;
const KEEP_LINES = 400;

// A last net under the log lines, because browser error texts can quote addresses or codes.
const scrub = (text) => String(text)
  .replace(/direct-drop-v\d+-\d{6}/g, '[code]')
  .replace(/[\w-]+\.local\b/g, '[address]')
  .replace(/(?<!\/)\b\d{1,3}(\.\d{1,3}){3}\b/g, '[address]') // not versions such as Chrome/159.0.0.0
  .replace(/\b(?:[\da-f]{1,4}:){3,}[\da-f:]*/gi, '[address]');

class Record {
  constructor(direction, files = []) {
    this.data = { id: `${Date.now()}-${randomHex(3)}`, at: Date.now(), direction, result: 'Unfinished', bytes: 0, lines: [] };
    this.about(files);
    this.log(`Direct Drop ${VERSION}, ${direction}`);
    this.log(`Browser: ${navigator.userAgent}${navigator.brave ? ' (Brave)' : ''}`);
    const { type, effectiveType } = navigator.connection ?? {};
    if (type || effectiveType) this.log(`Network type: ${[type, effectiveType].filter(Boolean).join(', ')}`);
  }

  about(files, person) {
    Object.assign(this.data, { files: files.slice(0, 20).map((f) => f.name), count: files.length, total: sum(files) });
    if (person) this.data.person = person;
  }

  log(text) {
    const { lines } = this.data;
    lines.push([Date.now(), scrub(text)]);
    if (lines.length > KEEP_LINES) lines.splice(20, 1); // keep how it started and how it ended
    this.save();
  }

  begin() { this.data.startedAt ??= Date.now(); }

  end(result, text, bytes = 0) {
    if (this.data.endedAt) return;
    Object.assign(this.data, { result, reason: text, bytes, endedAt: Date.now() });
    this.log(`${result}: ${text} (${formatSize(bytes)} of ${formatSize(this.data.total ?? 0)}, average ${averageSpeed(this.data)})`);
    this.write();
  }

  save() { this.timer ??= setTimeout(() => this.write(), 1000); }

  write() {
    clearTimeout(this.timer);
    this.timer = null;
    try {
      localStorage.setItem(STORE + this.data.id, JSON.stringify(this.data));
      for (const old of loadRecords().slice(KEEP_RECORDS)) localStorage.removeItem(STORE + old.id);
    } catch { /* storage is full or switched off: transfers matter more than logs */ }
  }
}

function loadRecords() {
  const records = [];
  try {
    for (const key of Object.keys(localStorage)) {
      if (!key.startsWith(STORE)) continue;
      try { records.push(JSON.parse(localStorage.getItem(key))); } catch { localStorage.removeItem(key); }
    }
  } catch { /* storage is switched off */ }
  return records.sort((a, b) => b.at - a.at);
}

// From pressing Download to the end, pauses included.
function averageSpeed({ startedAt, endedAt, bytes }) {
  return startedAt && bytes ? `${formatSize(bytes / Math.max(0.001, (endedAt - startedAt) / 1000))}/s` : 'none';
}

function logText({ lines }) {
  return lines.map(([at, text]) => `${new Date(at).toISOString()}  ${text}`).join('\n');
}

// Notes how each transfer ended, then lets the page show it.
function recorded(ui, record, transfer) {
  const results = { finished: 'Finished', stopped: 'Stopped', failed: 'Failed', notFound: 'Not connected', blocked: 'Blocked' };
  const wrapped = { ...ui };
  for (const [name, result] of Object.entries(results)) {
    if (!ui[name]) continue;
    wrapped[name] = (...args) => {
      const { saved } = transfer();
      if (name === 'blocked' && transfer() instanceof Sender) record.log('Someone found this code, but no connection opened');
      else record.end(result, name === 'finished' ? 'all files saved' : String(args[0]), saved);
      return ui[name].apply(wrapped, args);
    };
  }
  return wrapped;
}

const logProblem = (text) => { if (active?.record && !active.over) active.record.log(`Page error: ${text}`); };
addEventListener('error', (event) => logProblem(event.message));
addEventListener('unhandledrejection', (event) => logProblem(event.reason?.message ?? event.reason));
addEventListener('pagehide', () => active?.record?.write());

// A relay or address server that refuses or can't be reached shows up here. Only the kind of server is noted.
function logServerErrors(pc, record) {
  const seen = new Set();
  pc?.addEventListener('icecandidateerror', ({ errorCode, errorText, url }) => {
    const text = `${/^turns?:/.test(url) ? 'Relay' : 'Address'} server error ${errorCode}${/tcp/.test(url) ? ' over TCP' : ''}: ${errorText || 'no reply'}`;
    if (!seen.has(text)) { seen.add(text); record.log(text); }
  });
}

function logConnection(connection, record) {
  const pc = connection.peerConnection;
  if (!pc) return;
  logServerErrors(pc, record);
  pc.addEventListener('iceconnectionstatechange', () => record.log(`First connection: ${pc.iceConnectionState}. Paths: ${describePaths(connection)}`));
  connection.on('open', async () => { record.log(`First connection open. Route: ${(await routeOf(pc).catch(() => null))?.text ?? 'unknown'}`); });
}

/* ---------- connections ---------- */

// With no servers to ask, a connection can only use addresses inside the same network.
// only: 'local' = addresses inside the network, 'direct' = no relay, otherwise every way there is.
function rtcConfig({ only = null, relayTcp = true } = {}) {
  if (only === 'local') return { iceServers: [] };
  const isRelay = (url) => /^turns?:/.test(url);
  const iceServers = CONFIG.iceServers
    .map((server) => ({ ...server, urls: [server.urls].flat().filter((url) => !isRelay(url) || (only !== 'direct' && (relayTcp || !/tcp/.test(url)))) }))
    .filter(({ urls }) => urls.length);
  return { iceServers };
}

const newPeer = (id) => {
  const options = { ...CONFIG.signal, config: rtcConfig(), debug: 0 };
  return id ? new peerjs.Peer(id, options) : new peerjs.Peer(options);
};

async function routeOf(pc) {
  const stats = await pc.getStats();
  let pair;
  stats.forEach((s) => { if (s.type === 'transport' && s.selectedCandidatePairId) pair = stats.get(s.selectedCandidatePairId); });
  if (!pair) stats.forEach((s) => { if (s.type === 'candidate-pair' && s.nominated && s.state === 'succeeded') pair = s; });
  if (!pair) return null;
  const kinds = [stats.get(pair.localCandidateId)?.candidateType, stats.get(pair.remoteCandidateId)?.candidateType];
  const delay = Math.round((pair.currentRoundTripTime ?? 0) * 1000);
  if (kinds.includes('relay')) return { kind: 'relay', delay, text: `Relay, slower (${delay} ms)` };
  if (kinds.includes('srflx')) return { kind: 'internet', delay, text: `Direct, over the internet (${delay} ms)` };
  if (kinds.every((k) => k === 'host')) return { kind: 'local', delay, text: `Direct, same network (${delay} ms)` };
  return { kind: 'direct', delay, text: `Direct (${delay} ms)` };
}

const isScout = (epoch) => String(epoch).startsWith('scout-');

// A set of parallel WebRTC connections. The sender offers, the receiver answers.
class Lanes {
  constructor({ record, epoch, only, say, onOpen, onData, onRoom, onLost }) {
    Object.assign(this, { record, epoch, only, say, onOpen, onData, onRoom, onLost });
    this.lanes = [];
    this.closed = false;
  }

  offer(count) {
    for (let i = 0; i < count; i += 1) {
      const lane = this.make(i);
      this.wire(lane, lane.pc.createDataChannel('lane', { ordered: false }));
      lane.pc.createOffer()
        .then((d) => lane.pc.setLocalDescription(d))
        .then(() => this.say({ t: 'sdp', e: this.epoch, i, only: this.only, d: lane.pc.localDescription.toJSON() }))
        .catch(() => this.drop(lane));
    }
  }

  make(i) {
    const pc = new RTCPeerConnection(rtcConfig({ only: this.only, relayTcp: i < CONFIG.relayTcpLanes }));
    const lane = { i, pc, channel: null, early: [] };
    pc.onicecandidate = ({ candidate }) => {
      if (candidate) this.say({ t: 'ice', e: this.epoch, i, c: candidate.toJSON() });
    };
    if (i === 0) logServerErrors(pc, this.record);
    pc.onconnectionstatechange = () => { if (pc.connectionState === 'failed') this.drop(lane); };
    pc.ondatachannel = ({ channel }) => this.wire(lane, channel);
    this.lanes[i] = lane;
    return lane;
  }

  wire(lane, channel) {
    lane.channel = channel;
    channel.binaryType = 'arraybuffer';
    channel.bufferedAmountLowThreshold = CONFIG.laneBuffer / 2;
    channel.onopen = () => { if (!this.closed) { if (!this.opened) this.record.log(`Round ${this.epoch}: first lane open${this.only ? `, ${this.only} paths only` : ''}. Paths: ${this.paths}`); this.opened = true; this.onOpen?.(lane); } };
    channel.onmessage = ({ data }) => { if (!this.closed) this.onData?.(data); };
    channel.onbufferedamountlow = () => this.onRoom?.();
    channel.onclose = () => this.drop(lane);
  }

  async hear(message) {
    if (this.closed || message.e !== this.epoch) return;
    if (message.only) this.only = message.only;
    let lane = this.lanes[message.i];
    if (lane?.gone) return;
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
    } catch { if (!this.closed && lane) this.drop(lane); }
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

  // Any other lane with room. Random, so asking again never keeps landing on one that is stuck.
  pickOther(except) {
    const free = this.lanes.filter(({ channel }) => channel !== except && channel?.readyState === 'open' && channel.bufferedAmount < CONFIG.laneBuffer);
    return free[Math.floor(Math.random() * free.length)]?.channel ?? null;
  }

  async route() {
    const lane = this.lanes.find(({ channel }) => channel?.readyState === 'open');
    return lane ? routeOf(lane.pc) : null;
  }

  get paths() { return describePaths({ peerConnection: this.lanes[0]?.pc }); }

  get openCount() { return this.lanes.filter((lane) => lane?.channel?.readyState === 'open').length; }

  // One lane can go without the rest: whatever it was carrying is sent again on another one.
  drop(lane) {
    if (this.closed || lane.gone) return;
    lane.gone = true;
    this.record.log(`Round ${this.epoch}: lane ${lane.i} lost (${lane.pc.connectionState}), ${this.openCount} open`);
    if (lane.channel) lane.channel.onclose = null;
    lane.pc.close();
    if (this.lanes.every((l) => !l || l.gone)) this.lost();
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

/* ---------- knowing who is on the other side ---------- */

// The introduction server is run by someone else, so the pages don't take its word for who they reached.
// - Each side makes a one-time key. The receiver commits to its key before seeing the sender's, so nobody in the
//   middle can search for keys that give a matching check number. They get one blind guess in 10,000.
// - The shared key then signs the certificates of each connection, first and later ones alike. A connection that
//   ends at anyone else has other certificates, so the signature fails and the page refuses it.
// The lanes are set up over the control connection, so they are covered too.

const utf8 = new TextEncoder();
const toHex = (bytes) => Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, '0')).join('');
const fromHex = (hex) => Uint8Array.from(String(hex).match(/../g) ?? [], (pair) => parseInt(pair, 16));
const randomHex = (length) => toHex(crypto.getRandomValues(new Uint8Array(length)));
const hash = async (text) => toHex(await crypto.subtle.digest('SHA-256', utf8.encode(text)));

async function makeKeys() {
  const pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  return { secret: pair.privateKey, key: toHex(await crypto.subtle.exportKey('raw', pair.publicKey)), nonce: randomHex(16) };
}

const commitment = ({ key, nonce }) => hash(`commit|${key}|${nonce}`);

const hmacKey = (bytes) => crypto.subtle.importKey('raw', bytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
const sign = async (key, text) => toHex(await crypto.subtle.sign('HMAC', key, utf8.encode(text)));
const isSigned = (key, text, signature) => crypto.subtle.verify('HMAC', key, fromHex(signature), utf8.encode(text));

// Both sides call this with the same public values and get the same id, check number and signing key.
async function makeSession(secret, theirKey, sender, receiver, name) {
  const id = await hash(JSON.stringify(['session', sender.key, sender.nonce, receiver.key, receiver.nonce, name]));
  const theirs = await crypto.subtle.importKey('raw', fromHex(theirKey), { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = await crypto.subtle.importKey('raw', await crypto.subtle.deriveBits({ name: 'ECDH', public: theirs }, secret, 256), 'HKDF', false, ['deriveBits']);
  const derive = (use, bits) => crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: fromHex(id), info: utf8.encode(use) }, shared, bits);
  const number = new DataView(await derive('check number', 32)).getUint32(0) % 10_000;
  return { id, check: String(number).padStart(4, '0'), key: await hmacKey(await derive('signing', 256)) };
}

// The certificates this connection really uses, sender's first.
function certificates(connection, sending) {
  const read = (description) => {
    const found = new Set([...description.sdp.matchAll(/^a=fingerprint:(\S+ \S+)/gm)].map((m) => m[1].toLowerCase()));
    if (found.size !== 1) throw new Error('Unclear certificate');
    return [...found][0];
  };
  const mine = read(connection.peerConnection.localDescription);
  const theirs = read(connection.peerConnection.remoteDescription);
  return sending ? `${mine}|${theirs}` : `${theirs}|${mine}`;
}

const signConnection = (session, connection, role) => sign(session.key, `${role}|${certificates(connection, role === 'sender')}`);
const isConnectionSigned = (session, connection, role, signature) => isSigned(session.key, `${role}|${certificates(connection, role !== 'sender')}`, signature);

// Slow on purpose, so passwords can't be tried quickly.
async function passwordKey(password, session) {
  const base = await crypto.subtle.importKey('raw', utf8.encode(password.normalize('NFC')), 'PBKDF2', false, ['deriveBits']);
  return hmacKey(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: fromHex(session.id), iterations: 600_000 }, base, 256));
}

// Handles one connection's messages strictly in order, even when a step has to wait for a calculation.
function inOrder(connection, handle, onError) {
  let turn = Promise.resolve();
  connection.on('data', (message) => { turn = turn.then(() => handle(message)).catch(onError); });
}

// Browsers hide a device's Wi-Fi address from pages, and many routers then can't match two devices up.
// A page that may use the microphone is trusted with the address, so ask for that and switch it straight off.
// It is enough if one of the two sides does this.
async function allowLocalPath() {
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    stream.getTracks().forEach((track) => track.stop());
    microphone = true;
  } catch { microphone = false; }
  active?.record.log(`Local path ${microphone ? 'allowed' : 'not allowed'} on this side`);
  return microphone;
}
let microphone = null; // what the person answered, if asked

// What each side offered as ways to reach it. Kinds only, never addresses, so it is safe to share.
function describePaths(connection) {
  const pc = connection?.peerConnection;
  const kinds = (description) => {
    const found = new Set();
    for (const [, address, kind] of (description?.sdp ?? '').matchAll(/^a=candidate:\S+ \d+ \S+ \d+ (\S+) \d+ typ (\S+)/gm)) {
      found.add(kind === 'host' ? (address.endsWith('.local') ? 'hidden local' : 'local') : { srflx: 'internet', relay: 'relay' }[kind] ?? kind);
    }
    return [...found].join(' + ') || 'none';
  };
  return `this side ${kinds(pc?.localDescription)}; other side ${kinds(pc?.remoteDescription)}; ${pc?.iceConnectionState ?? 'not started'}`;
}

/* ---------- sending ---------- */

class Sender {
  constructor(files, ui) {
    this.files = files;
    this.record = new Record('sending', files);
    this.ui = recorded(ui, this.record, () => this);
    this.total = sum(files);
    this.sent = 0;
    this.saved = 0;
    this.control = null;   // the connection of the person asking, or already allowed
    this.keys = null;
    this.guest = null;     // what they said about themselves: name and commitment
    this.session = null;   // set once the connection is proven to be theirs
    this.admitted = false; // allowed in, and past the password if there is one
    this.password = '';
    this.near = false;     // "Same Wi-Fi": look for a path inside the network first
    this.only = null;      // kind of path to insist on for the next round
    this.switches = 0;
    this.chosenNear = false; // stays true when no local path was found
    this.waits = { read: 0, network: 0, save: 0 }; // where the time goes, in ms
    this.flying = new Map(); // pieces sent but not yet saved over there
    this.wrong = 0;        // counts across everyone who tries this code
    this.lanes = null;
    this.started = false;
    this.over = false;
    this.bell = makeBell();
    this.tick = this.tick.bind(this);
    everyHalfSecond.add(this.tick);
    // Switching Wi-Fi or a VPN, or a phone putting the page to sleep, can cut us off from the introduction
    // server without telling us. The code would then look fine but lead nowhere, so sign in again.
    this.onNetwork = () => {
      if (!this.expires || this.over) return;
      this.record.log('Network changed or page woke up: signing in again');
      this.peer.disconnect();
    };
    this.onVisible = () => {
      if (document.visibilityState === 'hidden') this.hiddenAt = Date.now();
      else if (Date.now() - (this.hiddenAt ?? Date.now()) > 5000) this.onNetwork();
    };
    navigator.connection?.addEventListener?.('change', this.onNetwork);
    addEventListener('online', this.onNetwork);
    document.addEventListener('visibilitychange', this.onVisible);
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
      this.record.log('Code ready');
      this.ui.code(this.code);
    });
    peer.on('connection', (connection) => this.greet(connection));
    peer.on('error', (error) => {
      if (this.over) return;
      this.record.log(`Introduction server: ${error.type}`);
      if (error.type === 'unavailable-id' && !this.expires) { peer.destroy(); this.register(); return; }
      if (!this.expires) {
        this.finish();
        this.ui.failed('Could not get a code. Check your internet connection and try again.');
      }
    });
  }

  greet(connection) {
    this.record.log('Someone used the code');
    logConnection(connection, this.record);
    setTimeout(() => { if (!connection.open && !this.over && !this.control) this.ui.blocked(); }, CONFIG.blockedAfter);
    inOrder(connection, (message) => this.hear(connection, message), () => this.refuse(connection, 'unsafe'));
    connection.on('close', () => {
      if (connection !== this.control || this.over) return;
      if (this.started) this.pause();
      else this.free(); // left before downloading: the code works again
    });
  }

  async hear(connection, message) {
    if (this.over || !message) return;
    if (message.t === 'hello') { await this.meet(connection, message); return; }
    if (message.t === 'again') { await this.meetAgain(connection, message); return; }
    if (connection !== this.control) return;
    this.heard = Date.now();
    if (message.t === 'reveal') await this.verify(connection, message);
    else if (message.t === 'password') await this.tryPassword(connection, message);
    if (!this.admitted) return; // nothing below is open to someone who hasn't been allowed in
    if (message.t === 'start') this.start(message);
    else if (message.t === 'sdp' || message.t === 'ice') (isScout(message.e) ? this.scout : this.lanes)?.hear(message);
    else if (message.t === 'scout') this.lookForDirect();
    else if (message.t === 'saved') { this.landed(message.at); this.unsaved = message.unsaved ?? 0; this.bell.ring(); }
    else if (message.t === 'missing') this.resend(message.gaps)
    else if (message.t === 'done') this.done();
    else if (message.t === 'stop') { this.finish(); this.ui.stopped('The other person stopped the transfer.'); }
  }

  // Someone typed the code. They learn nothing yet except that it exists.
  async meet(connection, { name, commit }) {
    if (this.control || this.started) { this.refuse(connection, 'used'); return; }
    this.control = connection;
    this.heard = Date.now();
    this.metAt = Date.now();
    this.guest = { name: cleanPerson(name), commit };
    const keys = await makeKeys();
    if (this.control !== connection) return;
    this.keys = keys;
    connection.send({ t: 'key', key: keys.key, nonce: keys.nonce });
  }

  async verify(connection, { key, nonce, proof }) {
    if (this.session || !this.keys) return;
    const theirs = { key, nonce };
    if (await commitment(theirs) !== this.guest.commit) throw new Error('Changed key');
    const session = await makeSession(this.keys.secret, key, this.keys, theirs, this.guest.name);
    if (!await isConnectionSigned(session, connection, 'receiver', proof)) throw new Error('Someone in between');
    const mine = await signConnection(session, connection, 'sender');
    if (this.control !== connection || this.over) return;
    this.session = session;
    this.record.log('Receiver proven, waiting for Allow');
    connection.send({ t: 'check', name: this.guest.name, proof: mine });
    this.ui.asking(this.guest.name, session.check, Boolean(this.password));
  }

  async allow() {
    const { session, control } = this;
    if (!session || this.allowed || this.over) return;
    this.allowed = true;
    this.record.log(`Allowed${this.password ? ', password needed' : ''}`);
    if (!this.password) { this.admit(); return; }
    this.ui.passwordWait(this.guest.name);
    const key = await passwordKey(this.password, session);
    if (this.control !== control || this.session !== session) return;
    this.lock = key;
    this.say({ t: 'locked' });
  }

  decline() { this.refuse(this.control, 'declined'); }

  async tryPassword(connection, { proof }) {
    if (!this.lock || this.admitted) return;
    const { lock, session } = this;
    if (await isSigned(lock, `receiver|${session.id}`, proof)) {
      const mine = await sign(lock, `sender|${session.id}`);
      if (this.control === connection) this.admit(mine);
      return;
    }
    this.wrong += 1;
    this.record.log(`Wrong password, try ${this.wrong}`);
    const left = CONFIG.passwordTries - this.wrong;
    if (left > 0) { connection.send({ t: 'wrong', left }); return; }
    connection.send({ t: 'no', why: 'password' });
    this.finish();
    this.ui.failed(`The wrong password was typed ${CONFIG.passwordTries} times, so this code no longer works. No files were sent.`);
  }

  admit(proof) {
    this.admitted = true;
    this.record.about(this.files, this.guest.name);
    const list = this.files.map((f) => ({ name: f.name, size: f.size }));
    // Long file lists are split up, because one control message has a size limit.
    for (let i = 0; i < list.length; i += 25) this.say({ t: 'files', part: list.slice(i, i + 25) });
    this.only = this.near ? 'local' : null;
    this.say({ t: 'welcome', count: list.length, proof, near: this.near });
    this.ui.joined(this.guest.name);
  }

  // The same person after a dropped connection. The signature proves it, so they aren't asked again.
  async meetAgain(connection, { proof }) {
    if (!this.started) { this.refuse(connection, 'used'); return; }
    if (!await isConnectionSigned(this.session, connection, 'receiver', proof)) { this.refuse(connection, 'used'); return; }
    const mine = await signConnection(this.session, connection, 'sender');
    if (this.over) return;
    const old = this.control;
    this.control = connection;
    this.heard = Date.now();
    if (old && old !== connection) old.close();
    connection.send({ t: 'welcome', proof: mine });
  }

  refuse(connection, why) {
    if (!connection || this.over) return;
    this.record.log(`Turned away: ${why}`);
    try { connection.send({ t: 'no', why }); } catch { /* already gone */ }
    setTimeout(() => connection.close(), 1000);
    if (connection !== this.control) return;
    if (this.started) this.pause(); else this.free();
  }

  // Forget whoever was asking, so the code works for the next person.
  free() {
    Object.assign(this, { control: null, keys: null, guest: null, session: null, lock: null, allowed: false, admitted: false });
    this.ui.waiting();
  }

  start({ from, e }) {
    this.record.begin();
    this.record.log(`Round ${e}: sending from ${formatSize(from)}${this.only ? `, ${this.only} paths only` : ''}`);
    this.lanes?.close();
    if (!this.started) { this.started = true; keepAwake.on(); this.ui.moving(this); }
    this.sent = from;
    this.saved = from;
    this.paused = false;
    this.flying.clear();
    const { only } = this;
    this.scout?.close();
    this.scout = null;
    this.scoutedAt = Date.now();
    const lanes = new Lanes({
      record: this.record,
      epoch: e,
      only,
      say: (m) => this.say(m),
      onOpen: () => { if (!lanes.pumping) { lanes.pumping = true; this.pump(lanes); } this.bell.ring(); },
      onRoom: () => this.bell.ring(),
      onLost: () => {
        if (only && !lanes.opened) {
          this.only = null;
          if (only === 'local') this.detour = true;
          this.record.log(`No ${only} path found, allowing every path`);
        }
        this.say({ t: 'lanes-lost', e });
        this.pause();
      },
    });
    this.lanes = lanes;
    // The first connection already shows how far apart the two are.
    routeOf(this.control.peerConnection).catch(() => null).then((route) => {
      if (lanes.closed) return;
      const count = only !== 'local' && route?.delay > CONFIG.farDelay ? CONFIG.farLanes : CONFIG.lanes;
      this.record.log(`Round ${e}: opening ${count} lanes (${route?.delay ?? '?'} ms)`);
      lanes.offer(count);
    });
    if (only) setTimeout(() => { if (!lanes.opened) lanes.lost(); }, CONFIG.directTry);
  }

  // While the relay carries the files, try one extra lane that isn't allowed to use it. If it opens,
  // there is a direct path after all, so start a new round that insists on it.
  lookForDirect() {
    if (this.over || this.paused || this.scout || this.route?.kind !== 'relay' || this.switches >= 3) return;
    this.scouts = (this.scouts ?? 0) + 1;
    this.scoutedAt = Date.now();
    const scout = new Lanes({
      record: this.record,
      epoch: `scout-${this.scouts}`,
      only: 'direct',
      say: (m) => this.say(m),
      onOpen: () => {
        this.switches += 1;
        this.record.log('Direct path found, leaving the relay');
        this.only = 'direct';
        this.route = null;
        const { epoch } = this.lanes;
        scout.close();
        this.scout = null;
        this.say({ t: 'lanes-lost', e: epoch });
        this.pause();
      },
      onLost: () => { if (this.scout === scout) this.scout = null; },
    });
    this.scout = scout;
    scout.offer(1);
    setTimeout(() => { if (!scout.closed) { scout.close(); if (this.scout === scout) this.scout = null; } }, 12_000);
  }

  landed(at) {
    this.saved = Math.max(this.saved, at);
    for (const [start, { length }] of this.flying) { // oldest first
      if (start + length > this.saved) break;
      this.flying.delete(start);
    }
  }

  // The receiver has been waiting for these ranges, so send them again on other lanes, ahead of anything new.
  async resend(gaps) {
    const { lanes } = this;
    if (!Array.isArray(gaps) || this.urgent) return;
    const now = Date.now();
    const late = [...this.flying].filter(([at, piece]) => now - piece.sentAt > 1500 && gaps.some(([from, to]) => at >= from && at < to));
    this.urgent = true;
    try {
      for (const [at, piece] of late.slice(0, 64)) {
        const data = await readPiece(this.files, at, piece.length);
        let channel;
        while (!(channel = lanes.pickOther(piece.channel))) {
          if (lanes.closed || this.over) return;
          await this.bell.wait();
        }
        if (lanes.closed || this.over) return;
        if (!this.flying.has(at)) continue; // it arrived after all
        channel.send(numbered(at, data));
        piece.channel = channel;
        piece.sentAt = Date.now();
      }
    } catch { /* pump() reports unreadable files, and lanes report their own trouble */ } finally {
      this.urgent = false;
      this.bell.ring();
    }
  }

  // Reads the files a few blocks ahead, cuts them into numbered pieces and keeps every lane fed.
  async pump(lanes) {
    const blocks = readAhead(this.files, this.sent);
    try {
      for (;;) {
        const asked = performance.now();
        const block = await blocks.next();
        this.waits.read += performance.now() - asked;
        if (!block) return;
        for (let p = 0; p < block.data.byteLength; p += CONFIG.piece) {
          const length = Math.min(CONFIG.piece, block.data.byteLength - p);
          const at = block.at + p;
          let channel = null;
          for (;;) {
            if (lanes.closed || this.over) return;
            if (!this.urgent && at + length - this.saved <= CONFIG.window && (channel = lanes.pick())) break;
            const since = performance.now();
            // A full window means the receiver is behind: on saving if pieces pile up there, else on lost ones.
            const saving = at + length - this.saved > CONFIG.window && this.unsaved > CONFIG.window / 4;
            const kind = saving ? 'save' : 'network';
            this.waiting = { kind, since };
            await this.bell.wait();
            this.waits[kind] += performance.now() - since;
            this.waiting = null;
          }
          try { channel.send(numbered(at, new Uint8Array(block.data, p, length))); } catch { lanes.lost(); return; }
          this.flying.set(at, { length, channel, sentAt: Date.now() });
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
    if (!this.paused) this.record.log(`Paused at ${formatSize(this.saved)}`);
    this.lanes?.close();
    this.paused = true;
    this.bell.ring();
  }

  tick() {
    if (this.over) return;
    if (this.expires && !this.control && !this.started && Date.now() > this.expires) {
      this.finish();
      this.ui.failed('The code ran out because nobody used it. Choose the files again to get a new one.');
      return;
    }
    if (this.route?.kind === 'relay' && Date.now() - (this.scoutedAt ?? 0) > CONFIG.scoutEvery) this.lookForDirect();
    this.beat = !this.beat;
    if (this.beat) {
      this.judge();
      this.say({ t: 'beat', limit: this.limit, near: this.chosenNear, detour: this.detour });
    }
    if (this.control && Date.now() - this.heard > DEAD_AFTER) {
      const old = this.control;
      this.control = null;
      old.close();
      if (this.started) this.pause(); else this.free();
    }
    if (this.control && !this.session && Date.now() - this.metAt > DEAD_AFTER) this.refuse(this.control, 'unsafe');
    // The introduction server also has to be reachable, so the receiver can find us again.
    if (this.peer.disconnected && !this.peer.destroyed && Date.now() - (this.triedAt ?? 0) > 3000) {
      this.triedAt = Date.now();
      this.peer.reconnect();
    }
  }

  // What the last few seconds were mostly spent waiting for.
  judge() {
    if (!this.started || this.paused) { this.limit = null; return; }
    const waits = { ...this.waits };
    if (this.waiting) waits[this.waiting.kind] += performance.now() - this.waiting.since;
    const [[name, most]] = Object.entries(waits).sort((a, b) => b[1] - a[1]);
    this.limit = most > 200 ? name : 'device'; // hardly any waiting: this page is working as fast as it can
    for (const key of Object.keys(this.waits)) this.waits[key] *= 0.7;
  }

  done() { this.saved = this.total; this.flying.clear(); this.finish(); this.ui.finished(this.files); }

  stop() { this.say({ t: 'stop' }); this.over = true; setTimeout(() => this.finish(), 300); }

  finish() {
    this.over = true;
    everyHalfSecond.delete(this.tick);
    navigator.connection?.removeEventListener?.('change', this.onNetwork);
    removeEventListener('online', this.onNetwork);
    document.removeEventListener('visibilitychange', this.onVisible);
    keepAwake.off();
    this.lanes?.close();
    this.scout?.close();
    this.bell.ring();
    setTimeout(() => this.peer.destroy(), 500);
  }
}

function numbered(at, data) {
  const piece = new Uint8Array(HEADER + data.byteLength);
  new DataView(piece.buffer).setFloat64(0, at);
  piece.set(data, HEADER);
  return piece;
}

async function readPiece(files, at, length) {
  let base = 0;
  for (const file of files) {
    if (at < base + file.size) return new Uint8Array(await file.slice(at - base, at - base + length).arrayBuffer());
    base += file.size;
  }
  throw new Error('Past the end');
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
  constructor(code, name, ui) {
    this.code = code;
    this.name = cleanPerson(name);
    this.record = new Record('receiving');
    this.ui = recorded(ui, this.record, () => this);
    this.files = [];
    this.next = 0;          // every byte before this has arrived
    this.early = new Map(); // pieces that arrived ahead of their turn
    this.epoch = 0;
    this.keys = null;
    this.session = null;    // set once the connection is proven to be the sender's
    this.admitted = false;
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
        if (!this.over) this.record.log(`Introduction server: ${error.type}`);
        if (this.over || this.session) return; // while reconnecting, tick() simply tries again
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
    this.record.log('Calling the sender');
    logConnection(connection, this.record);
    let list = [];
    connection.on('open', async () => {
      if (this.control !== connection) { connection.close(); return; }
      this.heard = Date.now();
      try {
        if (this.session) connection.send({ t: 'again', proof: await signConnection(this.session, connection, 'receiver') });
        else {
          this.keys = await makeKeys();
          connection.send({ t: 'hello', name: this.name, commit: await commitment(this.keys) });
        }
      } catch { if (this.control === connection && !this.over) this.unsafe(); }
    });
    inOrder(connection, async (message) => {
      if (this.over || this.control !== connection || !message) return;
      this.heard = Date.now();
      if (message.t === 'beat') Object.assign(this, { limit: message.limit, chosenNear: message.near, detour: message.detour });
      if (message.t === 'key') await this.reveal(connection, message);
      else if (message.t === 'check') await this.check(connection, message);
      else if (message.t === 'no') this.refused(message.why);
      if (!this.checked) return; // nothing below counts until the sender is proven
      if (message.t === 'locked') this.ui.password();
      else if (message.t === 'wrong') this.ui.password(message.left);
      else if (message.t === 'files') list = list.concat(message.part);
      else if (message.t === 'welcome') await this.welcome(connection, message, list);
      else if (message.t === 'stop') { this.end(); this.ui.stopped('The sender stopped the transfer.'); }
      if (!this.admitted) return;
      if ((message.t === 'sdp' || message.t === 'ice') && isScout(message.e)) this.answerScout(message);
      else if (message.t === 'sdp' || message.t === 'ice') this.lanes?.hear(message);
      else if (message.t === 'lanes-lost') { if (this.lanes?.epoch === message.e) this.restart(); }
      else if (message.t === 'gone') { this.end(); this.ui.failed('The sender\'s file was moved, renamed or deleted, so the download is incomplete.'); }
    }, () => { if (this.control === connection && !this.over) this.unsafe(); });
    connection.on('close', () => { if (this.control === connection && !this.over) this.dropped(); });
  }

  async reveal(connection, { key, nonce }) {
    if (this.session || !this.keys) return;
    const session = await makeSession(this.keys.secret, key, { key, nonce }, this.keys, this.name);
    const proof = await signConnection(session, connection, 'receiver');
    this.session = session;
    connection.send({ t: 'reveal', key: this.keys.key, nonce: this.keys.nonce, proof });
  }

  async check(connection, { proof }) {
    if (!this.session || this.checked) return;
    if (!await isConnectionSigned(this.session, connection, 'sender', proof)) throw new Error('Someone in between');
    this.checked = true;
    this.record.log('Sender proven, waiting to be allowed');
    this.ui.waiting(this.session.check);
  }

  async tryPassword(password) {
    this.lock = await passwordKey(password, this.session);
    this.say({ t: 'password', proof: await sign(this.lock, `receiver|${this.session.id}`) });
  }

  refused(why) {
    this.record.log(`Turned away: ${why}`);
    // After a dropped connection the old one may still count as open over there, so keep trying.
    if (this.started) { this.dropped(); return; }
    if (why === 'unsafe') this.unsafe();
    else if (why === 'declined') this.giveUp('The sender declined. Check with them, then ask again.');
    else if (why === 'password') this.giveUp('Too many wrong passwords, so this code no longer works. Ask for a new one.');
    else this.giveUp('Someone else is already using that code. Ask for a new one.');
  }

  unsafe() {
    if (this.started) { this.dropped(); return; }
    this.giveUp('The connection could not be proven safe, so it was closed. No files were sent. Try again, and use another network if it keeps happening.');
  }

  answerScout(message) {
    if (this.scout?.epoch !== message.e) {
      this.scout?.close();
      this.scout = new Lanes({ record: this.record, epoch: message.e, only: 'direct', say: (m) => this.say(m) });
    }
    this.scout.hear(message);
  }

  lookForDirect() { this.say({ t: 'scout' }); }

  async welcome(connection, { count, proof, near }, list) {
    if (this.started) {
      if (!await isConnectionSigned(this.session, connection, 'sender', proof)) throw new Error('Someone in between');
      this.restart();
      return;
    }
    if (this.admitted) return;
    if (this.lock && !await isSigned(this.lock, `sender|${this.session.id}`, proof ?? '')) throw new Error('Sender does not know the password');
    this.admitted = true;
    this.chosenNear = near;
    this.files = list.slice(0, count).map(({ name, size }) => ({ name: cleanName(name), size: Number(size) }));
    this.total = sum(this.files);
    this.record.about(this.files);
    this.record.log(`Allowed in: ${this.files.length} file(s), ${formatSize(this.total)}`);
    this.ui.found(this);
  }

  async begin() {
    this.started = true;
    this.record.begin();
    diskReady.then((worker) => this.record.log(worker ? 'Saving straight to disk' : 'Saving through memory: no service worker'));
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
    this.movedAt = Date.now();
    this.record.log(`Round ${this.epoch}: receiving from ${formatSize(this.next)}`);
    this.lanes = new Lanes({
      record: this.record,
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
      this.movedAt = this.lastPiece;
      current = this.early.get(this.next);
      this.early.delete(this.next);
    }
  }

  // Name the ranges still missing in front of pieces that did arrive.
  askAgain() {
    const gaps = [];
    let from = this.next;
    for (const at of [...this.early.keys()].sort((a, b) => a - b)) {
      if (at > from) gaps.push([from, at]);
      from = at + this.early.get(at).byteLength - HEADER;
      if (gaps.length === 50) break;
    }
    if (!gaps.length) gaps.push([from, this.total]); // nothing arrived early: the very last pieces are missing
    this.askedAgain = (this.askedAgain ?? 0) + 1;
    this.say({ t: 'missing', gaps });
  }

  report() {
    if (this.saved - (this.reported ?? 0) < 4 * MB && this.saved < this.total) return;
    this.reported = this.saved;
    this.say({ t: 'saved', at: this.saved, unsaved: this.next - this.saved });
  }

  say(message) { if (this.control?.open) this.control.send(message); }

  dropped() {
    this.record.log(`Connection to the sender lost at ${formatSize(this.saved)}`);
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
    if (this.beat) { this.say({ t: 'beat' }); if (this.saver && this.saved > this.reported) { this.reported = this.saved; this.say({ t: 'saved', at: this.saved, unsaved: this.next - this.saved }); } }

    if (!this.checked) { // first connection
      if (now - this.connectAt > 25_000) {
        const answered = Boolean(this.control?.peerConnection?.remoteDescription);
        const paths = describePaths(this.control);
        this.end();
        if (answered) this.ui.blocked(paths);
        else this.ui.notFound('The sender\'s page isn\'t answering. Ask them to keep it open on their screen, or to send again for a new code.');
      }
      return;
    }
    if (this.control?.open && now - this.heard > DEAD_AFTER) { this.dropped(); return; }
    if (!this.started || this.next >= this.total) return;

    if (this.control?.open) {
      const lanesQuiet = now - this.lastPiece > 12_000 && !this.saver.backlog;
      if ((this.paused && now > this.retryAt) || lanesQuiet) this.restart();
      else if (this.lanes?.opened && now - this.movedAt > 1000) this.askAgain();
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
    this.scout?.close();
    this.peer?.destroy();
  }
}

const cleanPerson = (name) => [...String(name ?? '').replace(/[\p{C}\p{Zl}\p{Zp}]/gu, '').trim()].slice(0, 40).join('').trim() || 'Someone';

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
  const [latest] = loadRecords();
  if (latest) row.append(copyLogButton(latest.id, 'btn quiet'));
  view.replaceChildren(heading, body, row);
  stopDrawing?.();
  show(side, 'end');
  document.title = title;
  heading.focus({ preventScroll: true });
}

let stopDrawing = null;

const LIMITS = {
  network: 'The network',
  read: 'Reading the file on the sending device',
  save: 'Saving on the receiving device',
  device: 'The sending device\'s processor',
};

function showMoving(side, transfer) {
  const view = $('[data-view="moving"]', views[side]);
  view.replaceChildren($('#moving-template').content.cloneNode(true));
  const part = (name) => $(`.${name}`, view);
  const sending = side === 'send';
  const verb = sending ? 'Sending' : 'Receiving';
  part('moving-title').textContent = verb;
  part('moving-name').textContent = describe(transfer.files);
  part('stop').onclick = () => {
    transfer.record.end('Stopped', 'on this device', transfer.saved);
    transfer.stop();
    showEnd(side, 'Transfer stopped', sending ? 'The other person may have an incomplete file.' : 'The unfinished file was not kept.', sending ? 'Send files' : 'Receive files');
  };
  show(side, 'moving');

  part('go-local').onclick = async () => {
    part('go-local').disabled = true;
    await allowLocalPath();
    transfer.lookForDirect();
  };

  const samples = [];
  const map = part('map');
  const style = getComputedStyle(views[side]);
  const colours = { empty: style.getPropertyValue('--cell'), done: style.getPropertyValue('--cell-done'), flying: style.getPropertyValue('--amber') };
  let route = null;
  let routeAskedAt = 0;
  let sampledAt = performance.now();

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
      part('limit').textContent = 'Paused';
      part('status').textContent = `Connection dropped. It will carry on from ${formatSize(ahead > done && !sending ? ahead : done)} when both sides are back online. Keep this tab open. If the other person closed their page, stop and send again.`;
    } else {
      part('speed').textContent = speed ? `${formatSize(speed)}/s` : 'Starting';
      part('left').textContent = speed ? formatTime((total - done) / speed) : 'Working it out';
      part('limit').textContent = LIMITS[transfer.limit] ?? 'Working it out';
      let tip = '';
      const relayed = route?.kind === 'relay';
      part('go-local').hidden = !relayed || Boolean(microphone);
      if (relayed) {
        tip = ' This goes through a relay server on the internet, because no direct path was found. The page keeps looking for one and switches by itself.';
        if (!microphone) tip += ' On the same Wi-Fi? Press "Allow a local path" on both devices, and turn off any VPN.';
        else if (!transfer.lanes?.paths.split(';')[0].includes('local')) tip += ' This browser is hiding the Wi-Fi address. In Brave, open Settings, search for "WebRTC", and set the IP handling policy to "Default".';
        else tip += ' On the same Wi-Fi? Turn off any VPN on both devices.';
      } else if (transfer.chosenNear && route?.delay > 60) tip = ' These devices are not on a direct path, even though "Same Wi-Fi" is chosen. If either one uses a VPN or mobile data, turn it off and send again.';
      else if (transfer.detour) tip = ' No path inside the Wi-Fi was found, so this is going over the internet.';
      else if (route?.kind === 'internet' && route.delay < 20 && !transfer.chosenNear) tip = ' On the same Wi-Fi? Next time the sender can choose "Same Wi-Fi", which is often faster.';
      else if (route?.delay > 150) tip = ' The connection takes a long way round. If either side uses a VPN, turning it off usually helps.';
      part('status').textContent = `Keep this tab open until it finishes.${tip}`;
      if (now - routeAskedAt > 3000 || !route) {
        routeAskedAt = now;
        transfer.lanes?.route().then((found) => {
          route = found ?? route;
          transfer.route = route;
          if (route && !transfer.paused) part('route').textContent = route.text;
        }).catch(() => {});
      }
    }
    drawMap(map, share, total ? ahead / total : 1, colours);
    if (route) transfer.record.data.route = route.text;
    if (now - sampledAt > 10_000) {
      sampledAt = now;
      transfer.record.log(`${formatSize(done)}, ${transfer.paused ? 'paused' : `${formatSize(speed)}/s`}, ${route?.text ?? 'no route'}, ${transfer.lanes?.openCount ?? 0} lanes, limited by ${transfer.limit ?? 'unknown'}${transfer.askedAgain ? `, asked again ${transfer.askedAgain} times` : ''}`);
    }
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
  $('#send-password').value = '';
  $('#send-blocked').hidden = true;
  $('#where-far').checked = true;
  $('#local-help').hidden = true;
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
      show('send', 'code');
      const draw = () => {
        const left = Math.max(0, Math.round((sender.expires - Date.now()) / 1000));
        $('#expiry').textContent = `Works for one person. Runs out in ${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}.`;
      };
      everyHalfSecond.delete(expiryTimer);
      expiryTimer = draw;
      everyHalfSecond.add(draw);
      draw();
    },
    blocked() {
      $('#send-blocked').hidden = false;
      $('#where-same').scrollIntoView({ block: 'center' });
    },
    asking(name, check, locked) {
      $('#send-blocked').hidden = true;
      everyHalfSecond.delete(expiryTimer);
      $('#ask-title').textContent = `${name} wants your files`;
      $('#ask-text').textContent = 'Anyone can type any name, so call or message them and ask for the check number on their screen. Allow them only if it matches this one.';
      $('#send-check').textContent = check;
      $('#ask-note').textContent = locked ? 'They will need your password next.' : 'They can\'t see your files yet.';
      $('#ask-buttons').hidden = false;
      document.title = `${name} wants your files`;
      show('send', 'ask');
      $('#ask-title').focus({ preventScroll: true });
    },
    passwordWait(name) {
      $('#ask-buttons').hidden = true;
      $('#ask-title').textContent = `Waiting for ${name}`;
      $('#ask-text').textContent = 'They need to type the password you set.';
      $('#ask-note').textContent = `After ${CONFIG.passwordTries} wrong tries this code stops working.`;
    },
    joined(name) {
      $('#ask-buttons').hidden = true;
      $('#ask-title').textContent = `${name} is allowed`;
      $('#ask-text').textContent = 'Waiting for them to press Download.';
      $('#ask-note').textContent = '';
      show('send', 'ask');
    },
    moving(s) { showMoving('send', s); },
    finished(list) { active = null; showEnd('send', 'Sent', `${describe(list)}, ${formatSize(sum(list))}, is now on the other person's device. You can close this tab.`, 'Send more files'); },
    stopped(text) { active = null; showEnd('send', 'Transfer stopped', text, 'Send files'); },
    failed(text) { everyHalfSecond.delete(expiryTimer); active = null; showEnd('send', 'Not sent', text, 'Choose files'); },
  });
  active = sender;
}

$('#send-password').addEventListener('input', (event) => { if (active instanceof Sender) active.password = event.target.value; });
for (const choice of document.querySelectorAll('[name="where"]')) {
  choice.addEventListener('change', () => {
    const near = $('#where-same').checked;
    $('#local-help').hidden = !near;
    if (active instanceof Sender) { active.near = near; active.chosenNear = near; }
    if (near && !$('#local-allow').disabled) $('#local-allow').click();
  });
}

$('#local-allow').addEventListener('click', async () => {
  const button = $('#local-allow');
  const allowed = await allowLocalPath();
  button.textContent = allowed ? 'Local path allowed' : 'Not allowed. Trying without it';
  button.disabled = allowed;
});
$('#allow').addEventListener('click', () => active?.allow());
$('#decline').addEventListener('click', () => active?.decline());
$('#cancel-ask').addEventListener('click', () => $('#cancel-send').click());

$('#picker').addEventListener('change', (event) => { startSending(event.target.files); event.target.value = ''; });
$('#cancel-send').addEventListener('click', () => { active?.record.end('Cancelled', 'on this device'); everyHalfSecond.delete(expiryTimer); active?.stop(); active = null; show('send', 'idle'); });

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

let blockedCode = null;  // the last code that found a sender but got no connection

function startReceiving(code, name) {
  if (active) return;
  $('#code-error').textContent = '';
  $('#blocked-help').hidden = true;
  $('#find').disabled = true;
  $('#find').textContent = 'Looking';
  const reset = () => { $('#find').disabled = false; $('#find').textContent = 'Find files'; };

  active = new Receiver(code, name, {
    waiting(check) {
      reset();
      $('#wait-title').textContent = 'Waiting for the sender to allow you';
      $('#wait-text').textContent = 'Tell them this check number by phone or chat. They should see the same one. If it differs, press Cancel.';
      $('#receive-check').textContent = check;
      $('#password-form').hidden = true;
      $('#password-input').value = '';
      $('#password-error').textContent = '';
      show('receive', 'wait');
      $('#wait-title').focus({ preventScroll: true });
    },
    password(left) {
      $('#wait-title').textContent = 'Type the password';
      $('#wait-text').textContent = 'The sender allowed you and set a password. Ask them for it.';
      $('#password-form').hidden = false;
      $('#unlock').disabled = false;
      $('#password-error').textContent = left ? `Wrong password. ${left} ${left === 1 ? 'try' : 'tries'} left.` : '';
      $('#password-input').select();
      $('#password-input').focus();
    },
    async found(receiver) {
      reset();
      listFiles($('#receive-files'), receiver.files);
      $('#found-title').textContent = receiver.files.length === 1 ? 'One file is ready' : `${receiver.files.length} files are ready`;
      $('#download').textContent = `Download ${formatSize(receiver.total)}`;
      $('#download').onclick = async () => {
        $('#download').disabled = true;
        // Same Wi-Fi: this side's address helps too. Don't wait forever for an answer.
        if (receiver.chosenNear && !microphone) await Promise.race([allowLocalPath(), new Promise((resolve) => { setTimeout(resolve, 20_000); })]);
        $('#download').disabled = false;
        if (!receiver.over) receiver.begin();
      };
      $('#receive-near').hidden = !receiver.chosenNear || Boolean(microphone);
      $('#receive-far').hidden = receiver.chosenNear || Boolean(microphone);
      show('receive', 'found');
      $('#receive-local').textContent = 'Allow a local path';
      $('#receive-local').disabled = false;
      $('#receive-local').onclick = async () => {
        const allowed = await allowLocalPath();
        $('#receive-local').textContent = allowed ? 'Local path allowed' : 'Not allowed. You can still download';
        $('#receive-local').disabled = allowed;
      };
      const toDisk = await diskReady;
      const warning = $('#memory-warning');
      warning.hidden = Boolean(toDisk) || receiver.total < 500 * MB;
      warning.textContent = 'This browser window can\'t save straight to disk, so a file this big may fail. Private windows often cause this. Try a normal window in Chrome, Edge, Brave or Firefox.';
    },
    notFound(reason) { reset(); active = null; show('receive', 'idle'); $('#code-error').textContent = reason; codeInput.focus(); },
    blocked(paths) {
      reset();
      active = null;
      show('receive', 'idle');
      const again = blockedCode === code;
      blockedCode = code;
      $('#code-error').textContent = 'You found the sender, but the network blocked the connection.';
      $('#blocked-text').textContent = again
        ? 'Still blocked. Some Wi-Fi networks, guest ones above all, keep devices apart. Turn on the phone\'s hotspot, connect the other device to it, and send again.'
        : 'On the same Wi-Fi? Turn off any VPN on both devices, then press the button and allow the microphone. Browsers only reveal a device\'s Wi-Fi address to pages with that permission. Nothing is recorded.';
      // No local address at all, not even a hidden one: a browser setting is holding it back.
      if (!paths.split(';')[0].includes('local')) {
        $('#blocked-text').textContent += ' In Brave, also open Settings, search for "WebRTC", and set the IP handling policy to "Default" on both devices.';
      }
      $('#blocked-details').textContent = `Details: ${paths}${microphone === null ? '' : `; microphone ${microphone ? 'allowed' : 'not allowed'}`}.`;
      $('#blocked-help').hidden = false;
      $('#local-retry').onclick = async () => {
        $('#local-retry').disabled = true;
        await allowLocalPath();
        $('#local-retry').disabled = false;
        startReceiving(code, name);
      };
      $('#blocked-log').replaceChildren(copyLogButton(loadRecords()[0]?.id, 'btn quiet'));
      $('#local-retry').focus();
    },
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
  const name = $('#name-input').value.trim();
  if (!name) { $('#code-error').textContent = 'Type your name, so the sender knows who is asking.'; $('#name-input').focus(); return; }
  startReceiving(digits, name);
});
$('#password-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const password = $('#password-input').value;
  if (!password || !(active instanceof Receiver)) return;
  $('#unlock').disabled = true;
  $('#password-error').textContent = '';
  active.tryPassword(password);
});
$('#cancel-wait').addEventListener('click', () => $('#cancel-receive').click());
$('#cancel-receive').addEventListener('click', () => { active?.record.end('Cancelled', 'on this device'); active?.end(); active = null; show('receive', 'idle'); });

/* history */

function copyLogButton(id, className) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = className;
  button.textContent = 'Copy log';
  button.onclick = async () => {
    const record = loadRecords().find((one) => one.id === id);
    if (!record) return;
    try { await navigator.clipboard.writeText(logText(record)); button.textContent = 'Log copied'; }
    catch { download(`direct-drop-log-${id}.txt`, logText(record)); button.textContent = 'Log downloaded'; }
    setTimeout(() => { button.textContent = 'Copy log'; }, 2000);
  };
  return button;
}

function download(name, text) {
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 60_000);
}

function showHistory() {
  active?.record.write();
  const records = loadRecords();
  $('#history-empty').hidden = records.length > 0;
  $('#history-tools').hidden = records.length === 0;
  $('#history-list').replaceChildren(...records.map((record) => {
    const item = document.createElement('li');
    const line = (className, text) => { const p = document.createElement('p'); p.className = className; p.textContent = text; item.append(p); };
    const running = active?.record.data.id === record.id && !record.endedAt;
    const names = record.count === 1 ? record.files[0] : record.count ? `${record.count} files` : 'no files seen yet';
    line('what', `${record.direction === 'sending' ? 'Sending' : 'Receiving'}: ${names}${record.person ? `, to ${record.person}` : ''}`);
    line('when', new Date(record.at).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }));
    line('how', [
      running ? 'In progress' : record.result,
      !record.total ? null : record.bytes < record.total ? `${formatSize(record.bytes)} of ${formatSize(record.total)}` : formatSize(record.total),
      record.endedAt && record.bytes ? `average ${averageSpeed(record)}` : null,
      record.route,
    ].filter(Boolean).join(' \u00b7 '));
    item.append(copyLogButton(record.id, 'link'));
    return item;
  }));
  $('#history').showModal();
}

$('#open-history').addEventListener('click', showHistory);
$('#close-history').addEventListener('click', () => $('#history').close());
$('#download-logs').addEventListener('click', () => {
  download('direct-drop-logs.txt', loadRecords().map((record) => `===== ${new Date(record.at).toISOString()} =====\n${logText(record)}`).join('\n\n'));
});
$('#clear-history').addEventListener('click', () => {
  if ($('#clear-history').dataset.sure) {
    for (const { id } of loadRecords()) localStorage.removeItem(STORE + id);
    delete $('#clear-history').dataset.sure;
    $('#clear-history').textContent = 'Clear history';
    showHistoryAgain();
    return;
  }
  $('#clear-history').dataset.sure = 'yes';
  $('#clear-history').textContent = 'Press again to delete it all';
  setTimeout(() => { delete $('#clear-history').dataset.sure; $('#clear-history').textContent = 'Clear history'; }, 4000);
});
function showHistoryAgain() { $('#history').close(); showHistory(); }

function openFromLink() {
  const match = location.hash.match(/^#(\d{6})$/);
  if (!match) return;
  history.replaceState(null, '', location.pathname + location.search);
  if (active) return;
  codeInput.value = `${match[1].slice(0, 3)} ${match[1].slice(3)}`;
  $('#name-input').focus();
}
addEventListener('hashchange', openFromLink);
openFromLink();

addEventListener('beforeunload', (event) => { if (active?.started && !active.over) event.preventDefault(); });
