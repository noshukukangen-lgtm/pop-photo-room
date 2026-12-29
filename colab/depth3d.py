# depth3d.py — 動画の全部のコマで立体にする「〜_3d.mp4」を作る（Colab用。loop_tool と一緒に使う）
#   上 2/3：元の映像
#   下 1/3：左 2/3 が切り抜き（白＝人）、右 1/3 の上半分が奥行き（白＝手前）、下半分がふくらみ（白＝厚い）
#   アプリは再生中のコマの奥行きとふくらみで、毎コマ形を作り直す
#
#   本物の動画から作る：depth3d.start()（loop_tool の画面が出る。「長いまま」なら音声つきで全部、外せばループ）
#   できている動画を作り直す：depth3d.to_3d('/content/…/〜.mp4')
#
#   奥行きのAIは2種類から選べる（start(depth='pro2') のように指定）
#     'pro2'：Depth Pro 2（Apple・2026年11月）。輪郭がくっきり、コマごとの揺れが少ない。学習済みデータは研究目的の利用条件
#     'v2'  ：Depth Anything V2（2024年）。これまでのもの
#   切り抜きのAIも2種類から選べる（start(matte='ma2') のように指定）
#     'ma2'：MatAnyone 2（2026年）。前のコマを覚えながら切り抜くので、体が欠けにくく、ちらつきにくい
#     'rvm'：Robust Video Matting（2021年）。これまでのもの
#   顔：start(face=True)（はじめから）で、顔の範囲は切り抜きで消さず、ふくらみを弱めて奥行きAIの顔の形を出す
import os, sys, subprocess, collections, time, warnings
import numpy as np
from PIL import Image
import loop_tool as lt

MAX_LONG = 3840          # 長い辺の上限（元の画質：4Kまでは縮めない。フルHDより大きいときは HEVC で作る）
LIGHT_LONG = 1920        # 軽め（カクつくとき）：長い辺 1920・H.264
QUALITY = 'orig'         # 'orig'（元の画質・おすすめ）か 'light'（軽め）
FPS_MAX = 30             # コマ数の上限
DEPTH_AI = 'pro2'        # 'pro2'（Depth Pro 2）か 'v2'（Depth Anything V2）
PRO2_SIZE = 'l'          # Depth Pro 2 の大きさ：'s'（小）・'b'・'l'（大）・'h'（最大・おすすめ。遅くメモリも多い）
PRO2_LONG = 1024         # Depth Pro 2 に渡すコマの長い辺。アプリに入る奥行きは画面の1/3〜1/4の細かさなので、これで十分
_depth = None
_pro2 = None
_pro2_win = (16, 4)      # まとめて見るコマ数と、となりの組と重ねるコマ数（GPUのメモリで決める）
MATTE_AI = 'ma2'         # 'ma2'（MatAnyone 2）か 'rvm'（Robust Video Matting）
MA2_SHORT = 720          # MatAnyone 2 に渡すコマの短い辺（切り抜きの細かさ。大きいほど細かいが遅い）
_ma2 = None
_seg = None
FACE_FIX = True          # 顔の範囲は切り抜きで消さず、ふくらみを弱めて奥行きAIの形（鼻・口・あご）を出す
_H = None

# 読み取り専用のコマをAIに渡すときに出る注意書き（結果には影響しない）を出さない
warnings.filterwarnings('ignore', message='The given NumPy array is not writable')


def _run(cmd):
    """部品を入れるコマンドを実行する。失敗したら、理由（最後の数行）を見せて止まる"""
    r = subprocess.run(cmd, capture_output=True, text=True)
    if r.returncode != 0:
        tail = '\n'.join((r.stdout + r.stderr).strip().splitlines()[-15:])
        raise RuntimeError(f'部品を入れられませんでした：{" ".join(cmd[:6])}…\n{tail}')


def _gpu_info():
    import torch
    p = torch.cuda.get_device_properties(0)
    return p.name, p.total_memory / 2**30


