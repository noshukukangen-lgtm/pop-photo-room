// photo.js — 写真の見た目（シェーダー）と立体の形
import * as THREE from 'three';

const A = window.APP;
const { $, settings, photos, scene } = A;

const VERT = `
varying vec2 vUv;
varying vec3 vWorld;
varying vec3 vLocal;
void main(){
  vUv = uv;
  vLocal = position;
  vWorld = (modelMatrix * vec4(position, 1.0)).xyz;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}`;
const FRAG = `
uniform sampler2D map;
uniform sampler2D maskMap;
uniform sampler2D depthMap;
uniform float uCut, uThresh, uDepthCut, uRef, uOpacity, uShadow;
uniform vec3 uHand0, uHand1, uHandDir0, uHandDir1, uHandSide0, uHandSide1;
uniform float uHandR, uHandW, uHandLen, uTear;
uniform vec3 uBody;
uniform float uBodyR;
varying vec2 vUv;
varying vec3 vWorld;
varying vec3 vLocal;
// 手から前方へ伸びる楕円体の中で 1 未満になる値
//   前（指の向き）の長さ・横（親指〜小指の向き）の幅・厚み（手の甲〜手のひらの向き）を別々に決められる
float handShape(vec3 p, vec3 hand, vec3 dir, vec3 side){
  float a = max(uHandR, (uHandLen + uHandR) * 0.5);
  vec3 v = p - (hand + dir * (a - uHandR));
  float along = dot(v, dir);
  vec3 rest = v - along * dir;
  float s = dot(rest, side);
  float t = length(rest - s * side);
  return length(vec3(along / a, s / uHandW, t / uHandR));
}
void main(){
  if (uOpacity < 0.01) discard;
  // 段差で切り離す：奥行きが急に変わる所（腕と体の間・顔の縁と背景の間など）で、
  // 板がゴムのように引き伸ばされた三角形は描かない（斜めから見たとき縁が溶けて見えないように）
  if (uTear > 0.0){
    vec3 ex = dFdx(vLocal), ey = dFdy(vLocal);
    float det = ex.x * ey.y - ex.y * ey.x;
    if (abs(det) > 1e-6 * (dot(ex.xy, ex.xy) + dot(ey.xy, ey.xy))){
      float gx = (ex.z * ey.y - ex.y * ey.z) / det;
      float gy = (ex.x * ey.z - ex.z * ey.x) / det;
      if (gx * gx + gy * gy > uTear * uTear) discard;
    }
  }
  vec4 c = texture2D(map, vUv);
  if (uCut > 0.5){
    float a = texture2D(maskMap, vUv).r;
    if (a < uThresh) discard;
    if (uDepthCut > 0.001){
      float d = texture2D(depthMap, vUv).r;
      if (d < uDepthCut * uRef) discard;
    }
  }
  vec3 col = uShadow > 0.5 ? vec3(0.0) : c.rgb;
  float alpha = (uShadow > 0.5 ? 0.55 : 1.0) * uOpacity;
  // 自分の手（コントローラー）の周りは透明にして、本物の手が見えるようにする
  if (uHandR > 0.001){
    float q = min(handShape(vWorld, uHand0, uHandDir0, uHandSide0), handShape(vWorld, uHand1, uHandDir1, uHandSide1));
    if (q < 1.0) discard;
    alpha *= smoothstep(1.0, 1.0 + 0.04 / min(uHandR, uHandW), q);
  }
  // 自分の体の周り（頭の上から足もとまでの縦長の筒。上は丸い）は透明にして、写真に体がめり込まないようにする
  if (uBodyR > 0.001){
    float r = length(vWorld.xz - uBody.xz) / uBodyR;
    float up = max(0.0, vWorld.y - uBody.y) / uBodyR;
    float q = length(vec2(r, up));
    if (q < 1.0) discard;
    alpha *= smoothstep(1.0, 1.0 + 0.06 / uBodyR, q);
  }
  gl_FragColor = vec4(col, alpha);
  #include <colorspace_fragment>
}`;

// 手の位置はすべての写真で共通（毎フレーム更新）
A.FAR = new THREE.Vector3(9999, 9999, 9999);
const handU = A.handU = {
  uHand0: { value: A.FAR.clone() },
  uHand1: { value: A.FAR.clone() },
  uHandDir0: { value: new THREE.Vector3(0, 0, -1) },
  uHandDir1: { value: new THREE.Vector3(0, 0, -1) },
  uHandSide0: { value: new THREE.Vector3(1, 0, 0) },
  uHandSide1: { value: new THREE.Vector3(1, 0, 0) },
  uHandR: { value: settings.handHole },
  uHandW: { value: settings.handWide },
  uHandLen: { value: settings.handLen },
  uBody: { value: A.FAR.clone() },          // 体の筒の中心（x, z）と、てっぺんの高さ（y）
  uBodyR: { value: settings.bodyHole },
};

// 「段差で切り離す」の強さ → 切り離す傾き（0＝しない。強いほど、ゆるい段差でも切る）
const tearSlope = () => settings.tear > 0 ? 2 + (1 - settings.tear) * 10 : 0;

