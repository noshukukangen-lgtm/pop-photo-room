// trash.js — 手だけで写真を消す（ゴミ箱）
//   写真・動画・立体人物をつかむと、自分の前の胸より少し下にゴミ箱が出る。
//   つかんだ手をゴミ箱に入れると赤くなり、そこで離すと削除。ゴミ箱の外で離せば今まで通り置くだけ。
//   コントローラーでも同じように使える。両手で拡大縮小している間は出ない。
//   （動画は部屋から消えるだけで、動画ライブラリには残る）
//   メモ：Quest の視界は上下に狭いので、低すぎる（目の55cm下・35cm前）と見えない。正面を見たまま目に入る所に出す
import * as THREE from 'three';

const A = window.APP;
const { renderer, scene, camera } = A;

const R = 0.17;            // ゴミ箱に「入った」とみなす距離（m）
const FWD = 0.45;          // 自分からの距離（m）
const DOWN = 0.3;          // 目の高さからどれだけ下か（m）。正面を見て、視界の下の方に見える高さ
const ctrls = [0, 1].map(i => renderer.xr.getController(i));

// ---------- ゴミ箱の見た目 ----------
const group = new THREE.Group();
group.visible = false;
scene.add(group);
const mat = (color, opacity) => new THREE.MeshBasicMaterial({ color, transparent: true, opacity, depthTest: false, side: THREE.DoubleSide });
const bodyMat = mat(0x8899aa, 0.6), rimMat = mat(0xdde6f0, 0.95), glowMat = mat(0xff3344, 0.0);
const add = m => { m.renderOrder = 1004; m.raycast = () => {}; m.frustumCulled = false; group.add(m); return m; };
add(new THREE.Mesh(new THREE.CylinderGeometry(0.11, 0.085, 0.2, 28, 1, true), bodyMat));
const bottom = add(new THREE.Mesh(new THREE.CircleGeometry(0.085, 28), bodyMat));
bottom.rotation.x = -Math.PI / 2; bottom.position.y = -0.1;
const rim = add(new THREE.Mesh(new THREE.TorusGeometry(0.11, 0.008, 8, 40), rimMat));
rim.rotation.x = Math.PI / 2; rim.position.y = 0.1;
add(new THREE.Mesh(new THREE.SphereGeometry(R, 24, 16), glowMat));   // 入ったときに赤く光る範囲

// 上に出す説明の札
const cv = document.createElement('canvas'); cv.width = 512; cv.height = 112;
const tex = new THREE.CanvasTexture(cv); tex.colorSpace = THREE.SRGBColorSpace;
const label = add(new THREE.Mesh(new THREE.PlaneGeometry(0.3, 0.3 * 112 / 512),
  new THREE.MeshBasicMaterial({ map: tex, transparent: true, depthTest: false })));
label.position.y = 0.19;
let labelHot = null;
function rr(g, x, y, w, h, r){
  g.beginPath();
  g.moveTo(x+r, y); g.arcTo(x+w, y, x+w, y+h, r); g.arcTo(x+w, y+h, x, y+h, r);
  g.arcTo(x, y+h, x, y, r); g.arcTo(x, y, x+w, y, r); g.closePath();
}
function drawLabel(hot){
  if (labelHot === hot) return;
  labelHot = hot;
  const g = cv.getContext('2d');
  g.clearRect(0, 0, 512, 112);
  g.fillStyle = hot ? 'rgba(200,30,50,0.92)' : 'rgba(18,22,30,0.85)';
  rr(g, 4, 4, 504, 104, 30); g.fill();
  g.fillStyle = '#fff'; g.font = 'bold 46px sans-serif'; g.textAlign = 'center'; g.textBaseline = 'middle';
  g.fillText(hot ? '離すと削除' : '🗑 ここで離すと削除', 256, 58);
  tex.needsUpdate = true;
}
drawLabel(false);

// ---------- 毎フレーム：つかんでいる間だけゴミ箱を出し、手が入っているかを調べる ----------
const camP = new THREE.Vector3(), camD = new THREE.Vector3(), handP = new THREE.Vector3();
const heldPrev = [null, null], hotHand = [false, false];
function update(){
  const held = ctrls.map(c => c.userData.held || null);
  const show = renderer.xr.isPresenting && held.some(Boolean) && !A.twoHand;
  if (show && !group.visible){
    // つかみ始めたときの自分の正面・少し下に置く（頭を動かしても追いかけない）
    camera.getWorldPosition(camP);
    camera.getWorldDirection(camD);
    camD.y = 0;
    if (camD.lengthSq() < 1e-4) camD.set(0, 0, -1);
    camD.normalize();
    group.position.copy(camP).addScaledVector(camD, FWD);
    group.position.y = camP.y - DOWN;
    group.lookAt(camP.x, group.position.y, camP.z);
  }
  group.visible = show;
  let hot = false;
  for (let i = 0; i < 2; i++){
    hotHand[i] = false;
    if (show && held[i]){
      ctrls[i].getWorldPosition(handP);
      hotHand[i] = handP.distanceTo(group.position) < R;
      hot = hot || hotHand[i];
    }
    heldPrev[i] = held[i];
  }
  bodyMat.color.set(hot ? 0xff4455 : 0x8899aa);
  rimMat.color.set(hot ? 0xffaaaa : 0xdde6f0);
  glowMat.opacity = hot ? 0.18 : 0;
  drawLabel(hot);
}
const origRender = renderer.render.bind(renderer);
renderer.render = (s, cam) => { update(); origRender(s, cam); };

// ---------- 離したとき：ゴミ箱の中なら削除 ----------
ctrls.forEach((c, i) => {
  // 離す処理（xr.js）のあとに呼ばれる
  c.addEventListener('selectend', () => {
    const obj = heldPrev[i];
    if (!obj || !hotHand[i]) return;
    heldPrev[i] = null; hotHand[i] = false;
    if (!A.photos.includes(obj) && !(A.people || []).includes(obj)) return;
    A.disposePhoto(obj);
    A.drawPanel();
    A.status.textContent = '写真を1枚削除しました。';
    A.note('ゴミ箱で1枚削除しました');
    group.visible = false;
  });
});
