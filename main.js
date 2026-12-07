// Cirrus 主程式：手機上即時播放。畫面與音樂讀同一份確定性模擬。
import { Sim, TICK, TOTAL, SETTLE_START, nightlySeed } from './sim.js';
import { Scene } from './scene.js';
import { buildEngine, scheduleEvents, scheduleMaster, loadSamples, masterAt, disposeEngine } from './music.js';
import { mulberry32 } from './sim.js';

const Tone = window.Tone;
const params = new URLSearchParams(location.search);
const canvas = document.getElementById('c'), veil = document.getElementById('veil'), hint = document.getElementById('hint');
const seed = params.has('seed') ? +params.get('seed') : nightlySeed();
const scene = new Scene(canvas);
addEventListener('resize', () => scene.resize());

// ---- 狀態 ----
let sim = null, eng = null, audioStart = 0, timeOffset = 0, playing = false, dark = false, ended = false;
let fx = [], xHist = [], sched = null, wake = null, lastFrame = 0, nextMaster = 0, starting = false, hidden = false;
const LOOKAHEAD = 1.0, FPS = 24;

function newSim(t0) {
  sim = new Sim(seed); xHist = []; fx = [];
  sim.advanceTo(t0);
}
// 時刻 t 生物的世界位置（tick 之間線性內插）
function xAt(t) {
  const k = Math.floor(t / TICK);
  const h = xHist.find(e => e.k === k) || xHist[xHist.length - 1];
  if (!h) return sim ? sim.x : 0;
  const nx = xHist.find(e => e.k === k + 1);
  return nx ? h.x + (nx.x - h.x) * ((t - k * TICK) / TICK) : h.x;
}

// ---- 開始畫面：先畫出靜止的第 0 秒 ----
newSim(0);
xHist.push({ k: 0, x: 0 });
scene.draw(0, 0, sim.world, []);

function sessionTime() { return Tone.now() - audioStart + timeOffset; }
// 畫面用實際發聲的時鐘（Tone.now() 含約 0.1 秒的 lookAhead，光點會比聲音早）
function visualTime() { return Tone.immediate() - audioStart + timeOffset; }

function pump() {
  // 模擬跑在音訊時鐘前面 LOOKAHEAD 秒，事件排進聲音並留給畫面用
  if (hidden) return;
  const target = sessionTime() + LOOKAHEAD;
  const toAudio = (t) => audioStart + t - timeOffset;
  // 落後太多（計時器被系統暫停過）：靜默快轉，不補播
  if (sim.t < sessionTime() - 1) {
    while (sim.t < sessionTime()) { sim.step(); xHist.push({ k: sim.tick, x: sim.x }); }
    fx = [];
  }
  while (sim.t < target) {
    const ev = sim.step();
    xHist.push({ k: sim.tick, x: sim.x });
    for (const e of ev) fx.push(e);
    scheduleEvents(eng, ev, toAudio);
  }
  if (sim.t > nextMaster - 4) { scheduleMaster(eng, nextMaster, nextMaster + 12, toAudio, timeOffset); nextMaster += 12; }
  const now = sessionTime();
  while (xHist.length > 2 && xHist[1].k * TICK < now - 2) xHist.shift();
  fx = fx.filter(e => e.t > now - 10);
  if (now > TOTAL + 3) finish();
}

function frame(ms) {
  if (!playing) return;
  requestAnimationFrame(frame);
  if (dark || ms - lastFrame < 1000 / FPS - 2) return;
  lastFrame = ms;
  const t = visualTime();
  scene.draw(t, xAt(t), sim.world, fx, { blink: blinkAt(t) });
}
// 眨眼：間隔 6–16 秒不等（固定週期 45 分鐘下來會變成機械重複）
const BLINKS = (() => { const r = mulberry32(seed ^ 0xB1); const a = []; let t = 4; while (t < 3 * 3600) { a.push(t); t += 6 + 10 * r(); } return a; })();
function blinkAt(t) {
  let lo = 0, hi = BLINKS.length - 1;
  while (lo < hi) { const m = (lo + hi + 1) >> 1; if (BLINKS[m] <= t) lo = m; else hi = m - 1; }
  const p = t - BLINKS[lo]; return p >= 0 && p < 0.9 ? Math.sin(p / 0.9 * Math.PI) : 0;
}

