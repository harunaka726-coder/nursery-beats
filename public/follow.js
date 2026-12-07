'use strict';

/* ============================================================
 * 拍追従ドラム
 *
 * ./roop の生演奏ループを rate=1 でそのまま再生し、./beats_json/<曲名>.json の
 * 拍時刻 (秒) に合わせてドラムを Web Audio でスケジュール再生する。
 *
 *   周回 k の開始時刻 loopStartTime = t0 + k * buffer.duration
 *   ドラム発音時刻   = loopStartTime + beatSec + offset
 *
 * ループ再生は AudioBufferSourceNode の loop を使い (サンプル精度)、
 * ドラムは setInterval の先読みスケジューラで AudioContext の時計に載せる。
 * ※ app.js のグローバル (ctx, nodes, initAudio, loadBuffer, startSource ...) を利用。
 * ============================================================ */

const DRUMS = ['kick', 'snare', 'hat'];
const DRUM_LABEL = { kick: 'Kick', snare: 'Snare', hat: 'Hat' };
const LOOKAHEAD = 0.4;      // 先読み秒数
const TICK_MS = 40;         // スケジューラ間隔
const START_DELAY = 0.15;   // 再生開始までの余裕

const follow = {
  tracks: [],                 // [{ file, base, json }]
  selected: null,             // 選択中のファイル名
  pattern: {                  // 4拍子の各拍 (1=ON)
    kick: [1, 0, 1, 0],
    snare: [0, 1, 0, 1],
    hat: [1, 1, 1, 1],
  },
  vol: { kick: 0.9, snare: 0.7, hat: 0.4 },
  mute: { kick: false, snare: false, hat: false },
  offsetMs: 0,
  stride: 1,                  // 1=全拍 / 2=2拍に1回
  shift: 0,                   // 何番目の拍を「1拍目」にするか
  samples: { kick: null, snare: null, hat: null },
  sampleName: { kick: null, snare: null, hat: null },
  drumGain: null,             // { kick: GainNode, ... } (音量・ミュート)
  noise: null,
  run: null,                  // 再生中の状態
  vis: [],                    // 表示用イベント (発音予定時刻順)
  token: 0,
};

/* ---------------- 現在のトラック ---------------- */
const currentTrack = () => follow.tracks.find((t) => t.file === follow.selected) || null;

/* JSON があればその拍、無ければファイル名のBPMによる等間隔グリッド(仮) */
function trackBeats(tr, dur) {
  if (tr.json && tr.json.beats.length) {
    return { beats: tr.json.beats.filter((b) => b < dur), fallback: false };
  }
  const bpm = (typeof parseBpm === 'function' && parseBpm(tr.file)) || DEFAULT_BPM;
  const step = 60 / bpm;
  const beats = [];
  for (let t = 0; t < dur; t += step) beats.push(t);
  return { beats, fallback: true, bpm };
}

/* 生の拍番号 i → 小節内の位置 (0..3)。間引きで使わない拍は -1 */
function stepPos(i) {
  const g = follow.stride;
  const j = i - follow.shift;
  if (j % g !== 0) return -1;
  return ((((j / g) % 4) + 4) % 4);
}
const barOf = (i) => Math.floor((i - follow.shift) / follow.stride / 4);

/* ---------------- ドラム音 ---------------- */
function ensureDrumBus() {
  initAudio();
  if (follow.drumGain) return;
  follow.drumGain = {};
  for (const d of DRUMS) {
    const g = ctx.createGain();
    g.connect(nodes.master);
    follow.drumGain[d] = g;
  }
  const len = ctx.sampleRate;
  const nb = ctx.createBuffer(1, len, ctx.sampleRate);
  const ch = nb.getChannelData(0);
  for (let i = 0; i < len; i++) ch[i] = Math.random() * 2 - 1;
  follow.noise = nb;
  applyDrumGains();
}

function applyDrumGains() {
  if (!follow.drumGain) return;
  const t = ctx.currentTime;
  for (const d of DRUMS) {
    follow.drumGain[d].gain.setTargetAtTime(follow.mute[d] ? 0 : follow.vol[d], t, 0.01);
  }
}

