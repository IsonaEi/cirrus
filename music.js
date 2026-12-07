// Cirrus 音樂引擎（Tone.js）。即時播放與離線渲染共用同一份聲音設計。
// 神經元→聲音：Sense 不發音、只推 pad 亮度；Core＝豎琴；Voice＝鋼琴；遭遇開始＝極輕低音（八度／五度）。
import { Sim, TICK, settleAt, smooth, mulberry32, TOTAL, SETTLE_START } from './sim.js';

const Tone = window.Tone;

const CORE_NOTES = ['D3', 'E3', 'G3', 'A3', 'C4'];
const VOICE_NOTES = ['D4', 'E4', 'G4'];
// 舊原型的 14 個音（legacy 反例用）
const LEGACY_NOTES = ['C2','D2','E2','G2','A2','C3','D3','E3','G3','A3','C4','D4','E4','G4'];
const PAD_A = ['C3', 'G3', 'D4', 'E4'];
const PAD_B = ['A2', 'E3', 'G3', 'C4'];
const FADE_IN = 20;
export const MASTER_DB = 8.5;         // 整體音量；依 tools/audio_metrics.py 校準到 −23 LUFS
const MAX_PER_MIN = 40;              // 安全上限（目標：從不觸發）

const PIANO = ['C2','G2','C3','G3','C4','G4','C5','G5'];
const HARP = ['C3','E3','G3','D4','F4','A4','C5','E5'];

let BUFFERS = null;
export async function loadSamples(base = new URL('samples/', import.meta.url).href) {
  if (BUFFERS) return BUFFERS;
  const load = (name) => new Promise((res, rej) => { const b = new Tone.ToneAudioBuffer(base + name, () => res(b), rej); });
  const piano = {}, harp = {};
  await Promise.all([
    ...PIANO.map(async n => { piano[n] = await load(`piano_${n}.mp3`); }),
    ...HARP.map(async n => { harp[n] = await load(`harp_${n}.mp3`); }),
  ]);
  BUFFERS = { piano, harp };
  return BUFFERS;
}

