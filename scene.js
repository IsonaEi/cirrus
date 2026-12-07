// Cirrus 畫面：深夜繪本。three.js 正交相機，每一層都是一片以 SDF／noise 畫的 shader 平面。
// 單位：畫面高固定 866 世界單位，寬依螢幕比例（直式手機約 400）。
import * as THREE from './vendor/three.module.min.js';
import { TOTAL, SETTLE_START, settleAt, smooth, clamp } from './sim.js';

export const VIEW_H = 866;
const HORIZON = 360, PATH_Y = 212, CREATURE_FX = 0.3;
const FAR = { y: 296, s: 0.8, fog: 0.2 }, NEAR = { y: 112, s: 1.15, fog: 0.0 };

// 調色盤（sRGB 值直接寫進 shader；低明度、偏暖，不用亮藍）
const C = {
  skyTop: [0.050, 0.034, 0.044], skyMid: [0.100, 0.060, 0.064], glow: [0.255, 0.135, 0.095],
  moon: [0.600, 0.470, 0.340], far: [0.150, 0.088, 0.084], mid: [0.098, 0.062, 0.058],
  trees: [0.058, 0.044, 0.040], ground: [0.062, 0.052, 0.038], groundFar: [0.105, 0.072, 0.064],
  path: [0.125, 0.096, 0.070], rim: [0.420, 0.320, 0.220],
};
const v3 = (a) => new THREE.Vector3(a[0], a[1], a[2]);

const NOISE = /* glsl */`
float h11(float p){ p = fract(p*0.1031); p *= p+33.33; p *= p+p; return fract(p); }
float h21(vec2 p){ vec3 q = fract(vec3(p.xyx)*0.1031); q += dot(q, q.yzx+33.33); return fract((q.x+q.y)*q.z); }
float vnoise(vec2 p){ vec2 i=floor(p), f=fract(p); f=f*f*(3.0-2.0*f);
  return mix(mix(h21(i),h21(i+vec2(1,0)),f.x), mix(h21(i+vec2(0,1)),h21(i+vec2(1,1)),f.x), f.y); }
float n1(float x){ float i=floor(x), f=fract(x); f=f*f*(3.0-2.0*f); return mix(h11(i),h11(i+1.0),f); }
float fbm1(float x){ float a=0.5, s=0.0; for(int k=0;k<4;k++){ s+=a*n1(x); x*=2.03; a*=0.5; } return s; }
float fbm2(vec2 p){ float a=0.5, s=0.0; for(int k=0;k<4;k++){ s+=a*vnoise(p); p*=2.03; a*=0.5; } return s; }
`;

const VERT_SCREEN = /* glsl */`varying vec2 vUv; void main(){ vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }`;
const VERT_LOCAL = /* glsl */`varying vec2 vP; uniform vec2 uHalf; void main(){ vP = vec2((uv.x*2.0-1.0)*uHalf.x, uv.y*2.0*uHalf.y); gl_Position = projectionMatrix*modelViewMatrix*vec4(position,1.0); }`;

function screenMat(frag, uniforms, opts = {}) {
  return new THREE.ShaderMaterial({ vertexShader: VERT_SCREEN, fragmentShader: frag, uniforms, depthTest: false, depthWrite: false, transparent: true, ...opts });
}

// ---------- 天空：漸層、月亮與光暈、極淡的星、慢雲 ----------
const SKY = NOISE + /* glsl */`
varying vec2 vUv; uniform float uT, uAspect, uCam;
uniform vec3 cTop, cMid, cGlow, cMoon; uniform float uHor;
void main(){
  vec2 uv = vUv; float y = uv.y;
  float k = clamp((y-uHor)/(1.0-uHor), 0.0, 1.0);
  vec3 col = mix(cGlow, cMid, smoothstep(0.0, 0.35, k));
  col = mix(col, cTop, smoothstep(0.3, 1.0, k));
  vec2 q = vec2(uv.x*uAspect, y);
  vec2 m = vec2(0.70*uAspect, 0.80);
  float d = length(q-m);
  col += cGlow*0.55*exp(-d*7.0) + cMoon*0.10*exp(-d*22.0);
  float disc = smoothstep(0.046, 0.043, d);
  float shade = 0.92 + 0.08*vnoise(q*60.0);
  col = mix(col, cMoon*shade, disc);
  // 星：格點雜湊，很暗、閃動幅度很小（不閃爍）
  vec2 g = q*vec2(70.0); vec2 gi = floor(g); float h = h21(gi);
  if (h > 0.982 && k > 0.25) {
    vec2 c = gi + 0.5 + 0.35*vec2(h21(gi+3.1)-0.5, h21(gi+7.7)-0.5);
    float s = smoothstep(0.16, 0.0, length(g-c)) * (0.55 + 0.45*h21(gi+1.3));
    s *= 0.9 + 0.1*sin(uT*0.4 + h*40.0);
    col += vec3(0.30,0.25,0.20) * s * smoothstep(0.25, 0.6, k) * (1.0-disc);
  }
  // 雲：極慢，只在中上段，月光照亮的邊
  vec2 cp = vec2(q.x*1.6 + uT*0.004 + uCam*0.00003, y*5.0);
  float cl = smoothstep(0.52, 0.78, fbm2(cp)) * smoothstep(0.55, 0.72, y) * (1.0 - smoothstep(0.92, 1.0, y));
  vec3 cc = mix(cMid*1.15, cGlow*0.9, exp(-d*3.0));
  col = mix(col, cc, cl*0.55*(1.0-disc*0.6));
  gl_FragColor = vec4(col, 1.0);
}`;