function makeMaterial(tex, ref, shadow){
  return new THREE.ShaderMaterial({
    uniforms: {
      map:      { value: tex.photo },
      maskMap:  { value: tex.mask },
      depthMap: { value: tex.depth },
      uCut:     { value: 0 },
      uThresh:  { value: settings.thresh },
      uDepthCut:{ value: settings.depthCut },
      uRef:     { value: ref },
      uOpacity: { value: 1 },
      uShadow:  { value: shadow ? 1 : 0 },
      uTear:    { value: tearSlope() },
      ...handU,
    },
    vertexShader: VERT,
    fragmentShader: FRAG,
    transparent: true,
    depthWrite: !shadow,
    side: shadow ? THREE.BackSide : THREE.FrontSide,
  });
}

A.setCut = (mesh, on) => {
  mesh.userData.cut = on;
  mesh.material.uniforms.uCut.value = on ? 1 : 0;
  mesh.userData.back.material.uniforms.uCut.value = on ? 1 : 0;
};

// 顔の範囲（写真の幅・高さに対する割合の楕円）ごとに、格子の上で「顔らしさ」0〜1 を作る
function headMaps(u){
  if (u.headMapsFor === u.heads) return u.headMaps;
  const out = [], { gw, gh } = u;
  for (const hd of u.heads || []){
    if (!(hd.rx > 0 && hd.ry > 0)) continue;
    const x0 = Math.max(0, Math.floor((hd.cx - hd.rx * 1.2) * gw)), x1 = Math.min(gw - 1, Math.ceil((hd.cx + hd.rx * 1.2) * gw));
    const y0 = Math.max(0, Math.floor((hd.cy - hd.ry * 1.2) * gh)), y1 = Math.min(gh - 1, Math.ceil((hd.cy + hd.ry * 1.2) * gh));
    if (x1 - x0 < 2 || y1 - y0 < 2) continue;
    const W = x1 - x0 + 1, Hh = y1 - y0 + 1, map = new Float32Array(W * Hh);
    for (let y = 0; y < Hh; y++) for (let x = 0; x < W; x++){
      const q = Math.hypot(((x0 + x + 0.5) / gw - hd.cx) / hd.rx, ((y0 + y + 0.5) / gh - hd.cy) / hd.ry);
      const t = Math.min(1, Math.max(0, (q - 0.7) / 0.45));
      map[y * W + x] = 1 - t * t * (3 - 2 * t);
    }
    out.push({ x0, y0, W, H: Hh, map });
  }
  u.headMaps = out; u.headMapsFor = u.heads;
  return out;
}

// 顔の範囲だけ、ふくらみ（風船の形）を平らにして（平均の厚みは残す）、奥行きAIの凹凸を強める
//   横顔では鼻・口・あごが切り抜きの縁にあってふくらまず、頰や耳ばかりふくらんで鼻が埋もれるので
const FACE_RELIEF = 0.85;   // 「顔の形をAIに合わせる」が 100% のとき、凹凸を何倍強めるか（+85%）
function faceShape(u){
  const k = settings.faceFit;
  if (!(k > 0) || u.isVideo || u.video || !u.heads || !u.heads.length) return [u.P, u.B];
  const maps = headMaps(u);
  if (!maps.length) return [u.P, u.B];
  const P = u.P.slice(), B = u.B.slice(), M = u.M, gw = u.gw;
  for (const hm of maps){
    let tot = 0, dh = 0, bh = 0;
    const wts = new Float32Array(hm.W * hm.H);
    for (let y = 0; y < hm.H; y++) for (let x = 0; x < hm.W; x++){
      const i = (hm.y0 + y) * gw + hm.x0 + x, j = y * hm.W + x;
      const w = hm.map[j] * Math.min(1, Math.max(0, (M[i] - 0.3) / 0.4));   // 人の中だけ
      wts[j] = w; tot += w; dh += w * u.P[i]; bh += w * u.B[i];
    }
    if (tot < 20) continue;
    dh /= tot; bh /= tot;
    for (let y = 0; y < hm.H; y++) for (let x = 0; x < hm.W; x++){
      const i = (hm.y0 + y) * gw + hm.x0 + x, w = wts[y * hm.W + x] * k;
      if (w <= 0) continue;
      B[i] = B[i] * (1 - w) + bh * w;
      P[i] = P[i] + (P[i] - dh) * w * FACE_RELIEF;
    }
  }
  return [P, B];
}