// 在「目前的 Tone context」建立整套聲音（即時或 Tone.Offline 內都可呼叫）
export async function buildEngine({ legacy = false, seed = 1, solo = null } = {}) {
  const rnd = mulberry32(seed ^ 0xA0D10);
  const master = new Tone.Gain(0).toDestination();
  const vol = new Tone.Volume(MASTER_DB).connect(master);
  const comp = new Tone.Compressor({ threshold: -26, ratio: 2, attack: 0.08, release: 0.6 }).connect(vol);
  const eng = { master, legacy, rnd, count: [], capped: 0, lastSwell: -99, log: [], nodes: [] };
  const track = (n) => { eng.nodes.push(n); return n; };

  if (legacy) {
    // 舊原型：fundamental＋2nd（0.12）＋3rd（0.35）加法合成，快速起奏，無 reverb、無 pad
    const synth = new Tone.PolySynth(Tone.Synth, {
      oscillator: { type: 'custom', partials: [1, 0.12, 0.35] },
      envelope: { attack: 0.002, decay: 1.6, sustain: 0, release: 0.4 },
    }).connect(comp);
    synth.maxPolyphony = 32;
    eng.synth = synth;
    eng.ready = Promise.resolve();
    return eng;
  }

  // 自製 impulse response：12 秒指數衰減、越後面越暗的雜訊（Tone.Reverb 在離線渲染裡沒有尾巴）
  const reverb = new Tone.Convolver(makeIR(Tone.getContext().sampleRate, 12, rnd));
  const revSend = new Tone.Gain(0.38).connect(reverb);
  reverb.connect(comp);
  const dry = new Tone.Gain(0.62).connect(comp);
  const tone = new Tone.Filter({ type: 'lowpass', frequency: 3200, rolloff: -12 });
  tone.connect(dry); tone.connect(revSend);

  const B = await loadSamples();
  eng.piano = new Tone.Sampler({ urls: B.piano, release: 2.5, attack: 0.012 }).connect(tone);
  eng.harp = new Tone.Sampler({ urls: B.harp, release: 2.5, attack: 0.008 }).connect(tone);
  eng.piano.volume.value = 6; eng.harp.volume.value = 4;
  if (solo === 'pad') { eng.piano.volume.value = -200; eng.harp.volume.value = -200; }

  // Pad：兩組和弦以 90 秒週期交替；每個聲部有自己的慢速音量起伏（週期互質，不會對齊）
  const padFilter = new Tone.Filter({ type: 'lowpass', frequency: 700, rolloff: -24 });
  const padLfo = track(new Tone.LFO({ frequency: 1 / 97, min: 420, max: 1000 }).connect(padFilter.frequency).start(0));
  eng.padSwell = new Tone.Gain(1).connect(padFilter);
  const padOut = new Tone.Gain(solo === 'notes' ? 0 : 0.085);
  padFilter.connect(padOut); padOut.connect(dry); padOut.connect(revSend);
  const chordA = new Tone.Gain(0).connect(eng.padSwell), chordB = new Tone.Gain(0).connect(eng.padSwell);
  track(new Tone.LFO({ frequency: 1 / 90, min: 0.15, max: 0.85, phase: 90 }).connect(chordA.gain).start(0));
  track(new Tone.LFO({ frequency: 1 / 90, min: 0.15, max: 0.85, phase: 270 }).connect(chordB.gain).start(0));
  const periods = [17, 23, 31, 41];
  [[PAD_A, chordA], [PAD_B, chordB]].forEach(([notes, bus], ci) => notes.forEach((n, k) => {
    const g = new Tone.Gain(0.5).connect(bus);
    track(new Tone.LFO({ frequency: 1 / periods[(k + ci) % 4], min: 0.32, max: 0.55, phase: rnd() * 360 }).connect(g.gain).start(0));
    track(new Tone.Oscillator({ type: 'sine', frequency: n, volume: -6 }).connect(g).start(0));   // 單一振盪器：成對微離調會產生約 0.6 Hz 的拍頻
  }));
  eng.lfos = padLfo;
  eng.nodes.push(eng.piano, eng.harp, reverb, padFilter, tone, dry, revSend, padOut, chordA, chordB, eng.padSwell, comp, vol);
  eng.ready = Promise.resolve();
  return eng;
}

export function disposeEngine(eng) {
  if (!eng) return;
  try { eng.master.gain.cancelScheduledValues(0); eng.master.disconnect(); } catch (e) {}
  for (const n of eng.nodes || []) { try { n.stop && n.stop(); } catch (e) {} try { n.dispose(); } catch (e) {} }
  try { eng.master.dispose(); } catch (e) {}
}

// 音量曲線：開頭淡入、35 分鐘後淡出到無聲
export function masterAt(t, t0 = 0) {
  const fin = Math.min(1, (t - t0) / FADE_IN);
  const fout = 1 - settleAt(t);
  return Math.sin(fin * Math.PI / 2) ** 2 * fout * fout;
}

export function scheduleMaster(eng, t0, t1, toAudio, startT = 0) {
  // 每 2 秒一個控制點
  const g = eng.master.gain;
  for (let t = Math.floor(t0 / 2) * 2; t <= t1 + 2; t += 2) {
    const at = toAudio(t);
    if (at >= Tone.now()) g.linearRampToValueAtTime(masterAt(t, startT), at);
  }
}