def _fetch_pro2_weights(preset):
    """Depth Pro 2 の学習済みデータ（Hは約3GB）を、通信が切れても続きから自動で取り直してダウンロードする
    （ライブラリ任せだと途中で切れたら最初からやり直しになり、エラーで止まってしまうため）"""
    import time, urllib.request, torch
    from pathlib import Path
    from depth_pro_2.model import PRESETS
    cfg = PRESETS[preset]
    folder = Path(torch.hub.get_dir()) / 'checkpoints'
    folder.mkdir(parents=True, exist_ok=True)
    for url in [cfg.checkpoint_uri, cfg.fov_checkpoint_uri]:
        if not url:
            continue
        dst = folder / url.rsplit('/', 1)[-1]
        if dst.exists():
            continue
        part = dst.with_name(dst.name + '.part')
        total, fails, last = None, 0, -1
        while True:
            have = part.stat().st_size if part.exists() else 0
            try:
                req = urllib.request.Request(url, headers={'Range': f'bytes={have}-'} if have else {})
                with urllib.request.urlopen(req, timeout=60) as r:
                    if have and r.status != 206:      # 続きからに対応していないときは最初から
                        have = 0
                    size = r.headers.get('Content-Length')
                    total = have + int(size) if size else total
                    with open(part, 'ab' if have else 'wb') as f:
                        while True:
                            buf = r.read(8 << 20)
                            if not buf:
                                break
                            f.write(buf)
                            have += len(buf)
                            if total:
                                pct = have * 100 // total
                                if pct // 10 != last // 10:
                                    print(f'  学習済みデータ {dst.name}：{have / 2**30:.2f} / {total / 2**30:.2f} GB（{pct}%）')
                                last = pct
                if total is None or have >= total:
                    part.rename(dst)
                    break
                raise ConnectionError('途中で切れました')
            except Exception as e:
                if getattr(e, 'code', None) == 416:          # もう全部そろっていた
                    part.rename(dst)
                    break
                fails += 1
                if fails > 20:
                    raise RuntimeError(f'学習済みデータを何度やってもダウンロードできませんでした（{e}）。少し待ってからもう一度実行してください。'
                                       '途中まで取れた分は残っているので、続きから再開します') from e
                wait = min(60, 5 * fails)
                print(f'  通信が切れました（{type(e).__name__}）。{wait}秒後に続きから再開します…（{fails}回目）')
                time.sleep(wait)


def _pro2_model():
    """Depth Pro 2 を入れて読み込む（初回は入れるのと学習済みデータの読み込みで数分）"""
    global _pro2
    if _pro2 is None:
        try:
            import depth_pro_2  # noqa: F401
        except ImportError:
            # Colabにもともと入っている部品（transformers など）を壊さないよう、足りないものだけ入れる
            subprocess.run([sys.executable, '-m', 'pip', 'install', '-q', '--no-deps',
                            'git+https://github.com/apple-aiml-research/ml-depth-pro-2.git'], check=True)
            subprocess.run([sys.executable, '-m', 'pip', 'install', '-q', 'av>=14.1', 'pillow-heif', 'timm>=1.0.27,<1.1'], check=True)
            import importlib
            importlib.invalidate_caches()
        import torch
        from depth_pro_2 import create_model_and_transforms
        global _pro2_win
        # T4 など古いGPUは bfloat16 という計算方法に対応していないので、float16 で計算する
        #（対応していないと、遅い計算に切り替わってメモリを大量に使い、止まってしまう）
        bf16 = torch.cuda.get_device_capability(0)[0] >= 8      # A100・L4 は対応、T4 は非対応
        prec = torch.bfloat16 if bf16 else torch.float16
        name, mem = _gpu_info()
        # メモリが少ないGPUでは、まとめて見るコマ数を減らす
        _pro2_win = (16, 4) if mem >= 35 else (12, 3) if mem >= 20 else (8, 2)
        _fetch_pro2_weights(f'depthpro2-{PRO2_SIZE}')
        model, tf = create_model_and_transforms(f'depthpro2-{PRO2_SIZE}', precision=prec)
        try:
            model.eval()
        except Exception:
            pass
        print(f'GPU：{name}（{mem:.0f}GB）・計算：{"bfloat16" if bf16 else "float16"}・まとめて見るコマ：{_pro2_win[0]}')
        _pro2 = (model, tf)
    return _pro2


def _pro2_input(f):
    """Depth Pro 2 に渡すコマ（長い辺を PRO2_LONG までに縮める）"""
    import cv2
    h, w = f.shape[:2]
    k = PRO2_LONG / max(h, w)
    if k < 1:
        f = cv2.resize(f, (int(round(w * k)), int(round(h * k))), interpolation=cv2.INTER_AREA)
    return np.ascontiguousarray(f)


def _inv(d, h, w):
    """Depth Pro 2 の奥行き（距離の逆数＝白いほど手前）を、コマの大きさにそろえる"""
    import cv2
    if hasattr(d, 'detach'):
        d = d.detach().float().cpu().numpy()
    inv = np.nan_to_num(np.asarray(d, np.float32).squeeze(), nan=0.0, posinf=0.0, neginf=0.0)
    if inv.shape != (h, w):
        inv = cv2.resize(inv, (w, h), interpolation=cv2.INTER_LINEAR)
    return inv


