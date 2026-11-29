// face.js — 写真の中の顔を見つけて、「一番大きい顔」が実物大になるように人の大きさを決める
//   顔の大きさは大人も子どももあまり変わらないので、子どもは自然に小さく、大人は大きくなる。
//   顔が見つからない写真は、今まで通り（全身1.6m・上半身0.9m）のまま。
const A = window.APP;
const { photos } = A;

const FACE_M = 0.16;        // 顔の枠（眉の上〜あご）の実物の高さ（m）
const MAX_PERSON = 1.95;    // これより大きくはしない（m）
const MIN_PERSON = 0.3;     // これより小さくはしない（m）
const VER = '0.10.14';
const BASE = `https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${VER}`;
const MODEL = 'https://storage.googleapis.com/mediapipe-models/face_detector/blaze_face_short_range/float16/1/blaze_face_short_range.tflite';

let detectorP = null;
function getDetector(){
  if (!detectorP){
    detectorP = (async () => {
      const { FaceDetector, FilesetResolver } = await import(`${BASE}/vision_bundle.mjs`);
      const fs = await FilesetResolver.forVisionTasks(`${BASE}/wasm`);
      const det = await FaceDetector.createFromOptions(fs, {
        baseOptions: { modelAssetPath: MODEL, delegate: 'CPU' },
        runningMode: 'IMAGE',
        minDetectionConfidence: 0.5,
      });
      A.note('顔を見つけるAIの準備ができました');
      return det;
    })().catch(e => {
      A.note('顔を見つけるAIが使えません（今まで通りの大きさにします）：' + (e.message || e));
      return null;
    });
  }
  return detectorP;
}

// 顔を見つけるのは1枚ずつ順番に
let queue = Promise.resolve();
let rearrangeTimer = 0;

async function fitByFace(m, snap){
  const det = await getDetector();
  if (!det || !photos.includes(m)) return;
  // 写真の控え（元の大きな画像は保存のあとすぐ手放されるので、作った直後に小さく写しておいたもの）
  const img = snap || m.material.uniforms.map.value.image;
  let res;
  try { res = det.detect(img); } catch (e) { A.note('顔の検出に失敗：' + (e.message || e)); return; }
  const faces = (res && res.detections) || [];
  // 顔の範囲（顔の形をAIに合わせる用）。Colabで見つけたもの（横顔も分かる）があれば、そちらを使う
  const u = m.userData;
  if (!u.headsColab && !u.isVideo && faces.length){
    u.heads = faces.map(f => {
      const b = f.boundingBox;
      return { cx: (b.originX + b.width / 2) / img.width, cy: (b.originY + b.height * 0.55) / img.height,
               rx: b.width * 0.62 / img.width, ry: b.height * 0.72 / img.height };
    });
    A.applyGeometry(m);
  }
  if (!faces.length){ A.note('顔が見つからない写真がありました（今まで通りの大きさ）'); return; }

  // 一番大きい顔
  let best = faces[0].boundingBox;
  for (const f of faces){
    const b = f.boundingBox;
    if (b.width * b.height > best.width * best.height) best = b;
  }

  const L = m.userData.layout;
  const h = 0.6;                                     // 写真の元の高さ（立体を作るときの単位）
  const faceLocal = best.height / img.height * h;    // 写真の中での顔の高さ
  let s = FACE_M / faceLocal;
  const personH = L.top - L.bottom;
  if (personH > 0){
    s = Math.min(s, MAX_PERSON / personH);
    s = Math.max(s, MIN_PERSON / personH);
  }
  const oldS = L.s;
  L.width = L.width / oldS * s;
  L.s = s;
  L.byFace = true;
  A.note(`顔に合わせて大きさを決めました（${faces.length}人中いちばん大きい顔、身長の目安 ${(s * personH).toFixed(2)}m）`);

  // 自動で並べたままなら、新しい大きさで並べ直す（自分で置いた写真は動かさない）
  if (A.autoArranged){
    clearTimeout(rearrangeTimer);
    rearrangeTimer = setTimeout(() => { if (A.autoArranged) A.arrangeAround(); }, 400);
  }
}

const origBuild = A.buildPhotoMesh;
A.buildPhotoMesh = d => {
  // 保存してあった写真は、作ってすぐ元の画像が手放されるので、先に小さく写しておく
  let snap = null;
  if (!d.videoFile && d.src && d.src.width > 0){
    try {
      const k = Math.min(1, 1024 / Math.max(d.src.width, d.src.height));
      snap = document.createElement('canvas');
      snap.width = Math.max(1, Math.round(d.src.width * k)); snap.height = Math.max(1, Math.round(d.src.height * k));
      snap.getContext('2d').drawImage(d.src, 0, 0, snap.width, snap.height);
    } catch (e) { snap = null; }
  }
  origBuild(d);
  const m = photos[photos.length - 1];
  if (!m) return;
  queue = queue.then(() => fitByFace(m, snap)).catch(() => {}).then(() => { if (snap){ snap.width = snap.height = 1; } });
};