async function loadDrumSamples() {
  let info = {};
  try { info = await (await fetch('/api/drums', { cache: 'no-store' })).json(); } catch {}
  await Promise.all(DRUMS.map(async (d) => {
    const f = info[d];
    if (!f) { follow.samples[d] = null; follow.sampleName[d] = null; return; }
    if (follow.sampleName[d] === f && follow.samples[d]) return;
    try {
      const r = await fetch('/audio/drums/' + encodeURIComponent(f));
      follow.samples[d] = await ctx.decodeAudioData(await r.arrayBuffer());
      follow.sampleName[d] = f;
    } catch {
      follow.samples[d] = null; follow.sampleName[d] = null;
    }
  }));
  $('fDrumSrc').textContent = '音源: ' + DRUMS.map((d) =>
    `${DRUM_LABEL[d]}=${follow.sampleName[d] || '合成'}`).join(' / ');
}

function noiseSrc(when, dur) {
  const s = ctx.createBufferSource();
  s.buffer = follow.noise;
  s.loop = true;
  s.start(when, Math.random() * 0.5);
  s.stop(when + dur);
  return s;
}

/* 1発分の発音。サンプルがあればそれを、無ければ簡易合成 */
function hit(d, when, bus) {
  const out = bus[d];
  const smp = follow.samples[d];
  if (smp) {
    const s = ctx.createBufferSource();
    s.buffer = smp;
    s.connect(out);
    s.start(when);
    return;
  }
  if (d === 'kick') {
    const o = ctx.createOscillator();
    const g = ctx.createGain();
    o.type = 'sine';
    o.frequency.setValueAtTime(160, when);
    o.frequency.exponentialRampToValueAtTime(42, when + 0.14);
    g.gain.setValueAtTime(1, when);
    g.gain.exponentialRampToValueAtTime(0.001, when + 0.4);
    o.connect(g); g.connect(out);
    o.start(when); o.stop(when + 0.42);
  } else if (d === 'snare') {
    const n = noiseSrc(when, 0.25);
    const hp = ctx.createBiquadFilter();
    hp.type = 'highpass'; hp.frequency.value = 1200;
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.7, when);
    g.gain.exponentialRampToValueAtTime(0.001, when + 0.2);
    n.connect(hp); hp.connect(g); g.connect(out);
    const o = ctx.createOscillator();
    const og = ctx.createGain();
    o.type = 'triangle';
    o.frequency.setValueAtTime(220, when);
    o.frequency.exponentialRampToValueAtTime(140, when + 0.09);
    og.gain.setValueAtTime(0.5, when);
    og.gain.exponentialRampToValueAtTime(0.001, when + 0.12);
    o.connect(og); og.connect(out);
    o.start(when); o.stop(when + 0.14);
  } else {
    const n = noiseSrc(when, 0.08);
    const hp = ctx.createBiquadFilter();
    hp.type = 'highpass'; hp.frequency.value = 7000;
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.5, when);
    g.gain.exponentialRampToValueAtTime(0.001, when + 0.06);
    n.connect(hp); hp.connect(g); g.connect(out);
  }
}

/* ---------------- スケジューラ ---------------- */
function pushVis(ev) {
  follow.vis.push(ev);
  follow.vis.sort((a, b) => a.t - b.t);
}

function schedulerTick() {
  const r = follow.run;
  if (!r || !ctx) return;
  const now = ctx.currentTime;
  const horizon = now + LOOKAHEAD;
  const off = follow.offsetMs / 1000;
  for (let guard = 0; guard < 400; guard++) {
    if (!r.beats.length) return;
    const loopStartTime = r.t0 + r.lap * r.dur;
    if (r.i === 0 && !r.lapPushed) {
      r.lapPushed = true;
      pushVis({ type: 'lap', t: loopStartTime, lap: r.lap });
    }
    const T = loopStartTime + r.beats[r.i] + off;
    if (T >= horizon) break;
    if (T >= now) {
      const pos = stepPos(r.i);
      if (pos >= 0) {
        for (const d of DRUMS) if (follow.pattern[d][pos]) hit(d, T, r.bus);
      }
      pushVis({ type: 'beat', t: T, lap: r.lap, i: r.i, pos, bar: barOf(r.i) });
    }
    r.i++;
    if (r.i >= r.beats.length) { r.i = 0; r.lap++; r.lapPushed = false; }
  }
}