def depth_iter(frames, h, w):
    """コマを順に受け取り、奥行き（白いほど手前）を順に返す。Depth Pro 2 は前後のコマも見て揺れを抑える"""
    if DEPTH_AI == 'pro2':
        import torch
        model, tf = _pro2_model()
        win, ov = _pro2_win
        try:
            with torch.no_grad():
                for p in model.infer_video((tf(_pro2_input(f)) for f in frames), window=win, overlap=ov):
                    yield _inv(p['inverse_depth'], h, w)
        except torch.cuda.OutOfMemoryError:
            raise RuntimeError('GPUのメモリが足りませんでした。セルの「大きさ」を1つ下げる（H→L、L→B）か、L4・A100で試してください')
    else:
        buf = []
        for f in frames:
            buf.append(f)
            if len(buf) == 8:
                yield from depth_raw(np.stack(buf))
                buf = []
        if buf:
            yield from depth_raw(np.stack(buf))


def depth_single(frames):
    """何枚かのコマを、1枚ずつ別々に奥行きにする（最初のそろえ方を決めるのに使う）"""
    if DEPTH_AI == 'pro2':
        import torch
        model, tf = _pro2_model()
        h, w = frames.shape[1:3]
        with torch.no_grad():
            return [_inv(model.infer(tf(_pro2_input(f)))['inverse_depth'], h, w) for f in frames]
    return list(depth_raw(frames))


# =====================================================================
# 切り抜き：MatAnyone 2
#   最初のコマで「人」を見つけて（人を見つけるAI＝Mask R-CNN）、その人を最後のコマまで追いかけて切り抜く
# =====================================================================
def _ma2_model():
    global _ma2
    if _ma2 is None:
        src = '/content/MatAnyone2'
        try:
            import matanyone2  # noqa: F401
        except ImportError:
            # pip で入れると組み立てに失敗することがあるので、プログラムを取ってきてそのまま読み込む
            if not os.path.isdir(os.path.join(src, 'matanyone2')):
                _run(['git', 'clone', '-q', '--depth', '1', 'https://github.com/pq-yang/MatAnyone2.git', src])
            _run([sys.executable, '-m', 'pip', 'install', '-q', 'hydra-core>=1.3.2', 'omegaconf', 'einops', 'av', 'imageio', 'huggingface_hub', 'safetensors', 'tqdm', 'requests'])
            if src not in sys.path:
                sys.path.insert(0, src)
            import importlib
            importlib.invalidate_caches()
        from matanyone2 import MatAnyone2
        _ma2 = MatAnyone2.from_pretrained('PeiqingYang/MatAnyone2').to('cuda').eval()
    return _ma2


def _heads():
    """顔の範囲を見つける部品（heads.py）を、いつも最新にして読み込む"""
    global _H
    if _H is None:
        import importlib, urllib.request
        p = '/content/heads.py'
        try:
            urllib.request.urlretrieve('https://raw.githubusercontent.com/noshukukangen-lgtm/pop-photo-room/main/colab/heads.py'
                                       f'?t={int(time.time())}', p)
        except Exception:
            if not os.path.exists(p):
                raise
        if '/content' not in sys.path:
            sys.path.insert(0, '/content')
        import heads
        _H = importlib.reload(heads)
        print('顔を見つけるAI（Keypoint R-CNN）を準備中…')
        _H._model()
    return _H


class FaceFix:
    """動画の1コマずつ：顔を見つけて追いかけ、切り抜きの欠けを埋め、顔の形を奥行きAIに合わせる"""
    def __init__(self):
        self.on = FACE_FIX
        if self.on:
            self.H = _heads()
            self.tr = self.H.Tracker()
        self.seen = 0

    def warm(self, frames):
        """ループ動画：最後の数コマを先に見ておき、つなぎ目で顔の直し方が急に変わらないようにする"""
        if self.on:
            for f in frames:
                self.tr(self.H.find(f))

    def track(self, f):
        if not self.on:
            return []
        t = self.tr(self.H.find(f))
        if t:
            self.seen += 1
        return t

    def mask(self, al, t):
        return self.H.fill(al, self.H.solid(t)) if self.on and t else al

    def shape(self, D, B, al, t):
        return self.H.reshape(D, B, al, t) if self.on and t else (D, B)


def _person_mask(frame):
    """最初のコマで人がいるところ（白＝人）。人が写っていなければ None"""
    import torch
    global _seg
    if _seg is None:
        from torchvision.models.detection import maskrcnn_resnet50_fpn_v2, MaskRCNN_ResNet50_FPN_V2_Weights
        _seg = maskrcnn_resnet50_fpn_v2(weights=MaskRCNN_ResNet50_FPN_V2_Weights.DEFAULT).to('cuda').eval()
    with torch.inference_mode():
        x = torch.from_numpy(np.ascontiguousarray(frame)).to('cuda').permute(2, 0, 1).float() / 255
        out = _seg([x])[0]
    keep = (out['labels'] == 1) & (out['scores'] > 0.6)          # 1＝人
    if not bool(keep.any()):
        return None
    return ((out['masks'][keep, 0] > 0.5).any(0).cpu().numpy() * 255).astype(np.uint8)


