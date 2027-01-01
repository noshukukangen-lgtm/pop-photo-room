// xr.js — VRの中の調整パネル、コントローラー操作、毎フレームの処理
import * as THREE from 'three';

const A = window.APP;
const { PARAMS, settings, photos, scene, camera, renderer } = A;

// =====================================================================
// 手から出る光線（レーザー）の ON・OFF
//   OFF のときは光線を消し、遠くの写真を光線でつかむこともしない。写真に直接触れてつまめば、つかめる。
//   パネルが出ている間は押せるように光線を出す。手のひらのボタンか、パネルの「部屋」ページで切り替え
// =====================================================================
const LASER_KEY = 'popPhotoLaser';
A.laserOn = (() => { try { return localStorage.getItem(LASER_KEY) !== 'off'; } catch (e) { return true; } })();
A.setLaser = on => {
  A.laserOn = !!on;
  try { localStorage.setItem(LASER_KEY, A.laserOn ? 'on' : 'off'); } catch (e) {}
  drawLaserBtn();
  A.drawPanel();
};

// =====================================================================
// VRの中の調整パネル（上のタブでページを切り替える）
// =====================================================================
const PW = 1024, HEAD = 110, TABH = 92, ROWH = 80;
const PAGE_KEY = 'popPhotoPanelPage';
const PAGES = [
  { name:'部屋', rows:[{ type:'room' }, { type:'photolib' }, { type:'library' }, { type:'vrlib' }, { type:'arrange' }, { type:'cutall' }, { type:'laser' }, { type:'vr180' }, { type:'clear' }] },   // VRを出るのは、手のひらの歯車かスティック押し込みの長押し
  { name:'写真', keys:['hires', 'lod', 'depth', 'relief', 'smooth', 'inflate', 'faceFit', 'tear', 'thresh', 'depthCut', 'back'] },
  { name:'動画・動き', keys:['vidBright', 'vidGamma', 'vidSat', 'follow', 'idle', 'parade', 'paradePause', 'walkSpd', 'stopSec', 'bobSpd', 'bobAmp'] },
  { name:'再生', pre:[{ type:'waveAll' }], keys:['waveMax', 'waveNear', 'waveFar', 'waveSec', 'bobSpd', 'bobAmp'] },
  { name:'手・表示', keys:['handCut', 'handHole', 'handWide', 'handLen', 'bodyHole', 'fade', 'snap', 'poke', 'beckon', 'beckonSense', 'beckonDist', 'palmHand'] },
];
// どのページにも入っていない項目（あとで増えたもの）は、最後のページに入れる
{
  const listed = new Set(PAGES.flatMap(pg => pg.keys || []));
  const last = PAGES[PAGES.length - 1];
  for (const p of PARAMS) if (!listed.has(p.key)) last.keys.push(p.key);
  for (const pg of PAGES) if (pg.keys){
    pg.keys = pg.keys.filter(k => PARAMS.some(p => p.key === k));
    pg.rows = [...(pg.pre || []), ...pg.keys.map(k => { const p = PARAMS.find(q => q.key === k); return { type: p.options ? 'cycle' : 'num', p }; })];
  }
}
const MAXR = Math.max(...PAGES.map(pg => pg.rows.length));
let page = 0;
try { const v = parseInt(localStorage.getItem(PAGE_KEY), 10); if (v >= 0 && v < PAGES.length) page = v; } catch (e) {}
const ROW0 = HEAD + TABH;                       // 1行目の上の位置
const PH = ROW0 + (MAXR + 1) * ROWH + 24;       // いちばん行の多いページ＋一番下の行
let clearArmed = 0;   // 「全部消す」の確認待ち（押した時刻）
let hoverIds = [];    // 今コントローラーで指しているボタン（左右の手の分）

const pc = document.createElement('canvas'); pc.width = PW; pc.height = PH;
const ptex = new THREE.CanvasTexture(pc); ptex.colorSpace = THREE.SRGBColorSpace;
const PANEL_W = 0.62;
const panel = new THREE.Mesh(
  new THREE.PlaneGeometry(PANEL_W, PANEL_W * PH / PW),
  new THREE.MeshBasicMaterial({ map: ptex, transparent: true, depthTest: false })
);
panel.renderOrder = 999;
panel.visible = false;
scene.add(panel);

function setPage(k){
  page = k;
  clearArmed = 0;
  try { localStorage.setItem(PAGE_KEY, String(k)); } catch (e) {}
  A.drawPanel();
}
// 今のページの行（最後の「初期値に戻す・閉じる」は、いつも一番下の同じ場所）
function curRows(){
  const rows = PAGES[page].rows.map((r, i) => ({ r, i }));
  rows.push({ r: { type:'footer' }, i: MAXR });
  return rows;
}
// このページの項目だけ初期値に戻す
function resetKeys(keys){
  for (const p of PARAMS) if (keys.includes(p.key)) settings[p.key] = p.def;
  A.saveSettings(); A.syncHtml(); A.drawPanel();
  A.geoDirty = true; A.applyLook();
}

function tabButtons(){
  const n = PAGES.length, gap = 10, w = (PW - 48 - gap * (n - 1)) / n;
  return PAGES.map((pg, k) => ({
    id: 'tab-' + k, tab: true, on: k === page, text: pg.name,
    x0: 24 + k * (w + gap), x1: 24 + k * (w + gap) + w, y0: HEAD + 6, y1: HEAD + TABH - 12,
    act: () => setPage(k),
  }));
}