/* ---------------- 再生制御 ---------------- */
async function followPlay() {
  initAudio();
  await ctx.resume();
  ensureDrumBus();
  if (!follow.selected && follow.tracks.length) follow.selected = randomTrack();
  const tr = currentTrack();
  if (!tr) { setFStatus('./roop に音源がありません'); return; }

  const my = ++follow.token;
  setFStatus('読み込み中…');
  try {
    const [buffer] = await Promise.all([loadBuffer('orig', tr.file), loadDrumSamples()]);
    if (my !== follow.token) return;
    followStopInternal(false);

    const dur = buffer.duration;
    const { beats, fallback } = trackBeats(tr, dur);
    const t0 = ctx.currentTime + START_DELAY;
    startSource('roop', tr.file, buffer, t0, 1);       // 速度 1.0 でそのままループ再生

    // 1回の再生ごとの出力バス (停止時に未発音のドラムを一括で消す)
    const bus = {};
    for (const d of DRUMS) {
      bus[d] = ctx.createGain();
      bus[d].connect(follow.drumGain[d]);
    }
    follow.run = { tr, buffer, dur, beats, fallback, t0, lap: 0, i: 0, lapPushed: false, bus };
    follow.vis = [];
    follow.run.timer = setInterval(schedulerTick, TICK_MS);
    schedulerTick();

    state.followPlaying = true;
    updateFollowButtons();
    setFStatus(`再生中  ♪ ${tr.file}  (速度 ×1.000 / そのまま)`);
    updateFollowInfo();
  } catch (e) {
    setFStatus('読み込み失敗: ' + e.message);
  }
}

function followStopInternal(fade = true) {
  const r = follow.run;
  if (r) {
    clearInterval(r.timer);
    const t = ctx.currentTime;
    for (const d of DRUMS) {
      r.bus[d].gain.cancelScheduledValues(t);
      r.bus[d].gain.setValueAtTime(0, t);
    }
    setTimeout(() => DRUMS.forEach((d) => r.bus[d].disconnect()), 200);
    follow.run = null;
  }
  if (ctx && active.roop) stopSource('roop');
  follow.vis = [];
}

function followStop() {
  follow.token++;
  followStopInternal();
  state.followPlaying = false;
  updateFollowButtons();
  setFStatus('Stopped');
  $('fBeatNow').textContent = 'Stopped';
}

function updateFollowButtons() {
  $('fPlay').textContent = state.followPlaying ? 'Stop' : 'Play';
}
const setFStatus = (t) => { $('fStatus').textContent = t; };

$('fPlay').addEventListener('click', () => (state.followPlaying ? followStop() : followPlay()));
$('fRestart').addEventListener('click', () => { if (state.followPlaying) followPlay(); });

/* ---------------- トラック一覧 ---------------- */
function randomTrack() {
  const l = follow.tracks;
  if (!l.length) return null;
  if (l.length === 1) return l[0].file;
  let f;
  do { f = l[Math.floor(Math.random() * l.length)].file; } while (f === follow.selected);
  return f;
}

function selectTrack(file) {
  if (!file) return;
  follow.selected = file;
  renderTracks();
  updateFollowInfo();
  if (state.followPlaying) followPlay();           // 再生中なら新しい曲を頭から
}

function renderTracks() {
  const ul = $('fList');
  $('fCount').textContent = `(${follow.tracks.length})`;
  ul.textContent = '';
  if (!follow.tracks.length) {
    const li = document.createElement('li');
    li.className = 'empty';
    li.textContent = 'ファイルがありません';
    ul.appendChild(li);
    return;
  }
  for (const tr of follow.tracks) {
    const li = document.createElement('li');
    li.textContent = tr.file + (tr.json ? '' : '  [JSONなし]');
    li.title = tr.json ? tr.file : '対応する beats_json/' + tr.base + '.json がありません (仮の等間隔グリッドを使用)';
    if (tr.file === follow.selected) li.classList.add('sel');
    li.addEventListener('click', () => selectTrack(tr.file));
    ul.appendChild(li);
  }
}

function updateFollowInfo() {
  const tr = currentTrack();
  const el = $('fInfo');
  if (!tr) { el.textContent = '（未選択）'; return; }
  const r = follow.run && follow.run.tr === tr ? follow.run : null;
  const lines = [];
  if (tr.json) {
    const b = tr.json.beats;
    const avg = b.length > 1 ? (b[b.length - 1] - b[0]) / (b.length - 1) : 0;
    lines.push(`JSON: 拍${b.length}個 / 長さ ${tr.json.duration ?? '?'}s / BPM ${tr.json.bpm ?? '?'} (平均拍間隔 ${avg.toFixed(3)}s)`);
  } else {
    lines.push('JSONなし → ファイル名のBPM(無ければ90)で仮の等間隔グリッドを使用');
  }
  if (r) {
    lines.push(`再生: 速度 ×1.000 / ループ長 ${r.dur.toFixed(3)}s`);
    if (tr.json && tr.json.duration && Math.abs(tr.json.duration - r.dur) > 0.05) {
      lines.push(`⚠ JSONの長さ(${tr.json.duration}s)と音源(${r.dur.toFixed(3)}s)が違います`);
    }
  }
  el.textContent = lines.join('\n');
}

