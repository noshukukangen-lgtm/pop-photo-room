// occlude.js — 現実の物で写真を隠す（Quest 3 の Depth API）
//   Quest 3 が毎フレーム測っている「目の前の物までの距離」を受け取り、写真より手前にある現実の物
//   （自分の体・足・家族・ペット・家具など）の所では、写真を描かないようにする。
//   手は距離の測定が粗いので、手の形のくり抜き（handcut.js）と組み合わせて使う。
//   調整パネル「手・表示」の「現実の物で隠す」：
//     なめらか：写真の1点ごとに、距離カメラから見た位置を計算して距離の画像を読み、縁をやわらかく透かす
//     なめらか（画面）：画面の位置のまま距離の画像を読み、縁をやわらかく透かす（距離カメラの向きを使わない）
//     くっきり：距離を奥行きとして書き込んで、写真をばっさり切る（画面の位置のまま読む）
//     確認表示：距離を色で重ねて見せる（近い：赤 → 遠い：青、読めない所：紫）
//     OFF
//   ・VR180の動画が出ている間は、設定に関係なく隠さない（VR180をしまうと元の設定で隠す）
//
//   メモ：
//   ・three.js（0.164）にも同じ仕組みがあるが、写真を描く前に画面がまっさらにされて効果が消える。
//     そのため three.js には「距離の測定はない」と見せておき、ここで描く
//   ・Quest の距離の画像は「奥行き（0〜1）」の画像。読み取りの設定をしないと 0 しか返らないので、受け取るたびに設定する
//   ・奥行きの比較を切ると奥行きの書き込みまで止まる（WebGL の決まり）ので、「常に通す」で書き込む
//   ・three.js は「この画像はもう付けてある」と覚えていて、同じ画像なら付け直さない。ところが Quest のブラウザが
//     フレームの合間に付け替えるので、付いていない（中身 0 の）画像を読んでしまい、全部「読めない」（紫）になっていた。
//     手のひらのボタンを描くと three.js の覚えが変わって付け直されるので、そのときだけ効いていた。
//     そのため毎フレーム、three.js の覚えを空にして必ず付け直させる
//   ・距離の画像は、目とは別の「距離カメラ」から撮られている可能性がある。そのため「なめらか」では、
//     写真の点の3D位置を距離カメラの向き・視野（projectionMatrix・transform）で写して読む。
//     どちらが合っているか実機で比べられるように、画面の位置のまま読む「なめらか（画面）」も残す
//   ・距離の画像は「10cmより近い所は測らない」決まりだが、画面の描き方（目から1cmより近い所を切る）はそのまま
//   ・「自分の体の周りを透明」の筒は、顔の前までは届かないようにする（「顔の前も透明」ON で前と同じ）
import * as THREE from 'three';

const A = window.APP;
const { renderer, scene, settings, camera, photos } = A;
const gl = renderer.getContext();
const SOFT = 0.04;
let lastVR180 = false;   // なめらかに透かす幅（m）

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