// ---------- 剪影層：遠山／丘／樹線（世界座標 x，視差） ----------
const RIDGE = NOISE + /* glsl */`
varying vec2 vUv; uniform float uCam, uPar, uBase, uAmp, uFreq, uSeed, uKind, uViewW, uViewH;
uniform vec3 cCol, cRim, cTop;
float crown(float wx){
  float cell = 46.0; float c = floor(wx/cell); float best = -1e3;
  for (int i=-2;i<=2;i++){
    float ci = c+float(i); float h = h11(ci*1.7+uSeed), h2 = h11(ci*3.1+uSeed+5.0);
    float cx = (ci+0.5+0.5*(h-0.5))*cell; float r = cell*(0.55+0.55*h2);
    float dx = (wx-cx)/r; if (abs(dx) < 1.0) best = max(best, r*(0.55+0.5*h)*sqrt(1.0-dx*dx));
  }
  return max(best, 0.0);
}
void main(){
  float wx = uCam*uPar + vUv.x*uViewW;
  float wy = vUv.y*uViewH;
  float top = uKind < 0.5 ? uBase + uAmp*(fbm1(wx*uFreq + uSeed) - 0.25) : uBase + crown(wx) + 4.0*fbm1(wx*0.08+uSeed);
  if (uKind < 0.5 && uPar > 0.6) top += 9.0*pow(n1(wx*0.32+uSeed), 5.0) + 5.0*pow(n1(wx*0.71+uSeed*2.0), 6.0);   // 坡頂的草
  float px = uViewH/1200.0;
  float a = smoothstep(top+px, top-px, wy);
  if (a <= 0.0) discard;
  float depth = clamp((top-wy)/60.0, 0.0, 1.0);
  vec3 col = mix(cTop, cCol, smoothstep(0.0, 1.0, depth));
  float rim = smoothstep(6.0, 0.0, top-wy) * 0.45;
  col = mix(col, cRim, rim);
  col *= 0.94 + 0.06*vnoise(vec2(wx, wy)*0.05);
  if (uKind < 0.5 && uPar > 0.6) {
    float blade = vnoise(vec2(wx*0.9, wy*0.12)); col *= 0.9 + 0.16*blade;
    vec2 g = vec2(wx, wy)*0.11; vec2 gi = floor(g); float h = h21(gi+uSeed);
    if (h > 0.93 && depth > 0.15) { float r = length(fract(g)-0.5); col = mix(col, cRim*0.75, smoothstep(0.16, 0.06, r)*0.6); }
  }
  gl_FragColor = vec4(col, a);
}`;

// ---------- 地面：草原、小徑 ----------
const GROUND = NOISE + /* glsl */`
varying vec2 vUv; uniform float uCam, uViewW, uViewH, uHor, uPath;
uniform vec3 cNear, cFar, cPath;
void main(){
  float wx = uCam + vUv.x*uViewW, wy = vUv.y*uViewH;
  if (wy > uHor) discard;
  float k = wy/uHor;
  vec3 col = mix(cNear, cFar, smoothstep(0.15, 1.0, k));
  float pw = 16.0 + 4.0*fbm1(wx*0.01);
  float py = uPath + 6.0*(fbm1(wx*0.004)-0.5);
  float onPath = smoothstep(pw, pw*0.55, abs(wy-py));
  col = mix(col, cPath, onPath*0.85);
  float tex = fbm2(vec2(wx*0.06, wy*0.25));
  col *= 0.88 + 0.18*tex;
  col = mix(col, cFar*1.1, smoothstep(uHor-14.0, uHor, wy)*0.6);
  gl_FragColor = vec4(col, 1.0);
}`;