$('fRand').addEventListener('click', () => selectTrack(randomTrack()));

let lastFollowJson = '';
async function refreshFollow() {
  try {
    const r = await fetch('/api/follow', { cache: 'no-store' });
    const text = await r.text();
    if (text === lastFollowJson) return;
    lastFollowJson = text;
    follow.tracks = JSON.parse(text).tracks;
    if (follow.selected && !follow.tracks.some((t) => t.file === follow.selected) && !state.followPlaying) {
      follow.selected = null;
    }
    renderTracks();
    updateFollowInfo();
  } catch { /* 次回再試行 */ }
}
refreshFollow();
setInterval(refreshFollow, 3000);
window.addEventListener('focus', refreshFollow);

/* ---------------- パターン / ミキサー UI ---------------- */
const dots = [];
const stepBtns = {};

(function buildDrumRows() {
  const root = $('drumRows');

  // ヘッダ行: 拍インジケーター (ドット) を各ステップ列の上に揃えて並べる
  const head = document.createElement('div');
  head.className = 'drumrow head';
  head.appendChild(document.createElement('span'));
  for (let p = 0; p < 4; p++) {
    const dot = document.createElement('span');
    dot.className = 'dot' + (p === 0 ? ' down' : '');
    dot.textContent = String(p + 1);
    head.appendChild(dot);
    dots.push(dot);
  }
  const volH = document.createElement('span');
  volH.className = 'vh';
  volH.textContent = '音量';
  head.appendChild(volH);
  head.appendChild(document.createElement('span'));
  root.appendChild(head);

  for (const d of DRUMS) {
    const row = document.createElement('div');
    row.className = 'drumrow';
    const name = document.createElement('span');
    name.className = 'dname';
    name.textContent = DRUM_LABEL[d];
    row.appendChild(name);

    stepBtns[d] = [];
    for (let p = 0; p < 4; p++) {
      const b = document.createElement('button');
      b.className = 'step';
      b.setAttribute('aria-pressed', follow.pattern[d][p] ? 'true' : 'false');
      b.title = `${DRUM_LABEL[d]} ${p + 1}拍目`;
      b.addEventListener('click', () => {
        follow.pattern[d][p] = follow.pattern[d][p] ? 0 : 1;
        b.setAttribute('aria-pressed', follow.pattern[d][p] ? 'true' : 'false');
      });
      row.appendChild(b);
      stepBtns[d].push(b);
    }

    const vol = document.createElement('input');
    vol.type = 'range'; vol.min = 0; vol.max = 1; vol.step = 0.01;
    vol.value = follow.vol[d];
    vol.className = 'dvol';
    vol.addEventListener('input', () => { follow.vol[d] = Number(vol.value); applyDrumGains(); });
    row.appendChild(vol);

    const mute = document.createElement('button');
    mute.className = 'dmute';
    mute.textContent = 'M';
    mute.title = `${DRUM_LABEL[d]} ミュート`;
    mute.setAttribute('aria-pressed', 'false');
    mute.addEventListener('click', () => {
      follow.mute[d] = !follow.mute[d];
      mute.setAttribute('aria-pressed', follow.mute[d] ? 'true' : 'false');
      applyDrumGains();
    });
    row.appendChild(mute);
    root.appendChild(row);
  }
})();

$('fShift').addEventListener('change', (e) => { follow.shift = Number(e.target.value); });
$('fStride').addEventListener('change', (e) => { follow.stride = Number(e.target.value); });

function updateOffsetOut() {
  const v = Number($('fOffset').value);
  follow.offsetMs = v;
  $('fOffsetOut').textContent = (v > 0 ? '+' : '') + v + ' ms';
}
$('fOffset').addEventListener('input', updateOffsetOut);
$('fOffsetReset').addEventListener('click', () => { $('fOffset').value = 0; updateOffsetOut(); });
updateOffsetOut();