function rowButtons(r, i){
  const y = ROW0 + i*ROWH, y0 = y + 10, y1 = y + ROWH - 10;
  let list;
  if (r.type === 'num') list = [
    { x0:660, x1:810, y0, y1, text:'−', act:() => A.setParam(r.p.key, settings[r.p.key] - r.p.step) },
    { x0:850, x1:1000, y0, y1, text:'+', act:() => A.setParam(r.p.key, settings[r.p.key] + r.p.step) },
  ];
  else if (r.type === 'cycle') list = [
    { x0:660, x1:1000, y0, y1, text: r.p.names[settings[r.p.key]], act:() => {
      const o = r.p.options; A.setParam(r.p.key, o[(o.indexOf(settings[r.p.key]) + 1) % o.length]);
    }},
  ];
  else if (r.type === 'cutall') list = [
    { x0:660, x1:1000, y0, y1, text: A.allCut ? 'ON' : 'OFF', act:() => {
      A.allCut = !A.allCut; photos.forEach(m => A.setCut(m, A.allCut)); A.drawPanel();
    }},
  ];
  else if (r.type === 'laser') list = [
    { x0:660, x1:1000, y0, y1, text: A.laserOn ? 'ON' : 'OFF', act:() => A.setLaser(!A.laserOn) },
  ];
  else if (r.type === 'room') list = [
    { x0:660, x1:1000, y0, y1, text:'切り替え・追加', act:() => { if (A.openRooms){ panel.visible = false; A.openRooms(panel); } } },
  ];
  else if (r.type === 'photolib') list = [
    { x0:660, x1:1000, y0, y1, text:'選ぶ・しまう', act:() => { if (A.openPhotoLib){ panel.visible = false; A.openPhotoLib(panel); } } },
  ];
  else if (r.type === 'library') list = [
    { x0:660, x1:1000, y0, y1, text:'選ぶ・しまう', act:() => { if (A.openLibrary){ panel.visible = false; A.openLibrary(panel); } } },
  ];
  else if (r.type === 'vrlib') list = [
    { x0:660, x1:1000, y0, y1, text:'選ぶ・しまう', act:() => { if (A.openVR180Library){ panel.visible = false; A.openVR180Library(panel); } } },
  ];
  else if (r.type === 'arrange') list = [
    { x0:420, x1:650, y0, y1, text:'前に並べる', act:() => { A.arrangeAround('front'); A.drawPanel(); } },
    { x0:660, x1:1000, y0, y1, text:'取り囲む', act:() => { A.arrangeAround('around'); A.drawPanel(); } },
  ];
  else if (r.type === 'waveAll') list = [
    { x0:300, x1:525, y0, y1, text:'近づく', act:() => { A.waveAll && A.waveAll('move'); A.drawPanel(); } },
    { x0:535, x1:760, y0, y1, text:'上下だけ', act:() => { A.waveAll && A.waveAll('bob'); A.drawPanel(); } },
    { x0:770, x1:1000, y0, y1, text:'止める', act:() => { A.waveAll && A.waveAll('off'); A.drawPanel(); } },
  ];
  else if (r.type === 'vr180') list = [
    { x0:660, x1:1000, y0, y1, text:'元に戻す', act:() => {
      if (!(A.resetVR180 && A.resetVR180())) A.note('VR180の動画が出ていません');
    }},
  ];
  else if (r.type === 'exit') list = [
    { x0:660, x1:1000, y0, y1, text:'VRを出る', act:() => {
      panel.visible = false;
      const s = renderer.xr.getSession && renderer.xr.getSession();
      if (s) s.end().catch(() => {});
    }},
  ];
  else if (r.type === 'clear'){
    const armed = performance.now() - clearArmed < 3000;
    list = [
      { x0:660, x1:1000, y0, y1, text: armed ? 'もう一度で消去' : '全部消す', danger:true, act:() => {
        if (performance.now() - clearArmed < 3000){ clearArmed = 0; removeAllPhotos(); }
        else { clearArmed = performance.now(); setTimeout(A.drawPanel, 3100); }
        A.drawPanel();
      }},
    ];
  }
  else {
    const pg = PAGES[page];
    list = [
      pg.keys
        ? { x0:30, x1:500, y0, y1, text:'このページを初期値に', act:() => resetKeys(pg.keys) }
        : { x0:30, x1:500, y0, y1, text:'調整を全部初期値に', act:() => A.resetParams() },
      { x0:530, x1:1000, y0, y1, text:'閉じる', act:() => { panel.visible = false; } },
    ];
  }
  list.forEach((b, k) => b.id = i + '-' + k);
  return list;
}
function allButtons(){
  return [...tabButtons(), ...curRows().flatMap(({ r, i }) => rowButtons(r, i))];
}

function rr(g, x, y, w, h, r){
  g.beginPath();
  g.moveTo(x+r, y); g.arcTo(x+w, y, x+w, y+h, r); g.arcTo(x+w, y+h, x, y+h, r);
  g.arcTo(x, y+h, x, y, r); g.arcTo(x, y, x+w, y, r); g.closePath();
}

// メニューの上の帯（タイトルの所）をつかむと移動できる。その印（取っ手）を描く。ほかのパネルも使う
A.drawGrabber = (g, w, head, hot) => {
  g.fillStyle = hot ? '#ffcc00' : 'rgba(255,255,255,0.45)';
  rr(g, w / 2 - 90, 14, 180, 12, 6); g.fill();
  if (hot){ g.strokeStyle = '#ffcc00'; g.lineWidth = 5; rr(g, 8, 8, w - 16, head - 8, 30); g.stroke(); }
  g.fillStyle = hot ? '#ffcc00' : '#8ab'; g.font = '24px sans-serif'; g.textAlign = 'center';
  g.fillText('ここをつかんで移動', w / 2, head / 2 + 22);
};

A.drawPanel = () => {
  const g = pc.getContext('2d');
  g.clearRect(0, 0, PW, PH);
  g.fillStyle = 'rgba(18,22,30,0.92)'; rr(g, 0, 0, PW, PH, 40); g.fill();
  g.textBaseline = 'middle';
  g.fillStyle = '#fff'; g.font = 'bold 50px sans-serif'; g.textAlign = 'left';
  g.fillText('見え方の調整', 36, HEAD/2 + 4);
  g.fillStyle = '#8ab'; g.font = '28px sans-serif'; g.textAlign = 'right';
  g.fillText(`認識した面：${A.planes.length}`, PW - 32, HEAD/2 + 4);
  A.drawGrabber(g, PW, HEAD, hoverIds.includes('drag'));

  // タブ（ページの切り替え）
  for (const b of tabButtons()){
    const hot = hoverIds.includes(b.id);
    g.fillStyle = b.on ? '#2f6fd6' : (hot ? '#3a4a66' : '#243044');
    rr(g, b.x0, b.y0, b.x1 - b.x0, b.y1 - b.y0, 18); g.fill();
    if (hot){ g.strokeStyle = '#fff'; g.lineWidth = 6; rr(g, b.x0, b.y0, b.x1 - b.x0, b.y1 - b.y0, 18); g.stroke(); }
    g.fillStyle = b.on ? '#fff' : '#bcd'; g.textAlign = 'center'; g.font = 'bold 34px sans-serif';
    g.fillText(b.text, (b.x0 + b.x1) / 2, (b.y0 + b.y1) / 2 + 2);
  }
  // タブの下の区切り線
  g.fillStyle = 'rgba(255,255,255,0.12)'; g.fillRect(24, ROW0 - 4, PW - 48, 2);

  for (const { r, i } of curRows()){
    const cy = ROW0 + i*ROWH + ROWH/2;
    const rowHover = hoverIds.some(id => id && id.startsWith(i + '-'));
    if (rowHover){ g.fillStyle = 'rgba(80,140,255,0.15)'; rr(g, 16, ROW0 + i*ROWH + 4, PW - 32, ROWH - 8, 16); g.fill(); }
    g.textAlign = 'left'; g.fillStyle = '#eee'; g.font = '36px sans-serif';
    if (r.type === 'num' || r.type === 'cycle') g.fillText(r.p.label, 36, cy);
    if (r.type === 'cutall') g.fillText('切り抜き（全部）', 36, cy);
    if (r.type === 'laser') g.fillText('手の光線', 36, cy);
    if (r.type === 'photolib') g.fillText('写真ライブラリ', 36, cy);
    if (r.type === 'library') g.fillText('動画ライブラリ', 36, cy);
    if (r.type === 'vrlib') g.fillText('VR180ライブラリ', 36, cy);
    if (r.type === 'room'){
      const nm = A.roomName ? A.roomName(A.curRoom) : '';
      g.fillText('部屋：', 36, cy);
      g.fillStyle = '#ffd36b'; g.font = 'bold 36px sans-serif';
      g.fillText(nm.length > 11 ? nm.slice(0, 10) + '…' : nm, 132, cy);
    }
    if (r.type === 'arrange') g.fillText('並べ直す', 36, cy);
    if (r.type === 'waveAll') g.fillText('全部の写真', 36, cy);
    if (r.type === 'exit') g.fillText('VRモードを終わる', 36, cy);
    if (r.type === 'vr180') g.fillText('VR180の向き・距離感', 36, cy);
    if (r.type === 'clear') g.fillText(`この部屋 ${photos.length} 枚` + ((A.people || []).length ? `・人物 ${A.people.length}` : ''), 36, cy);
    if (r.type === 'num'){
      g.textAlign = 'right'; g.fillStyle = '#7cf'; g.font = 'bold 38px sans-serif';
      g.fillText(r.p.fmt(settings[r.p.key]), 640, cy);
    }
    for (const b of rowButtons(r, i)){
      const hot = hoverIds.includes(b.id);
      g.fillStyle = hot ? (b.danger ? '#e04858' : '#3d8bff') : (b.danger ? '#7a2630' : '#2d3a4f');
      rr(g, b.x0, b.y0, b.x1-b.x0, b.y1-b.y0, 18); g.fill();
      if (hot){ g.strokeStyle = '#fff'; g.lineWidth = 6; rr(g, b.x0, b.y0, b.x1-b.x0, b.y1-b.y0, 18); g.stroke(); }
      g.fillStyle = '#fff'; g.textAlign = 'center';
      g.font = (b.text === '+' || b.text === '−') ? 'bold 52px sans-serif' : 'bold 34px sans-serif';
      g.fillText(b.text, (b.x0+b.x1)/2, (b.y0+b.y1)/2 + 2);
    }
  }
  ptex.needsUpdate = true;
};