// 把一個 tick 的模擬事件排進聲音
export function scheduleEvents(eng, events, toAudio) {
  const r = eng.rnd;
  for (const e of events) {
    const at = toAudio(e.t) + (r() - 0.5) * 0.04;     // ±20 ms
    if (at < 0 || at < Tone.now() - 0.05) continue;   // 已過去的事件不補播（背景回來時不會一次湧出）
    const vj = (0.9 + 0.2 * r()) * (0.25 + 0.75 * smooth((e.t - (eng.startT || 0)) / 45));   // ±10%；開頭 45 秒音符由輕漸強，免得第一個音嚇人
    if (eng.legacy) {
      if (e.kind !== 'fire') continue;
      const gi = e.L === 0 ? e.i : e.L === 1 ? 6 + e.i : 11 + e.i;
      if (!budget(eng, e.t)) continue;
      eng.synth.triggerAttackRelease(LEGACY_NOTES[gi], 1.6, at, (e.L === 0 ? 0.12 : e.L === 1 ? 0.16 : 0.2) * 3);
      continue;
    }
    if (e.kind === 'enc') {
      if (!budget(eng, e.t)) continue;
      const note = e.crit ? 'C3' : (e.type & 1 ? 'G2' : 'C2');
      eng.piano.triggerAttackRelease(note, 4, at, 0.22 * vj);
    } else if (e.kind === 'fire') {
      if (e.L === 0) {
        if (e.t - eng.lastSwell < 4) continue;
        eng.lastSwell = e.t;
        const g = eng.padSwell.gain;
        g.cancelAndHoldAtTime(at);
        g.linearRampToValueAtTime(1.15, at + 3);
        g.linearRampToValueAtTime(1.0, at + 9);
      } else if (e.L === 1) {
        if (!budget(eng, e.t)) continue;
        eng.harp.triggerAttackRelease(CORE_NOTES[e.i], 5, at, 0.42 * vj);
      } else {
        if (!budget(eng, e.t)) continue;
        eng.piano.triggerAttackRelease(VOICE_NOTES[e.i], 5, at, 0.36 * vj);
      }
    }
  }
}

function makeIR(sr, secs, rnd) {
  const n = Math.floor(sr * secs), L = new Float32Array(n), R = new Float32Array(n);
  let lpL = 0, lpR = 0;
  for (let i = 0; i < n; i++) {
    const t = i / sr, env = Math.exp(-6.9 * t / secs) * Math.min(1, t / 0.03);
    const a = 0.5 - 0.42 * Math.min(1, t / secs * 1.5);   // 低通係數隨時間變小＝尾巴變暗
    lpL += (1 - a) * ((rnd() * 2 - 1) - lpL); lpR += (1 - a) * ((rnd() * 2 - 1) - lpR);
    L[i] = lpL * env; R[i] = lpR * env;
  }
  return Tone.ToneAudioBuffer.fromArray([L, R]);
}

function budget(eng, t) {
  const c = eng.count; while (c.length && c[0] < t - 60) c.shift();
  if (c.length >= MAX_PER_MIN) { eng.capped++; return false; }
  c.push(t); eng.log.push(t); return true;
}

// ---------------- 離線渲染（量測用） ----------------
// 回傳 {wav: Uint8Array, capped, notes}；t0..t0+dur 的聲音，前面加 preroll 讓 reverb 到位後裁掉
export async function renderOffline({ seed, t0, dur, legacy = false, sr = 22050, preroll = 20, solo = null }) {
  await loadSamples();
  const start = Math.max(0, t0 - preroll);
  let eng;
  const buf = await Tone.Offline(async () => {
    eng = await buildEngine({ legacy, seed, solo });
    await eng.ready;
    const sim = new Sim(seed);
    sim.advanceTo(start);
    const toAudio = (t) => t - start;
    scheduleMaster(eng, start, t0 + dur, toAudio);
    while (sim.t < t0 + dur) {
      const ev = sim.step();
      scheduleEvents(eng, ev, toAudio);
    }
  }, t0 + dur - start, 1, sr);
  const data = buf.getChannelData(0).subarray(Math.round((t0 - start) * sr));
  return { wav: encodeWav(data, sr), capped: eng.capped, notes: eng.log.filter(t => t >= t0).map(t => +(t - t0).toFixed(2)) };
}

function encodeWav(f32, sr) {
  const n = f32.length, out = new Uint8Array(44 + n * 2), v = new DataView(out.buffer);
  const w = (o, s) => { for (let i = 0; i < s.length; i++) out[o + i] = s.charCodeAt(i); };
  w(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); w(8, 'WAVEfmt '); v.setUint32(16, 16, true);
  v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, sr, true); v.setUint32(28, sr * 2, true);
  v.setUint16(32, 2, true); v.setUint16(34, 16, true); w(36, 'data'); v.setUint32(40, n * 2, true);
  for (let i = 0; i < n; i++) v.setInt16(44 + i * 2, Math.max(-1, Math.min(1, f32[i])) * 32767, true);
  return out;
}

export { TOTAL, SETTLE_START, TICK };