// =====================================================================
// くっきり：距離を「奥行き」として書き込む、見えない板（確認表示もこれで色を出す）
// =====================================================================
const VERT = `
void main(){
  gl_Position = vec4(position.xy, 0.0, 1.0);
}`;
const COMMON = `
uniform float depthWidth, depthHeight, uNear, uFar, uCamNear, uCamFar, uBias, uDebug, uRawToM;
float toLin(float d){ return uNear * uFar / (uFar - d * (uFar - uNear)); }                 // 距離の画像の値 → m
float toDepth(float z){ return (uCamFar - uCamNear * uCamFar / z) / (uCamFar - uCamNear); } // m → 画面の奥行き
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
  uNear: { value: 0.1 }, uFar: { value: 1000 },
  uCamNear: { value: camera.near }, uCamFar: { value: camera.far },
  uBias: { value: 0.06 }, uDebug: { value: 0 }, uRawToM: { value: 0.001 },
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

// =====================================================================
// なめらか：写真の1点ごとに、その点の現実の距離を4点読んで混ぜ、手前に現実の物があれば少しずつ透かす
// =====================================================================
const occU = {
  occTex: { value: depthTexture },
  occOn: { value: 0 },
  occW: { value: 1 }, occH: { value: 1 },
  occSize: { value: new THREE.Vector2(1, 1) },
  occNear: { value: 0.1 }, occFar: { value: 1000 },
  occCamNear: { value: camera.near }, occCamFar: { value: camera.far },
  occBias: { value: 0.06 }, occSoft: { value: SOFT },
  occUseVP: { value: 0 },
  occVP0: { value: new THREE.Matrix4() }, occVP1: { value: new THREE.Matrix4() },
  occLayer0: { value: 0 }, occLayer1: { value: 1 },
};
const OCC_FN = `
precision highp sampler2DArray;
uniform sampler2DArray occTex;
uniform float occOn, occW, occH, occNear, occFar, occCamNear, occCamFar, occBias, occSoft, occUseVP, occLayer0, occLayer1;
uniform vec2 occSize;
uniform mat4 occVP0, occVP1;
float occLin(float d){ return occNear * occFar / (occFar - d * (occFar - occNear)); }               // 距離の画像の値 → m
float occCamLin(float d){ return occCamNear * occCamFar / (occCamFar - d * (occCamFar - occCamNear)); } // 画面の奥行き → m
// 距離の画像の1点：その点の現実の物が、写真より奥なら 1（見える）、手前なら 0（隠す）
float occTap(ivec2 p, int layer, float zp){
  p = clamp(p, ivec2(0), ivec2(occSize) - 1);
  float d = texelFetch(occTex, ivec3(p, layer), 0).r;
  if (d <= 0.0 || d >= 0.9999) return 1.0;            // 測れなかった所は隠さない
  return smoothstep(-occSoft, occSoft, occLin(d) + occBias - zp);
}
float occVis(){
  if (occOn < 0.5) return 1.0;
  bool right = gl_FragCoord.x >= occW;                 // 右目の描画か
  vec2 uv; float zp; int layer;
  if (occUseVP > 0.5){
    // 写真の点の3D位置を、距離カメラの向き・視野で写す
    vec4 ds = (right ? occVP1 : occVP0) * vec4(vWorld, 1.0);
    if (ds.w <= 0.0) return 1.0;                        // 距離カメラの後ろ
    uv = ds.xy / ds.w * 0.5 + 0.5;
    if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) return 1.0;   // 距離カメラの視野の外
    zp = ds.w;                                          // 距離カメラから見た、この点までの距離（m）
    layer = int(right ? occLayer1 : occLayer0);
  } else {
    uv = vec2(gl_FragCoord.x / occW, gl_FragCoord.y / occH);
    if (right) uv.x -= 1.0;
    zp = occCamLin(gl_FragCoord.z);
    layer = right ? 1 : 0;
  }
  vec2 p = uv * occSize - 0.5;
  vec2 f = fract(p);
  ivec2 i0 = ivec2(floor(p));
  float a = occTap(i0, layer, zp), b = occTap(i0 + ivec2(1, 0), layer, zp);
  float e = occTap(i0 + ivec2(0, 1), layer, zp), g = occTap(i0 + ivec2(1, 1), layer, zp);
  return mix(mix(a, b, f.x), mix(e, g, f.x), f.y);     // 4点をなめらかに混ぜる（ギザギザを消す）
}
`;
const OCC_FROM = 'gl_FragColor = vec4(col, alpha);';
const OCC_TO = 'alpha *= occVis();\n  if (alpha < 0.01) discard;\n  gl_FragColor = vec4(col, alpha);';
function patch(mat){
  if (!mat || !mat.uniforms || mat.userData.occ) return;
  if (!mat.fragmentShader.includes(OCC_FROM)) return;
  mat.fragmentShader = mat.fragmentShader.replace('void main(){', OCC_FN + 'void main(){').replace(OCC_FROM, OCC_TO);
  Object.assign(mat.uniforms, occU);
  mat.userData.occ = true;
  mat.needsUpdate = true;
}

// ---------- VRに入ったとき：距離の測定が使えるかを調べ、three.js には見せないようにする ----------
let depthOn = false, told = {}, ownBinding = null, checkErr = 0, tries = 0, lostAt = 0;
const prepped = new WeakSet();
function tellOnce(key, msg){ if (!told[key]){ told[key] = true; A.note(msg); } }
renderer.xr.addEventListener('sessionstart', () => {
  told = {}; ownBinding = null; checkErr = 0; tries = 0; lostAt = 0;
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

// three.js の「どの画像を付けてあるか」の覚えを空にする（次に描くとき、必ず付け直させる）
const MAX_UNITS = renderer.capabilities.maxTextures || 16;
function forgetTextureBindings(){
  const st = renderer.state;
  for (let u = 0; u < MAX_UNITS; u++) st.bindTexture(gl.TEXTURE_2D_ARRAY, null, gl.TEXTURE0 + u);
}

// 「自分の体の周りを透明」の筒を、顔の前まで届かないように下げる（xr.js が毎フレーム決めた位置を直す）
//   筒のてっぺんは丸く「半径」の分だけ上にふくらむので、その分も下げて、あごの下で止まるようにする
function lowerBodyHole(){
  if (!renderer.xr.isPresenting || settings.bodyFace === 'on') return;
  const b = A.handU && A.handU.uBody && A.handU.uBody.value;
  if (!b || b.x > 9000) return;                    // 使っていない（遠くに置いてある）
  b.y -= 0.12 + 0.12 + (settings.bodyHole || 0);   // 目の上12cm → 目の下12cm（あご）から、さらに半径の分
}

// 距離カメラの「写し方」（視野 × 向きの逆）を作る。projectionMatrix・transform が無い機器では null
const vpTmp = new THREE.Matrix4();
function depthVP(info, out){
  if (!info || !info.projectionMatrix || !info.transform) return null;
  out.fromArray(info.projectionMatrix);
  vpTmp.fromArray(info.transform.inverse.matrix);
  return out.multiply(vpTmp);
}

function update(){
  lowerBodyHole();
  // 1つ前のフレームでエラーが出たら、読み方（ふつう／整数）が合っていないのかもしれないので、もう片方を試す。
  //   エラーは動画など別の部品が出したものかもしれない。両方で出たら読み方のせいではないので、少し待って確かめ直し、
  //   それでも決まらなければ、Quest でふだん使われる「ふつう」の読み方にする
  //   （前は1回のエラーで整数用に決めてしまい、VRを出るまで隠れなくなることがあった）
  if (checkErr === 1){
    const bad = gl.getError() === gl.INVALID_OPERATION;
    if (!bad){
      checkErr = 2;
      if (mesh.material === matU) A.note('距離の画像は整数の形式でした（なめらかは使えないので、くっきりで隠します）');
    } else {
      mesh.material = mesh.material === matF ? matU : matF;
      checkErr = ++tries >= 12 ? 2 : 0;
      if (checkErr === 2){ mesh.material = matF; A.note('距離の画像の形式を確かめきれなかったので、ふつうの読み方で隠します'); }
    }
  }
  mesh.visible = false;
  occU.occOn.value = 0;
  for (const m of photos){ patch(m.material); if (m.userData.back) patch(m.userData.back.material); }

  // VR180の動画が出ている間は、設定に関係なく隠さない（設定は変えないので、VR180をしまえば元どおり隠す）
  const vr180 = !!(A.vr180Shown && A.vr180Shown());
  if (vr180 !== lastVR180){
    lastVR180 = vr180;
    if ((settings.occlude !== 'off' || settings.handCut !== 'off') && renderer.xr.isPresenting)
      A.note(vr180 ? 'VR180を見ている間は「現実の物で隠す」「素手をくり抜く」を止めます' : '「現実の物で隠す」「素手をくり抜く」を元に戻しました');
  }
  const mode = vr180 ? 'off' : settings.occlude;
  if (!renderer.xr.isPresenting || mode === 'off') return;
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
  let info = null, info1 = null;
  try {
    info = binding.getDepthInformation(pose.views[0]);
    if (pose.views[1]) info1 = binding.getDepthInformation(pose.views[1]);
  } catch (e) { tellOnce('err', '距離の画像を受け取れません：' + (e.message || e)); return; }
  if (!info || !info.texture || info.isValid === false){
    tellOnce('wait', '距離の画像を待っています…');
    const now = performance.now();
    if (!lostAt) lostAt = now;
    else if (now - lostAt > 5000) tellOnce('lost', '現実の物で隠す：Quest から距離の画像が5秒以上届いていません（VRに入り直すと直ることがあります）');
    return;
  }
  if (lostAt && told.lost){ told.lost = false; A.note('距離の画像がまた届くようになりました'); }
  lostAt = 0;
  tellOnce('info', `距離の画像：種類 ${info.textureType || '-'}・${info.width || '?'}×${info.height || '?'}` +
                   `・近 ${info.depthNear}・遠 ${info.depthFar}・換算 ${info.rawValueToMeters}` +
                   `・距離カメラの向き ${info.projectionMatrix && info.transform ? 'あり' : 'なし'}`);
  if (info.textureType && info.textureType !== 'texture-array'){
    tellOnce('type', '現実の物で隠す：この距離の画像の種類（' + info.textureType + '）には未対応です');
    return;
  }

  prepTexture(info.texture);
  renderer.properties.get(depthTexture).__webglTexture = info.texture;
  forgetTextureBindings();   // 必ず付け直させる（付いていない画像を読んで「紫一色」になるのを防ぐ）

  // 距離の画像の「近い所・遠い所」の決まり（遠い所が無限のときは 1000m。見た目の違いはない）
  const near = info.depthNear > 0 ? info.depthNear : 0.1;
  const far = isFinite(info.depthFar) && info.depthFar > near ? info.depthFar : 1000;
  const bias = settings.occBias ?? 0.06;
  const vp = renderer.xr.getCamera().cameras[0];
  const vw = vp && vp.viewport ? vp.viewport.z : 1, vh = vp && vp.viewport ? vp.viewport.w : 1;

  // なめらか・なめらか（画面）（形式を確かめ終わってから。整数の画像のときは使えないので、くっきりにする）
  const soft = (mode === 'on' || mode === 'screen') && mesh.material === matF && checkErr === 2;
  const debug = mode === 'debug';
  if (soft){
    occU.occOn.value = 1;
    occU.occW.value = vw; occU.occH.value = vh;
    occU.occSize.value.set(info.width || 320, info.height || 320);
    occU.occNear.value = near; occU.occFar.value = far;
    occU.occCamNear.value = camera.near; occU.occCamFar.value = camera.far;
    occU.occBias.value = bias; occU.occSoft.value = SOFT;
    // 「なめらか」：距離カメラの向き・視野が分かれば、それで写す（分からなければ画面の位置のまま）
    const m0 = mode === 'on' && depthVP(info, occU.occVP0.value);
    const m1 = mode === 'on' && depthVP(info1 || info, occU.occVP1.value);
    occU.occUseVP.value = m0 && m1 ? 1 : 0;
    occU.occLayer0.value = Number.isInteger(info.imageIndex) ? info.imageIndex : 0;
    occU.occLayer1.value = info1 && Number.isInteger(info1.imageIndex) ? info1.imageIndex : 1;
    if (mode === 'on' && !(m0 && m1)) tellOnce('novp', '距離カメラの向きが分からないので、画面の位置のまま読みます');
  }
  // くっきり・確認表示：見えない板で奥行きを書き込む
  if (!soft){
    uniforms.uNear.value = near;
    uniforms.uFar.value = far;
    uniforms.uCamNear.value = camera.near;
    uniforms.uCamFar.value = camera.far;
    uniforms.uBias.value = bias;
    uniforms.uDebug.value = debug ? 1 : 0;
    uniforms.uRawToM.value = info.rawValueToMeters > 0 ? info.rawValueToMeters : 0.001;
    for (const m of [matF, matU]){
      if (m.colorWrite !== debug){ m.colorWrite = debug; m.needsUpdate = true; }
    }
    uniforms.depthWidth.value = vw;
    uniforms.depthHeight.value = vh;
    mesh.visible = true;
    if (checkErr === 0){ gl.getError(); checkErr = 1; }   // 前のエラーを消してから、このフレームを描いて確かめる
  }
  tellOnce('ok', '現実の物で隠す：使えます');
}

const origRender = renderer.render.bind(renderer);
renderer.render = (s, cam) => { update(); origRender(s, cam); };

// 前の版で変えてしまった「近い所・遠い所」の決まりを、元（1cm〜50m）に戻しておく
camera.near = 0.01; camera.far = 50; camera.updateProjectionMatrix();
renderer.xr.addEventListener('sessionend', () => {
  depthOn = false;
  occU.occOn.value = 0;
});
