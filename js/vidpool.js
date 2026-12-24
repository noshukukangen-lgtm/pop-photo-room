// vidpool.js — たくさん動画を並べても止まらないように、近い動画から順に動かす
//   ・Quest が同時に動かせる動画の量には限りがある。超えると、開けなかったり、止まったまま表示されたりする
//   ・そこで、近くて正面にあるものから、動かせる分だけ動かす。残りは今のコマの絵（立体のまま）にして休ませ、
//     近づいたり、そちらを向いたりしたら、続きから動かす
//   ・途中で止まってしまった動画は見つけて動かし直す。それでも止まるなら、同時に動かす量を自動で減らす
import * as THREE from 'three';

const A = window.APP;
const { photos, renderer } = A;
const { isOpen, restVideo, wakeVideo, openSaved, vr180 } = A.vidParts;

const FPS = 30;
let budget = 1.6e9;                 // 1秒に動かすピクセル数の目安（4Kの立体動画なら3本、軽めなら12本くらい）
const MIN_BUDGET = 1e8, GUESS = 5e8, MAX_OPEN = 12;
let busy = false, lastSwap = 0, told = '';

const px = v => (v.videoWidth || 0) * (v.videoHeight || 0) * FPS;
const cost = m => {
  if (isOpen(m) && m.userData.video.videoWidth) m.userData.vidCost = px(m.userData.video);
  return m.userData.vidCost || GUESS;
};
const hasVideo = m => !!(m.userData.video || m.userData.vidPid);
const canRest = m => isOpen(m) && !!m.userData.libId;

const cPos = new THREE.Vector3(), cDir = new THREE.Vector3(), p = new THREE.Vector3();
// 小さいほど優先：近いほど・正面にあるほど。つかんでいるもの・「再生」を押したものは最優先
function rank(m){
  const u = m.userData;
  if (m.parent !== A.scene) return -20;
  m.getWorldPosition(p).sub(cPos);
  const d = p.length(), back = d > 0.3 && p.dot(cDir) / d < 0;       // 後ろにある
  return d + (back ? 1.5 : 0) + (u.userPaused ? 6 : 0) - (isOpen(m) ? 1.0 : 0) - (u.wakeSoon ? 15 : 0);
}
function plan(){
  A.camera.getWorldPosition(cPos);
  A.camera.getWorldDirection(cDir);
  const v180 = vr180();
  let left = budget - (v180 ? px(v180) : 0), n = v180 ? 1 : 0;
  const now = performance.now(), list = photos.filter(hasVideo).map(m => [rank(m), m]).sort((a, b) => a[0] - b[0]);
  const run = new Set();
  for (const [, m] of list){
    if (!isOpen(m) && (m.userData.vidRetry || 0) > now) continue;
    const c = cost(m);
    // 1本も動かないのは困るので、VR180が出ていなければ最低1本は動かす
    if ((c <= left && n < MAX_OPEN) || (!run.size && !v180)){ run.add(m); left -= c; n++; }
  }
  return { list: list.map(x => x[1]), run, left };
}
const slower = () => {
  const used = photos.filter(isOpen).reduce((s, m) => s + cost(m), 0);
  budget = Math.max(MIN_BUDGET, Math.min(budget * 0.8, used || budget));
};

// 新しい動画を開く前に、優先度の低いものを休ませて場所を空ける
A.vidMakeRoom = () => {
  const { list } = plan();
  let used = photos.filter(isOpen).reduce((s, m) => s + cost(m), 0), n = photos.filter(isOpen).length;
  for (const m of list.reverse()){
    if (n <= 1 || (used + GUESS <= budget && n < MAX_OPEN)) break;
    if (canRest(m) && restVideo(m)){ used -= cost(m); n--; }
  }
};

// 止まってしまった動画を見つける
function watch(){
  const now = performance.now();
  for (const m of photos){
    const u = m.userData;
    if (!isOpen(m) || u.userPaused) continue;
    const v = u.video;
    if (u.stallV !== v || v.currentTime !== u.stallT){ u.stallV = v; u.stallT = v.currentTime; u.stallAt = now; continue; }
    const s = now - u.stallAt;
    if (s < 2500) continue;
    if (v.paused && s < 8000){ v.play().catch(() => {}); continue; }
    if (s < 6000) continue;
    // 動かないまま：いったん手放して、あとで開き直す。ほかにも動いているなら、量が多すぎるということ
    if (photos.filter(isOpen).length > 1) slower();
    A.note(`止まった動画があったので、開き直します（同時に動かす量の目安 ${(budget / 5e8).toFixed(1)} 本分）`);
    u.stallAt = now;
    if (canRest(m) && restVideo(m)) u.vidRetry = now + 3000;
  }
}

async function tick(){
  if (busy || document.hidden) return;
  busy = true;
  try {
    watch();
    const { list, run } = plan();
    // 入れ替えると一瞬カクッとするので、首を振っただけでは入れ替えない：外れた状態が3秒続き、前の入れ替えから6秒たってから。
    //   手を上げている間（手招き・押す・つまむの途中かもしれない）も待つ
    const t = performance.now();
    for (const m of list) if (run.has(m) || !isOpen(m)) m.userData.vidOut = 0; else m.userData.vidOut = m.userData.vidOut || t;
    const wantNow = list.some(m => m.userData.wakeSoon);
    if (A.handUp && renderer.xr.isPresenting && !wantNow && t - lastSwap < 20000) return;
    for (const m of list) if (!run.has(m) && canRest(m) && (wantNow || (t - m.userData.vidOut > 3000 && t - lastSwap > 6000))){ restVideo(m); lastSwap = t; break; }
    // 開くのは1本ずつ
    const next = list.find(m => run.has(m) && !isOpen(m));
    const openNow = photos.filter(isOpen);
    const over = openNow.some(m => !run.has(m));
    if (next && !over){
      const u = next.userData;
      try {
        if (u.video) await wakeVideo(next); else await openSaved(next);
        u.wakeSoon = false; u.vidFail = 0;
      } catch (e) {
        u.vidFail = (u.vidFail || 0) + 1;
        u.vidRetry = performance.now() + 15000 * u.vidFail;      // 間をあけて、また試す
        if (openNow.length) slower();
        A.note(`動画を動かせませんでした。あとでもう一度試します：${e.message || e}`);
      }
    }
    const all = photos.filter(m => m.userData.video).length, on = photos.filter(isOpen).length;
    const msg = all > on ? `動画 ${all} 本のうち、近くの ${on} 本を動かしています（残りは近づくと動きます）` : '';
    if (msg && msg !== told) A.note(msg);
    told = msg;
  } finally { busy = false; }
}
setInterval(tick, 700);
// VRへの出入りや、画面が隠れていた間は「止まった」と数えない
const reset = () => { for (const m of photos) m.userData.stallV = null; };
renderer.xr.addEventListener('sessionstart', reset);
renderer.xr.addEventListener('sessionend', reset);
document.addEventListener('visibilitychange', reset);
A.vidPool = { plan, budget: () => budget };