const tmpP = new THREE.Vector3(), tmpDir = new THREE.Vector3();
// パネルを自分の正面（少し下）に出す。ほかのパネル（動画ライブラリなど）も使う
A.showPanelAt = (mesh, like) => {
  if (like){                      // 別のパネルと同じ場所に出す
    mesh.position.copy(like.position); mesh.quaternion.copy(like.quaternion); mesh.visible = true; return;
  }
  camera.getWorldPosition(tmpP);
  camera.getWorldDirection(tmpDir);
  tmpDir.y = 0;
  if (tmpDir.lengthSq() < 1e-4) tmpDir.set(0, 0, -1);
  tmpDir.normalize();
  mesh.position.copy(tmpP).addScaledVector(tmpDir, 0.8);
  mesh.position.y = tmpP.y - 0.15;
  mesh.lookAt(tmpP.x, mesh.position.y, tmpP.z);
  mesh.visible = true;
};
A.uiPanels = [];   // ほかのパネル：{ mesh, click(uv), hover(uv) → ボタンのid, draw(), close() }
// メニューは開くたびに、いつも目の前に出す（見失わないように）。開いたあとは上の帯をつかんで動かせる
A.menuPose = null;
function placeMenu(mesh){
  return false;
}
A.placeMenu = placeMenu;
// メニューが出ているか（出ている間は、何もない所をつまんでもVR180の映像をつかまない）
A.panelOpen = () => panel.visible || A.uiPanels.some(p => p.mesh.visible && !p.small);   // 写真の下の小さなボタン（small）はメニューに数えない
// パネルが今、自分から見えているか（正面の左右およそ40°以内・3m以内）
const viewV = new THREE.Vector3(), viewD = new THREE.Vector3(), viewE = new THREE.Vector3();
function inView(mesh){
  camera.getWorldPosition(viewE);
  camera.getWorldDirection(viewD);
  viewV.copy(mesh.position).sub(viewE);
  const d = viewV.length();
  return d < 3 && viewV.normalize().dot(viewD) > Math.cos(40 * Math.PI / 180);
}
A.inView = inView;
function togglePanel(){
  // 見えているときだけ閉じる。出ているのに見えない所にあるときは、目の前に呼び戻す
  if (panel.visible && inView(panel)){ panel.visible = false; return; }
  if (placeMenu(panel)){ A.drawPanel(); panel.visible = true; return; }
  camera.getWorldPosition(tmpP);
  camera.getWorldDirection(tmpDir);
  tmpDir.y = 0;
  if (tmpDir.lengthSq() < 1e-4) tmpDir.set(0, 0, -1);
  tmpDir.normalize();
  panel.position.copy(tmpP).addScaledVector(tmpDir, 0.8);
  panel.position.y = tmpP.y - 0.15;
  panel.lookAt(tmpP.x, panel.position.y, tmpP.z);
  A.drawPanel();
  panel.visible = true;
}

function buttonAt(uv){
  const px = uv.x * PW, py = (1 - uv.y) * PH;
  for (const b of allButtons()){
    if (px >= b.x0 && px <= b.x1 && py >= b.y0 && py <= b.y1) return b;
  }
  return null;
}
function clickPanel(hit){
  const b = buttonAt(hit.uv);
  if (b) b.act();
}

// =====================================================================
// コントローラー操作
// =====================================================================
const raycaster = new THREE.Raycaster();
const tmpA = new THREE.Vector3(), tmpB = new THREE.Vector3();
const CYAN = 0x00ffff, YELLOW = 0xffcc00, GREEN = 0x33ff66;

function handDistance(){
  controllers[0].getWorldPosition(tmpA);
  controllers[1].getWorldPosition(tmpB);
  return tmpA.distanceTo(tmpB);
}
function setRay(c){
  const m = new THREE.Matrix4().extractRotation(c.matrixWorld);
  raycaster.ray.origin.setFromMatrixPosition(c.matrixWorld);
  raycaster.ray.direction.set(0,0,-1).applyMatrix4(m);
}
function buzz(c, power = 0.6, ms = 60){
  try { const h = c.userData.gamepad && c.userData.gamepad.hapticActuators; h && h[0] && h[0].pulse(power, ms); } catch (e) {}
}

// ===== 写真に直接触れてつかむ =====
//   素手：親指と人差し指の先の真ん中（つまんだ所）、コントローラー：握っている所。
//   そこから写真の面まで（表・裏どちらからでも）10cm 以内なら「触れている」とみなす。
//   もう片方の手で持っている写真にも触れられる（両手で持って拡大縮小するため）
const TOUCH = 0.10;
const touchRay = new THREE.Raycaster(), touchN = new THREE.Vector3(), touchQ = new THREE.Quaternion(),
      touchP = new THREE.Vector3(), touchC = new THREE.Vector3();
function touchPoint(i, out){
  const h = hands[i];
  const it = joint(h, 'index-finger-tip'), th = joint(h, 'thumb-tip');
  if (it && th) return out.addVectors(it, th).multiplyScalar(0.5);
  const g = grips[i];
  if (renderer.xr.isPresenting && g.visible){ g.getWorldPosition(out); return out; }
  return null;
}
function touchHit(p){
  let best = null, bd = TOUCH;
  touchRay.near = 0; touchRay.far = 0.4;
  for (const obj of [...photos, ...(A.people || [])]){
    if (obj.parent !== scene && !controllers.includes(obj.parent)) continue;
    // 遠い写真は調べない（形の細かい写真を全部調べると重いので）
    if (obj.geometry && obj.geometry.boundingSphere){
      touchC.copy(obj.geometry.boundingSphere.center).applyMatrix4(obj.matrixWorld);
      if (touchC.distanceTo(p) > obj.geometry.boundingSphere.radius * obj.scale.x + 0.2) continue;
    }
    obj.getWorldQuaternion(touchQ);
    touchN.set(0, 0, 1).applyQuaternion(touchQ);
    for (const s of [1, -1]){
      touchRay.ray.origin.copy(p).addScaledVector(touchN, 0.2 * s);
      touchRay.ray.direction.copy(touchN).multiplyScalar(-s);
      const h = touchRay.intersectObject(obj, false)[0];
      if (!h) continue;
      const d = Math.abs(h.distance - 0.2);
      if (d < bd){ bd = d; best = obj; }
    }
  }
  return best;
}

// つかむ（もう片方の手が同じ写真を持っていれば、両手で拡大縮小）
function grab(c, i, obj){
  A.autoArranged = false;
  const other = controllers[1 - i];
  if (other.userData.held === obj){
    A.twoHand = { obj, d0: Math.max(0.02, handDistance()), s0: obj.scale.x };
    c.userData.scaler = true;
    c.userData.lineMat.color.set(YELLOW);
    other.userData.lineMat.color.set(YELLOW);
  } else {
    c.attach(obj);
    c.userData.held = obj;
  }
}