async function wakeOn() {
  try { if ('wakeLock' in navigator && !wake) { wake = await navigator.wakeLock.request('screen'); wake.addEventListener('release', () => { wake = null; }); } } catch (e) { /* 不支援或被拒：照常播放 */ }
}
function wakeOff() { try { wake && wake.release(); } catch (e) {} wake = null; }

async function start(t0) {
  if (starting) return; starting = true;
  hint.classList.remove('gone'); hint.innerHTML = '…';
  await Tone.start();
  try { if (navigator.audioSession) navigator.audioSession.type = 'playback'; } catch (e) {}
  await loadSamples();
  disposeEngine(eng);
  eng = await buildEngine({ seed }); eng.startT = t0;
  newSim(t0);
  timeOffset = t0; audioStart = Tone.now() + 0.25; nextMaster = t0;
  scheduleMaster(eng, t0, t0 + 12, (t) => audioStart + t - timeOffset, t0); nextMaster = t0 + 12;
  playing = true; ended = false;
  clearInterval(sched); sched = setInterval(pump, 100); pump();
  await wakeOn();
  hint.classList.add('gone');
  starting = false;
  requestAnimationFrame(frame);
}

function finish() {
  playing = false; ended = true; clearInterval(sched); wakeOff();
  veil.classList.add('on');
  setTimeout(() => { if (ended) { disposeEngine(eng); eng = null; try { Tone.getContext().rawContext.suspend(); } catch (e) {} } }, 4000);
}

document.addEventListener('pointerup', async () => {
  if (starting) return;
  // 聲音被系統打斷（iOS 來電、通知）時，這一下只用來恢復聲音，不切換熄燈
  if (playing && Tone.getContext().state !== 'running') { try { await Tone.getContext().resume(); } catch (e) {} return; }
  if (!playing && !ended) { await start(0); return; }
  if (ended) { veil.classList.remove('on'); dark = false; await start(SETTLE_START - 60); return; }
  dark = !dark;
  veil.classList.toggle('on', dark);
});

// 切到背景：停住排程並淡出；回來：靜默快轉到現在，8 秒淡回原音量
document.addEventListener('visibilitychange', async () => {
  if (!eng || !playing) return;
  const g = eng.master.gain;
  if (document.hidden) {
    hidden = true; clearInterval(sched);
    g.cancelScheduledValues(Tone.now()); g.rampTo(0, 0.8);
  } else {
    await wakeOn(); try { await Tone.getContext().resume(); } catch (e) {}
    hidden = false;
    const now = sessionTime(), toAudio = (t) => audioStart + t - timeOffset;
    g.cancelScheduledValues(Tone.now()); g.setValueAtTime(g.value, Tone.now());
    g.linearRampToValueAtTime(masterAt(now + 8, timeOffset), Tone.now() + 8);
    nextMaster = Math.ceil((now + 8) / 2) * 2;
    clearInterval(sched); sched = setInterval(pump, 100); pump();
  }
});

// ---- 量測用：虛擬時間算圖（不受掉幀影響） ----
window.cirrus = {
  renderAt(t) {
    if (!window.__cap || window.__cap.t > t) { window.__cap = { sim: new Sim(seed), fx: [], t: 0 }; }
    const c = window.__cap;
    while (c.sim.t < t) { for (const e of c.sim.step()) c.fx.push(e); }
    c.fx = c.fx.filter(e => e.t > t - 10 && e.t <= t);
    const xi = c.sim.x - (c.sim.t - t) * 10;
    scene.draw(t, xi, c.sim.world, c.fx, { blink: blinkAt(t) });
    c.t = t;
    return true;
  },
  ready: true,
};