class Matter:
    """1コマずつ人物を切り抜く（透明度 0〜255 を返す）。動画ごとに1つ作る"""
    def __init__(self, h, w):
        self.h, self.w = h, w
        self.core = None
        self.n = 0
        if MATTE_AI == 'rvm':
            self.m = lt._model()
            self.ds = min(1.0, 512 / max(h, w))
            self.rec = [None] * 4

    def _ma2_img(self, f):
        import torch, cv2
        k = min(1.0, MA2_SHORT / min(self.h, self.w))
        self.nh, self.nw = int(round(self.h * k)), int(round(self.w * k))
        if k < 1:
            f = cv2.resize(f, (self.nw, self.nh), interpolation=cv2.INTER_AREA)
        return torch.from_numpy(np.ascontiguousarray(f)).to('cuda').permute(2, 0, 1).float() / 255

    def _start(self, f, img):
        import torch, cv2
        from matanyone2 import InferenceCore
        net = _ma2_model()
        self.core = InferenceCore(net, cfg=net.cfg, device='cuda')
        mask = _person_mask(f)
        if mask is None:                   # 人が見つからないときは、これまでの切り抜きAIで最初のコマだけ作る
            old = Matter.__new__(Matter)
            old.h, old.w, old.m, old.ds, old.rec = self.h, self.w, lt._model(), min(1.0, 512 / max(self.h, self.w)), [None] * 4
            mask = (old._rvm(f) > 127).astype(np.uint8) * 255
        # ふちを少し広げてから縮めて、小さな穴や欠けを埋める（MatAnyone 2 の使い方に合わせる）
        ker = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (10, 10))
        mask = cv2.erode(cv2.dilate((mask > 0).astype(np.float32), ker), ker) * 255
        mask = cv2.resize(mask, (self.nw, self.nh), interpolation=cv2.INTER_NEAREST)
        m = torch.from_numpy(mask).float().to('cuda')
        self.core.step(img, m, objects=[1])
        self.core.step(img, first_frame_pred=True)
        for _ in range(9):                 # 最初のコマを何度か見せて、切り抜きを落ち着かせる
            self.core.step(img, first_frame_pred=True)

    def _rvm(self, f):
        import torch
        with torch.no_grad():
            x = torch.from_numpy(np.ascontiguousarray(f)).cuda().permute(2, 0, 1)[None].float() / 255
            res = self.m(x, *self.rec, self.ds)
            self.rec = list(res[2:])
            return (res[1][0, 0].clamp(0, 1) * 255).byte().cpu().numpy()

    def __call__(self, f):
        if MATTE_AI == 'rvm':
            return self._rvm(f)
        import torch
        import torch.nn.functional as F
        with torch.inference_mode(), torch.amp.autocast(device_type='cuda'):
            img = self._ma2_img(f)
            if self.core is None:
                self._start(f, img)
            prob = self.core.step(img, first_frame_pred=(self.n == 0))
            a = self.core.output_prob_to_mask(prob).float()
            if a.shape[-2:] != (self.h, self.w):
                a = F.interpolate(a[None, None], size=(self.h, self.w), mode='bilinear', align_corners=False)[0, 0]
            self.n += 1
            return (a.clamp(0, 1) * 255).byte().cpu().numpy()


def matte_all(frames, log=print):
    """メモリにある全部のコマを切り抜く（ループ用）"""
    if MATTE_AI == 'rvm':
        return lt.matte(frames)
    n, h, w = frames.shape[:3]
    m = Matter(h, w)
    out = np.empty((n, h, w), np.uint8)
    t0 = time.time()
    for i in range(n):
        out[i] = m(frames[i])
        if i % 96 == 95:
            el = time.time() - t0
            log(f'  切り抜き {i + 1} / {n} コマ（あと {el / (i + 1) * (n - i - 1) / 60:.0f} 分ほど）')
    return out


def load_matte():
    print('切り抜きのAI：' + ('MatAnyone 2' if MATTE_AI == 'ma2' else 'Robust Video Matting'))
    lt._model()
    if MATTE_AI == 'ma2':
        _ma2_model()


def load_depth():
    log_name = f'Depth Pro 2（{PRO2_SIZE.upper()}）' if DEPTH_AI == 'pro2' else 'Depth Anything V2'
    print(f'奥行きのAI：{log_name}')
    return _pro2_model() if DEPTH_AI == 'pro2' else _depth_model()


def _depth_model():
    global _depth
    if _depth is None:
        import torch
        from transformers import AutoImageProcessor, AutoModelForDepthEstimation
        name = 'depth-anything/Depth-Anything-V2-Base-hf'
        _depth = (AutoImageProcessor.from_pretrained(name),
                  AutoModelForDepthEstimation.from_pretrained(name).to('cuda').eval().half())
    return _depth