/* ---------------- モード切替 ---------------- */
function setMode(mode) {
  if (state.mode === mode) return;
  if (state.playing) stop();
  if (state.followPlaying) followStop();
  state.mode = mode;
  document.body.classList.toggle('mode-loop', mode === 'loop');
  document.body.classList.toggle('mode-follow', mode === 'follow');
  $('modeLoop').classList.toggle('on', mode === 'loop');
  $('modeFollow').classList.toggle('on', mode === 'follow');
  $('modeLoop').setAttribute('aria-selected', mode === 'loop' ? 'true' : 'false');
  $('modeFollow').setAttribute('aria-selected', mode === 'follow' ? 'true' : 'false');
  if (mode === 'follow') refreshFollow();
}
$('modeLoop').addEventListener('click', () => setMode('loop'));
$('modeFollow').addEventListener('click', () => setMode('follow'));

/* ---------------- 拍インジケーター / タイムライン ---------------- */
let flashUntil = 0;
const tl = $('fTimeline');
const tg = tl.getContext('2d');

function drawTimeline(heardNow) {
  const dpr = window.devicePixelRatio || 1;
  const w = Math.max(1, Math.floor(tl.clientWidth * dpr));
  const h = Math.max(1, Math.floor(tl.clientHeight * dpr));
  if (tl.width !== w || tl.height !== h) { tl.width = w; tl.height = h; }
  tg.clearRect(0, 0, w, h);
  tg.fillStyle = '#fff';
  tg.fillRect(0, 0, w, h);

  const tr = currentTrack();
  if (!tr) return;
  const r = follow.run;
  const dur = r ? r.dur : (tr.json && tr.json.duration) || (tr.json && tr.json.beats.length ? tr.json.beats[tr.json.beats.length - 1] + 1 : 0);
  if (!dur) return;
  const beats = r ? r.beats : trackBeats(tr, dur).beats;
  const off = follow.offsetMs / 1000;

  tg.lineWidth = Math.max(1, dpr);
  beats.forEach((b, i) => {
    // 上半分: JSON の拍そのもの
    const x = (b / dur) * w;
    tg.strokeStyle = '#999';
    tg.beginPath(); tg.moveTo(x, 0); tg.lineTo(x, h * 0.5); tg.stroke();
    // 下半分: オフセット適用後のドラム位置
    const x2 = ((b + off) / dur) * w;
    const pos = stepPos(i);
    tg.strokeStyle = pos === 0 ? '#e86a00' : pos > 0 ? '#12a4c8' : '#ddd';
    tg.lineWidth = (pos === 0 ? 3 : 2) * dpr;
    tg.beginPath(); tg.moveTo(x2, h * 0.5); tg.lineTo(x2, h); tg.stroke();
    tg.lineWidth = Math.max(1, dpr);
  });

  tg.strokeStyle = '#000';
  tg.strokeRect(0.5, 0.5, w - 1, h - 1);

  if (r && heardNow !== null) {
    const p = (((heardNow - r.t0) % dur) + dur) % dur;
    if (heardNow >= r.t0) {
      const x = (p / dur) * w;
      tg.strokeStyle = '#000';
      tg.lineWidth = 2 * dpr;
      tg.beginPath(); tg.moveTo(x, 0); tg.lineTo(x, h); tg.stroke();
    }
  }
}

function followFrame() {
  requestAnimationFrame(followFrame);
  if (state.mode !== 'follow') return;
  const perfNow = performance.now();
  let heard = null;
  if (ctx && follow.run) {
    // 実際に耳に届く時刻 ≒ currentTime - 出力レイテンシ
    heard = ctx.currentTime - (ctx.outputLatency || ctx.baseLatency || 0);
    while (follow.vis.length && follow.vis[0].t <= heard) {
      const ev = follow.vis.shift();
      if (ev.type === 'lap') {
        $('fBeatNow').dataset.lap = ev.lap + 1;
      } else {
        dots.forEach((d) => d.classList.remove('on'));
        if (ev.pos >= 0) {
          dots[ev.pos].classList.add('on');
          flashUntil = perfNow + 110;
        }
        const lap = ev.lap + 1;
        const n = follow.run ? follow.run.beats.length : 0;
        $('fBeatNow').textContent =
          `周 ${lap}  /  拍 ${ev.i + 1}/${n}` +
          (ev.pos >= 0 ? `  /  小節 ${ev.bar + 1} の ${ev.pos + 1}拍目` : '  /  (間引き)');
        $('fBeatNow').classList.toggle('down', ev.pos === 0);
        $('fBeatNow').classList.add('flash');
        flashUntil = perfNow + 110;
      }
    }
  }
  if (perfNow > flashUntil) {
    dots.forEach((d) => d.classList.remove('on'));
    $('fBeatNow').classList.remove('flash');
  }
  drawTimeline(heard);
}
followFrame();
