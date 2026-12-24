// trash.js — 手だけで写真を消す（手のひらの削除ボタン）
//   片手で写真・動画・立体人物をつかんでいる間、もう片方の手のひらを顔に向けると、
//   いつもの「歯車」「光線」の並びの小指側に、赤い「削除」ボタンが出る。
//   つかんでいる手の人差し指（つまんだままでよい）で触ると、つかんでいる物を削除する。
//   （動画は部屋から消えるだけで、動画ライブラリには残る）
//   手のひらの向きの計算は、xr.js の歯車ボタンと同じ
import * as THREE from 'three';

const A = window.APP;
const { renderer, scene, camera } = A;

const ctrls = [0, 1].map(i => renderer.xr.getController(i));
const hands = [0, 1].map(i => renderer.xr.getHand(i));

// 関節がとれていれば、その位置（とれていなければ null）
function joint(h, name){
  if (!h.visible || !h.userData.side) return null;
  const j = h.joints && h.joints[name];
  return j && j.visible ? j.position : null;
}

// ---------- 削除ボタンの見た目（赤い丸にゴミ箱の絵） ----------
const cv = document.createElement('canvas'); cv.width = cv.height = 128;
(() => {
  const g = cv.getContext('2d');
  g.fillStyle = 'rgba(150,20,35,0.92)'; g.beginPath(); g.arc(64, 64, 60, 0, Math.PI * 2); g.fill();
  g.strokeStyle = '#ff8a95'; g.lineWidth = 6; g.stroke();
  g.fillStyle = '#fff';
  g.fillRect(40, 38, 48, 8);                 // ふた
  g.fillRect(56, 30, 16, 8);                 // 取っ手
  g.beginPath();                             // 本体
  g.moveTo(44, 50); g.lineTo(84, 50); g.lineTo(80, 96); g.lineTo(48, 96); g.closePath(); g.fill();
  g.fillStyle = 'rgba(150,20,35,1)';
  for (const x of [56, 64, 72]) g.fillRect(x - 2, 58, 4, 30);   // 縦の線
})();
const mat = new THREE.MeshBasicMaterial({ map: new THREE.CanvasTexture(cv), transparent: true, depthTest: false });
mat.map.colorSpace = THREE.SRGBColorSpace;
const btn = new THREE.Mesh(new THREE.CircleGeometry(0.02, 32), mat);
btn.renderOrder = 1003;
btn.visible = false;
btn.raycast = () => {};
scene.add(btn);

// ---------- 毎フレーム ----------
const eye = new THREE.Vector3(), a = new THREE.Vector3(), b = new THREE.Vector3(),
      n = new THREE.Vector3(), s = new THREE.Vector3(), c = new THREE.Vector3(), toEye = new THREE.Vector3();
let armed = true;
function update(){
  btn.visible = false;
  if (!renderer.xr.isPresenting) return;
  camera.getWorldPosition(eye);
  // 手のひらのボタンを出す手：左手を優先（xr.js と同じ順）
  const order = [0, 1].sort((p, q) => (hands[q].userData.side === 'left') - (hands[p].userData.side === 'left'));
  for (const k of order){
    const h = hands[k];
    const w = joint(h, 'wrist'), ix = joint(h, 'index-finger-metacarpal'),
          pk = joint(h, 'pinky-finger-metacarpal'), mid = joint(h, 'middle-finger-phalanx-proximal');
    if (!w || !ix || !pk || !mid) continue;
    a.subVectors(ix, w); b.subVectors(pk, w);
    n.crossVectors(a, b);
    if (h.userData.side === 'left') n.negate();
    n.normalize();
    c.copy(w).add(mid).multiplyScalar(0.5);
    toEye.subVectors(eye, c).normalize();
    if (n.dot(toEye) < 0.55) continue;                 // 手のひらが顔を向いていない
    // もう片方の手で何かをつかんでいるときだけ出す
    const j = 1 - k, held = ctrls[j].userData.held;
    if (!held) continue;                               // つまんでいる手のひらが顔を向いていても、反対の手を見る
    // 歯車の位置から、小指側に並べる（光線ボタンの反対側）
    s.subVectors(ix, pk);
    s.addScaledVector(n, -s.dot(n));
    if (s.lengthSq() < 1e-8) s.set(1, 0, 0);
    s.normalize();
    btn.position.copy(c).addScaledVector(n, 0.06).addScaledVector(s, -0.055);
    btn.lookAt(eye);
    btn.visible = true;
    // つかんでいる手の人差し指の先で触る（つまんだままでよい）
    const tip = joint(hands[j], 'index-finger-tip');
    const d = tip ? tip.distanceTo(btn.position) : 9;
    btn.scale.setScalar(d < 0.06 ? 1.25 : 1);
    if (d < 0.025 && armed){
      armed = false;
      A.disposePhoto(held);
      A.drawPanel();
      A.status.textContent = '写真を1枚削除しました。';
      A.note('手のひらのボタンで1枚削除しました');
      btn.visible = false;
    }
    if (d > 0.05) armed = true;
    return;
  }
}
const origRender = renderer.render.bind(renderer);
renderer.render = (sc, cam) => { update(); origRender(sc, cam); };