// 指している場所に出す輪（メニューの上で、どこを指しているか分かるように）。明るい部屋でも見えるよう黒いふちつき
function makeDot(){
  const d = new THREE.Group();
  const ring = (r0, r1, color, opacity) => {
    const m = new THREE.Mesh(new THREE.RingGeometry(r0, r1, 32),
      new THREE.MeshBasicMaterial({ color, transparent: true, opacity, depthTest: false, side: THREE.DoubleSide }));
    m.renderOrder = 1002;
    d.add(m);
    return m;
  };
  ring(0.009, 0.016, 0x000000, 0.45);
  d.userData.ring = ring(0.011, 0.014, 0xffffff, 1);
  const c = new THREE.Mesh(new THREE.CircleGeometry(0.004, 20),
    new THREE.MeshBasicMaterial({ color: 0xffffff, depthTest: false, side: THREE.DoubleSide }));
  c.renderOrder = 1002;
  d.add(c);
  d.visible = false;
  scene.add(d);
  return d;
}

// 手から出る光の棒（1ピクセルの線では見えにくいので、太さのある棒にする）
//   長さ1mの棒を、指している所までの長さに伸び縮みさせる。手元が太く、先が細い。黒い薄い影で明るい部屋でも見える
function makeBeam(){
  const group = new THREE.Group();
  const tube = (r0, r1, mat) => {
    const geo = new THREE.CylinderGeometry(r1, r0, 1, 12, 1, true);
    geo.rotateX(-Math.PI / 2);          // 先（細い方）が -Z
    geo.translate(0, 0, -0.5);          // 手元から前に 1m
    const m = new THREE.Mesh(geo, mat);
    m.renderOrder = 1001;               // メニューより手前に描く（メニューの裏に隠れないように）
    m.raycast = () => {};
    group.add(m);
    return m;
  };
  const shade = new THREE.MeshBasicMaterial({ color: 0x000000, transparent: true, opacity: 0.3, depthTest: false });
  const core = new THREE.MeshBasicMaterial({ color: CYAN, transparent: true, opacity: 0.95, depthTest: false });
  tube(0.0055, 0.0022, shade);
  tube(0.0032, 0.0011, core);
  group.scale.z = 3;
  return { group, core };
}

const controllers = [0,1].map(i => {
  const c = renderer.xr.getController(i);
  const { group: line, core: lineMat } = makeBeam();
  c.add(line);
  c.userData.line = line;
  c.userData.lineMat = lineMat;
  c.userData.dot = makeDot();
  c.userData.prevBtn = {};
  c.addEventListener('connected', e => c.userData.gamepad = e.data.gamepad);

  c.addEventListener('selectstart', () => {
    setRay(c);
    const others = A.uiPanels.filter(p => p.mesh.visible && (A.laserOn || !p.small));
    const targets = [panel, ...others.map(p => p.mesh)].filter(o => o.visible);
    if (targets.length){
      const ph = raycaster.intersectObjects(targets, false)[0];
      if (ph && inDragZone(ph)){            // 上の帯をつかんだら、メニューを動かす
        startDrag(c, i, ph);
        return;
      }
      // スクロールできる一覧（写真・動画ライブラリ）は、離したときに押したことにする（つまんで上下に動かすとスクロール）
      const sp = ph && ph.object !== panel && others.find(p => p.mesh === ph.object);
      // つまんだまま横に動かす所（VR180のシークバーなど）：つまんでいる間、光線の先についてくる
      if (sp && sp.dragArea && sp.dragArea(ph.uv)){
        slides[i] = { p: sp };
        sp.dragMove(ph.uv, i);
        buzz(c, 0.3, 30);
        return;
      }
      if (sp && sp.scrollArea && sp.scrollArea(ph.uv)){
        sp.scrollStop();
        scrolls[i] = { p: sp, uv: ph.uv.clone(), last: ph.uv.y, moved: 0, dragging: false, vel: 0 };
        return;
      }
      if (ph){
        if (ph.object === panel) clickPanel(ph);
        else others.find(p => p.mesh === ph.object).click(ph.uv);
        buzz(c, 0.3, 30);
        return;
      }
    }
    // 写真に直接触れていれば、それをつかむ（光線の ON・OFF に関係なく）
    const tp = touchPoint(i, touchP);
    const touched = tp && touchHit(tp);
    if (touched){ grab(c, i, touched); buzz(c, 0.3, 30); return; }
    // もう片方の手で写真を持っているときは、どこでつまんでも「両手で拡大縮小」になる
    //   （つまんだ手を広げると大きく、近づけると小さく。写真に触れていなくてよい）
    const otherHeld = controllers[1 - i].userData.held;
    if (otherHeld){ grab(c, i, otherHeld); buzz(c, 0.3, 30); return; }
    if (!A.laserOn) return;                 // 光線が OFF のときは、遠くの写真はつかまない
    const hit = raycaster.intersectObjects([...photos, ...(A.people || [])], false)[0];
    if (!hit) return;
    grab(c, i, hit.object);
  });

  c.addEventListener('selectend', () => {
    const other = controllers[1 - i];
    if (slides[i]){
      const sl = slides[i];
      slides[i] = null;
      if (sl.p.mesh.visible) sl.p.dragEnd(i);
      buzz(c, 0.2, 20);
      return;
    }
    if (scrolls[i]){
      const sv = scrolls[i];
      scrolls[i] = null;
      if (!sv.p.mesh.visible) return;
      if (sv.dragging) sv.p.flingPx(sv.vel);          // 動かしていたら、勢いで少し流す
      else { sv.p.click(sv.uv); buzz(c, 0.3, 30); }   // 動かさずに離したら、押したことにする
      return;
    }
    if (drags[i]){ endDrag(c, i); return; }
    if (c.userData.scaler){
      c.userData.scaler = false;
      A.twoHand = null;
    }
    const obj = c.userData.held;
    if (obj){
      scene.attach(obj);
      c.userData.held = null;
      A.twoHand = null;
      other.userData.scaler = false;
      // 壁・床・天井の近くで離したら、ピタッと吸い付く
      //   （「写真が歩いてくる」で歩いている写真は吸い付かせない。離すと列に戻って歩き続ける）
      const s = obj.userData.inParade ? null : A.findSnap(obj);
      if (s){ A.applySnap(obj, s); buzz(c); }
    }
    c.userData.lineMat.color.set(CYAN);
    other.userData.lineMat.color.set(CYAN);
  });

  scene.add(c);
  return c;
});