// ---------- 物件：八種，SDF 畫在各自的 quad 上 ----------
const SDF = /* glsl */`
float sdC(vec2 p, vec2 c, float r){ return length(p-c)-r; }
float sdE(vec2 p, vec2 c, vec2 r){ vec2 q=(p-c)/r; return (length(q)-1.0)*min(r.x,r.y); }
float sdS(vec2 p, vec2 a, vec2 b, float r){ vec2 pa=p-a, ba=b-a; float h=clamp(dot(pa,ba)/dot(ba,ba),0.0,1.0); return length(pa-ba*h)-r; }
float smin(float a, float b, float k){ float h=clamp(0.5+0.5*(b-a)/k,0.0,1.0); return mix(b,a,h)-k*h*(1.0-h); }
`;

const OBJ = NOISE + SDF + /* glsl */`
varying vec2 vP; uniform float uType, uVar, uFog, uT, uDark, uLit;
uniform vec3 cFog, cRim;
// 回傳 d 與材質索引 m（0 主體 1 枝幹 2 花 3 發光帽）
vec2 shape(vec2 p){
  float t = uType; float v = uVar;
  if (t < 0.5) { // 樹
    float tr = sdS(p, vec2(0.0,0.0), vec2(0.03*sin(v*6.0),0.85), 0.075);
    float c = smin(sdC(p, vec2(0.0,1.18), 0.52), sdC(p, vec2(-0.36,0.92), 0.36), 0.15);
    c = smin(c, sdC(p, vec2(0.38,0.98), 0.38), 0.15);
    c = smin(c, sdC(p, vec2(0.12,1.52), 0.30), 0.15);
    return c < tr ? vec2(c,0.0) : vec2(tr,1.0);
  } else if (t < 1.5) { // 灌木
    float c = smin(sdC(p, vec2(-0.38,0.28), 0.32), sdC(p, vec2(0.02,0.42), 0.42), 0.12);
    c = smin(c, sdC(p, vec2(0.42,0.26), 0.30), 0.12);
    return vec2(max(c, -p.y), 0.0);
  } else if (t < 2.5) { // 花叢
    float d = 1e3, m = 1.0;
    for (int i=0;i<4;i++){ float fi=float(i); float x=-0.42+fi*0.28+0.06*sin(v*9.0+fi); float h=0.45+0.3*fract(v*7.0+fi*0.37);
      float sway = 0.03*sin(uT*0.35+fi*1.7);
      float st = sdS(p, vec2(x,0.0), vec2(x+sway,h), 0.022); if (st<d){ d=st; m=1.0; }
      float fl = sdC(p, vec2(x+sway,h+0.05), 0.085); if (fl<d){ d=fl; m=2.0; } }
    return vec2(d,m);
  } else if (t < 3.5) { // 草叢
    float d = 1e3;
    for (int i=0;i<6;i++){ float fi=float(i); float a=-0.6+fi*0.24; float h=0.45+0.35*fract(v*5.0+fi*0.61);
      float sway = 0.04*sin(uT*0.3+fi);
      d = min(d, sdS(p, vec2(a*0.3,0.0), vec2(a*0.75+sway, h), 0.028)); }
    return vec2(d,1.0);
  } else if (t < 4.5) { // 石頭
    float r = smin(sdE(p, vec2(0.0,0.18), vec2(0.58,0.30)), sdE(p, vec2(0.25,0.12), vec2(0.32,0.2)), 0.1);
    return vec2(max(r, -p.y), 4.0);
  } else if (t < 5.5) { // 幼苗
    float st = sdS(p, vec2(0.0,0.0), vec2(0.02,0.7), 0.025);
    float l1 = sdE(p, vec2(-0.16,0.62), vec2(0.17,0.08)), l2 = sdE(p, vec2(0.17,0.74), vec2(0.17,0.08));
    float l = min(l1,l2);
    return l < st ? vec2(l,0.0) : vec2(st,1.0);
  } else if (t < 6.5) { // 蘑菇（帽子微微發光）
    float s1 = sdS(p, vec2(-0.18,0.0), vec2(-0.18,0.34), 0.05), s2 = sdS(p, vec2(0.22,0.0), vec2(0.22,0.22), 0.04);
    float c1 = max(sdE(p, vec2(-0.18,0.34), vec2(0.24,0.17)), 0.34-p.y);
    float c2 = max(sdE(p, vec2(0.22,0.22), vec2(0.16,0.12)), 0.22-p.y);
    float c = min(c1,c2), s = min(s1,s2);
    return c < s ? vec2(c,3.0) : vec2(s,1.0);
  } else { // 香蒲
    float d = 1e3, m = 1.0;
    for (int i=0;i<3;i++){ float fi=float(i); float x=-0.2+fi*0.2; float h=1.0+0.35*fract(v*3.0+fi*0.5); float sway=0.03*sin(uT*0.25+fi*2.0);
      float st = sdS(p, vec2(x,0.0), vec2(x+sway,h+0.15), 0.018); if (st<d){d=st;m=1.0;}
      float hd = sdS(p, vec2(x+sway*0.8,h-0.18), vec2(x+sway,h), 0.055); if (hd<d){d=hd;m=4.0;} }
    return vec2(d,m);
  }
}
uniform vec3 cBody, cStem, cFlower, cCap, cStone;
void main(){
  vec2 p = vP;
  vec2 s = shape(p);
  float d = s.x + 0.012*(vnoise(p*14.0+uVar*30.0)-0.5);
  float px = fwidth(d)*0.9;
  float a = smoothstep(px, -px, d);
  if (a <= 0.0) discard;
  float m = s.y;
  vec3 col = m < 0.5 ? cBody : m < 1.5 ? cStem : m < 2.5 ? cFlower : m < 3.5 ? cCap : cStone;
  col *= 0.82 + 0.22*clamp(p.y*0.6, 0.0, 1.0);
  if (m < 0.5) col *= 0.8 + 0.35*smoothstep(0.35, 0.75, vnoise(p*5.0+uVar*9.0));
  vec2 n = normalize(vec2(dFdx(d), dFdy(d)) + 1e-6);
  float rim = max(0.0, dot(n, normalize(vec2(0.6,0.8)))) * smoothstep(-0.07, 0.0, d);
  col = mix(col, cRim, rim*0.55*uLit);
  if (m > 2.5 && m < 3.5) col += vec3(0.10,0.07,0.03)*(0.8+0.2*sin(uT*0.25+uVar*10.0));
  col = mix(col, cFog, uFog);
  col *= uDark;
  gl_FragColor = vec4(col, a);
}`;

