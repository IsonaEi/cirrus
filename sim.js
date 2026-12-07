// Cirrus 確定性模擬：世界＋先天神經網路，以 tick 為步長推進。
// 畫面與音樂都讀這一份；同一 seed、同一時刻 → 同一狀態。
// 結構移植自 game/main.gd（6→5→3 leaky integrate-and-fire），刪除 STDP／Touch／NM。

export const BPM = 72;
export const TICK = 60 / (BPM * 4);          // 16 分音符 ≈ 0.2083 s
export const SIZES = [6, 5, 3];
export const TOTAL = 45 * 60;                // 全程 45 分鐘
export const SETTLE_START = 35 * 60;         // 開始收

const THRESH = 2.0, LEAK = 0.35, REFRACT = -0.4, ENC_HI = 0.95, ENC_LO = 0.5;
const TRAVEL = 8;                            // 訊號在層間走 8 tick（2 拍）
const SENSE_R = 60;                          // 感知半徑（世界單位；畫面寬約 400）
export const BASE_SPEED = 10;                // 世界單位／秒

// 先天權重：子音程配對（main.gd:214-231）。原值 0.50–0.60 在沒有 STDP 時無法讓 Core 達到閾值，
// 這裡重調成「兩個相鄰的上游放電就足以點燃下游」。
// 調參依據 tools/seeds_check.mjs（30 個 seed × 35 分鐘）：任意 60 秒最多 39 個可聽音（安全上限 40 不觸發），草地 5 分鐘窗中位數約每分鐘 18、最低 14.4。
export const P = { gap0: 105, gapR: 30, senseGain: 2.0, adapt: 2, adaptDeep: 1.0, adaptTau: 8, strong: [1.3, 1.4], weak: [0.04, 0.08] };
const CONSONANT = [
  [[0,1],[0,2],[0,4],[1,0],[1,2],[1,3],[2,1],[2,3],[3,0],[3,2],[3,4],[4,1],[4,3],[5,1],[5,2],[5,4]],
  [[0,0],[1,1],[2,0],[2,2],[3,0],[3,1],[4,1],[4,2]],
];

export function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
export const smooth = (t) => { t = clamp(t, 0, 1); return t * t * (3 - 2 * t); };

// 時間曲線：0..1，35 分鐘後開始收，45 分鐘到底
export function settleAt(t) { return smooth((t - SETTLE_START) / (TOTAL - SETTLE_START)); }
export function speedAt(t) { return BASE_SPEED * (1 - 0.6 * settleAt(t)); }

