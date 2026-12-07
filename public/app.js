'use strict';

/* Classical Beats - loop mixer
 * song -> HPF -> LPF -> norm -> userGain ─┐
 * beat ----------------> norm -> userGain ─┴-> master -> destination
 */

const $ = (id) => document.getElementById(id);
const DIR = { roop: '/audio/roop/', beats: '/audio/beats/', full: '/audio/full/' };
const KINDS = ['roop', 'beats'];
const DEFAULT_BPM = 90;
const BPM_MIN = 30, BPM_MAX = 300;
const RATE_MIN = 0.25, RATE_MAX = 4;
const SNAP_TOLERANCE = 0.03;
const DEFAULTS = { roopVol: 0.8, beatVol: 0.8, rate: 1, lpf: 1, hpf: 0 };
const TARGET_RMS = 0.12;
const MAX_NORM = 12;

const LPF_MIN = 400, LPF_MAX = 20000;
const HPF_MIN = 20, HPF_MAX = 800;
const lpfFreq = (v) => LPF_MIN * Math.pow(LPF_MAX / LPF_MIN, v);
const hpfFreq = (v) => HPF_MIN * Math.pow(HPF_MAX / HPF_MIN, v);

const state = {
  items: { roop: [], beats: [] },   // [{file,label,full?}]
  selected: { roop: null, beats: null },
  muted: { roop: false, beats: false },
  playing: false,                   // mix loop (paused でも true のまま)
  paused: false,
  previewing: false,
  favorites: [],
};

let ctx = null;
let nodes = null;
const bufferCache = new Map();
const loaded = { roop: null, beats: null };
const active = { roop: null, beats: null };
const seq = { roop: 0, beats: 0 };
const normFactor = { roop: 1, beats: 1 };
let previewSrc = null;
let previewEnv = null;
let previewToken = 0;

/* ---------------- BPM ---------------- */
const BPM_PATTERNS = [/(\d+(?:\.\d+)?)\s*bpm/gi, /bpm[\s_-]*(\d+(?:\.\d+)?)/gi];

function parseBpm(name) {
  let found = null;
  for (const re of BPM_PATTERNS) {
    for (const m of String(name).matchAll(re)) {
      const v = parseFloat(m[1]);
      if (v >= BPM_MIN && v <= BPM_MAX && (!found || m.index > found.at)) found = { v, at: m.index };
    }
  }
  if (found) return found.v;
  const m = String(name).replace(/\.[^.]+$/, '').match(/[_\s-](\d{2,3}(?:\.\d+)?)$/);
  if (m) {
    const v = parseFloat(m[1]);
    if (v >= 40 && v <= 240) return v;
  }
  return null;
}

let manualBpm = {};
try { manualBpm = JSON.parse(localStorage.getItem('cb_manualBpm') || '{}'); } catch {}
const bpmKey = (kind, name) => `${kind}:${name}`;
const saveManual = () => { try { localStorage.setItem('cb_manualBpm', JSON.stringify(manualBpm)); } catch {} };

function bpmFor(kind, name, buffer) {
  let raw = DEFAULT_BPM, source = 'default';
  if (name) {
    const m = manualBpm[bpmKey(kind, name)];
    const d = parseBpm(name);
    if (m) { raw = m; source = 'manual'; }
    else if (d) { raw = d; source = 'file'; }
  }
  let bpm = raw, snapped = false;
  if (buffer && source !== 'default') {
    const beats = (buffer.duration * raw) / 60;
    const n = Math.round(beats);
    if (n >= 1 && Math.abs(beats - n) / n < SNAP_TOLERANCE) {
      bpm = (n * 60) / buffer.duration;
      snapped = Math.abs(bpm - raw) > 0.005;
    }
  }
  return { name, raw, bpm, source, snapped };
}

function itemByFile(kind, file) {
  return state.items[kind].find((x) => x.file === file) || null;
}
function labelOf(kind, file) {
  return itemByFile(kind, file)?.label || (file ? file.replace(/\.[^.]+$/, '') : '—');
}

/* ---------------- audio graph ---------------- */
function initAudio() {
  if (ctx) return;
  ctx = new (window.AudioContext || window.webkitAudioContext)();
  const hpf = ctx.createBiquadFilter(); hpf.type = 'highpass'; hpf.Q.value = 0.707;
  const lpf = ctx.createBiquadFilter(); lpf.type = 'lowpass'; lpf.Q.value = 0.707;
  const roopNorm = ctx.createGain();
  const beatNorm = ctx.createGain();
  const roopGain = ctx.createGain();
  const beatGain = ctx.createGain();
  const master = ctx.createGain();
  roopNorm.gain.value = 1; beatNorm.gain.value = 1;
  hpf.connect(lpf); lpf.connect(roopNorm); roopNorm.connect(roopGain); roopGain.connect(master);
  beatNorm.connect(beatGain); beatGain.connect(master);
  master.connect(ctx.destination);
  nodes = { hpf, lpf, roopNorm, beatNorm, roopGain, beatGain, master };
  applyControls();
  applyMuteGains();
}

function measureLoudness(buffer) {
  const chs = buffer.numberOfChannels, len = buffer.length;
  let sum = 0, peak = 0;
  for (let c = 0; c < chs; c++) {
    const d = buffer.getChannelData(c);
    for (let i = 0; i < len; i++) {
      const a = Math.abs(d[i]);
      sum += d[i] * d[i];
      if (a > peak) peak = a;
    }
  }
  return { rms: Math.sqrt(sum / (len * chs)) || 1e-6, peak: peak || 1e-6 };
}