// ===== メニューを動かす =====
//   上の帯をつかむと、光の棒の先にくっついて動く（いつもこっちを向く）。スティックの上下で近づける・遠ざける
const drags = [null, null];
// 一覧のスクロール（つまんで上下に動かす）
const scrolls = [null, null];
// つまんだまま横に動かしている所（VR180のシークバーなど）
const slides = [null, null];
const SCROLL_START = 24;   // これだけ（キャンバスのピクセル）動かしたらスクロールにする。小さい手ぶれは押したことにする
function updateScrolls(dt){
  controllers.forEach((c, i) => {
    const sl = slides[i];
    if (sl){
      if (!sl.p.mesh.visible){ slides[i] = null; return; }
      setRay(c);
      const hit = raycaster.intersectObject(sl.p.mesh, false)[0];
      if (hit) sl.p.dragMove(hit.uv, i);
      return;
    }
    const sv = scrolls[i];
    if (sv){
      if (!sv.p.mesh.visible){ scrolls[i] = null; return; }
      setRay(c);
      const hit = raycaster.intersectObject(sv.p.mesh, false)[0];
      if (!hit) return;
      const dpx = (hit.uv.y - sv.last) * sv.p.ph;      // 上に動かすと一覧も上に流れる（指についてくる）
      sv.last = hit.uv.y;
      sv.moved += Math.abs(dpx);
      if (!sv.dragging && sv.moved > SCROLL_START){ sv.dragging = true; buzz(c, 0.15, 15); }
      if (sv.dragging){
        sv.p.scrollPx(dpx);
        if (dt > 0) sv.vel = sv.vel * 0.6 + (dpx / dt) * 0.4;
      }
      return;
    }
    // コントローラーのスティック上下：指している一覧をスクロール
    const hp = c.userData.hoverPanel, gp = c.userData.gamepad;
    if (hp && hp.scrollPx && !c.userData.held && !drags[i] && gp && gp.axes.length >= 4 && Math.abs(gp.axes[3]) > 0.15)
      hp.scrollPx(gp.axes[3] * 900 * dt);
  });
}
const dragPt = new THREE.Vector3(), dragOff = new THREE.Vector3(), dragCam = new THREE.Vector3();
function inDragZone(hit){
  const top = 1 - hit.uv.y;                     // 上から何割の所か
  if (hit.object === panel) return top * PH < HEAD;
  const p = A.uiPanels.find(q => q.mesh === hit.object);
  return !!(p && p.dragTop && top < p.dragTop);
}
function startDrag(c, i, hit){
  const local = hit.object.worldToLocal(hit.point.clone());
  drags[i] = { mesh: hit.object, d: hit.distance, off: new THREE.Vector3(local.x, local.y, 0) };
  c.userData.lineMat.color.set(YELLOW);
  c.userData.dot.visible = false;
  buzz(c, 0.4, 40);
}
function endDrag(c, i){
  const m = drags[i].mesh;
  drags[i] = null;
  A.menuPose = { pos: m.position.clone() };     // 次に開くときもここに出す
  c.userData.lineMat.color.set(CYAN);
  buzz(c, 0.2, 20);
}
function updateDrag(){
  camera.getWorldPosition(dragCam);
  controllers.forEach((c, i) => {
    const dr = drags[i];
    if (!dr) return;
    if (!dr.mesh.visible){ drags[i] = null; c.userData.lineMat.color.set(CYAN); return; }
    const gp = c.userData.gamepad;
    if (gp && gp.axes.length >= 4) dr.d = Math.min(3, Math.max(0.3, dr.d - gp.axes[3] * 0.02));
    setRay(c);
    dragPt.copy(raycaster.ray.origin).addScaledVector(raycaster.ray.direction, dr.d);
    dr.mesh.position.copy(dragPt);
    dr.mesh.lookAt(dragCam);
    dragOff.copy(dr.off).applyQuaternion(dr.mesh.quaternion);
    dr.mesh.position.sub(dragOff);              // つかんだ所が光の棒の先に来るように
    c.userData.line.scale.z = dr.d;
  });
}

// パネルのどこを指しているかを毎フレーム調べて、変わったら描き直す
function updatePanelHover(){
  const ids = [], extra = [];
  // 写真の下の小さなボタン（small）は、光線が OFF なら光線の的にしない（指で触って押す）
  const targets = [panel, ...A.uiPanels.filter(p => A.laserOn || !p.small).map(p => p.mesh)].filter(o => o.visible);
  // 光線が OFF でも光線を出すのは、メニュー（パネル・一覧）が出ているときだけ。小さなボタンでは出さない
  const open = panel.visible || A.uiPanels.some(p => p.mesh.visible && !p.small);
  controllers.forEach((c, i) => {
    const dot = c.userData.dot;
    ids[i] = null; extra[i] = null; c.userData.hoverPanel = null;
    // 光線が OFF でも、パネルが出ている間・パネルを動かしている間は光線を出す
    const show = A.laserOn || open || !!drags[i];
    c.userData.line.visible = show;
    if (!show){ dot.visible = false; return; }
    let hit = null;
    if (targets.length && renderer.xr.isPresenting && !c.userData.held && !drags[i]){
      setRay(c);
      hit = raycaster.intersectObjects(targets, false)[0] || null;
    }
    if (drags[i]){ dot.visible = false; return; }
    if (hit){
      hit.object.getWorldQuaternion(dot.quaternion);   // 輪をメニューの面に沿わせる
      dot.position.copy(hit.point);
      dot.visible = true;
      c.userData.line.scale.z = hit.distance;   // 光線をパネルで止める
      const drag = inDragZone(hit);
      if (hit.object === panel){
        const b = drag ? null : buttonAt(hit.uv);
        ids[i] = drag ? 'drag' : (b ? b.id : null);
      } else {
        const p = A.uiPanels.find(p => p.mesh === hit.object);
        extra[i] = { p, id: drag ? 'drag' : p.hover(hit.uv) };
        c.userData.hoverPanel = p;
      }
      const on = ids[i] || (extra[i] && extra[i].id);
      if (!c.userData.scaler) c.userData.lineMat.color.set(drag ? YELLOW : on ? 0xffffff : CYAN);   // ボタンの上では白く光る
      dot.userData.ring.material.color.set(drag ? YELLOW : 0xffffff);
    } else {
      dot.visible = false;
      c.userData.line.scale.z = 3;
      if (!c.userData.held && !c.userData.scaler) c.userData.lineMat.color.set(CYAN);
    }
  });
  if (ids[0] !== hoverIds[0] || ids[1] !== hoverIds[1]){
    // 新しいボタンに乗ったら軽く震える
    controllers.forEach((c, i) => { if (ids[i] && ids[i] !== hoverIds[i]) buzz(c, 0.15, 15); });
    hoverIds = ids;
    A.drawPanel();
  }
  for (const p of A.uiPanels){
    const h = [0, 1].map(i => extra[i] && extra[i].p === p ? extra[i].id : null);
    const prev = p.hoverIds || [null, null];
    if (h[0] !== prev[0] || h[1] !== prev[1]){
      controllers.forEach((c, i) => { if (h[i] && h[i] !== prev[i]) buzz(c, 0.15, 15); });
      p.hoverIds = h;
      p.draw();
    }
  }
}

// ===== 写真の削除 =====
function disposePhoto(m){
  if (m.userData.splat){ A.disposePerson(m); return; }   // 立体人物（splat.js）
  m.parent && m.parent.remove(m);
  // 動画なら再生を止めて手放す（止めないと、見えないまま読み続けて重くなる）
  const v = m.userData.video;
  if (v){ try { v.pause(); URL.revokeObjectURL(v.src); v.removeAttribute('src'); v.load(); } catch (e) {} m.userData.video = null; }
  const texs = new Set();
  for (const mat of [m.material, m.userData.back.material]){
    for (const k of ['map','maskMap','depthMap']) texs.add(mat.uniforms[k].value);
    mat.dispose();
  }
  texs.forEach(t => t && t.dispose());
  m.geometry.dispose();
  const i = photos.indexOf(m);
  if (i >= 0) photos.splice(i, 1);
}
A.disposePhoto = m => {
  for (const o of controllers) if (o.userData.held === m){ o.userData.held = null; o.userData.lineMat.color.set(CYAN); }
  if (A.twoHand && A.twoHand.obj === m) A.releaseAll();
  disposePhoto(m);
};
A.releaseAll = () => {
  A.twoHand = null;
  for (const c of controllers){
    if (c.userData.held) scene.attach(c.userData.held);
    c.userData.held = null;
    c.userData.scaler = false;
    c.userData.lineMat.color.set(CYAN);
  }
};
function deleteHeld(c){
  const m = c.userData.held;
  if (!m) return;
  for (const o of controllers) if (o.userData.held === m) o.userData.held = null;
  if (A.twoHand && A.twoHand.obj === m) A.releaseAll();
  c.userData.lineMat.color.set(CYAN);
  disposePhoto(m);
  A.drawPanel();
}
function removeAllPhotos(){
  A.releaseAll();
  [...photos].forEach(disposePhoto);
  [...(A.people || [])].forEach(disposePhoto);
  A.status.textContent = '写真を全部消しました。';
  A.drawPanel();
}

