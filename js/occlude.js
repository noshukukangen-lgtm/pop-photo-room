// occlude.js — 現実の物で写真を隠す（Quest 3 の Depth API）
//   Quest 3 が毎フレーム測っている「目の前の物までの距離」を受け取り、写真より手前にある現実の物
//   （自分の体・足・家族・ペット・家具など）の所では、写真を描かないようにする。
//   こうすると、写真の前を人が横切ったとき、その人が写真の手前に見える。
//   手は距離の測定が粗いので、手の形のくり抜き（handcut.js）と組み合わせて使う。
//   使えないブラウザ・機器では何もしない（今まで通り）。調整パネル「手・表示」の「現実の物で隠す」で ON・OFF
import * as THREE from 'three';

const A = window.APP;
const { renderer, scene, settings, camera } = A;

// ---------- VRに入るとき「距離の測定（depth-sensing）」も使わせてもらう ----------
//   古いブラウザで指定の仕方が通らなかったときは、それを外してもう一度入る（VRに入れなくならないように）
if (navigator.xr && navigator.xr.requestSession){
  const orig = navigator.xr.requestSession.bind(navigator.xr);
  navigator.xr.requestSession = async (mode, init = {}) => {
    if (mode !== 'immersive-ar') return orig(mode, init);
    const withDepth = {
      ...init,
      optionalFeatures: [...new Set([...(init.optionalFeatures || []), 'depth-sensing'])],
      depthSensing: {
        usagePreference: ['gpu-optimized'],
        dataFormatPreference: ['luminance-alpha', 'float32', 'unsigned-short'],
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
//   写真より先に描いて、現実の物の距離を奥行きとして書いておく。写真はそれより奥の所だけ描かれる
const VERT = `
void main(){
  gl_Position = vec4(position.xy, 0.0, 1.0);
}`;
const FRAG = `
precision highp sampler2DArray;
uniform sampler2DArray depthTex;
uniform float depthWidth, depthHeight, uNear, uFar, uBias;
float toLin(float d){ return uNear * uFar / (uFar - d * (uFar - uNear)); }
float toDepth(float z){ return (uFar - uNear * uFar / z) / (uFar - uNear); }
void main(){
  vec2 c = vec2(gl_FragCoord.x / depthWidth, gl_FragCoord.y / depthHeight);
  float d = c.x >= 1.0 ? texture(depthTex, vec3(c.x - 1.0, c.y, 1.0)).r
                       : texture(depthTex, vec3(c.x, c.y, 0.0)).r;
  // 測れなかった所・遠い所は、何も隠さない
  if (d >= 0.9999){ gl_FragDepth = 1.0; return; }
  // 壁に貼った写真が壁にちらついて隠れないよう、現実の物を少しだけ奥にずらす（ゆとり）
  gl_FragDepth = clamp(toDepth(toLin(d) + uBias), 0.0, 1.0);
}`;

const depthTexture = new THREE.Texture();
const mat = new THREE.ShaderMaterial({
  vertexShader: VERT,
  fragmentShader: FRAG,
  uniforms: {
    depthTex: { value: depthTexture },
    depthWidth: { value: 1 }, depthHeight: { value: 1 },
    uNear: { value: 0.1 }, uFar: { value: 1000 }, uBias: { value: 0.06 },
  },
  colorWrite: false,
  depthWrite: true,
  depthTest: false,
});
const mesh = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), mat);
mesh.renderOrder = -100;      // 何よりも先に描く
mesh.frustumCulled = false;
mesh.raycast = () => {};
mesh.visible = false;
scene.add(mesh);

// ---------- 毎フレーム、距離の画像を受け取る ----------
let told = false, ownBinding = null;
renderer.xr.addEventListener('sessionstart', () => { told = false; ownBinding = null; });
function tell(msg){ if (!told){ told = true; A.note(msg); } }

function update(){
  mesh.visible = false;
  if (!renderer.xr.isPresenting || settings.occlude === 'off') return;
  // three.js 自身がやってくれる版なら、そちらに任せる
  if (renderer.xr.hasDepthSensing && renderer.xr.hasDepthSensing()){ tell('現実の物で隠す：使えます'); return; }
  const session = renderer.xr.getSession();
  const feats = session && session.enabledFeatures;
  if (!feats || !feats.includes('depth-sensing')){ tell('現実の物で隠す：この機器・ブラウザでは使えません'); return; }
  if (session.depthUsage && session.depthUsage !== 'gpu-optimized'){ tell('現実の物で隠す：この形式（' + session.depthUsage + '）には未対応です'); return; }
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
  try { info = binding.getDepthInformation(pose.views[0]); } catch (e) { return; }
  if (!info || !info.texture || info.isValid === false) return;

  // 受け取った距離の画像を、そのまま使う（Questの中で作られたものを借りるだけ）
  renderer.properties.get(depthTexture).__webglTexture = info.texture;

  // 距離の画像と同じ「近い所・遠い所」の決まりで描く（合わせないと奥行きがずれる）
  //   遠い所が無限のときは 1000m にする（違いは 0.01% 程度で、見た目には影響しない）
  const near = info.depthNear || 0.1;
  const far = isFinite(info.depthFar) && info.depthFar > near ? info.depthFar : 1000;
  if (info.depthNear && (Math.abs(camera.near - near) > 1e-6 || Math.abs(camera.far - far) > 1e-3)){
    camera.near = near;
    camera.far = far;
    camera.updateProjectionMatrix();
  }
  mat.uniforms.uNear.value = near;
  mat.uniforms.uFar.value = far;
  mat.uniforms.uBias.value = settings.occBias ?? 0.06;
  const vp = renderer.xr.getCamera().cameras[0];
  if (vp && vp.viewport){
    mat.uniforms.depthWidth.value = vp.viewport.z;
    mat.uniforms.depthHeight.value = vp.viewport.w;
  }
  mesh.visible = true;
  tell('現実の物で隠す：使えます');
}

const origRender = renderer.render.bind(renderer);
renderer.render = (s, cam) => { update(); origRender(s, cam); };

// VRを出たら、近い所・遠い所の決まりを元に戻す
renderer.xr.addEventListener('sessionend', () => {
  camera.near = 0.01; camera.far = 50; camera.updateProjectionMatrix();
});
