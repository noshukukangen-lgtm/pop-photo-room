// occlude.js — 現実の物で写真を隠す（Quest 3 の Depth API）
//   Quest 3 が毎フレーム測っている「目の前の物までの距離」を受け取り、写真より手前にある現実の物
//   （自分の体・足・家族・ペット・家具など）の所では、写真を描かないようにする。
//   手は距離の測定が粗いので、手の形のくり抜き（handcut.js）と組み合わせて使う。
//   調整パネル「手・表示」の「現実の物で隠す」：ON／確認表示（距離を色で重ねて見せる）／OFF
//
//   メモ：
//   ・three.js（0.164）にも同じ仕組みがあるが、写真を描く前に画面がまっさらにされて効果が消える。
//     そのため three.js には「距離の測定はない」と見せておき、ここで写真と同じ描画の中で書き込む
//   ・Quest の距離の画像は「奥行き（0〜1）」の画像。読み取りの設定をしないと、読んでも 0 しか返らないので、
//     受け取るたびに「そのまま読む」設定をする
//   ・それでも読めない形式（整数の画像）だったときは、自動で整数用の読み方に切り替える
//   ・奥行きの比較を切る（depthTest: false）と、奥行きの書き込みまで止まってしまう（WebGL の決まり）。
//     そのため比較はするが「常に通す」（AlwaysDepth）にして、必ず書き込む
import * as THREE from 'three';

const A = window.APP;
const { renderer, scene, settings, camera } = A;
const gl = renderer.getContext();

// ---------- VRに入るとき「距離の測定（depth-sensing）」も使わせてもらう ----------
if (navigator.xr && navigator.xr.requestSession){
  const orig = navigator.xr.requestSession.bind(navigator.xr);
  navigator.xr.requestSession = async (mode, init = {}) => {
    if (mode !== 'immersive-ar') return orig(mode, init);
    const withDepth = {
      ...init,
      optionalFeatures: [...new Set([...(init.optionalFeatures || []), 'depth-sensing'])],
      depthSensing: {
        usagePreference: ['gpu-optimized'],
        dataFormatPreference: ['float32', 'unsigned-short', 'luminance-alpha'],
      },
    };
    try { return await orig(mode, withDepth); }
    catch (e) {
      A.note('距離の測定を使わずにVRに入ります（' + (e.message || e) + '）');
      return orig(mode, init);
    }
  };
}

// ---------- 距離を「奥行き」として書き込む、見えない板 ----------
const VERT = `
void main(){
  gl_Position = vec4(position.xy, 0.0, 1.0);
}`;
// 共通：距離（m）→ 奥行き、確認表示の色
const COMMON = `
uniform float depthWidth, depthHeight, uNear, uFar, uBias, uDebug, uRawToM;
float toLin(float d){ return uNear * uFar / (uFar - d * (uFar - uNear)); }
float toDepth(float z){ return (uFar - uNear * uFar / z) / (uFar - uNear); }
vec3 distColor(float m){   // 近い：赤 → 1.5m：黄緑 → 遠い：青
  return clamp(vec3(1.6 - m, 1.0 - abs(m - 1.5) * 0.8, m / 3.0 - 0.2), 0.0, 1.0);
}
void put(float m, bool ok){
  if (!ok){
    gl_FragDepth = 1.0;
    gl_FragColor = vec4(1.0, 0.0, 1.0, uDebug * 0.35);   // 確認表示：読めなかった所は紫
    return;
  }
  // 壁に貼った写真が壁にちらついて隠れないよう、現実の物を少しだけ奥にずらす（ゆとり）
  gl_FragDepth = clamp(toDepth(m + uBias), 0.0, 1.0);
  gl_FragColor = vec4(distColor(m), uDebug * 0.45);
}
vec3 coordOf(){
  vec2 c = vec2(gl_FragCoord.x / depthWidth, gl_FragCoord.y / depthHeight);
  return c.x >= 1.0 ? vec3(c.x - 1.0, c.y, 1.0) : vec3(c.x, c.y, 0.0);
}`;
// 奥行き（0〜1）の画像として読む
const FRAG_F = `
precision highp sampler2DArray;
uniform sampler2DArray depthTex;
${COMMON}
void main(){
  float d = texture(depthTex, coordOf()).r;
  bool ok = d > 0.0 && d < 0.9999;
  put(ok ? toLin(d) : 0.0, ok);
}`;
// 整数の画像として読む（値 × rawValueToMeters ＝ 距離 m）
const FRAG_U = `
precision highp usampler2DArray;
uniform highp usampler2DArray depthTex;
${COMMON}
void main(){
  float m = float(texture(depthTex, coordOf()).r) * uRawToM;
  put(m, m > 0.0);
}`;

const depthTexture = new THREE.Texture();
const uniforms = {
  depthTex: { value: depthTexture },
  depthWidth: { value: 1 }, depthHeight: { value: 1 },
  uNear: { value: 0.1 }, uFar: { value: 1000 }, uBias: { value: 0.06 },
  uDebug: { value: 0 }, uRawToM: { value: 0.001 },
};
const makeMat = frag => new THREE.ShaderMaterial({
  vertexShader: VERT, fragmentShader: frag, uniforms,
  colorWrite: false, depthWrite: true,
  depthTest: true, depthFunc: THREE.AlwaysDepth,   // 比較は「常に通す」：必ず奥行きを書き込む
});
const matF = makeMat(FRAG_F), matU = makeMat(FRAG_U);
const mesh = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), matF);
mesh.renderOrder = -100;      // 何よりも先に描く
mesh.frustumCulled = false;
mesh.raycast = () => {};
mesh.visible = false;
scene.add(mesh);