// 手・コントローラーの位置（グリップ）
const grips = [0,1].map(i => { const g = renderer.xr.getControllerGrip(i); scene.add(g); return g; });
// 素手（ハンドトラッキング）の関節。つながったときに左右どちらの手かを覚える
const hands = [0,1].map(i => {
  const h = renderer.xr.getHand(i);
  h.userData.side = null;
  h.addEventListener('connected', e => { h.userData.side = e.data.hand ? e.data.handedness : null; });
  h.addEventListener('disconnected', () => { h.userData.side = null; });
  scene.add(h);
  return h;
});
// 関節がとれていれば、その位置（とれていなければ null）
function joint(h, name){
  if (!h.visible || !h.userData.side) return null;          // 素手でない（コントローラーを持っている）
  const j = h.joints && h.joints[name];
  return j && j.visible ? j.position : null;
}
A.handJoint = (i, name) => joint(hands[i], name);   // ほかの部品（vrseek.js）から指先の位置を見るため
A.pointing = i => !!hoverIds[i] || A.uiPanels.some(p => p.mesh.visible && p.hoverIds && p.hoverIds[i]);   // その手でパネルのボタンを指しているか（beckon.js）
A.heldBy = i => controllers[i].userData.held || null;   // その手でつまんでいる写真（wave.js の指の選択肢で使う）
const handQ = new THREE.Quaternion();
const hv = { a: new THREE.Vector3(), b: new THREE.Vector3(), n: new THREE.Vector3(), s: new THREE.Vector3(), f: new THREE.Vector3() };
const bodyCam = new THREE.Vector3(), bodyDir = new THREE.Vector3();
function updateHands(){
  // 体の筒：目の位置から少し後ろ（頭の真ん中・背骨のあたり）を軸にして、頭の上12cmまで
  const body = A.handU.uBody.value;
  if (renderer.xr.isPresenting){
    camera.getWorldPosition(bodyCam);
    camera.getWorldDirection(bodyDir);
    bodyDir.y = 0;
    if (bodyDir.lengthSq() > 1e-4) bodyDir.normalize();
    body.set(bodyCam.x - bodyDir.x * 0.08, bodyCam.y + 0.12, bodyCam.z - bodyDir.z * 0.08);
  } else body.copy(A.FAR);
  grips.forEach((g, i) => {
    const u = A.handU['uHand' + i].value;
    const dir = A.handU['uHandDir' + i].value, side = A.handU['uHandSide' + i].value;
    const h = hands[i];
    const w = joint(h, 'wrist'), mid = joint(h, 'middle-finger-phalanx-proximal'),
          ix = joint(h, 'index-finger-metacarpal'), pk = joint(h, 'pinky-finger-metacarpal');
    if (renderer.xr.isPresenting && w && mid && ix && pk){
      // 素手で「手の形にくり抜く」なら、楕円は使わない（handcut.js が手の形にくり抜く）
      if (settings.handCut !== 'off'){ u.copy(A.FAR); return; }
      // 素手：手のひらの真ん中から、指の付け根の向きに伸ばす。横は人差し指〜小指の向き
      u.addVectors(w, mid).multiplyScalar(0.5);
      dir.subVectors(mid, w).normalize();
      side.subVectors(ix, pk);
      side.addScaledVector(dir, -side.dot(dir)).normalize();
      return;
    }
    if (renderer.xr.isPresenting && g.visible) g.getWorldPosition(u);
    else u.copy(A.FAR);
    controllers[i].getWorldQuaternion(handQ);
    dir.set(0, 0, -1).applyQuaternion(handQ).normalize();
    side.set(1, 0, 0).applyQuaternion(handQ).normalize();
  });
}

// ===== 素手でメニューを出す・光線を切り替える =====
//   左手の手のひらを顔に向けると、手のひらの上に「歯車」と「光線」の2つのボタンが出る。
//   （右手には出さない。「手・表示」の「手のひらのボタン」を「両手」にすると、右手にも出る）
//   もう片方の手の人差し指で触ると、歯車：調整パネルを開く／閉じる、光線：光線の ON・OFF
//   歯車を触ったまま 1.5秒 長押しすると、VRを出る（0.4秒たつと歯車のまわりに赤い輪が出て、一周したら出る）
//   コントローラーでは、スティックの押し込みを 1.5秒 長押しすると VRを出る
//   「写真が歩いてくる」が ON のときは、歯車の指先側に「一時停止」ボタンも出る（⏸ 止める／▶ 歩き出す）
//   VR180の動画が出ているときは、同じ場所に VR180 の一時停止ボタンが出る（止めるとシークバーが出る：vrseek.js）
//     歯車の小指側には、VR180の傾き・向き・大きさを元に戻す「リセット」ボタンも出る（10秒以内にもう一度触ると取り消し）
function makePalmButton(cv){
  const mat = new THREE.MeshBasicMaterial({ map: new THREE.CanvasTexture(cv), transparent: true, depthTest: false });
  mat.map.colorSpace = THREE.SRGBColorSpace;
  const b = new THREE.Mesh(new THREE.CircleGeometry(0.02, 32), mat);
  b.renderOrder = 1003;
  b.visible = false;
  scene.add(b);
  return b;
}
const gearCv = document.createElement('canvas'); gearCv.width = gearCv.height = 128;
(() => {
  const g = gearCv.getContext('2d');
  g.fillStyle = 'rgba(18,22,30,0.9)'; g.beginPath(); g.arc(64, 64, 60, 0, Math.PI * 2); g.fill();
  g.strokeStyle = '#7cf'; g.lineWidth = 6; g.stroke();
  g.fillStyle = '#fff'; g.font = 'bold 72px sans-serif'; g.textAlign = 'center'; g.textBaseline = 'middle';
  g.fillText('⚙', 64, 68);
})();
const gearBtn = makePalmButton(gearCv);

// 光線ボタン：ON のときは水色の光線、OFF のときは灰色の光線に赤い斜線
const laserCv = document.createElement('canvas'); laserCv.width = laserCv.height = 128;
const laserBtn = makePalmButton(laserCv);
function drawLaserBtn(){
  const g = laserCv.getContext('2d'), on = A.laserOn;
  g.clearRect(0, 0, 128, 128);
  g.fillStyle = 'rgba(18,22,30,0.9)'; g.beginPath(); g.arc(64, 64, 60, 0, Math.PI * 2); g.fill();
  g.strokeStyle = on ? '#3f6' : '#888'; g.lineWidth = 6; g.stroke();
  g.lineCap = 'round';
  g.strokeStyle = on ? '#0ff' : '#777'; g.lineWidth = 10;
  g.beginPath(); g.moveTo(36, 92); g.lineTo(92, 36); g.stroke();
  g.fillStyle = on ? '#fff' : '#999'; g.beginPath(); g.arc(92, 36, 9, 0, Math.PI * 2); g.fill();
  if (!on){
    g.strokeStyle = '#f44'; g.lineWidth = 9;
    g.beginPath(); g.moveTo(34, 34); g.lineTo(94, 94); g.stroke();
  }
  laserBtn.material.map.needsUpdate = true;
}
drawLaserBtn();

// 歩く一時停止ボタン：「写真が歩いてくる」が ON のときだけ、歯車の指先側に出る
//   歩いているときは ⏸（押すと一時停止）、止めているときは ▶（押すと歩き出す）
const pauseCv = document.createElement('canvas'); pauseCv.width = pauseCv.height = 128;
const pauseBtn = makePalmButton(pauseCv);
let pauseDrawn = null;
function drawPauseBtn(){
  const vr180 = !!(A.vr180Shown && A.vr180Shown());
  const paused = vr180 ? !!(A.vr180Paused && A.vr180Paused()) : settings.paradePause === 'on';
  if (pauseDrawn === paused) return;
  pauseDrawn = paused;
  const g = pauseCv.getContext('2d');
  g.clearRect(0, 0, 128, 128);
  g.fillStyle = 'rgba(18,22,30,0.9)'; g.beginPath(); g.arc(64, 64, 60, 0, Math.PI * 2); g.fill();
  g.strokeStyle = paused ? '#fc6' : '#7cf'; g.lineWidth = 6; g.stroke();
  g.fillStyle = '#fff';
  if (paused){ g.beginPath(); g.moveTo(48, 36); g.lineTo(96, 64); g.lineTo(48, 92); g.closePath(); g.fill(); }
  else { g.fillRect(40, 36, 16, 56); g.fillRect(72, 36, 16, 56); }
  pauseBtn.material.map.needsUpdate = true;
}

