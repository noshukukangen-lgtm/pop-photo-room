// idle.js — 写真の人が生きているように、ほんの少し動く
//   ・呼吸：約4秒ごとに、体の厚みがふくらんだりしぼんだりする（胸も少し上がる）
//   ・ゆらゆら：足元を支点に、左右にほんの少し揺れる
//   ・写真ごとにタイミングをずらすので、みんながばらばらに息をしているように見える
//   ・調整パネルの「呼吸・ゆらゆら」で強さを変えられる。「止める」(0%) にすると動かなくなる
//     切り替えたときにガクッとしないよう、1秒ほどかけて静かに止まる／動き出す
//   見た目だけを動かすので、置いた位置・向き・保存には影響しない
import * as THREE from 'three';

const A = window.APP;
const { photos, renderer, settings } = A;

A.idleEnabled = true;       // ほかの部品から一時的に止めたいとき用（ふだんは調整パネルの値に従う）
const BREATH_SEC = 4.2;     // 呼吸の周期（秒）
const BREATH_DEPTH = 0.03;  // 厚みの変化（3%）
const BREATH_RISE = 0.006;  // 胸の上がり（0.6%）
const SWAY_DEG = 0.6;       // 揺れの角度（度）
const EASE = 0.04;          // 強さの切り替えの速さ（1フレームで追いつく割合。約1秒で止まる）

const t0 = performance.now();
const T = new THREE.Matrix4(), Ti = new THREE.Matrix4(), R = new THREE.Matrix4(), S = new THREE.Matrix4();
let amp = settings.idle ?? 1;   // 今の動きの強さ（目標の値へ少しずつ近づく）

function idleMatrix(m){
  const u = m.userData, L = u.layout;
  if (u.phase === undefined) u.phase = Math.random() * 100;
  const t = (performance.now() - t0) / 1000 + u.phase;
  const br = amp * Math.sin(t * 2 * Math.PI / BREATH_SEC);
  const sw = amp * (0.6 * Math.sin(t * 2 * Math.PI / 7.3) + 0.4 * Math.sin(t * 2 * Math.PI / 11.1));
  const px = L ? L.cx : 0, py = L ? L.bottom : -0.3;   // 足元を支点に
  T.makeTranslation(px, py, 0);
  Ti.makeTranslation(-px, -py, 0);
  R.makeRotationZ(THREE.MathUtils.degToRad(SWAY_DEG) * sw);
  S.makeScale(1, 1 + BREATH_RISE * br, 1 + BREATH_DEPTH * br);
  return new THREE.Matrix4().copy(T).multiply(R).multiply(S).multiply(Ti);
}

// 描く直前だけ形を少し変えて、描き終わったら元に戻す（左右の目で2回呼ばれても大丈夫）
function hook(obj, owner){
  obj.onBeforeRender = () => {
    if (amp <= 0) return;
    const im = idleMatrix(owner);
    obj.userData._im = im;
    obj.matrixWorld.multiply(im);
  };
  obj.onAfterRender = () => {
    const im = obj.userData._im;
    if (!im) return;
    obj.matrixWorld.multiply(im.invert());
    obj.userData._im = null;
  };
}

function attachAll(){
  for (const m of photos){
    if (m.userData.idleOn) continue;
    m.userData.idleOn = true;
    hook(m, m);
    if (m.userData.back) hook(m.userData.back, m);
  }
}

// 毎フレーム、強さを目標の値に少しずつ近づける
function updateAmp(){
  const target = A.idleEnabled ? (settings.idle ?? 1) : 0;
  amp += (target - amp) * EASE;
  if (Math.abs(target - amp) < 0.002) amp = target;
}

const origRender = renderer.render.bind(renderer);
renderer.render = (scene, cam) => { updateAmp(); attachAll(); origRender(scene, cam); };