// ---------- 小動物：蛾、圓滾滾、螢火蟲 ----------
const CRIT = NOISE + SDF + /* glsl */`
varying vec2 vP; uniform float uType, uT, uPhase; uniform vec3 cBody, cRim, cGlowC;
void main(){
  vec2 p = vP; vec3 col; float a;
  if (uType < 0.5 || uType > 1.5) p.y -= 0.6;
  if (uType < 0.5) { // 蛾：慢慢拍翅
    float f = 0.55 + 0.45*abs(sin(uT*1.6+uPhase));
    float w1 = sdE(vec2(p.x/f, p.y), vec2(-0.45,0.05), vec2(0.42,0.3));
    float w2 = sdE(vec2(p.x/f, p.y), vec2(0.45,0.05), vec2(0.42,0.3));
    float b = sdE(p, vec2(0.0,0.0), vec2(0.08,0.28));
    float d = min(min(w1,w2), b);
    float px = fwidth(d); a = smoothstep(px,-px,d);
    col = mix(cBody*1.3, cRim, 0.35);
  } else if (uType < 1.5) { // 圓滾滾：慢慢跳
    float d = sdE(p, vec2(0.0,0.45), vec2(0.55,0.45));
    float px = fwidth(d); a = smoothstep(px,-px,d);
    col = cBody*1.4;
    float rim = smoothstep(-0.12, 0.0, d) * clamp(p.y-0.4, 0.0, 1.0);
    col = mix(col, cRim, rim*0.6);
    float e = min(sdC(p, vec2(-0.18,0.5), 0.055), sdC(p, vec2(0.2,0.5), 0.055));
    col = mix(col, vec3(0.03,0.02,0.02), smoothstep(0.01,-0.01,e));
  } else { // 螢火蟲：柔光，亮度緩慢呼吸（週期約 5 秒，幅度小）
    float r = length(p);
    float br = 0.75 + 0.25*sin(uT*1.2+uPhase);
    a = (exp(-r*r*18.0)*0.9 + smoothstep(0.09,0.05,r)) * br;
    col = cGlowC;
  }
  if (a <= 0.003) discard;
  gl_FragColor = vec4(col, a);
}`;