// VR180の傾き・向き・大きさを元に戻すボタン：VR180が出ているときだけ、歯車の小指側に出る
const resetCv = document.createElement('canvas'); resetCv.width = resetCv.height = 128;
const resetBtn = makePalmButton(resetCv);
let resetDrawn = null;
function drawResetBtn(){
  const undo = !!(A.vr180CanUndo && A.vr180CanUndo());
  if (resetDrawn === undo) return;
  resetDrawn = undo;
  const g = resetCv.getContext('2d'), col = undo ? '#fc6' : '#fff';
  g.clearRect(0, 0, 128, 128);
  g.fillStyle = 'rgba(18,22,30,0.9)'; g.beginPath(); g.arc(64, 64, 60, 0, Math.PI * 2); g.fill();
  g.strokeStyle = undo ? '#fc6' : '#7cf'; g.lineWidth = 6; g.stroke();
  // 左回りの丸い矢印
  g.strokeStyle = col; g.lineWidth = 9; g.lineCap = 'butt';
  g.beginPath(); g.arc(64, 50, 23, -Math.PI * 0.75, Math.PI * 0.85); g.stroke();
  g.fillStyle = col; g.beginPath(); g.moveTo(34, 20); g.lineTo(34, 47); g.lineTo(60, 39); g.closePath(); g.fill();
  g.font = 'bold 22px sans-serif'; g.textAlign = 'center'; g.textBaseline = 'middle';
  g.fillText(undo ? '取り消す' : 'リセット', 64, 94);
  resetBtn.material.map.needsUpdate = true;
}

// VRを出る（長押し）
const EXIT_HOLD = 1500, EXIT_SHOW = 400;   // 出るまでの長押しの時間・赤い輪が出始めるまでの時間（ミリ秒）
function exitVR(){
  A.uiPanels.forEach(p => p.close());
  panel.visible = false;
  const s = renderer.xr.getSession && renderer.xr.getSession();
  if (s) s.end().catch(() => {});
}
// 長押しの進み具合を、歯車のまわりの赤い輪で見せる
const exitCv = document.createElement('canvas'); exitCv.width = exitCv.height = 256;
const exitRing = (() => {
  const mat = new THREE.MeshBasicMaterial({ map: new THREE.CanvasTexture(exitCv), transparent: true, depthTest: false });
  mat.map.colorSpace = THREE.SRGBColorSpace;
  const b = new THREE.Mesh(new THREE.PlaneGeometry(0.09, 0.09), mat);
  b.renderOrder = 1004;
  b.visible = false;
  scene.add(b);
  return b;
})();
let exitDrawn = -1;
function drawExitRing(f){
  const q = Math.round(f * 60);
  if (q === exitDrawn) return;
  exitDrawn = q;
  const g = exitCv.getContext('2d');
  g.clearRect(0, 0, 256, 256);
  g.lineCap = 'round';
  g.strokeStyle = 'rgba(0,0,0,0.5)'; g.lineWidth = 16;
  g.beginPath(); g.arc(128, 128, 64, 0, Math.PI * 2); g.stroke();
  g.strokeStyle = '#f44'; g.lineWidth = 12;
  g.beginPath(); g.arc(128, 128, 64, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * f); g.stroke();
  g.font = 'bold 30px sans-serif'; g.textAlign = 'center'; g.textBaseline = 'middle';
  g.lineWidth = 6; g.strokeStyle = 'rgba(0,0,0,0.8)'; g.strokeText('VRを出る', 128, 232);
  g.fillStyle = '#fff'; g.fillText('VRを出る', 128, 232);
  exitRing.material.map.needsUpdate = true;
}
function toggleMenus(){
  const open = A.uiPanels.filter(p => p.mesh.visible);
  if (open.length){
    // ほかのパネル（ライブラリなど）が見えていれば閉じる。見えない所にあれば目の前に呼び戻す
    if (open.some(p => inView(p.mesh))) A.uiPanels.forEach(p => p.close());
    else open.forEach(p => { A.showPanelAt(p.mesh); if (p.draw) p.draw(); });
  }
  else togglePanel();
}
// ボタンは左手用・右手用の2組（絵は共通）。「両手」のときは、両方の手のひらに同時に出せる
const palmSets = {
  left:  { gearBtn, laserBtn, pauseBtn, resetBtn, exitRing, gearState: { armed: true, holdStart: 0 } },
  right: { gearBtn: gearBtn.clone(), laserBtn: laserBtn.clone(), pauseBtn: pauseBtn.clone(), resetBtn: resetBtn.clone(), exitRing: exitRing.clone(),
           gearState: { armed: true, holdStart: 0 } },
};
for (const k of ['gearBtn', 'laserBtn', 'pauseBtn', 'resetBtn', 'exitRing']) scene.add(palmSets.right[k]);