function computeNormGain(buffer) {
  if (!$('autoNorm')?.checked) return 1;
  const { rms, peak } = measureLoudness(buffer);
  return Math.min(MAX_NORM, Math.max(0.05, Math.min(TARGET_RMS / rms, 0.9 / peak)));
}

function applyNorm(kind, buffer) {
  if (!nodes) return;
  const g = computeNormGain(buffer);
  normFactor[kind] = g;
  const node = kind === 'roop' ? nodes.roopNorm : nodes.beatNorm;
  const t = ctx.currentTime;
  node.gain.cancelScheduledValues(t);
  node.gain.setTargetAtTime(g, t, 0.03);
}

function loadBuffer(url) {
  if (!bufferCache.has(url)) {
    const p = fetch(url)
      .then((r) => { if (!r.ok) throw new Error(`${r.status} ${url}`); return r.arrayBuffer(); })
      .then((ab) => ctx.decodeAudioData(ab));
    p.catch(() => bufferCache.delete(url));
    bufferCache.set(url, p);
  }
  return bufferCache.get(url);
}

async function ensureLoaded(kind) {
  const name = state.selected[kind];
  if (!name) return null;
  initAudio();
  const buffer = await loadBuffer(DIR[kind] + encodeURIComponent(name));
  loaded[kind] = { name, buffer };
  applyNorm(kind, buffer);
  updateInfo();
  return buffer;
}

function posAt(a, t) {
  return (a.pos0 + Math.max(0, t - a.tRef) * a.rate) % a.buffer.duration;
}

function setRate(kind, rate, when) {
  const a = active[kind];
  if (!a || Math.abs(a.rate - rate) < 1e-6) return;
  a.pos0 = posAt(a, when);
  a.tRef = Math.max(when, a.tRef);
  a.rate = rate;
  a.src.playbackRate.cancelScheduledValues(when);
  a.src.playbackRate.setValueAtTime(rate, when);
}

function nextBarTime(kind, tMin) {
  const a = active[kind];
  const t0 = Math.max(tMin, a.tRef);
  const dur = a.buffer.duration;
  const info = bpmFor(kind, a.name, a.buffer);
  const n = Math.max(1, Math.round((dur * info.bpm) / 60));
  const barLen = Math.min((4 * dur) / n, dur);
  const p = posAt(a, t0);
  const target = Math.min(Math.ceil(p / barLen - 1e-4) * barLen, dur);
  return t0 + Math.max(0, target - p) / a.rate;
}

function stopSource(kind, when = 0) {
  const a = active[kind];
  if (!a) return;
  active[kind] = null;
  const now = ctx.currentTime;
  const t = Math.max(when || 0, now);
  // Keep playing until `t`, then short fade — do not disconnect early
  a.env.gain.cancelScheduledValues(now);
  a.env.gain.setValueAtTime(a.env.gain.value, now);
  if (t > now + 0.001) a.env.gain.setValueAtTime(a.env.gain.value, t);
  a.env.gain.linearRampToValueAtTime(0, t + 0.03);
  try { a.src.onended = null; a.src.stop(t + 0.04); } catch {}
  const delayMs = Math.max(120, (t - now) * 1000 + 120);
  setTimeout(() => { try { a.src.disconnect(); a.env.disconnect(); } catch {} }, delayMs);
}

function startSource(kind, name, buffer, when, rate) {
  stopSource(kind, when);
  const src = ctx.createBufferSource();
  src.buffer = buffer;
  src.loop = true;
  src.loopStart = 0;
  src.loopEnd = Math.max(buffer.duration, 0.05);
  src.playbackRate.value = rate;
  const env = ctx.createGain();
  env.gain.setValueAtTime(0, when);
  env.gain.linearRampToValueAtTime(1, when + 0.02);
  src.connect(env);
  env.connect(kind === 'roop' ? nodes.hpf : nodes.beatNorm);
  src.start(when);
  const entry = { src, env, buffer, name, rate, pos0: 0, tRef: when };
  active[kind] = entry;
  applyNorm(kind, buffer);

  // 一部の短いMP3は loop が途切れることがあるので、止まったら同じ設定で張り直す
  src.onended = () => {
    if (active[kind] !== entry) return;
    if (!state.playing || state.muted[kind] || state.selected[kind] !== name) return;
    const r = computeRates()[kind];
    startSource(kind, name, buffer, ctx.currentTime + 0.01, r);
  };
}

/* ---------------- tempo ---------------- */
const clampRate = (r) => Math.min(RATE_MAX, Math.max(RATE_MIN, r));
function fold(x) {
  if (!$('fold').checked) return x;
  let best = x;
  for (const c of [x * 2, x / 2]) {
    if (Math.abs(Math.log(c)) < Math.abs(Math.log(best))) best = c;
  }
  return best;
}
function getInfo(kind) {
  const name = state.selected[kind];
  const buffer = loaded[kind]?.name === name ? loaded[kind].buffer : null;
  return bpmFor(kind, name, buffer);
}
function computeRates() {
  const R = getInfo('roop').bpm;
  const B = getInfo('beats').bpm;
  const fine = Number($('rate').value);
  const mode = $('syncMode').value;
  let rr = fine, br = 1;
  if (mode === 'beat') rr = fold(B / R) * fine;
  else if (mode === 'roop') br = fold((R * fine) / B);
  else if (mode === 'auto') {
    const x = fold(B / R);
    rr = Math.sqrt(x) * fine;
    br = 1 / Math.sqrt(x);
  }
  return { roop: clampRate(rr), beats: clampRate(br) };
}
function applyRates(when) {
  if (ctx && state.playing) {
    const r = computeRates();
    const t = when ?? ctx.currentTime;
    KINDS.forEach((k) => setRate(k, r[k], t));
  }
  updateInfo();
}