// ---------- 主角 ----------
const CREATURE = NOISE + SDF + /* glsl */`
varying vec2 vP; uniform float uT, uWalk, uGlow, uBlink; uniform vec3 cBody, cRim, cShade, cBlush, cEye, cGround;
void main(){
  vec2 p = vP;
  float ph = uWalk;
  float bob = abs(sin(ph))*0.06;
  float sq = 1.0 + 0.04*cos(ph*2.0);
  // 影子
  float sh = sdE(p, vec2(0.0,0.02), vec2(0.85,0.12));
  vec4 o = vec4(cGround*0.55, smoothstep(0.08,-0.08,sh)*0.6);
  // 腳
  float f1 = sdE(p, vec2(-0.32 + 0.12*sin(ph), 0.08 + 0.06*max(0.0, cos(ph))), vec2(0.17,0.10));
  float f2 = sdE(p, vec2(0.30 - 0.12*sin(ph), 0.08 + 0.06*max(0.0, -cos(ph))), vec2(0.17,0.10));
  float feet = min(f1,f2);
  float px = fwidth(feet);
  o = mix(o, vec4(cShade*0.8, 1.0), smoothstep(px,-px,feet));
  // 身體：糰子
  vec2 c = vec2(0.0, 0.72 + bob);
  float body = sdE(p, c, vec2(0.78*sq, 0.66/sq));
  body += 0.01*(vnoise(p*10.0)-0.5);
  px = fwidth(body);
  float ab = smoothstep(px,-px,body);
  vec3 col = mix(cShade, cBody, clamp((p.y - c.y + 0.5)*0.9 + (p.x+0.3)*0.25, 0.0, 1.0));
  vec2 n = normalize(vec2(dFdx(body), dFdy(body)) + 1e-6);
  float rim = max(0.0, dot(n, normalize(vec2(0.55,0.83)))) * smoothstep(-0.10, 0.0, body);
  col = mix(col, cRim, rim*0.75);
  col += vec3(0.16,0.10,0.05)*uGlow*smoothstep(0.0,-0.5,body);
  // 腮紅
  float bl = sdE(p, c+vec2(0.40,-0.10), vec2(0.13,0.07));
  col = mix(col, cBlush, smoothstep(0.03,-0.05,bl)*0.55);
  // 眼睛：半閉的弧線，偶爾慢慢眨
  vec2 e1 = c+vec2(0.12,0.06), e2 = c+vec2(0.48,0.08);
  float open = 1.0 - uBlink;
  float ey = 0.0;
  for (int i=0;i<2;i++){ vec2 e = i==0 ? e1 : e2; vec2 q = p-e;
    float arc = abs(length(q*vec2(1.0, 1.0/(0.35+0.65*open))) - 0.075) - 0.018;
    arc = max(arc, q.y*(0.6+0.4*open) - 0.004);
    ey = ey + smoothstep(0.012,-0.012,arc); }
  col = mix(col, cEye, clamp(ey,0.0,1.0)*0.9);
  o = mix(o, vec4(col,1.0), ab);
  if (o.a <= 0.003) discard;
  gl_FragColor = o;
}`;

// ---------- 音符光點 ----------
const SPARK = /* glsl */`
varying vec2 vP; uniform float uA; uniform vec3 cCol;
void main(){ float r = length(vP - vec2(0.0, 0.5)); float a = (exp(-r*r*10.0)*0.75 + smoothstep(0.14,0.08,r)*0.5)*uA; if (a<0.003) discard; gl_FragColor = vec4(cCol, a); }`;

// ---------- 前景草 ----------
const FORE = NOISE + /* glsl */`
varying vec2 vUv; uniform float uCam, uViewW, uViewH, uT; uniform vec3 cCol;
void main(){
  float wx = uCam*1.35 + vUv.x*uViewW; float wy = vUv.y*uViewH;
  float sway = 3.0*sin(uT*0.3 + wx*0.01);
  float h = 34.0 + 46.0*fbm1(wx*0.035) + 26.0*pow(n1((wx+sway)*0.21), 3.0);
  float px = uViewH/1000.0;
  float a = smoothstep(h+px, h-px, wy);
  if (a<=0.0) discard;
  gl_FragColor = vec4(cCol*(0.7+0.3*wy/h), a);
}`;

// ---------- 合成：暗角、靜態紙紋、整體壓暗 ----------
const POST = NOISE + /* glsl */`
varying vec2 vUv; uniform sampler2D tScene; uniform float uDim, uAspect;
void main(){
  vec3 col = texture2D(tScene, vUv).rgb;
  vec2 q = (vUv-0.5)*vec2(uAspect,1.0);
  col *= 1.0 - 0.35*smoothstep(0.35, 0.85, length(q));
  float paper = vnoise(gl_FragCoord.xy*0.35)*0.6 + vnoise(gl_FragCoord.xy*0.07)*0.4;
  col *= 0.95 + 0.07*paper;
  col *= vec3(1.0, 0.9, 0.46);   // 整體壓低藍色（睡前減少 melanopic 光）：平均顏色的藍色占比 ≤ 3000 K 黑體
  col *= uDim;
  col += (h21(gl_FragCoord.xy) - 0.5)/255.0;
  gl_FragColor = vec4(col, 1.0);
}`;

// 畫面整體亮度：15 分鐘起慢慢壓暗，35 分鐘後收到全黑
export function dimAt(t) {
  const a = 1 - 0.4 * smooth((t - 15 * 60) / (20 * 60));
  return a * (1 - settleAt(t));
}