// ---------------- 世界 ----------------
// 草地段（8–13 分鐘的路程）與空地段（70–100 秒）交替；物件只長在草地。
export class World {
  constructor(seed) {
    this.rnd = mulberry32(seed ^ 0x9E3779B9);
    this.zones = [];       // {x0, x1, kind:'meadow'|'clearing'}
    this.objects = [];     // {x, type 0-7, side, size, depth, var}
    this.critters = [];    // {x, type 0-2, y, phase}
    this.genX = 0;
    this._zoneEnd = 0;
    this._nextObj = 140;
    this._nextCrit = 260;
    this.ensure(1200);
  }
  _newZone() {
    const r = this.rnd;
    const prev = this.zones[this.zones.length - 1];
    const kind = !prev || prev.kind === 'clearing' ? 'meadow' : 'clearing';
    const secs = kind === 'meadow' ? (this.zones.length === 0 ? 11 * 60 : 480 + r() * 300) : 70 + r() * 30;
    const z = { x0: this._zoneEnd, x1: this._zoneEnd + secs * BASE_SPEED, kind };
    this.zones.push(z); this._zoneEnd = z.x1;
    return z;
  }
  _zone(x) {
    while (this._zoneEnd < x + 10) this._newZone();
    for (let i = this.zones.length - 1; i >= 0; i--) if (this.zones[i].x0 <= x) return this.zones[i];
    return this.zones[0];
  }
  zoneAt(x) { this.ensure(x + 10); return this._zone(x); }
  // 草地程度 0..1（邊界 30 單位平滑過渡）
  meadowness(x) {
    const z = this._zone(x);
    const edge = Math.min(x - z.x0, z.x1 - x);
    const k = smooth(edge / 30);
    return z.kind === 'meadow' ? k : 1 - k;
  }
  ensure(x) {
    const r = this.rnd;
    while (this._zoneEnd < x + 2000) this._newZone();
    while (this._nextObj < x) {
      const ox = this._nextObj;
      const z = this._zone(ox);
      if (z.kind === 'meadow' && ox - z.x0 > 40 && z.x1 - ox > 40) {
        this.objects.push({ x: ox, type: Math.min(7, Math.floor(r() * 8)), side: r() < 0.45 ? -1 : 1,
          size: 0.75 + 0.65 * r(), var: r() });
      }
      this._nextObj += P.gap0 + P.gapR * r();
    }
    while (this._nextCrit < x) {
      const cx = this._nextCrit;
      if (this._zone(cx).kind === 'meadow') {
        const h = r();
        this.critters.push({ x: cx, type: h < 0.4 ? 0 : h < 0.7 ? 1 : 2, y: r(), phase: r() * Math.PI * 2 });
      }
      this._nextCrit += 280 + 220 * r();
    }
    this.genX = Math.max(this.genX, x);
  }
  // 範圍內物件（畫面用）
  objectsIn(x0, x1) { this.ensure(x1); return this.objects.filter(o => o.x >= x0 && o.x <= x1); }
  crittersIn(x0, x1) { this.ensure(x1); return this.critters.filter(o => o.x >= x0 && o.x <= x1); }
}

// ---------------- 神經網路 ----------------
export class Brain {
  constructor(seed) {
    const r = mulberry32(seed ^ 0x51ED27);
    this.p = SIZES.map(n => new Float64Array(n));
    this.glow = SIZES.map(n => new Float64Array(n));
    this.adapt = SIZES.map(n => new Float64Array(n));   // 放電後閾值暫時升高（spike-frequency adaptation），防止一陣密集連發
    this.w = [];
    for (let L = 0; L < 2; L++) {
      const ni = SIZES[L], no = SIZES[L + 1], w = new Float64Array(ni * no);
      for (let i = 0; i < ni; i++) for (let j = 0; j < no; j++) {
        const strong = CONSONANT[L].some(([a, b]) => a === i && b === j);
        const [lo, hi] = strong ? P.strong : P.weak;
        w[i * no + j] = lo + (hi - lo) * r();
      }
      this.w.push(w);
    }
    this.transit = [];   // {L, to, w, left}
  }
}

// ---------------- 整體模擬 ----------------
export class Sim {
  constructor(seed) {
    this.seed = seed;
    this.world = new World(seed);
    this.brain = new Brain(seed);
    this.tick = 0; this.t = 0; this.x = 0;
    this.sense = new Float64Array(6);
    this.nearest = -1;      // 最近物件的索引（遭遇判定）
    this.lastEnc = -99;
    this.events = [];       // 本 tick 事件
  }
  // 生物在世界中的位置
  get creatureX() { return this.x; }

