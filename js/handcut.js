// handcut.js — 素手（ハンドトラッキング）のとき、手の形に写真をくり抜く
//   手の関節（25か所）を、見えない玉と筒と手のひらの板でなぞって「奥行きだけ」描く。
//   そうすると、手より奥にある写真は手の形に描かれなくなり、カメラ越しの本物の手が写真の手前に見える。
//   写真の中に手を入れたときも、手の前にある部分は残るので、本当に写真の中に手を入れたように見える。
//   調整パネル「手・表示」の「素手をくり抜く」で ON・OFF（コントローラーのときは今まで通りの楕円）
import * as THREE from 'three';

const A = window.APP;
const { renderer, scene, settings } = A;

const JOINTS = ['wrist',
  'thumb-metacarpal', 'thumb-phalanx-proximal', 'thumb-phalanx-distal', 'thumb-tip',
  'index-finger-metacarpal', 'index-finger-phalanx-proximal', 'index-finger-phalanx-intermediate', 'index-finger-phalanx-distal', 'index-finger-tip',
  'middle-finger-metacarpal', 'middle-finger-phalanx-proximal', 'middle-finger-phalanx-intermediate', 'middle-finger-phalanx-distal', 'middle-finger-tip',
  'ring-finger-metacarpal', 'ring-finger-phalanx-proximal', 'ring-finger-phalanx-intermediate', 'ring-finger-phalanx-distal', 'ring-finger-tip',
  'pinky-finger-metacarpal', 'pinky-finger-phalanx-proximal', 'pinky-finger-phalanx-intermediate', 'pinky-finger-phalanx-distal', 'pinky-finger-tip'];
// 骨（関節どうしをつなぐ筒）
const BONES = [[0, 1], [1, 2], [2, 3], [3, 4]];
for (const b of [5, 10, 15, 20]) BONES.push([0, b], [b, b + 1], [b + 1, b + 2], [b + 2, b + 3], [b + 3, b + 4]);
BONES.push([2, 6], [6, 11], [11, 16], [16, 21]);          // 指の付け根どうしもつなぐ
// 手のひらの板（三角形）
const PALM = [[0, 1, 2], [0, 2, 6], [0, 6, 11], [0, 11, 16], [0, 16, 21]];
const PAD = 0.006;          // 追いかけのずれを見込んで、少し太めにくり抜く（m）
const PALM_HALF = 0.012;    // 手のひらの厚みの半分（m）

const mat = new THREE.MeshBasicMaterial({ colorWrite: false, side: THREE.DoubleSide });
const sphereGeo = new THREE.SphereGeometry(1, 12, 8);
const cylGeo = new THREE.CylinderGeometry(1, 1, 1, 12, 1, true);

function makeHand(i){
  const h = renderer.xr.getHand(i);
  const g = new THREE.Group();
  g.visible = false;
  scene.add(g);
  const add = m => { m.renderOrder = -10; m.frustumCulled = false; m.raycast = () => {}; g.add(m); return m; };
  const spheres = JOINTS.map(() => add(new THREE.Mesh(sphereGeo, mat)));
  const cyls = BONES.map(() => add(new THREE.Mesh(cylGeo, mat)));
  const palmGeo = new THREE.BufferGeometry();
  palmGeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(PALM.length * 2 * 9), 3));
  const palm = add(new THREE.Mesh(palmGeo, mat));
  return { h, g, spheres, cyls, palm };
}
const HANDS = [0, 1].map(makeHand);

const UP = new THREE.Vector3(0, 1, 0), dir = new THREE.Vector3(), nrm = new THREE.Vector3(),
      ea = new THREE.Vector3(), eb = new THREE.Vector3();
const P = JOINTS.map(() => new THREE.Vector3()), R = new Array(JOINTS.length).fill(0.01);

function update(){
  // VR180の動画が出ている間は、設定に関係なくくり抜かない（しまえば元の設定に戻る）
  const on = settings.handCut !== 'off' && renderer.xr.isPresenting && !(A.vr180Shown && A.vr180Shown());
  for (const H of HANDS){
    const jn = H.h.joints;
    let ok = on && H.h.visible && !!jn;
    if (ok){
      for (let k = 0; k < JOINTS.length; k++){
        const j = jn[JOINTS[k]];
        if (!j || !j.visible){ ok = false; break; }
        P[k].copy(j.position);
        R[k] = (j.jointRadius || 0.008) + PAD;
      }
    }
    H.g.visible = ok;
    if (!ok) continue;
    // 関節の玉
    H.spheres.forEach((s, k) => { s.position.copy(P[k]); s.scale.setScalar(R[k]); });
    // 骨の筒
    H.cyls.forEach((c, k) => {
      const [a, b] = BONES[k];
      dir.subVectors(P[b], P[a]);
      const len = dir.length();
      if (len < 1e-5){ c.visible = false; return; }
      c.visible = true;
      c.position.addVectors(P[a], P[b]).multiplyScalar(0.5);
      c.quaternion.setFromUnitVectors(UP, dir.multiplyScalar(1 / len));
      const r = (R[a] + R[b]) / 2;
      c.scale.set(r, len, r);
    });
    // 手のひらの板（表と裏に少しずらした2枚で厚みを出す）
    ea.subVectors(P[5], P[0]); eb.subVectors(P[20], P[0]);
    nrm.crossVectors(ea, eb);
    if (nrm.lengthSq() < 1e-10) nrm.set(0, 0, 1);
    nrm.normalize();
    const arr = H.palm.geometry.attributes.position.array;
    let o = 0;
    for (const side of [PALM_HALF, -PALM_HALF]){
      for (const tri of PALM) for (const k of tri){
        arr[o++] = P[k].x + nrm.x * side; arr[o++] = P[k].y + nrm.y * side; arr[o++] = P[k].z + nrm.z * side;
      }
    }
    H.palm.geometry.attributes.position.needsUpdate = true;
  }
}

const origRender = renderer.render.bind(renderer);
renderer.render = (s, cam) => { update(); origRender(s, cam); };