/* ---------------- mute ---------------- */
function applyMuteGains() {
  if (!nodes) return;
  const t = ctx.currentTime;
  const rv = state.muted.roop ? 0 : Number($('roopVol').value);
  const bv = state.muted.beats ? 0 : Number($('beatVol').value);
  nodes.roopGain.gain.setTargetAtTime(rv, t, 0.02);
  nodes.beatGain.gain.setTargetAtTime(bv, t, 0.02);
  $('roopMute').classList.toggle('muted-off', state.muted.roop);
  $('beatMute').classList.toggle('muted-off', state.muted.beats);
  $('roopMute').setAttribute('aria-pressed', state.muted.roop ? 'true' : 'false');
  $('beatMute').setAttribute('aria-pressed', state.muted.beats ? 'true' : 'false');
}
async function toggleMute(kind) {
  state.muted[kind] = !state.muted[kind];
  initAudio();
  applyMuteGains();
  if (!state.playing) return;
  if (state.muted[kind]) {
    stopSource(kind);
    if (state.muted.roop && state.muted.beats) stopMix();
    return;
  }
  // ミュート解除: 再生中ならその側を今のテンポで追加
  if (!state.selected[kind]) return;
  try {
    const buffer = await ensureLoaded(kind);
    const rates = computeRates();
    const other = kind === 'roop' ? 'beats' : 'roop';
    const when = active[other] ? nextBarTime(other, ctx.currentTime + 0.05) : ctx.currentTime + 0.05;
    startSource(kind, state.selected[kind], buffer, when, rates[kind]);
  } catch (e) { console.error(e); }
}
$('roopMute').addEventListener('click', () => toggleMute('roop'));
$('beatMute').addEventListener('click', () => toggleMute('beats'));

/* ---------------- preview (click song/beat alone) ---------------- */
function stopPreview() {
  previewToken++;
  if (previewSrc) {
    try { previewSrc.stop(); } catch {}
    previewSrc.disconnect();
    previewEnv?.disconnect();
    previewSrc = null;
    previewEnv = null;
  }
  state.previewing = false;
}

async function previewOnly(kind, file) {
  initAudio();
  await ctx.resume();
  stopMix(false);
  stopPreview();
  const my = ++previewToken;

  const item = itemByFile(kind, file);
  let url, loop;
  if (kind === 'roop') {
    if (item?.full) {
      url = DIR.full + encodeURIComponent(item.full);
      loop = false;
    } else {
      // Static/Pages deploy may omit midi_wav — fall back to loop
      url = DIR.roop + encodeURIComponent(file);
      loop = true;
    }
  } else {
    url = DIR.beats + encodeURIComponent(file);
    loop = true;
  }

  const buffer = await loadBuffer(url);
  if (my !== previewToken) return;

  const when = ctx.currentTime + 0.05;
  const src = ctx.createBufferSource();
  src.buffer = buffer;
  src.loop = loop;
  const env = ctx.createGain();
  const g = computeNormGain(buffer) * 0.9;
  env.gain.setValueAtTime(0, when);
  env.gain.linearRampToValueAtTime(g, when + 0.03);
  src.connect(env);
  env.connect(ctx.destination);
  src.start(when);
  if (!loop) {
    src.onended = () => {
      if (previewSrc === src) {
        previewSrc = null;
        previewEnv = null;
        state.previewing = false;
        updatePlayButton();
      }
    };
  }
  previewSrc = src;
  previewEnv = env;
  state.previewing = true;
  updatePlayButton();
}

/* ---------------- mix transport ---------------- */
function stopMix(updateUi = true) {
  seq.roop++; seq.beats++;
  state.playing = false;
  state.paused = false;
  if (ctx) KINDS.forEach((k) => stopSource(k));
  if (updateUi) updatePlayButton();
}

function stopAll() {
  stopPreview();
  stopMix();
  if (ctx && ctx.state === 'suspended') ctx.resume().catch(() => {});
}

async function pauseMix() {
  if (!state.playing || !ctx) return;
  await ctx.suspend();
  state.paused = true;
  updatePlayButton();
}

async function resumeMix() {
  if (!ctx) return;
  await ctx.resume();
  state.paused = false;
  updatePlayButton();
}

async function swapWhilePlaying(kind) {
  const other = kind === 'roop' ? 'beats' : 'roop';
  const my = ++seq[kind];
  const name = state.selected[kind];
  try {
    const buffer = await ensureLoaded(kind);
    if (my !== seq[kind] || !state.playing || name !== state.selected[kind]) return;
    const rates = computeRates();
    const now = ctx.currentTime;
    const quantized = !!active[other];
    const when = quantized ? nextBarTime(other, now + 0.05) : now + 0.05;
    startSource(kind, name, buffer, when, rates[kind]);
    if (quantized) setRate(other, rates[other], when);
  } catch (e) {
    console.error(e);
  }
}