  _senseInputs() {
    const s = this.sense, w = this.world, cx = this.x;
    s[0] = s[1] = s[2] = 0;
    w.ensure(cx + SENSE_R + 10);
    let best = SENSE_R, bestType = -1, crit = false, bestId = -1;
    // 物件與小動物都按 x 遞增存放；只看附近
    for (let i = w.objects.length - 1; i >= 0; i--) {
      const o = w.objects[i]; if (o.x < cx - SENSE_R) break;
      const d = Math.abs(o.x - cx); if (d < best) { best = d; bestType = o.type; crit = false; bestId = i; }
    }
    for (let i = w.critters.length - 1; i >= 0; i--) {
      const c = w.critters[i]; if (c.x < cx - SENSE_R) break;
      const d = Math.abs(c.x - cx); if (d < best * 0.85) { best = d; bestType = c.type; crit = true; bestId = 100000 + i; }
    }
    if (bestType >= 0) {
      const prox = 1 - best / SENSE_R;
      for (let b = 0; b < 3; b++) {
        if (!crit) s[b] = prox * ((bestType >> b) & 1 ? ENC_HI : ENC_LO);
        else s[b] = prox * (bestType === b ? ENC_HI : ENC_LO * 0.3);
      }
    }
    if (bestId !== this.nearest) {
      // 遭遇低音最多每 6 秒一次：它標示「到了新地方」，緊挨著的物件／小動物不重複敲
      if (bestId >= 0) this.events.push({ kind: 'near', t: this.t });   // 每次遭遇（量串連用，不發聲）
      if (bestId >= 0 && this.t - this.lastEnc >= 6) { this.events.push({ kind: 'enc', type: bestType, crit, t: this.t }); this.lastEnc = this.t; }
      this.nearest = bestId;
    }
    // 背景緩變：空地與收尾時減弱，讓留白真的安靜
    const m = w.meadowness(cx) * (1 - 0.7 * settleAt(this.t));
    s[3] = (0.5 + 0.45 * Math.sin(this.t * 0.04)) * (0.35 + 0.5 * m);
    s[4] = clamp(0.35 + 0.30 * Math.sin(this.t * 0.065 + 2) + 0.15 * Math.sin(this.t * 0.025), 0, 1) * (0.35 + 0.5 * m);
    let terr = 0;
    for (let i = w.objects.length - 1; i >= 0; i--) {
      const o = w.objects[i]; if (o.x < cx - 200) break;
      const d = Math.abs(o.x - cx); if (d < 200) terr += (1 - d / 200) * 0.12;
    }
    s[5] = clamp(terr, 0, 1);
  }

  step() {
    const B = this.brain, dt = TICK;
    this.events = [];
    this.x += speedAt(this.t) * dt;
    this._senseInputs();
    // 累積與漏電
    const g = P.senseGain * (1 - 0.5 * settleAt(this.t));   // 收尾時感官變鈍，音符變稀
    for (let i = 0; i < 6; i++) B.p[0][i] += this.sense[i] * g * dt;
    for (let L = 0; L < 3; L++) for (let i = 0; i < SIZES[L]; i++) {
      if (B.p[L][i] < THRESH + B.adapt[L][i]) B.p[L][i] *= 1 - LEAK * dt;
      B.adapt[L][i] *= Math.exp(-dt / P.adaptTau);
      B.glow[L][i] = Math.max(0, B.glow[L][i] - dt * 1.2);
    }
    // 訊號抵達
    for (const g of B.transit) g.left--;
    for (const g of B.transit) if (g.left <= 0) B.p[g.L + 1][g.to] += g.w;
    B.transit = B.transit.filter(g => g.left > 0);
    // 放電
    for (let L = 0; L < 3; L++) for (let i = 0; i < SIZES[L]; i++) {
      if (B.p[L][i] >= THRESH + B.adapt[L][i]) {
        B.p[L][i] = REFRACT; B.glow[L][i] = 1; B.adapt[L][i] += L === 0 ? P.adapt : P.adaptDeep;
        this.events.push({ kind: 'fire', L, i, t: this.t });
        if (L < 2) {
          const no = SIZES[L + 1];
          for (let j = 0; j < no; j++) {
            const w = B.w[L][i * no + j];
            if (w > 0.02) B.transit.push({ L, to: j, w, left: TRAVEL });
          }
        }
      }
    }
    this.tick++; this.t = this.tick * TICK;
    return this.events;
  }
  // 快轉到時刻 t（回傳期間所有事件，可選）
  advanceTo(t, collect = null) {
    while (this.t < t) { const ev = this.step(); if (collect) for (const e of ev) collect.push(e); }
  }
}

// 當天日期當 seed：每晚的世界不同
export function nightlySeed(d = new Date()) {
  // 凌晨 0–6 點算前一晚
  const n = new Date(d.getTime() - 6 * 3600e3);
  return n.getFullYear() * 10000 + (n.getMonth() + 1) * 100 + n.getDate();
}
