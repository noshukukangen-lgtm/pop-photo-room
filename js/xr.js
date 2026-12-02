// xr.js — VRの中の調整パネル、コントローラー操作、毎フレームの処理
import * as THREE from 'three';

const A = window.APP;
const { PARAMS, settings, photos, scene, camera, renderer } = A;

// =====================================================================
// VRの中の調整パネル
// =====================================================================
const PW = 1024, HEAD = 110, ROWH = 80;
const panelRows = [
  ...PARAMS.map(p => ({ type: p.options ? 'cycle' : 'num', p })),
  { type:'library' },
  { type:'cutall' },
  { type:'arrange' },
  { type:'clear' },
  { type:'footer' },
];
let clearArmed = 0;   // 「全部消す」の確認待ち（押した時刻）
let hoverIds = [];    // 今コントローラーで指しているボタン（左右の手の分）
const PH = HEAD + panelRows.length * ROWH + 24;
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

function rowButtons(r, i){
  const y = HEAD + i*ROWH, y0 = y + 10, y1 = y + ROWH - 10;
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
  else if (r.type === 'library') list = [
    { x0:660, x1:1000, y0, y1, text:'選ぶ・しまう', act:() => { if (A.openLibrary){ panel.visible = false; A.openLibrary(panel); } } },
  ];
  else if (r.type === 'arrange') list = [
    { x0:660, x1:1000, y0, y1, text:'取り囲む', act:() => { A.arrangeAround(); A.drawPanel(); } },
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
  else list = [
    { x0:30,  x1:500,  y0, y1, text:'初期値に戻す', act:() => A.resetParams() },
    { x0:530, x1:1000, y0, y1, text:'閉じる', act:() => { panel.visible = false; } },
  ];
  list.forEach((b, k) => b.id = i + '-' + k);
  return list;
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

  panelRows.forEach((r, i) => {
    const cy = HEAD + i*ROWH + ROWH/2;
    const rowHover = hoverIds.some(id => id && id.startsWith(i + '-'));
    if (rowHover){ g.fillStyle = 'rgba(80,140,255,0.15)'; rr(g, 16, HEAD + i*ROWH + 4, PW - 32, ROWH - 8, 16); g.fill(); }
    g.textAlign = 'left'; g.fillStyle = '#eee'; g.font = '36px sans-serif';
    if (r.type === 'num' || r.type === 'cycle') g.fillText(r.p.label, 36, cy);
    if (r.type === 'cutall') g.fillText('切り抜き（全部）', 36, cy);
    if (r.type === 'library') g.fillText('動画ライブラリ', 36, cy);
    if (r.type === 'arrange') g.fillText('並べ直す（人の大きさ）', 36, cy);
    if (r.type === 'clear') g.fillText(`写真（${photos.length} 枚）` + ((A.people || []).length ? `・人物 ${A.people.length}` : ''), 36, cy);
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
  });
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
// 自分で動かしたメニューは、近くにいれば次も同じ場所に出す（こっちを向けて）
A.menuPose = null;
function placeMenu(mesh){
  camera.getWorldPosition(tmpP);
  const mp = A.menuPose;
  if (mp && mp.pos.distanceTo(tmpP) < 2.5){
    mesh.position.copy(mp.pos);
    mesh.lookAt(tmpP);
    return true;
  }
  return false;
}
A.placeMenu = placeMenu;
function togglePanel(){
  if (panel.visible){ panel.visible = false; return; }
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
  for (let i = 0; i < panelRows.length; i++){
    for (const b of rowButtons(panelRows[i], i)){
      if (px >= b.x0 && px <= b.x1 && py >= b.y0 && py <= b.y1) return b;
    }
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
    const others = A.uiPanels.filter(p => p.mesh.visible);
    const targets = [panel, ...others.map(p => p.mesh)].filter(o => o.visible);
    if (targets.length){
      const ph = raycaster.intersectObjects(targets, false)[0];
      if (ph && inDragZone(ph)){            // 上の帯をつかんだら、メニューを動かす
        startDrag(c, i, ph);
        return;
      }
      if (ph){
        if (ph.object === panel) clickPanel(ph);
        else others.find(p => p.mesh === ph.object).click(ph.uv);
        buzz(c, 0.3, 30);
        return;
      }
    }
    const hit = raycaster.intersectObjects([...photos, ...(A.people || [])], false)[0];
    if (!hit) return;
    A.autoArranged = false;
    const other = controllers[1 - i];
    if (other.userData.held === hit.object){
      A.twoHand = { obj: hit.object, d0: handDistance(), s0: hit.object.scale.x };
      c.userData.scaler = true;
      c.userData.lineMat.color.set(YELLOW);
      other.userData.lineMat.color.set(YELLOW);
    } else {
      c.attach(hit.object);
      c.userData.held = hit.object;
    }
  });

  c.addEventListener('selectend', () => {
    const other = controllers[1 - i];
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
      const s = A.findSnap(obj);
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
  const targets = [panel, ...A.uiPanels.map(p => p.mesh)].filter(o => o.visible);
  controllers.forEach((c, i) => {
    const dot = c.userData.dot;
    let hit = null;
    if (targets.length && renderer.xr.isPresenting && !c.userData.held && !drags[i]){
      setRay(c);
      hit = raycaster.intersectObjects(targets, false)[0] || null;
    }
    ids[i] = null; extra[i] = null;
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
const handQ = new THREE.Quaternion();
const hv = { a: new THREE.Vector3(), b: new THREE.Vector3(), n: new THREE.Vector3() };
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

// ===== 素手でメニューを出す =====
//   左手（なければ右手）の手のひらを顔に向けると、手のひらの上に歯車のボタンが出る。
//   それをもう片方の手の人差し指で触ると、調整パネルが開く（もう一度触ると閉じる）
const gearCv = document.createElement('canvas'); gearCv.width = gearCv.height = 128;
(() => {
  const g = gearCv.getContext('2d');
  g.fillStyle = 'rgba(18,22,30,0.9)'; g.beginPath(); g.arc(64, 64, 60, 0, Math.PI * 2); g.fill();
  g.strokeStyle = '#7cf'; g.lineWidth = 6; g.stroke();
  g.fillStyle = '#fff'; g.font = 'bold 72px sans-serif'; g.textAlign = 'center'; g.textBaseline = 'middle';
  g.fillText('⚙', 64, 68);
})();
const gearBtn = new THREE.Mesh(new THREE.CircleGeometry(0.02, 32),
  new THREE.MeshBasicMaterial({ map: new THREE.CanvasTexture(gearCv), transparent: true, depthTest: false }));
gearBtn.material.map.colorSpace = THREE.SRGBColorSpace;
gearBtn.renderOrder = 1003;
gearBtn.visible = false;
scene.add(gearBtn);
const gearState = { armed: true, show: 0 };
function toggleMenus(){
  if (A.uiPanels.some(p => p.mesh.visible)) A.uiPanels.forEach(p => p.close());   // ほかのパネルが出ていれば閉じる
  else togglePanel();
}
function updateHandMenu(){
  gearBtn.visible = false;
  if (!renderer.xr.isPresenting) return;
  // ボタンを出す手：左手を優先
  const order = [...hands].sort((a, b) => (b.userData.side === 'left') - (a.userData.side === 'left'));
  camera.getWorldPosition(tmpP);
  for (const h of order){
    const w = joint(h, 'wrist'), ix = joint(h, 'index-finger-metacarpal'),
          pk = joint(h, 'pinky-finger-metacarpal'), mid = joint(h, 'middle-finger-phalanx-proximal');
    if (!w || !ix || !pk || !mid) continue;
    // 手のひらの向き（右手と左手で向きが逆になる）
    hv.a.subVectors(ix, w); hv.b.subVectors(pk, w);
    hv.n.crossVectors(hv.a, hv.b);
    if (h.userData.side === 'left') hv.n.negate();
    hv.n.normalize();
    const c = hv.a.copy(w).add(mid).multiplyScalar(0.5);          // 手のひらの真ん中
    const toEye = hv.b.subVectors(tmpP, c).normalize();
    if (hv.n.dot(toEye) < 0.55) continue;                         // 手のひらが顔を向いていない
    gearBtn.position.copy(c).addScaledVector(hv.n, 0.06);
    gearBtn.lookAt(tmpP);
    gearBtn.visible = true;
    // もう片方の手の人差し指の先で触る
    const other = hands.find(o => o !== h);
    const tip = other && joint(other, 'index-finger-tip');
    const d = tip ? tip.distanceTo(gearBtn.position) : 9;
    gearBtn.scale.setScalar(d < 0.06 ? 1.25 : 1);
    if (d < 0.025 && gearState.armed){
      gearState.armed = false;
      toggleMenus();
    }
    if (d > 0.05) gearState.armed = true;
    return;
  }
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
renderer.setAnimationLoop((time, frame) => {
  if (frame && planeTick++ % 30 === 0) A.updatePlanes(frame);
  if (A.arrangeWait >= 0 && renderer.xr.isPresenting && A.arrangeWait-- === 0) A.arrangeAround();

  for (const c of controllers){
    if (pressed(c, 3)){
      if (c.userData.held) deleteHeld(c);   // つかんでいれば その写真を削除
      else toggleMenus();                   // つかんでいなければ 調整パネル（ほかのパネルが出ていれば閉じる）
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