// ---------- VRに入ったとき：距離の測定が使えるかを調べ、three.js には見せないようにする ----------
let depthOn = false, told = {}, ownBinding = null, checkErr = 0;
const prepped = new WeakSet();
function tellOnce(key, msg){ if (!told[key]){ told[key] = true; A.note(msg); } }
renderer.xr.addEventListener('sessionstart', () => {
  told = {}; ownBinding = null; checkErr = 0;
  mesh.material = matF;
  const session = renderer.xr.getSession();
  const feats = session && session.enabledFeatures ? [...session.enabledFeatures] : null;
  depthOn = !!(feats && feats.includes('depth-sensing'));
  A.note(`距離の測定：${depthOn ? '許可された' : feats ? '許可されなかった' : '確認できない'}` +
         `（使い方 ${session.depthUsage || '-'}・形式 ${session.depthDataFormat || '-'}）`);
  if (depthOn){
    try {
      Object.defineProperty(session, 'enabledFeatures', { value: feats.filter(f => f !== 'depth-sensing'), configurable: true });
    } catch (e) { A.note('three.js の距離の処理を止められませんでした：' + (e.message || e)); }
  }
});

// 距離の画像を「そのまま読む」設定にする（初めて受け取った画像ごとに1回）
function prepTexture(t){
  if (prepped.has(t)) return;
  prepped.add(t);
  const prev = gl.getParameter(gl.TEXTURE_BINDING_2D_ARRAY);
  gl.bindTexture(gl.TEXTURE_2D_ARRAY, t);
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_COMPARE_MODE, gl.NONE);
  gl.bindTexture(gl.TEXTURE_2D_ARRAY, prev);
}

function update(){
  // 1つ前のフレームで読み方が合わなかった（整数の画像だった）ら、整数用の読み方に切り替える
  if (checkErr === 1){
    checkErr = 2;
    const e = gl.getError();
    if (e === gl.INVALID_OPERATION && mesh.material === matF){
      mesh.material = matU;
      A.note('距離の画像は整数の形式でした。読み方を切り替えます');
    }
  }
  mesh.visible = false;
  if (!renderer.xr.isPresenting || settings.occlude === 'off') return;
  if (!depthOn){ tellOnce('no', '現実の物で隠す：この機器・ブラウザでは使えません'); return; }
  const session = renderer.xr.getSession();
  if (session.depthUsage && session.depthUsage !== 'gpu-optimized'){ tellOnce('usage', '現実の物で隠す：この形式（' + session.depthUsage + '）には未対応です'); return; }
  const frame = renderer.xr.getFrame && renderer.xr.getFrame();
  const ref = renderer.xr.getReferenceSpace();
  if (!frame || !ref) return;
  const pose = frame.getViewerPose(ref);
  if (!pose || !pose.views.length) return;
  let binding = renderer.xr.getBinding ? renderer.xr.getBinding() : null;
  if (!binding){
    try { ownBinding = ownBinding || new XRWebGLBinding(session, renderer.getContext()); } catch (e) { return; }
    binding = ownBinding;
  }
  let info = null;
  try { info = binding.getDepthInformation(pose.views[0]); }
  catch (e) { tellOnce('err', '距離の画像を受け取れません：' + (e.message || e)); return; }
  if (!info || !info.texture || info.isValid === false){ tellOnce('wait', '距離の画像を待っています…'); return; }
  tellOnce('info', `距離の画像：種類 ${info.textureType || '-'}・${info.width || '?'}×${info.height || '?'}` +
                   `・近 ${info.depthNear}・遠 ${info.depthFar}・換算 ${info.rawValueToMeters}`);
  if (info.textureType && info.textureType !== 'texture-array'){
    tellOnce('type', '現実の物で隠す：この距離の画像の種類（' + info.textureType + '）には未対応です');
    return;
  }

  prepTexture(info.texture);
  renderer.properties.get(depthTexture).__webglTexture = info.texture;

  // 距離の画像と同じ「近い所・遠い所」の決まりで描く（遠い所が無限のときは 1000m。見た目の違いはない）
  const near = info.depthNear > 0 ? info.depthNear : 0.1;
  const far = isFinite(info.depthFar) && info.depthFar > near ? info.depthFar : 1000;
  if (Math.abs(camera.near - near) > 1e-6 || Math.abs(camera.far - far) > 1e-3){
    camera.near = near;
    camera.far = far;
    camera.updateProjectionMatrix();
  }
  const debug = settings.occlude === 'debug';
  uniforms.uNear.value = near;
  uniforms.uFar.value = far;
  uniforms.uBias.value = settings.occBias ?? 0.06;
  uniforms.uDebug.value = debug ? 1 : 0;
  uniforms.uRawToM.value = info.rawValueToMeters > 0 ? info.rawValueToMeters : 0.001;
  for (const m of [matF, matU]){
    if (m.colorWrite !== debug){ m.colorWrite = debug; m.needsUpdate = true; }
  }
  const vp = renderer.xr.getCamera().cameras[0];
  if (vp && vp.viewport){
    uniforms.depthWidth.value = vp.viewport.z;
    uniforms.depthHeight.value = vp.viewport.w;
  }
  mesh.visible = true;
  if (checkErr === 0){ gl.getError(); checkErr = 1; }   // 前のエラーを消してから、このフレームを描いて確かめる
  tellOnce('ok', '現実の物で隠す：使えます');
}

const origRender = renderer.render.bind(renderer);
renderer.render = (s, cam) => { update(); origRender(s, cam); };

// VRを出たら、近い所・遠い所の決まりを元に戻す
renderer.xr.addEventListener('sessionend', () => {
  depthOn = false;
  camera.near = 0.01; camera.far = 50; camera.updateProjectionMatrix();
});