def depth_raw(frames):
    """コマごとの奥行き（白いほど手前・まだ 0〜1 にそろえていない）"""
    import torch
    import torch.nn.functional as F
    proc, model = _depth_model()
    n, h, w = frames.shape[:3]
    out = np.zeros((n, h, w), np.float32)
    with torch.no_grad():
        for i in range(0, n, 8):
            inp = proc(images=[Image.fromarray(f) for f in frames[i:i + 8]], return_tensors='pt')
            pred = model(pixel_values=inp['pixel_values'].to('cuda').half()).predicted_depth.float()
            out[i:i + 8] = F.interpolate(pred[:, None], size=(h, w), mode='bilinear', align_corners=False)[:, 0].cpu().numpy()
    return out


def _bulge(wm):
    """切り抜きの形から、風船のような厚み（写真の高さに対する割合）を作る"""
    import cv2
    from scipy import ndimage
    h, w = wm.shape
    sh, sw = max(8, h // 4), max(8, w // 4)
    small = cv2.resize(wm, (sw, sh), interpolation=cv2.INTER_AREA) > 0.5
    dt = ndimage.distance_transform_edt(small)
    R = ndimage.maximum_filter(dt, size=max(3, sh // 8))
    b = np.sqrt(np.clip(dt * (2 * R - dt), 0, None)) / sh
    b = cv2.GaussianBlur(b.astype(np.float32), (0, 0), 1.0)
    return cv2.resize(b, (w, h), interpolation=cv2.INTER_LINEAR)


class Shaper:
    """1コマずつ：奥行きを 0〜1 にそろえ（そろえ方もコマ間でなめらかに）、人の中だけでならし、ふくらみを作る"""
    def __init__(self, h):
        self.s = max(2.0, h / 200)
        self.lo = self.hi = None

    def __call__(self, d, alpha):
        import cv2
        lo, hi = np.percentile(d, 2), np.percentile(d, 98)
        if self.lo is None:
            self.lo, self.hi = lo, hi
        else:                                   # 明るさのそろえ方が急に変わると形がぴくっと動くので、ゆっくり追う
            self.lo = self.lo * 0.8 + lo * 0.2
            self.hi = self.hi * 0.8 + hi * 0.2
        d = np.clip((d - self.lo) / max(1e-6, self.hi - self.lo), 0, 1).astype(np.float32)
        wm = (alpha > 127).astype(np.float32)
        s = self.s
        h, w = d.shape
        num, den = cv2.GaussianBlur(d * wm, (0, 0), s), cv2.GaussianBlur(wm, (0, 0), s)
        inside = np.where(den > 1e-3, num / np.maximum(den, 1e-3), cv2.GaussianBlur(d, (0, 0), s))
        # とても広いぼかしは、1/8の大きさで計算して戻す（4Kのままだと1コマに何秒もかかる。見た目は同じ）
        sm = (max(1, w // 8), max(1, h // 8))
        def wide(x):
            x = cv2.GaussianBlur(cv2.resize(x, sm, interpolation=cv2.INTER_AREA), (0, 0), s)
            return cv2.resize(x, (w, h), interpolation=cv2.INTER_LINEAR)
        num2, den2 = wide(d * wm), wide(wm)
        outside = np.where(den2 > 1e-3, num2 / np.maximum(den2, 1e-3), inside)
        return np.where(wm > 0, inside, outside), _bulge(wm)


def pack(rgb, alpha, D, B):
    """1コマを「上に映像、下に 切り抜き｜奥行き／ふくらみ」の1枚にする"""
    import cv2
    h, w = rgb.shape[:2]
    bh, mw = h // 2, w * 2 // 3
    dw, qh = w - mw, bh // 2
    bottom = np.zeros((bh, w), np.float32)
    bottom[:, :mw] = cv2.resize(alpha.astype(np.float32), (mw, bh), interpolation=cv2.INTER_AREA)
    bottom[:qh, mw:] = cv2.resize(D * 255, (dw, qh), interpolation=cv2.INTER_AREA)
    bottom[qh:, mw:] = cv2.resize(np.clip(B * 2, 0, 1) * 255, (dw, bh - qh), interpolation=cv2.INTER_AREA)
    bottom = np.clip(bottom, 0, 255).astype(np.uint8)
    return np.concatenate([rgb, np.repeat(bottom[:, :, None], 3, axis=2)], axis=0)


def _encoder_args(log, w=0, h=0):
    # 4K など大きい動画は H.264 では Quest が再生できない大きさになる（映像の下に型紙を足して高さが1.5倍になるため）ので HEVC で作る
    if max(w, h) > 2048:
        log(f'動画の大きさ：{w}×{h}（元の画質のまま）')
        return lt._video_encoder(False, log)
    t = subprocess.run(['ffmpeg', '-v', 'error', '-f', 'lavfi', '-i', 'color=s=512x512:d=0.2',
                        '-c:v', 'h264_nvenc', '-f', 'null', '-'], capture_output=True)
    if t.returncode == 0:
        log('動画の形式：H.264（GPUで高速に作ります）')
        return ['-c:v', 'h264_nvenc', '-preset', 'p6', '-rc', 'vbr', '-cq', '18', '-b:v', '0',
                '-profile:v', 'high', '-pix_fmt', 'yuv420p']
    log('動画の形式：H.264')
    return ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '16', '-pix_fmt', 'yuv420p']


def _size(path, t):
    """長い辺を MAX_LONG までにした大きさ（縦横の回転も考える）。型紙の都合で 横は6・縦は4 の倍数"""
    W0, H0 = lt.src_size(path, t)            # 黒い帯を切り落としたあとの大きさ（縦動画もそのまま縦）
    w64, h64 = lt.frame_size(path, t, 64)
    long = min(max(W0, H0), LIGHT_LONG if QUALITY == 'light' else MAX_LONG)
    w = long if w64 >= h64 else int(round(long * w64 / h64))
    w -= w % 6
    h = int(round(w * h64 / w64))
    h -= h % 4
    return w, h


def _fit_ram(w, h, n, log):
    """コマを全部メモリに持つ作り方（ループ）で、4Kのままだとメモリが足りないときだけ、足りる大きさまで縮める"""
    try:
        import psutil
        avail = psutil.virtual_memory().available
    except Exception:
        return w, h
    need = n * w * h * 3 * 3                 # 映像・つなぎ目をならした映像・作業の分
    if need <= avail * 0.6:
        return w, h
    k = (avail * 0.6 / need) ** 0.5
    w2 = int(w * k); w2 -= w2 % 6
    h2 = int(round(w2 * h / w)); h2 -= h2 % 4
    log(f'このループは長くて、{w}×{h} のままだとColabのメモリが足りないので、{w2}×{h2} にします'
        '（ループを短めの場面にすると、元の大きさのまま作れます）')
    return w2, h2


def _tag():
    """できた動画の名前の最後に付ける印（どちらのAIで作ったか見分けるため）"""
    return ('_pro2' if DEPTH_AI == 'pro2' else '') + ('_ma2' if MATTE_AI == 'ma2' else '')


def _ema(prev, x, k=0.35):
    return x if prev is None else prev * k + x * (1 - k)


def encode_3d(frames, alpha, out, fps, log=print, loop=True):
    """短い動画（全部のコマがメモリにあるもの）を 〜_3d.mp4 にする。ループなら前後からならしてつなぎ目もなめらかに
       長いループでも画面を小さくしないで済むよう、奥行きは8コマずつ作って、すぐ型紙の大きさに縮めて持つ"""
    import cv2
    n, h, w = frames.shape[:3]
    h, w = h - h % 4, w - w % 6
    frames, alpha = frames[:, :h, :w], alpha[:, :h, :w]
    dw, qh, bq = w - w * 2 // 3, (h // 2) // 2, h // 2 - (h // 2) // 2
    sh = Shaper(h)
    if loop:                                    # 最初のそろえ方を、全体の平均から始める（数コマだけ先に見る）
        idx = list(range(0, n, max(1, n // 8)))
        smp = depth_single(np.ascontiguousarray(frames[idx]))
        sh.lo = float(np.mean([np.percentile(r, 2) for r in smp]))
        sh.hi = float(np.mean([np.percentile(r, 98) for r in smp]))
        del smp
    ff = FaceFix()
    if loop:
        ff.warm(frames[max(0, n - 8):])
    log(f'全部のコマ（{n} コマ）の奥行きを作っています…')
    D = np.empty((n, qh, dw), np.float32)
    Bs = np.empty((n, bq, dw), np.float32)
    t0 = time.time()
    for i, r in enumerate(depth_iter((frames[k] for k in range(n)), h, w)):
        t = ff.track(frames[i])
        alpha[i] = ff.mask(alpha[i], t)
        d, bb = sh(r, alpha[i])
        d, bb = ff.shape(d, bb, alpha[i], t)
        D[i] = cv2.resize(d, (dw, qh), interpolation=cv2.INTER_AREA)
        Bs[i] = cv2.resize(bb, (dw, bq), interpolation=cv2.INTER_AREA)
        if i % 48 == 47 or i == n - 1:
            el = time.time() - t0
            log(f'  {i + 1} / {n} コマ（あと {el / (i + 1) * (n - i - 1) / 60:.0f} 分ほど）')
    # コマ同士の揺れを抑える（前から・後ろからの平均なので動きは遅れない）
    def smooth(x):
        def run(seq):
            y = np.empty_like(seq)
            acc = seq[-1] if loop else seq[0]
            for _ in range(2 if loop else 1):
                for i in range(n):
                    acc = acc * 0.4 + seq[i] * 0.6
                    y[i] = acc
            return y
        return (run(x) + run(x[::-1])[::-1]) / 2 if n >= 3 else x
    # Depth Pro 2 はもともと揺れが少ないので、奥行きはならさずにそのまま使う（くっきりさを残す）
    D, Bs = (smooth(D) if DEPTH_AI == 'v2' else D), smooth(Bs)
    if ff.on:
        log(f'顔の形を合わせたコマ：{ff.seen} / {n}')
    log('動画にしています…')
    enc = subprocess.Popen(['ffmpeg', '-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'rgb24',
                            '-s', f'{w}x{h + h // 2}', '-framerate', f'{fps}', '-i', 'pipe:0']
                           + _encoder_args(log, w, h) + ['-movflags', '+faststart', out], stdin=subprocess.PIPE)
    for i in range(n):
        enc.stdin.write(np.ascontiguousarray(pack(frames[i], alpha[i], D[i], Bs[i])).tobytes())
    enc.stdin.close()
    enc.wait()
    if enc.returncode != 0:
        raise RuntimeError('動画を書き出せませんでした')
    Image.fromarray(np.dstack([frames[0], alpha[0]]), 'RGBA').save(out.replace('.mp4', '_first.png'))


def make_full_3d(path, t, log, box, span=None):
    """長いまま（選んだ時間で終わる手前の4分・切り出しツールのクリップなら全部。長さは画面で変えられる）を、音声つき・全部のコマで立体に。
    少しずつ読んで、そのまま動画に流し込むのでメモリを食わない"""
    import torch
    dur = lt.duration(path)
    s, L = span or lt.clip_span(path, t, dur)
    _, _, fps0 = lt._probe(path)
    fps = min(float(FPS_MAX), fps0) if fps0 > 0 else 30.0
    w, h = _size(path, s)
    stem = os.path.splitext(os.path.basename(path))[0].split('@')[0]
    out = os.path.join(lt.OUT_DIR, f'{stem}_{lt.fmt(s).replace(":", "-")}_3d{_tag()}.mp4')
    log('切り抜きAIと奥行きAIを準備しています…')
    load_matte()
    load_depth()
    log(f'{lt.fmt(s)} から {L:.0f} 秒を、{w}×{h}・{fps:.0f}コマで、全部のコマを立体にします（{int(L * fps)} コマ。10分以上かかることがあります）')

    dec = subprocess.Popen(['ffmpeg', '-v', 'error', '-ss', f'{s:.3f}', '-t', f'{L:.3f}', '-i', path,
                            '-vf', lt.crop_vf(path) + f'scale={w}:{h}:flags=lanczos,fps={fps}', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'],
                           stdout=subprocess.PIPE)
    enc = subprocess.Popen(['ffmpeg', '-v', 'error', '-y',
                            '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', f'{w}x{h + h // 2}', '-framerate', f'{fps}', '-i', 'pipe:0',
                            '-ss', f'{s:.3f}', '-t', f'{L:.3f}', '-i', path,
                            '-map', '0:v', '-map', '1:a?'] + _encoder_args(log, w, h) +
                           ['-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', '-shortest', out],
                           stdin=subprocess.PIPE)
    matter = Matter(h, w)
    ff = FaceFix()
    sh = Shaper(h)
    pD = pB = None
    fb = w * h * 3
    n = 0
    q = collections.deque()          # 奥行きができるのを待っているコマ（と切り抜き）

    def frames():
        """動画を1コマずつ読んで切り抜き、奥行きのAIに渡す（奥行きのAIが前後のコマをまとめて見るので、少し先まで読む）"""
        while True:
            buf = dec.stdout.read(fb)
            if len(buf) < fb:
                return
            f = np.frombuffer(buf, np.uint8).reshape(h, w, 3)
            q.append((f, matter(f)))
            yield f

    t0 = time.time()
    try:
        for raw in depth_iter(frames(), h, w):
            f, al = q.popleft()
            t = ff.track(f)
            al = ff.mask(al, t)
            D, B = sh(raw, al)
            D, B = ff.shape(D, B, al, t)
            # Depth Pro 2 はもともと揺れが少ないので、奥行きはならさない（くっきりさを残す）
            pD, pB = (_ema(pD, D) if DEPTH_AI == 'v2' else D), _ema(pB, B)
            if n == 0:
                Image.fromarray(np.dstack([f, al]), 'RGBA').save(out.replace('.mp4', '_first.png'))
            enc.stdin.write(np.ascontiguousarray(pack(f, al, pD, pB)).tobytes())
            n += 1
            if n % int(fps * 10) == 0:
                el = time.time() - t0
                log(f'  {n / fps:.0f} / {L:.0f} 秒 まで立体にしました（あと {el / n * (L * fps - n) / 60:.0f} 分ほど）')
    finally:
        try:
            enc.stdin.close()
        except Exception:
            pass
        enc.wait()
        if dec.poll() is None:      # 途中で失敗したとき、読み込み側が止まったまま待ち続けないようにする
            dec.kill()
        dec.wait()
    if enc.returncode != 0:
        raise RuntimeError('動画を書き出せませんでした（上に英語のエラーが出ていたら教えてください）')
    log(f'完了しました：{out}（{os.path.getsize(out) / 1048576:.0f} MB）')
    lt._download(out, log, box)
    return out


def make_loop_3d(path, t, log, box):
    """選んだ時間の近くで、きれいにループする区間（つなぎ目がきれいな範囲でできるだけ長く、2〜30秒）を探して、全部のコマで立体にする"""
    dur = lt.duration(path)
    log(f'{lt.fmt(t)} の前後で、きれいにループする区間を探しています…')
    s, L, d = lt.find_loop(path, t, dur)
    log(f'{lt.fmt(s)} から {L:.1f} 秒を使います（つなぎ目の差 {d:.1f}、小さいほどなめらか）')
    w, h = _size(path, s)
    w, h = _fit_ram(w, h, int(L * lt.FPS) + 1, log)
    frames = lt.read_frames(path, s, L, w, lt.FPS)
    log(f'人物を切り抜いています…（{len(frames)} コマ）')
    a = matte_all(frames, log)
    rgb, a = lt.loop_blend(frames, a)
    del frames
    stem = os.path.splitext(os.path.basename(path))[0].split('@')[0]
    out = os.path.join(lt.OUT_DIR, f'{stem}_{lt.fmt(s).replace(":", "-")}_loop_3d{_tag()}.mp4')
    encode_3d(rgb, a, out, lt.FPS, log, loop=True)
    log(f'完了しました：{out}')
    lt._download(out, log, box)
    return out


def to_3d(path, loop=True, log=print):
    """できている動画（AIで作った〜_ai.mp4 など）を、全部のコマで立体になる〜_3d.mp4 に作り直す"""
    _, _, fps = lt._probe(path)
    dur = lt.duration(path)
    w, h = _size(path, 0)
    w, _ = _fit_ram(w, h, int(dur * fps) + 1, log)
    frames = lt.read_frames(path, 0, dur, w, fps)
    log(f'{os.path.basename(path)}：{frames.shape[2]}×{frames.shape[1]}・{len(frames)} コマ。人物を切り抜いています…')
    a = matte_all(frames, log)
    if loop:
        frames, a = lt.loop_blend(frames, a)
    stem = os.path.splitext(os.path.basename(path))[0]
    out = os.path.join(os.path.dirname(path), f'{stem}_3d.mp4')
    encode_3d(frames, a, out, fps, log, loop)
    log(f'完了しました：{out}')
    try:
        from google.colab import files
        files.download(out)
    except Exception:
        pass
    return out


def start(upload=True, depth=None, size=None, matte=None, face=None, quality=None):
    """loop_tool の画面で、VR180以外は全部のコマで立体になる動画を作るようにして開く
    depth：'pro2'（Depth Pro 2）か 'v2'（Depth Anything V2）。size：Depth Pro 2 の大きさ 's'・'b'・'l'・'h'
    matte：'ma2'（MatAnyone 2）か 'rvm'（Robust Video Matting）
    face：True なら顔の範囲は切り抜きで消さず、顔の形を奥行きAIに合わせる
    quality：'orig'（元の画質・4Kまで縮めない）か 'light'（軽め・長い辺1920。Questでカクつくとき）"""
    global DEPTH_AI, PRO2_SIZE, _pro2, MATTE_AI, FACE_FIX, QUALITY
    if quality:
        QUALITY = 'light' if quality == 'light' else 'orig'
    print('画質：' + ('軽め（長い辺1920・H.264）' if QUALITY == 'light' else '元の画質（4Kまで縮めない。フルHDより大きいときは HEVC）'))
    if face is not None:
        FACE_FIX = bool(face)
    if depth:
        DEPTH_AI = depth
    if matte:
        MATTE_AI = matte
    if size and size != PRO2_SIZE:
        PRO2_SIZE, _pro2 = size, None
    orig_make, orig_full = lt.make, lt.make_full

    def make(path, t, log, box, vr=False):
        return orig_make(path, t, log, box, vr) if vr else make_loop_3d(path, t, log, box)

    def make_full(path, t, log, box, vr=False, span=None):
        return orig_full(path, t, log, box, vr, span) if vr else make_full_3d(path, t, log, box, span)

    lt.make, lt.make_full = make, make_full
    lt.HINT_3D = False
    print('切り抜きAIと奥行きAIを準備しています…（初回は数分）')
    load_matte()
    load_depth()
    if FACE_FIX:
        _heads()
    lt.start(upload=upload)