async function playMix() {
  initAudio();
  await ctx.resume();
  stopPreview();
  for (const kind of KINDS) {
    if (!state.selected[kind] && state.items[kind].length) {
      state.selected[kind] = pickRandom(kind);
    }
  }
  renderLists();
  updateNow();

  const kinds = KINDS.filter((k) => state.selected[k] && !state.muted[k]);
  // ミュート中でも読み込むが、鳴るのは非ミュート側。両方ミュートなら何も鳴らさない
  const loadKinds = KINDS.filter((k) => state.selected[k]);
  if (!loadKinds.length) return;

  const mySeq = { roop: ++seq.roop, beats: ++seq.beats };
  const names = Object.fromEntries(loadKinds.map((k) => [k, state.selected[k]]));
  try {
    const bufs = await Promise.all(loadKinds.map((k) => ensureLoaded(k)));
    if (loadKinds.some((k) => mySeq[k] !== seq[k] || names[k] !== state.selected[k])) return;
    const rates = computeRates();
    const when = ctx.currentTime + 0.1;
    loadKinds.forEach((k, i) => {
      if (!state.muted[k]) startSource(k, names[k], bufs[i], when, rates[k]);
      else stopSource(k, when);
    });
    if (!kinds.length) {
      state.playing = false;
      state.paused = false;
    } else {
      state.playing = true;
      state.paused = false;
    }
    applyMuteGains();
    updatePlayButton();
    updateInfo();
  } catch (e) {
    console.error(e);
  }
}

function updatePlayButton() {
  const showPause = state.playing && !state.paused;
  const btn = $('play');
  btn.classList.toggle('is-playing', showPause);
  btn.querySelector('.i-play').toggleAttribute('hidden', showPause);
  btn.querySelector('.i-pause').toggleAttribute('hidden', !showPause);
  btn.setAttribute('aria-label', showPause ? 'Pause' : 'Play');
  btn.title = showPause ? 'Pause' : 'Play';
}

$('play').addEventListener('click', async () => {
  if (state.playing && !state.paused) {
    await pauseMix();
  } else if (state.playing && state.paused) {
    await resumeMix();
  } else {
    await playMix();              // プレビュー中でもミックス再生へ切り替え
  }
});
$('resync').addEventListener('click', () => { if (state.playing) playMix(); });
$('shuffle').addEventListener('click', async () => {
  state.selected.roop = pickRandom('roop');
  state.selected.beats = pickRandom('beats');
  renderLists();
  updateNow();
  await playMix();
});

document.addEventListener('keydown', (e) => {
  if (e.code === 'Space' && !(e.target instanceof HTMLInputElement) && !(e.target instanceof HTMLSelectElement) && !(e.target instanceof HTMLButtonElement)) {
    e.preventDefault();
    $('play').click();
  }
});

/* ---------------- controls ---------------- */
function applyControls(smooth = 0.02) {
  const v = {
    roopVol: Number($('roopVol').value),
    beatVol: Number($('beatVol').value),
    lpf: Number($('lpf').value),
    hpf: Number($('hpf').value),
  };
  $('roopVolOut').textContent = Math.round(v.roopVol * 100) + '%';
  $('beatVolOut').textContent = Math.round(v.beatVol * 100) + '%';
  $('lpfOut').textContent = Math.round(lpfFreq(v.lpf)) + ' Hz';
  $('hpfOut').textContent = Math.round(hpfFreq(v.hpf)) + ' Hz';
  $('rateOut').textContent = '×' + Number($('rate').value).toFixed(3);
  if (!ctx) return;
  applyMuteGains();
  const t = ctx.currentTime;
  nodes.lpf.frequency.setTargetAtTime(lpfFreq(v.lpf), t, smooth);
  nodes.hpf.frequency.setTargetAtTime(hpfFreq(v.hpf), t, smooth);
}

['roopVol', 'beatVol', 'lpf', 'hpf'].forEach((id) => $(id).addEventListener('input', () => applyControls()));
$('rate').addEventListener('input', () => applyRates());
$('syncMode').addEventListener('change', () => applyRates());
$('fold').addEventListener('change', () => applyRates());
$('reset').addEventListener('click', () => {
  for (const [id, val] of Object.entries(DEFAULTS)) $(id).value = val;
  if ($('autoNorm')) $('autoNorm').checked = true;
  applyControls();
  applyRates();
  for (const k of KINDS) if (loaded[k]?.buffer) applyNorm(k, loaded[k].buffer);
  updateInfo();
});
$('autoNorm').addEventListener('change', () => {
  for (const k of KINDS) if (loaded[k]?.buffer) applyNorm(k, loaded[k].buffer);
  updateInfo();
});

/* ---------------- info / now ---------------- */
const SRC_LABEL = { file: 'file', manual: 'manual', default: 'default' };
const fmt = (n, d = 1) => Number(n).toFixed(d).replace(/\.0+$/, '');

function updatePickButtons() {
  const roopBtn = $('roopPickBtn');
  const beatBtn = $('beatPickBtn');
  if (roopBtn) {
    const label = state.selected.roop ? labelOf('roop', state.selected.roop) : 'Choose song';
    roopBtn.innerHTML = `<span class="pick-label">${label}</span>`;
  }
  if (beatBtn) {
    const label = state.selected.beats ? labelOf('beats', state.selected.beats) : 'Choose beat';
    beatBtn.innerHTML = `<span class="pick-label">${label}</span>`;
  }
}

function updateNow() {
  $('roopNow').textContent = state.selected.roop ? labelOf('roop', state.selected.roop) : '—';
  $('beatNow').textContent = state.selected.beats ? labelOf('beats', state.selected.beats) : '—';
  updatePickButtons();
}

