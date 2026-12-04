// vidcolor.js — 動画の色を調整する（白っぽく飛んで見えるときに、濃く・暗く・鮮やかにする）
//   ・明るさ：全体を暗く／明るく（白とびを抑えるときは下げる）
//   ・濃さ：中間の明るさを沈めて、色を濃く見せる（100%より上で濃く）
//   ・鮮やかさ：色の強さ（100%より上で鮮やか、0%で白黒）
//   動画だけに効く（写真はそのまま）。ループ動画・全部のコマで立体の動画・VR180 のどれにも効く
const A = window.APP;
const { photos, renderer, settings, scene } = A;

const FN = `
uniform float uVBright, uVGamma, uVSat;
vec3 vidColor(vec3 c){
  c = max(c * uVBright, 0.0);
  c = pow(c, vec3(uVGamma));
  float l = dot(c, vec3(0.2126, 0.7152, 0.0722));
  c = mix(vec3(l), c, uVSat);
  return clamp(c, 0.0, 1.0);
}
`;
// 写真の見た目（photo.js）と、VR180 の半球（video.js）の、色を決める行
const PHOTO_FROM = 'vec3 col = uShadow > 0.5 ? vec3(0.0) : c.rgb;';
const PHOTO_TO   = 'vec3 col = uShadow > 0.5 ? vec3(0.0) : vidColor(c.rgb);';
const VR_FROM = 'gl_FragColor = vec4(c.rgb, a);';
const VR_TO   = 'gl_FragColor = vec4(vidColor(c.rgb), a);';

// 見た目の部品に、色の調整を1回だけ差し込む
function patch(mat, from, to){
  if (!mat || !mat.uniforms) return false;
  if (mat.userData.vcol) return true;
  if (!mat.fragmentShader.includes(from)) return false;
  mat.fragmentShader = mat.fragmentShader.replace('void main(){', FN + 'void main(){').replace(from, to);
  mat.uniforms.uVBright = { value: 1 };
  mat.uniforms.uVGamma = { value: 1 };
  mat.uniforms.uVSat = { value: 1 };
  mat.userData.vcol = true;
  mat.needsUpdate = true;
  return true;
}
function setValues(mat){
  mat.uniforms.uVBright.value = settings.vidBright ?? 1;
  mat.uniforms.uVGamma.value = settings.vidGamma ?? 1;
  mat.uniforms.uVSat.value = settings.vidSat ?? 1;
}

function update(){
  // 部屋に置いた動画
  for (const m of photos){
    if (!m.userData.video) continue;
    if (patch(m.material, PHOTO_FROM, PHOTO_TO)) setValues(m.material);
  }
  // VR180 の半球（左目・右目の2枚）
  for (const g of scene.children){
    if (!g.isGroup) continue;
    for (const ch of g.children){
      const mat = ch.material;
      if (mat && mat.uniforms && mat.uniforms.uPacked && patch(mat, VR_FROM, VR_TO)) setValues(mat);
    }
  }
}

const origRender = renderer.render.bind(renderer);
renderer.render = (s, cam) => { update(); origRender(s, cam); };