function updateHandMenu(){
  for (const s of Object.values(palmSets))
    s.gearBtn.visible = s.laserBtn.visible = s.pauseBtn.visible = s.resetBtn.visible = s.exitRing.visible = false;
  if (!renderer.xr.isPresenting) return;
  camera.getWorldPosition(tmpP);
  for (const h of hands){
    const side = h.userData.side, set = palmSets[side];
    if (!set || (side === 'right' && settings.palmHand !== 'both')) continue;
    if (!palmMenu(h, set)) set.gearState.holdStart = 0;      // 手のひらをそらしたら、長押しは数え直し
  }
}
// 1つの手のひらにボタンを出す。手のひらが顔を向いていなければ false
function palmMenu(h, { gearBtn, laserBtn, pauseBtn, resetBtn, exitRing, gearState }){
  const w = joint(h, 'wrist'), ix = joint(h, 'index-finger-metacarpal'),
        pk = joint(h, 'pinky-finger-metacarpal'), mid = joint(h, 'middle-finger-phalanx-proximal');
  if (!w || !ix || !pk || !mid) return false;
  // 手のひらの向き（右手と左手で向きが逆になる）
  hv.a.subVectors(ix, w); hv.b.subVectors(pk, w);
  hv.n.crossVectors(hv.a, hv.b);
  if (h.userData.side === 'left') hv.n.negate();
  hv.n.normalize();
  const c = hv.a.copy(w).add(mid).multiplyScalar(0.5);          // 手のひらの真ん中
  const toEye = hv.b.subVectors(tmpP, c).normalize();
  if (hv.n.dot(toEye) < 0.55) return false;                         // 手のひらが顔を向いていない
  gearBtn.position.copy(c).addScaledVector(hv.n, 0.06);
  gearBtn.lookAt(tmpP);
  gearBtn.visible = true;
  // 光線ボタンは、歯車の親指側（人差し指の付け根の方）に並べる
  hv.s.subVectors(ix, pk);
  hv.s.addScaledVector(hv.n, -hv.s.dot(hv.n));
  if (hv.s.lengthSq() < 1e-8) hv.s.set(1, 0, 0);
  hv.s.normalize();
  laserBtn.position.copy(gearBtn.position).addScaledVector(hv.s, 0.055);
  laserBtn.lookAt(tmpP);
  laserBtn.visible = true;
  // 一時停止ボタンは、歯車の指先側（中指の付け根の方）に並べる。
  //   VR180が出ているときは VR180 の一時停止（止めるとシークバーが出る）。それ以外は「写真が歩いてくる」が ON のときだけ
  const vr180 = !!(A.vr180Shown && A.vr180Shown());
  const walking = vr180 || settings.parade === 'on';
  if (walking){
    hv.f.subVectors(mid, w);
    hv.f.addScaledVector(hv.n, -hv.f.dot(hv.n));
    if (hv.f.lengthSq() < 1e-8) hv.f.set(0, 1, 0);
    hv.f.normalize();
    drawPauseBtn();
    pauseBtn.position.copy(gearBtn.position).addScaledVector(hv.f, 0.055);
    pauseBtn.lookAt(tmpP);
    pauseBtn.visible = true;
  }
  if (vr180){
    drawResetBtn();
    resetBtn.position.copy(gearBtn.position).addScaledVector(hv.s, -0.055);
    resetBtn.lookAt(tmpP);
    resetBtn.visible = true;
  }
  // もう片方の手の人差し指の先で触る（いちばん近いボタンが反応する）
  const other = hands.find(o => o !== h);
  const tip = other && joint(other, 'index-finger-tip');
  const dG = tip ? tip.distanceTo(gearBtn.position) : 9;
  const dL = tip ? tip.distanceTo(laserBtn.position) : 9;
  const dP = tip && walking ? tip.distanceTo(pauseBtn.position) : 9;
  const dR = tip && vr180 ? tip.distanceTo(resetBtn.position) : 9;
  const near = Math.min(dG, dL, dP, dR);
  const which = near === dG ? 'g' : near === dL ? 'l' : near === dP ? 'p' : 'r';
  gearBtn.scale.setScalar(near < 0.06 && which === 'g' ? 1.25 : 1);
  laserBtn.scale.setScalar(near < 0.06 && which === 'l' ? 1.25 : 1);
  pauseBtn.scale.setScalar(near < 0.06 && which === 'p' ? 1.25 : 1);
  resetBtn.scale.setScalar(near < 0.06 && which === 'r' ? 1.25 : 1);
  if (gearState.armed && near < 0.025){
    gearState.armed = false;
    gearState.holdStart = 0;
    if (which === 'g'){ gearState.holdStart = performance.now(); toggleMenus(); }
    else if (which === 'l') A.setLaser(!A.laserOn);
    else if (which === 'r') A.resetVR180 && A.resetVR180();
    else if (vr180 && A.vr180Toggle) A.vr180Toggle();
    else {
      A.setParam('paradePause', settings.paradePause === 'on' ? 'off' : 'on');
      A.note(settings.paradePause === 'on' ? '歩くのを一時停止しました' : '歩くのを再開しました');
    }
  }
  // 歯車を触ったままなら長押し。指が少し離れたら（3.5cm）やめる
  if (gearState.holdStart && dG > 0.035) gearState.holdStart = 0;
  if (gearState.holdStart){
    const held = performance.now() - gearState.holdStart;
    if (held > EXIT_SHOW){
      drawExitRing(Math.min(1, (held - EXIT_SHOW) / (EXIT_HOLD - EXIT_SHOW)));
      exitRing.position.copy(gearBtn.position).addScaledVector(hv.b.subVectors(tmpP, gearBtn.position).normalize(), 0.003);
      exitRing.quaternion.copy(gearBtn.quaternion);
      exitRing.visible = true;
    }
    if (held >= EXIT_HOLD){ gearState.holdStart = 0; exitVR(); }
  }
  if (near > 0.05) gearState.armed = true;
  return true;
}

function pressed(c, idx){
  const gp = c.userData.gamepad;
  const now = !!(gp && gp.buttons[idx] && gp.buttons[idx].pressed);
  const was = !!c.userData.prevBtn[idx];
  c.userData.prevBtn[idx] = now;
  return now && !was;
}

// 斜めから見たときに薄くする
const camPos = new THREE.Vector3(), wq = new THREE.Quaternion(), wn = new THREE.Vector3(),
      wp = new THREE.Vector3(), toCam = new THREE.Vector3();
const smooth01 = (a, b, x) => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t*t*(3 - 2*t); };
const fadeAt = ang => settings.fade >= 90 ? 1 : 1 - smooth01(settings.fade, settings.fade + 20, ang);

function updateFade(){
  camera.getWorldPosition(camPos);
  for (const m of photos){
    m.getWorldPosition(wp);
    m.getWorldQuaternion(wq);
    wn.set(0, 0, 1).applyQuaternion(wq);
    toCam.subVectors(camPos, wp).normalize();
    const ang = THREE.MathUtils.radToDeg(Math.acos(Math.min(1, Math.max(-1, wn.dot(toCam)))));
    const front = settings.back === 'show' ? fadeAt(Math.min(ang, 180 - ang)) : fadeAt(ang);
    m.material.uniforms.uOpacity.value = front;
    m.userData.back.material.uniforms.uOpacity.value = fadeAt(180 - ang);
  }
}

// =====================================================================
// 毎フレームの処理
// =====================================================================
let planeTick = 0;
let lastFrame = 0;
renderer.setAnimationLoop((time, frame) => {
  const dt = lastFrame ? Math.min(0.1, (time - lastFrame) / 1000) : 0;
  lastFrame = time;
  for (const f of A.frameHooks) f(dt);
  updateScrolls(dt);
  if (frame && planeTick++ % 30 === 0) A.updatePlanes(frame);
  if (A.arrangeWait >= 0 && renderer.xr.isPresenting && A.arrangeWait-- === 0) A.arrangeAround();

  for (const c of controllers){
    if (pressed(c, 3)){
      if (c.userData.held) deleteHeld(c);   // つかんでいれば その写真を削除
      else { toggleMenus(); c.userData.stickHold = performance.now(); }   // つかんでいなければ 調整パネル（ほかのパネルが出ていれば閉じる）
    }
    // スティックの押し込みを長押しすると VRを出る
    if (c.userData.stickHold){
      const gp = c.userData.gamepad;
      if (!(gp && gp.buttons[3] && gp.buttons[3].pressed)){ c.userData.stickHold = 0; c.userData.stickNoted = false; }
      else {
        const held = performance.now() - c.userData.stickHold;
        if (held > EXIT_SHOW && !c.userData.stickNoted){ c.userData.stickNoted = true; A.note('そのまま押し続けるとVRを出ます'); }
        if (held >= EXIT_HOLD){ c.userData.stickHold = 0; c.userData.stickNoted = false; exitVR(); }
      }
    }
    if (pressed(c, 4) && c.userData.held){
      const m = c.userData.held;
      A.setCut(m, !m.userData.cut);
    }
    if (pressed(c, 5)){
      A.allCut = !A.allCut;
      photos.forEach(m => A.setCut(m, A.allCut));
      A.drawPanel();
    }
  }

  if (A.geoDirty){
    A.geoDirty = false;
    photos.forEach(A.applyGeometry);
  }

  if (A.twoHand){
    const s = A.twoHand.s0 * handDistance() / A.twoHand.d0;
    A.twoHand.obj.scale.setScalar(Math.min(20, Math.max(0.05, s)));
  } else {
    for (const c of controllers){
      const obj = c.userData.held, gp = c.userData.gamepad;
      if (!obj) continue;
      if (gp && gp.axes.length >= 4) obj.scale.multiplyScalar(1 - gp.axes[3] * 0.02);
      // 離すと吸い付く場所にいるときは、光線が緑になる
      c.userData.lineMat.color.set(A.findSnap(obj) ? GREEN : CYAN);
    }
  }
  updateDrag();
  updatePanelHover();
  updateFade();
  updateHands();
  updateHandMenu();
  renderer.render(scene, camera);
});

addEventListener('resize', () => {
  camera.aspect = innerWidth/innerHeight; camera.updateProjectionMatrix();
  renderer.setSize(innerWidth, innerHeight);
});

A.syncHtml();
A.drawPanel();