export class Scene {
  constructor(canvas, { dpr = Math.min(window.devicePixelRatio || 1, 1.5) } = {}) {
    THREE.ColorManagement.enabled = false;
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: false, alpha: false, powerPreference: 'low-power' });
    this.renderer.outputColorSpace = THREE.LinearSRGBColorSpace;
    this.renderer.setPixelRatio(dpr);
    this.scene = new THREE.Scene();
    this.camera = new THREE.OrthographicCamera(0, 400, VIEW_H, 0, -10, 10);
    this.objMeshes = new Map(); this.critMeshes = new Map(); this.sparks = [];
    this.lastVoice = []; this.coreGlow = 0;
    this._build();
    this.resize();
  }

  _quadScreen(mat, order) {
    const m = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), mat);
    m.frustumCulled = false; m.renderOrder = order; this.scene.add(m); return m;
  }
  _quadLocal(mat, w, h, order) {
    // 局部座標：x∈[-w/2,w/2]、y∈[0,h]（底部中央為原點）
    const g = new THREE.PlaneGeometry(1, 1); g.translate(0, 0.5, 0);
    mat.uniforms.uHalf = { value: new THREE.Vector2(w / 2, h / 2) };
    const m = new THREE.Mesh(g, mat); m.renderOrder = order; m.frustumCulled = false;
    m.userData.size = [w, h];
    return m;
  }

  _build() {
    const U = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, { value: Array.isArray(v) ? v3(v) : v }]));
    this.skyU = U({ uT: 0, uAspect: 0.46, uCam: 0, uHor: HORIZON / VIEW_H, cTop: C.skyTop, cMid: C.skyMid, cGlow: C.glow, cMoon: C.moon });
    this._quadScreen(screenMat(SKY, this.skyU, { transparent: false }), 0);
    const ridge = (par, base, amp, freq, seed, kind, col, top, rim, order) => {
      const u = U({ uCam: 0, uPar: par, uBase: base, uAmp: amp, uFreq: freq, uSeed: seed, uKind: kind, uViewW: 400, uViewH: VIEW_H, cCol: col, cRim: rim, cTop: top });
      this._quadScreen(screenMat(RIDGE, u), order); return u;
    };
    const mixc = (a, b, k) => a.map((x, i) => x + (b[i] - x) * k);
    this.ridges = [
      ridge(0.06, HORIZON + 40, 150, 0.0045, 3.0, 0, mixc(C.far, C.glow, 0.15), mixc(C.far, C.glow, 0.35), mixc(C.far, C.rim, 0.25), 1),
      ridge(0.22, HORIZON + 10, 80, 0.008, 11.0, 0, C.mid, mixc(C.mid, C.glow, 0.25), mixc(C.mid, C.rim, 0.35), 2),
      ridge(0.5, HORIZON - 8, 0, 0, 23.0, 1, C.trees, mixc(C.trees, C.mid, 0.4), mixc(C.trees, C.rim, 0.4), 3),
    ];
    // 草坡：在地面之上疊兩層緩起伏，打破中景的空白
    this.rolls = [
      ridge(0.68, 322, 70, 0.0035, 41.0, 0, mixc(C.groundFar, C.ground, 0.4), mixc(C.groundFar, C.glow, 0.18), mixc(C.groundFar, C.rim, 0.35), 5),
      ridge(0.84, 268, 64, 0.003, 57.0, 0, mixc(C.ground, C.groundFar, 0.35), mixc(C.groundFar, C.rim, 0.12), mixc(C.ground, C.rim, 0.3), 6),
    ];
    this.groundU = U({ uCam: 0, uViewW: 400, uViewH: VIEW_H, uHor: HORIZON, uPath: PATH_Y - 8, cNear: C.ground, cFar: C.groundFar, cPath: C.path });
    this._quadScreen(screenMat(GROUND, this.groundU), 4);
    this.foreU = U({ uCam: 0, uViewW: 400, uViewH: VIEW_H, uT: 0, cCol: [0.022, 0.018, 0.014] });
    this._quadScreen(screenMat(FORE, this.foreU), 40);

    // 主角
    this.crU = U({ uT: 0, uWalk: 0, uGlow: 0, uBlink: 0, cBody: [0.600, 0.450, 0.380], cRim: [0.82, 0.64, 0.50], cShade: [0.245, 0.180, 0.165],
      cBlush: [0.62, 0.36, 0.32], cEye: [0.09, 0.06, 0.06], cGround: C.ground });
    this.creature = this._quadLocal(new THREE.ShaderMaterial({ vertexShader: VERT_LOCAL, fragmentShader: CREATURE, uniforms: this.crU, transparent: true, depthTest: false }), 2.0, 1.7, 20);
    this.creature.scale.set(36 * 2.0, 36 * 1.7, 1);
    this.creature.position.z = 0;
    this.scene.add(this.creature);

    this.post = new THREE.Scene();
    this.postCam = new THREE.Camera();
    this.postU = { tScene: { value: null }, uDim: { value: 1 }, uAspect: { value: 0.46 } };
    const pm = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), new THREE.ShaderMaterial({ vertexShader: VERT_SCREEN, fragmentShader: POST, uniforms: this.postU, depthTest: false }));
    pm.frustumCulled = false; this.post.add(pm);
  }

  resize(w = this.renderer.domElement.clientWidth || window.innerWidth, h = this.renderer.domElement.clientHeight || window.innerHeight) {
    this.renderer.setSize(w, h, false);
    this.viewW = VIEW_H * w / h;
    this.camera.right = this.viewW; this.camera.updateProjectionMatrix();
    const pr = this.renderer.getPixelRatio();
    if (this.rt) this.rt.dispose();
    this.rt = new THREE.WebGLRenderTarget(Math.round(w * pr), Math.round(h * pr), { depthBuffer: false });
    this.postU.tScene.value = this.rt.texture;
    this.postU.uAspect.value = w / h; this.skyU.uAspect.value = w / h;
    for (const u of [...this.ridges, ...this.rolls, this.groundU, this.foreU]) u.uViewW.value = this.viewW;
  }

  _objectMesh(o) {
    const side = (o.type === 0 || o.type === 7) ? -1 : o.side;   // 高的（樹、香蒲）只長在遠坡，免得擋住主角
    const fogSide = side < 0 ? FAR : NEAR;
    const pal = [
      [[0.070, 0.082, 0.060], [0.075, 0.050, 0.040]], // 樹
      [[0.075, 0.085, 0.058], [0.07, 0.05, 0.04]],    // 灌木
      [[0.07, 0.08, 0.05], [0.07, 0.075, 0.05]],      // 花叢
      [[0.08, 0.09, 0.055], [0.08, 0.09, 0.055]],     // 草叢
      [[0.12, 0.10, 0.10], [0.1, 0.08, 0.07]],        // 石頭
      [[0.085, 0.10, 0.06], [0.07, 0.08, 0.05]],      // 幼苗
      [[0.10, 0.08, 0.07], [0.20, 0.17, 0.13]],       // 蘑菇
      [[0.08, 0.085, 0.05], [0.07, 0.075, 0.045]],    // 香蒲
    ][o.type];
    const u = {
      uType: { value: o.type }, uVar: { value: o.var }, uFog: { value: fogSide.fog }, uT: { value: 0 }, uDark: { value: side < 0 ? 1.0 : 0.85 },
      uLit: { value: side < 0 ? 0.85 : 1.0 },
      cFog: { value: v3([0.15, 0.09, 0.09]) }, cRim: { value: v3(C.rim) },
      cBody: { value: v3(pal[0]) }, cStem: { value: v3(pal[1]) }, cFlower: { value: v3([0.30, 0.20, 0.20]) },
      cCap: { value: v3([0.32, 0.20, 0.12]) }, cStone: { value: v3([0.13, 0.105, 0.10]) },
    };
    const sizes = [[2.0, 2.0], [1.9, 1.0], [1.3, 1.0], [1.6, 1.0], [1.4, 0.6], [0.8, 1.0], [1.0, 0.6], [0.9, 1.6]];
    const unit = [64, 46, 40, 30, 40, 40, 34, 52][o.type] * o.size;
    const [w, h] = sizes[o.type];
    const m = this._quadLocal(new THREE.ShaderMaterial({ vertexShader: VERT_LOCAL, fragmentShader: OBJ, uniforms: u, transparent: true, depthTest: false }), w, h, side < 0 ? 10 : 30);
    const s = unit * fogSide.s;
    m.scale.set(s * w, s * h, 1);
    m.userData.y = fogSide.y + (side < 0 ? 0 : -14 * o.var);
    return m;
  }

  _critterMesh(c) {
    const glow = c.type === 2;
    const u = { uType: { value: c.type }, uT: { value: 0 }, uPhase: { value: c.phase }, cBody: { value: v3([0.12, 0.10, 0.09]) },
      cRim: { value: v3(C.rim) }, cGlowC: { value: v3([0.42, 0.36, 0.16]) } };
    const m = this._quadLocal(new THREE.ShaderMaterial({ vertexShader: VERT_LOCAL, fragmentShader: CRIT, uniforms: u, transparent: true, depthTest: false,
      blending: glow ? THREE.AdditiveBlending : THREE.NormalBlending }), glow ? 1.2 : 2.0, glow ? 1.2 : 1.2, glow ? 35 : 25);
    const s = [16, 26, 22][c.type];
    m.scale.set(s * (glow ? 1.2 : 2.0), s * 1.2, 1);
    return m;
  }

  // 畫出時刻 t 的畫面。x：生物世界位置；fx：近 8 秒內的放電事件（音符光點、身體微光）
  draw(t, x, world, fx = [], { blink = 0 } = {}) {
    const camX = x - CREATURE_FX * this.viewW;
    this.skyU.uT.value = t; this.skyU.uCam.value = camX;
    for (const u of [...this.ridges, ...this.rolls]) u.uCam.value = camX;
    this.groundU.uCam.value = camX;
    this.foreU.uCam.value = camX; this.foreU.uT.value = t;

    // 物件：進出畫面時建立／移除
    const pad = 120, x0 = camX - pad, x1 = camX + this.viewW + pad;
    const live = new Set();
    for (const o of world.objectsIn(x0, x1)) {
      let m = this.objMeshes.get(o);
      if (!m) { m = this._objectMesh(o); this.objMeshes.set(o, m); this.scene.add(m); }
      live.add(o);
      m.position.set(o.x - camX, m.userData.y, 0);
      m.material.uniforms.uT.value = t;
    }
    for (const [o, m] of this.objMeshes) if (!live.has(o)) { this.scene.remove(m); m.material.dispose(); m.geometry.dispose(); this.objMeshes.delete(o); }
    const liveC = new Set();
    for (const c of world.crittersIn(x0, x1)) {
      let m = this.critMeshes.get(c);
      if (!m) { m = this._critterMesh(c); this.critMeshes.set(c, m); this.scene.add(m); }
      liveC.add(c);
      // 小動物自己也慢慢移動
      let px = c.x - camX, py;
      if (c.type === 0) { px += 30 * Math.sin(t * 0.15 + c.phase); py = 270 + 70 * c.y + 14 * Math.sin(t * 0.4 + c.phase); }
      else if (c.type === 1) { px += 12 * Math.sin(t * 0.1 + c.phase); py = PATH_Y - 26 + 8 * Math.abs(Math.sin(t * 0.9 + c.phase)); }
      else { px += 24 * Math.sin(t * 0.12 + c.phase); py = 240 + 110 * c.y + 10 * Math.sin(t * 0.3 + c.phase); }
      m.position.set(px, py, 0);
      m.material.uniforms.uT.value = t;
    }
    for (const [c, m] of this.critMeshes) if (!liveC.has(c)) { this.scene.remove(m); m.material.dispose(); m.geometry.dispose(); this.critMeshes.delete(c); }

    // 主角
    const walk = x * 0.075;   // 每 84 單位走一個完整步伐週期
    this.creature.position.set(CREATURE_FX * this.viewW, PATH_Y - 10, 0);
    this.crU.uT.value = t; this.crU.uWalk.value = walk; this.crU.uBlink.value = blink;
    let glow = 0;
    for (const e of fx) if (e.kind === 'fire' && e.L === 1) { const a = t - e.t; if (a >= 0 && a < 3) glow = Math.max(glow, Math.exp(-a * 1.2) * smooth(a / 0.4)); }
    this.crU.uGlow.value = glow * 0.8;

    // 音符光點：Voice 放電時從頭頂慢慢升起、淡出
    const want = fx.filter(e => e.kind === 'fire' && e.L === 2 && t - e.t >= 0 && t - e.t < 6);
    while (this.sparks.length < want.length) {
      const u = { uA: { value: 0 }, cCol: { value: v3([0.5, 0.42, 0.28]) } };
      const m = this._quadLocal(new THREE.ShaderMaterial({ vertexShader: VERT_LOCAL, fragmentShader: SPARK, uniforms: u, transparent: true, depthTest: false, blending: THREE.AdditiveBlending }), 1, 1, 36);
      m.scale.set(22, 22, 1); this.scene.add(m); this.sparks.push(m);
    }
    const cols = [[0.50, 0.40, 0.26], [0.46, 0.40, 0.30], [0.52, 0.36, 0.30]];
    this.sparks.forEach((m, k) => {
      const e = want[k];
      if (!e) { m.visible = false; return; }
      const a = t - e.t; m.visible = true;
      m.position.set(CREATURE_FX * this.viewW + 6 + 10 * Math.sin(a * 0.8 + e.i * 2) + (e.i - 1) * 8, PATH_Y + 52 + a * 13, 0);
      m.material.uniforms.uA.value = smooth(a / 0.5) * (1 - smooth((a - 2) / 4)) * 0.8;
      m.material.uniforms.cCol.value.set(...cols[e.i]);
    });

    this.postU.uDim.value = dimAt(t);
    this.renderer.setRenderTarget(this.rt);
    this.renderer.render(this.scene, this.camera);
    this.renderer.setRenderTarget(null);
    this.renderer.render(this.post, this.postCam);
  }
}