function updateInfo() {
  const rates = computeRates();
  const eff = {};
  for (const k of KINDS) {
    const info = getInfo(k);
    eff[k] = info.bpm * rates[k];
    const el = $(k === 'roop' ? 'roopInfo' : 'beatsInfo');
    if (!info.name) { el.textContent = ''; continue; }
    const nf = normFactor[k] || 1;
    const autoOn = $('autoNorm')?.checked;
    el.textContent =
      `BPM ${fmt(info.raw)}` +
      (info.snapped ? ` → ${fmt(info.bpm, 2)}` : '') +
      `\n×${rates[k].toFixed(3)} → ${fmt(eff[k])} BPM` +
      (autoOn ? `\nlevel ×${nf.toFixed(2)}` : '');
  }
  $('rateOut').textContent = '×' + Number($('rate').value).toFixed(3);

  if (!(state.selected.roop && state.selected.beats)) {
    $('syncInfo').textContent = '';
    $('syncInfo').className = 'sync-status';
    return;
  }
  const ratio = fold(eff.beats / eff.roop);
  const diff = (ratio - 1) * 100;
  let mark = '✔', cls = 'ok';
  if (Math.abs(diff) >= 3) { mark = '✖'; cls = 'bad'; }
  else if (Math.abs(diff) >= 0.5) { mark = '△'; cls = 'warn'; }
  $('syncInfo').textContent = `${diff >= 0 ? '+' : ''}${diff.toFixed(1)}% ${mark}`;
  $('syncInfo').className = 'sync-status ' + cls;
}

/* ---------------- selection / lists ---------------- */
function pickRandom(kind) {
  const list = state.items[kind];
  if (!list.length) return null;
  if (list.length === 1) return list[0].file;
  let n;
  do { n = list[Math.floor(Math.random() * list.length)].file; }
  while (n === state.selected[kind]);
  return n;
}

async function selectTrack(kind, file) {
  if (!file) return;
  state.selected[kind] = file;
  renderLists();
  updateNow();

  // ミックス再生中（一時停止中含む）は、相手と合わせたまま差し替え
  if (state.playing) {
    stopPreview();
    if (state.paused && ctx?.state === 'suspended') await ctx.resume();
    state.paused = false;
    updatePlayButton();
    if (!state.muted[kind]) await swapWhilePlaying(kind);
    else {
      stopSource(kind);
      await ensureLoaded(kind).catch(() => {});
    }
    return;
  }

  // 停止中は、クリックした側だけ試聴
  try {
    await previewOnly(kind, file);
    const other = kind === 'roop' ? 'beats' : 'roop';
    if (state.selected[other]) ensureLoaded(other).catch(() => {});
  } catch (e) {
    if (kind !== 'roop') { console.error(e); return; }
    // full が無い曲はループ音源でプレビュー
    try {
      initAudio();
      await ctx.resume();
      stopMix(false);
      stopPreview();
      const my = ++previewToken;
      const buffer = await ensureLoaded('roop');
      if (my !== previewToken || !buffer) return;
      const when = ctx.currentTime + 0.05;
      const src = ctx.createBufferSource();
      src.buffer = buffer;
      src.loop = true;
      const env = ctx.createGain();
      const g = computeNormGain(buffer) * 0.9;
      env.gain.setValueAtTime(0, when);
      env.gain.linearRampToValueAtTime(g, when + 0.03);
      src.connect(env); env.connect(ctx.destination);
      src.start(when);
      previewSrc = src; previewEnv = env;
      state.previewing = true;
      updatePlayButton();
    } catch (err) {
      console.error(err);
    }
  }
}

function renderList(kind, ul, countEl) {
  const items = state.items[kind];
  countEl.textContent = `(${items.length})`;
  ul.textContent = '';
  if (!items.length) {
    const li = document.createElement('li');
    li.className = 'empty';
    li.textContent = 'No files';
    ul.appendChild(li);
    return;
  }
  for (const it of items) {
    const li = document.createElement('li');
    li.textContent = it.label;
    li.title = it.label + (kind === 'roop' && it.full ? ' · full available' : '');
    if (it.file === state.selected[kind]) li.classList.add('sel');
    li.addEventListener('click', () => selectTrack(kind, it.file));
    ul.appendChild(li);
  }
}

function renderLists() {
  renderList('roop', $('roopList'), $('roopCount'));
  renderList('beats', $('beatList'), $('beatCount'));
  updateNow();
  updateInfo();
}

$('randRoop').addEventListener('click', () => selectTrack('roop', pickRandom('roop')));
$('randBeat').addEventListener('click', () => selectTrack('beats', pickRandom('beats')));

function wireAccordion(toggleId, panelId) {
  const toggle = $(toggleId);
  const panel = $(panelId);
  if (!toggle || !panel) return;
  toggle.addEventListener('click', () => {
    const open = panel.classList.toggle('is-open');
    toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
  });
}
wireAccordion('mixToggle', 'mixPanel');
wireAccordion('favToggle', 'favPanel');

/* ---------------- mobile drum-roll picker ---------------- */
const WHEEL_ITEM = 44;
const wheelState = {
  kind: null,
  index: 0,
  lastTick: -1,
  ticking: false,
  ready: false,
  savedFile: null,
  liveFile: null,
  mixWasPlaying: false,
};

function playWheelTick() {
  try {
    initAudio();
    if (!ctx) return;
    const t = ctx.currentTime;
    const n = Math.max(64, Math.floor(ctx.sampleRate * 0.016));
    const buf = ctx.createBuffer(1, n, ctx.sampleRate);
    const data = buf.getChannelData(0);
    for (let i = 0; i < n; i++) {
      const e = 1 - i / n;
      data[i] = (Math.random() * 2 - 1) * e * e;
    }
    const src = ctx.createBufferSource();
    src.buffer = buf;
    const bp = ctx.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.value = 1900;
    bp.Q.value = 10;
    const g = ctx.createGain();
    g.gain.value = 0.28;
    src.connect(bp);
    bp.connect(g);
    g.connect(ctx.destination);
    src.start(t);
  } catch {}
}

function wheelUrl(kind, file) {
  return DIR[kind] + encodeURIComponent(file);
}