// 奥行き（飛び出し量・凹凸・なめらかさ・ふくらみ）を形に反映
A.applyGeometry = mesh => {
  const u = mesh.userData;
  if (u.smoothR !== settings.smooth){
    u.P = A.smoothDepth(u.G, u.M, u.gw, u.gh, settings.smooth);
    u.smoothR = settings.smooth;
  }
  const { gw, gh, ref } = u;
  const [P, B] = faceShape(u);
  const geo = mesh.geometry, pos = geo.attributes.position, uv = geo.attributes.uv;
  const scale = settings.depth, relief = settings.relief, inflate = settings.inflate;
  for (let i = 0; i < pos.count; i++){
    const fx = uv.getX(i) * (gw-1), fy = (1 - uv.getY(i)) * (gh-1);
    const x0 = Math.floor(fx), y0 = Math.floor(fy);
    const x1 = Math.min(x0+1, gw-1), y1 = Math.min(y0+1, gh-1);
    const ax = fx - x0, ay = fy - y0;
    const d = P[y0*gw+x0]*(1-ax)*(1-ay) + P[y0*gw+x1]*ax*(1-ay) + P[y1*gw+x0]*(1-ax)*ay + P[y1*gw+x1]*ax*ay;
    const b = B[y0*gw+x0]*(1-ax)*(1-ay) + B[y0*gw+x1]*ax*(1-ay) + B[y1*gw+x0]*(1-ax)*ay + B[y1*gw+x1]*ax*ay;
    // 全体は ref の位置まで飛び出し、その周りの凹凸だけ relief 倍にする。さらに人物の厚みをふくらませる
    pos.setZ(i, scale * (ref + (d - ref) * relief) + inflate * b);
  }
  pos.needsUpdate = true;
  geo.computeBoundingBox();
  geo.computeBoundingSphere();
};

// しきい値・後ろを削る・裏側 を反映
A.applyLook = () => {
  handU.uHandR.value = settings.handHole;
  handU.uHandW.value = settings.handWide;
  handU.uHandLen.value = settings.handLen;
  handU.uBodyR.value = settings.bodyHole;
  for (const m of photos){
    for (const mat of [m.material, m.userData.back.material]){
      mat.uniforms.uThresh.value = settings.thresh;
      mat.uniforms.uDepthCut.value = settings.depthCut;
      mat.uniforms.uTear.value = tearSlope();
    }
    m.material.side = settings.back === 'show' ? THREE.DoubleSide : THREE.FrontSide;
    m.userData.back.visible = settings.back === 'shadow';
  }
};

// 読み込んだデータから、立体の写真を作って部屋に置く
A.buildPhotoMesh = d => {
  const { G, M, gw, gh, maskCanvas } = d;
  const aspect = d.width / d.height;
  const ref = A.medianMasked(G, M);

  // 奥行きテクスチャ（「人物の後ろを削る」用）
  const dd = new Uint8Array(gw*gh*4);
  for (let y = 0; y < gh; y++) for (let x = 0; x < gw; x++){
    const v = Math.round(G[(gh-1-y)*gw + x] * 255), o = (y*gw + x) * 4;
    dd[o] = dd[o+1] = dd[o+2] = v; dd[o+3] = 255;
  }
  const depthTex = new THREE.DataTexture(dd, gw, gh, THREE.RGBAFormat);
  depthTex.magFilter = depthTex.minFilter = THREE.LinearFilter;
  depthTex.needsUpdate = true;

  const tex = { photo: A.toTexture(A.drawPhoto(d.src)), mask: A.toTexture(maskCanvas, false), depth: depthTex };
  // すぐGPUに送っておく（元の大きな画像は、保存が済んだら手放してメモリを空ける）
  A.renderer.initTexture(tex.photo);
  A.renderer.initTexture(tex.mask);

  const h = 0.6, w = h * aspect;
  const segX = aspect >= 1 ? 256 : Math.max(2, Math.round(256*aspect));
  const segY = aspect >= 1 ? Math.max(2, Math.round(256/aspect)) : 256;
  const geo = new THREE.PlaneGeometry(w, h, segX, segY);

  const mesh = new THREE.Mesh(geo, makeMaterial(tex, ref, false));
  const back = new THREE.Mesh(geo, makeMaterial(tex, ref, true));
  back.raycast = () => {};       // 裏の影はつかめないようにする
  mesh.add(back);
  const B = A.computeBulge(M, gw, gh, h);
  // 顔の範囲：Colabで作ったPNGに書いてあればそれを使う（横顔も分かる）。なければ face.js が見つけて入れる
  const heads = d.heads || (d.saved && d.saved.heads) || null;
  Object.assign(mesh.userData, { heads, headsColab: !!heads, isVideo: !!d.videoFile });
  Object.assign(mesh.userData, { back, G, M, B, gw, gh, ref, smoothR: null, layout: A.personLayout(M, gw, gh, w, h),
                                 texImgs: [tex.photo.image, tex.mask.image] });

  A.applyGeometry(mesh);
  A.setCut(mesh, $('cutDefault').checked);

  scene.add(mesh);
  photos.push(mesh);
  A.arrangeAround();   // VRに入ったときにもう一度、自分の位置に合わせて並べ直す
  A.applyLook();
  A.drawPanel();
};

// GPUに送り終わった元の画像（大きなcanvas）を手放す。写真1枚あたり数十〜百MB以上の節約になる
A.releaseTexImages = m => {
  for (const im of m.userData.texImgs || []){
    if (im && im.getContext){ im.width = 1; im.height = 1; }
  }
  m.userData.texImgs = null;
};