function prefetchWheelAround(idx) {
  const kind = wheelState.kind;
  if (!kind || !ctx) return;
  const items = state.items[kind];
  for (let j = idx - 3; j <= idx + 3; j++) {
    if (j < 0 || j >= items.length) continue;
    loadBuffer(wheelUrl(kind, items[j].file)).catch(() => {});
  }
}

/** Fast loop preview for picker (short song/beat files, not full midi_wav). */
async function previewWheelFast(kind, file) {
  initAudio();
  await ctx.resume();
  stopMix(false);
  stopPreview();
  const my = ++previewToken;
  const buffer = await loadBuffer(wheelUrl(kind, file));
  if (my !== previewToken) return;
  const when = ctx.currentTime + 0.02;
  const src = ctx.createBufferSource();
  src.buffer = buffer;
  src.loop = true;
  src.loopStart = 0;
  src.loopEnd = Math.max(buffer.duration, 0.05);
  const env = ctx.createGain();
  const g = computeNormGain(buffer) * 0.9;
  env.gain.setValueAtTime(0, when);
  env.gain.linearRampToValueAtTime(g, when + 0.015);
  src.connect(env);
  env.connect(ctx.destination);
  src.start(when);
  previewSrc = src;
  previewEnv = env;
  state.previewing = true;
  updatePlayButton();
}

function wheelIndexFromScroll() {
  const list = $('wheelList');
  if (!list) return 0;
  const max = Math.max(0, list.children.length - 1);
  return Math.max(0, Math.min(max, Math.round(list.scrollTop / WHEEL_ITEM)));
}

function markWheelCenter(idx) {
  const list = $('wheelList');
  if (!list) return;
  [...list.children].forEach((li, i) => li.classList.toggle('is-center', i === idx));
}

/**
 * @param {number} idx
 * @param {{ tick?: boolean, commit?: boolean }} [opts]
 * commit=true: apply selection even while mix is playing (click / Done)
 * commit=false: live preview only when mix is NOT playing
 */
async function applyWheelIndex(idx, { tick = true, commit = false } = {}) {
  const kind = wheelState.kind;
  if (!kind || !wheelState.ready) return;
  const items = state.items[kind];
  const it = items[idx];
  if (!it) return;

  wheelState.index = idx;
  markWheelCenter(idx);
  if (tick) playWheelTick();
  wheelState.lastTick = idx;
  prefetchWheelAround(idx);

  // Mix already playing: only switch on explicit commit (click / Done)
  if (state.playing || wheelState.mixWasPlaying) {
    if (!commit) return;
    if (it.file === state.selected[kind] && it.file === wheelState.liveFile) return;
    wheelState.liveFile = it.file;
    try { await selectTrack(kind, it.file); } catch (err) { console.error(err); }
    return;
  }

  // Idle: live-audition with short loops
  if (it.file === wheelState.liveFile && state.previewing) return;
  wheelState.liveFile = it.file;
  state.selected[kind] = it.file;
  updateNow();
  updateInfo();
  try { await previewWheelFast(kind, it.file); } catch (err) { console.error(err); }
}

function onWheelScroll() {
  const idx = wheelIndexFromScroll();
  if (idx === wheelState.lastTick) return;
  wheelState.lastTick = idx;
  wheelState.index = idx;
  markWheelCenter(idx);
  if (wheelState.ready) playWheelTick();
  prefetchWheelAround(idx);
}

function hideWheelOverlay() {
  const overlay = $('wheelOverlay');
  if (!overlay) return;
  overlay.hidden = true;
  document.body.style.overflow = '';
  wheelState.kind = null;
  wheelState.ready = false;
  wheelState.liveFile = null;
  wheelState.savedFile = null;
  wheelState.mixWasPlaying = false;
}

async function cancelWheelPicker() {
  const kind = wheelState.kind;
  const saved = wheelState.savedFile;
  const wasPlaying = wheelState.mixWasPlaying;
  hideWheelOverlay();
  if (!kind) return;
  if (saved && saved !== state.selected[kind]) {
    await selectTrack(kind, saved);
  } else if (!saved && state.selected[kind]) {
    state.selected[kind] = null;
    if (!wasPlaying) stopPreview();
    updateNow();
    updateInfo();
    renderLists();
  } else if (!wasPlaying && !state.playing) {
    // keep current selection preview as-is
  }
}

async function confirmWheelPicker() {
  const kind = wheelState.kind;
  if (!kind) return hideWheelOverlay();
  const items = state.items[kind];
  const idx = wheelIndexFromScroll();
  const it = items[idx];
  const wasPlaying = wheelState.mixWasPlaying;
  hideWheelOverlay();
  if (!it) return;
  if (wasPlaying || state.playing) {
    if (it.file !== state.selected[kind]) await selectTrack(kind, it.file);
  } else {
    state.selected[kind] = it.file;
    updateNow();
    updateInfo();
    renderLists();
  }
}

function openWheelPicker(kind) {
  const items = state.items[kind];
  const overlay = $('wheelOverlay');
  const list = $('wheelList');
  const title = $('wheelTitle');
  if (!overlay || !list || !items.length) return;

  initAudio();
  wheelState.kind = kind;
  wheelState.ready = false;
  wheelState.savedFile = state.selected[kind];
  wheelState.liveFile = state.selected[kind];
  wheelState.mixWasPlaying = !!(state.playing && !state.paused);
  // Also treat paused mix as "already playing mashup"
  if (state.playing) wheelState.mixWasPlaying = true;

  title.textContent = kind === 'roop' ? 'Song' : 'Beat';
  list.textContent = '';
  items.forEach((it, i) => {
    const li = document.createElement('li');
    li.textContent = it.label;
    li.title = it.label;
    li.dataset.index = String(i);
    list.appendChild(li);
  });

  let idx = items.findIndex((x) => x.file === state.selected[kind]);
  if (idx < 0) idx = 0;
  wheelState.index = idx;
  wheelState.lastTick = idx;
  overlay.hidden = false;
  document.body.style.overflow = 'hidden';
  prefetchWheelAround(idx);
  requestAnimationFrame(() => {
    list.scrollTop = idx * WHEEL_ITEM;
    markWheelCenter(idx);
    requestAnimationFrame(() => {
      wheelState.ready = true;
      if (!wheelState.mixWasPlaying) {
        applyWheelIndex(idx, { tick: false, commit: false });
      }
    });
  });
}

(() => {
  const list = $('wheelList');
  if (!list) return;
  let settleTimer = 0;
  const snapWheel = () => {
    if (!wheelState.kind) return;
    const idx = wheelIndexFromScroll();
    const top = idx * WHEEL_ITEM;
    if (Math.abs(list.scrollTop - top) > 1) {
      list.scrollTo({ top, behavior: 'smooth' });
    }
    // Live preview only when mashup is not already playing
    applyWheelIndex(idx, { tick: false, commit: false });
  };
  list.addEventListener('scroll', () => {
    if (!wheelState.ticking) {
      wheelState.ticking = true;
      requestAnimationFrame(() => {
        onWheelScroll();
        wheelState.ticking = false;
      });
    }
    clearTimeout(settleTimer);
    settleTimer = setTimeout(snapWheel, 80);
  }, { passive: true });
  list.addEventListener('scrollend', snapWheel);
  list.addEventListener('click', (e) => {
    const li = e.target.closest('li');
    if (!li || !wheelState.ready) return;
    const idx = Number(li.dataset.index);
    if (!Number.isFinite(idx)) return;
    list.scrollTo({ top: idx * WHEEL_ITEM, behavior: 'smooth' });
    applyWheelIndex(idx, { tick: true, commit: true });
  });
  function randomWheelPick() {
    const kind = wheelState.kind;
    if (!kind || !wheelState.ready) return;
    const items = state.items[kind];
    if (!items.length) return;
    let idx = Math.floor(Math.random() * items.length);
    if (items.length > 1) {
      let guard = 0;
      while (idx === wheelState.index && guard++ < 8) {
        idx = Math.floor(Math.random() * items.length);
      }
    }
    list.scrollTo({ top: idx * WHEEL_ITEM, behavior: 'smooth' });
    applyWheelIndex(idx, { tick: true, commit: true });
  }
  $('wheelRandom')?.addEventListener('click', randomWheelPick);
  $('wheelDone')?.addEventListener('click', () => { confirmWheelPicker(); });
  $('wheelCancel')?.addEventListener('click', () => { cancelWheelPicker(); });
  $('wheelBackdrop')?.addEventListener('click', () => { cancelWheelPicker(); });
  $('roopPickBtn')?.addEventListener('click', () => openWheelPicker('roop'));
  $('beatPickBtn')?.addEventListener('click', () => openWheelPicker('beats'));
})();

/* ---------------- favorites ---------------- */
try { state.favorites = JSON.parse(localStorage.getItem('cb_favorites') || '[]'); } catch { state.favorites = []; }
const saveFavs = () => { try { localStorage.setItem('cb_favorites', JSON.stringify(state.favorites)); } catch {} };

const SHARE_ORIGIN = 'https://nurserybeats.harunakajima.com';

function shareUrlFor(fav) {
  // Shared links always point at the public site
  const u = new URL('/', SHARE_ORIGIN);
  u.searchParams.set('song', fav.roop);
  u.searchParams.set('beat', fav.beats);
  return u.toString();
}

function shareTextFor(fav) {
  const song = labelOf('roop', fav.roop);
  const beat = labelOf('beats', fav.beats);
  return 'Check out this mash-up:\n' + song + ' × Beat ' + beat + '\n' + shareUrlFor(fav);
}

async function copyTextRobust(text) {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {}
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.style.cssText = 'position:fixed;top:0;left:0;width:1px;height:1px;opacity:0;';
  document.body.appendChild(ta);
  ta.focus();
  ta.select();
  ta.setSelectionRange(0, ta.value.length);
  let ok = false;
  try { ok = document.execCommand('copy'); } catch { ok = false; }
  document.body.removeChild(ta);
  return ok;
}

function shareFavorite(fav) {
  const text = shareTextFor(fav);
  const box = $('shareText');
  const dlg = $('shareDlg');
  const copyBtn = $('shareCopy');
  box.value = text;
  copyBtn.textContent = 'Copy';
  dlg.showModal();
  requestAnimationFrame(() => { box.focus(); box.select(); });

  copyBtn.onclick = async (e) => {
    e.preventDefault();
    e.stopPropagation();
    const ok = await copyTextRobust(box.value);
    copyBtn.textContent = ok ? 'Copied' : 'Select & copy';
    if (!ok) { box.focus(); box.select(); }
    setTimeout(() => { copyBtn.textContent = 'Copy'; }, 1400);
  };
}

function askDeleteFavorite(idx) {
  const fav = state.favorites[idx];
  if (!fav) return;
  const dlg = $('confirmDel');
  $('confirmDelText').textContent =
    `${labelOf('roop', fav.roop)}  +  ${labelOf('beats', fav.beats)}`;
  dlg.showModal();
  dlg.addEventListener('close', function onClose() {
    dlg.removeEventListener('close', onClose);
    if (dlg.returnValue !== 'ok') return;
    state.favorites.splice(idx, 1);
    saveFavs();
    renderFavs();
  }, { once: true });
}

function renderFavs() {
  const ul = $('favList');
  ul.textContent = '';
  state.favorites.forEach((fav, idx) => {
    const li = document.createElement('li');
    li.className = 'fav-item';
    const meta = document.createElement('div');
    meta.className = 'meta';
    meta.innerHTML = `<div class="title">${labelOf('roop', fav.roop)}</div><div class="sub">${labelOf('beats', fav.beats)}</div>`;

    const playBtn = document.createElement('button');
    playBtn.className = 'icon-btn';
    playBtn.title = 'Play favorite';
    playBtn.setAttribute('aria-label', 'Play favorite');
    playBtn.innerHTML = '<svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg>';
    playBtn.addEventListener('click', async () => {
      state.selected.roop = fav.roop;
      state.selected.beats = fav.beats;
      renderLists();
      updateNow();
      await playMix();
    });

    const shareBtn = document.createElement('button');
    shareBtn.className = 'icon-btn';
    shareBtn.title = 'Share';
    shareBtn.setAttribute('aria-label', 'Share');
    shareBtn.innerHTML = '<svg viewBox="0 0 24 24"><path d="M18 16.1a3 3 0 0 0-2.1.9l-6.4-3.2a3.1 3.1 0 0 0 0-1.6l6.4-3.2A3 3 0 1 0 15 7a3 3 0 0 0 .1.7L8.7 11a3 3 0 1 0 0 2.1l6.4 3.2A3 3 0 1 0 18 16.1z"/></svg>';
    shareBtn.addEventListener('click', () => shareFavorite(fav));

    const delBtn = document.createElement('button');
    delBtn.className = 'icon-btn';
    delBtn.title = 'Remove';
    delBtn.setAttribute('aria-label', 'Remove');
    delBtn.innerHTML = '<svg viewBox="0 0 24 24"><path d="M6 7h12v2H6V7zm2 3h8l-1 9H9l-1-9zm3-5h2l1 1h4v2H6V6h4l1-1z"/></svg>';
    delBtn.addEventListener('click', () => askDeleteFavorite(idx));

    li.append(meta, playBtn, shareBtn, delBtn);
    ul.appendChild(li);
  });
}

$('favAdd').addEventListener('click', () => {
  if (!state.selected.roop || !state.selected.beats) return;
  const exists = state.favorites.some((f) => f.roop === state.selected.roop && f.beats === state.selected.beats);
  if (exists) return;
  state.favorites.unshift({ roop: state.selected.roop, beats: state.selected.beats, at: Date.now() });
  if (state.favorites.length > 40) state.favorites.length = 40;
  saveFavs();
  renderFavs();
  $('favAdd').animate([{ transform: 'scale(1)' }, { transform: 'scale(1.15)' }, { transform: 'scale(1)' }], { duration: 220 });
});

/* ---------------- first visit + shared links ---------------- */
function showWelcomeIfNeeded() {
  try {
    if (localStorage.getItem('nb_welcome_seen') === '1') return;
  } catch { /* show anyway */ }
  const dlg = $('welcome');
  if (!dlg) return;
  dlg.showModal();
  dlg.addEventListener('close', () => {
    try { localStorage.setItem('nb_welcome_seen', '1'); } catch {}
  }, { once: true });
}

async function applySharedLink() {
  const params = new URLSearchParams(location.search);
  const song = params.get('song');
  const beat = params.get('beat');
  if (!song && !beat) return;
  if (song && state.items.roop.some((x) => x.file === song)) state.selected.roop = song;
  if (beat && state.items.beats.some((x) => x.file === beat)) state.selected.beats = beat;
  renderLists();
  updateNow();
  if (state.selected.roop && state.selected.beats) await playMix();
}

/* ---------------- file list polling ---------------- */
let lastListJson = '';
async function fetchJsonList(url) {
  const r = await fetch(url, { cache: 'no-store' });
  if (!r.ok) return null;
  const text = await r.text();
  // Cloudflare Pages may return index.html (200) for missing /api/files
  try {
    const data = JSON.parse(text);
    if (!data || !Array.isArray(data.roop) || !Array.isArray(data.beats)) return null;
    return text;
  } catch {
    return null;
  }
}

async function fetchFilesPayload() {
  // Prefer live API (local server); fall back to static files.json (Cloudflare Pages)
  const fromApi = await fetchJsonList('/api/files').catch(() => null);
  if (fromApi) return fromApi;
  const fromStatic = await fetchJsonList('./files.json').catch(() => null);
  if (fromStatic) return fromStatic;
  throw new Error('files list unavailable');
}

async function refreshFiles() {
  try {
    const text = await fetchFilesPayload();
    if (text === lastListJson) return;
    lastListJson = text;
    const data = JSON.parse(text);
    state.items.roop = data.roop || [];
    state.items.beats = data.beats || [];
    for (const k of KINDS) {
      if (state.selected[k] && !state.items[k].some((x) => x.file === state.selected[k]) && !state.playing) {
        state.selected[k] = null;
      }
    }
    renderLists();
    renderFavs();
    if (!state._sharedApplied) {
      state._sharedApplied = true;
      applySharedLink().catch(() => {});
    }
  } catch { /* retry next */ }
}

refreshFiles();
setInterval(refreshFiles, 3000);
window.addEventListener('focus', refreshFiles);
applyControls();
updatePlayButton();
renderFavs();
showWelcomeIfNeeded();

/* ---------------- PWA ---------------- */
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js').then((reg) => {
      reg.update().catch(() => {});
    }).catch(() => {});

    // When a new SW takes over (e.g. after fixing stale cache), reload once
    let refreshing = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (refreshing) return;
      refreshing = true;
      location.reload();
    });
  });
}
