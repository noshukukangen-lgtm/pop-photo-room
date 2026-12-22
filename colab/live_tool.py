# live_tool.py — 写真1枚から「まばたきして生きている立体の動画」を、ワンクリックで作る（Colab・RunPod用）
#   写真を選んだら、あとは全部自動：
#     1. 高画質にする   小さい写真はAI（Real-ESRGAN）で大きくする（upscale.py。pop_tool と同じ自然寄りの設定）
#     2. 顔を動かす     LivePortrait で、まばたきと、ごく小さい首の動きをつける（写っている人全員・人ごとにばらばら）
#     3. 立体にする     全部のコマで立体になる「〜_iki_3d.mp4」にする（depth3d.py）
#   できた動画は、アプリの「動画」で読み込む。始まりと終わりがつながるので、ずっとくり返し再生できる
#
#   画質の工夫：LivePortrait が描く顔は 512×512 と小さいので、そのまま貼ると顔だけぼける。
#     そこで「AIの顔がどう動いたか」だけを読み取って、元の高画質の写真のほうを動かす。
#     まぶたのように元の写真にない所だけ、AIの絵を（くっきりさせてから）使う
#   ・写真は外に出さない。Googleドライブにもさわらない
#   ・LivePortrait（MIT）が使う顔検出のデータ（InsightFace）は、商用では使えない
import os, sys, math, random, subprocess, time, zlib
import numpy as np
from PIL import Image, ImageOps

IN_DIR, OUT_DIR = '/content/live_in', '/content/live_out'
IMG_EXT = ('.jpg', '.jpeg', '.png', '.heic', '.heif', '.webp')
LP_SRC = '/content/LivePortrait'
LP_URL = 'https://github.com/KlingTeam/LivePortrait'
LP_COMMIT = '9b294b3d0536135442ea73cb01e6cb3ca7029dd3'   # 動きを確かめた版に固定する
RAW = 'https://raw.githubusercontent.com/noshukukangen-lgtm/pop-photo-room/main/colab/'

FPS = 30
SECONDS = 5
LONG = 3840              # 動画の長い辺の上限（depth3d の上限と同じ）
UPSCALE_BELOW = 2000     # 長い辺がこれより小さい写真だけAIで大きくする（pop_tool と同じ）
UPSCALE_MIX = 0.7
HEAD = 1.0               # 首の動きの大きさ（0でまばたきだけ）
YAW, PITCH, ROLL = 0.9, 0.6, 0.4      # 首の動き（度）
MIN_FACE = 48            # これより小さい顔（ピクセル）は動かさない
_lp = _up = None

try:
    from pillow_heif import register_heif_opener
    register_heif_opener()
except Exception:
    pass


def _run(cmd):
    r = subprocess.run(cmd, capture_output=True, text=True)
    if r.returncode != 0:
        tail = '\n'.join((r.stdout + r.stderr).strip().splitlines()[-15:])
        raise RuntimeError(f'準備に失敗しました：{" ".join(cmd[:5])}…\n{tail}')


# =====================================================================
# 動きの台本
# =====================================================================
def blink_curve(n, fps, rng):
    """コマごとの目の閉じ具合（0＝元の写真のまま、1＝閉じる）。約2.5秒に1回。始まりと終わりは必ず 0"""
    k = np.zeros(n, np.float32)
    count = max(1, round(n / fps / 2.5))
    slot = n / fps / count
    close, hold, open_ = 0.10, 0.05, 0.22                 # 閉じるのは速く、開くのは少しゆっくり
    total = close + hold + open_
    for i in range(count):
        a = i * slot + 0.3 + rng.random() * max(0.0, slot - total - 0.6)
        for f in range(n):
            t = f / fps - a
            if t <= 0 or t >= total:
                continue
            v = t / close if t < close else 1.0 if t < close + hold else 1 - (t - close - hold) / open_
            k[f] = max(k[f], v * v * (3 - 2 * v))
    return k


def head_curve(n, rng):
    """コマごとの首の向き（左右・上下・傾き、度）。最初のコマは 0（元の写真）で、終わりは始まりになめらかにつながる"""
    u = np.arange(n) / n * 2 * math.pi
    s = [rng.choice((-1, 1)) for _ in range(3)]
    yaw = s[0] * YAW * (0.8 * np.sin(u) + 0.2 * np.sin(2 * u))
    pitch = s[1] * PITCH * (0.6 * np.sin(2 * u) + 0.4 * np.sin(u))
    roll = s[2] * ROLL * np.sin(u)
    return np.stack([yaw, pitch, roll], 1).astype(np.float32) * HEAD


# =====================================================================
# LivePortrait
# =====================================================================
def _weights():
    """学習済みデータ（数百MB）。置き場はほかのAIと同じ（RunPodでは Global volume に残る）"""
    from huggingface_hub import snapshot_download
    err = None
    for i in range(5):
        try:
            return snapshot_download('KlingTeam/LivePortrait',
                                     allow_patterns=['liveportrait/*', 'liveportrait/*/*', 'insightface/*/*/*'])
        except Exception as e:
            err = e
            print(f'  通信が切れました。続きから再開します…（{i + 1}回目）')
            time.sleep(5 * (i + 1))
    raise RuntimeError(f'LivePortrait のデータをダウンロードできませんでした（{err}）。少し待ってからもう一度実行してください')


def _fetch_lp():
    """LivePortrait のプログラムを取ってくる。見本の動画などは除いて、使う所だけ（約39MB → 1MB以下）にする"""
    import shutil
    if os.path.isdir(f'{LP_SRC}/src'):
        return
    tmp = LP_SRC + '.part'                        # 途中で切れたものを、できあがりと間違えないように
    shutil.rmtree(tmp, ignore_errors=True)
    git = ['git', '-C', tmp]
    _run(['git', 'init', '-q', tmp])
    _run(git + ['remote', 'add', 'origin', LP_URL])
    _run(git + ['config', 'core.sparseCheckout', 'true'])
    os.makedirs(f'{tmp}/.git/info', exist_ok=True)
    with open(f'{tmp}/.git/info/sparse-checkout', 'w') as f:
        f.write('/src/*\n!/src/utils/dependencies/XPose/*\n')
    _run(git + ['fetch', '-q', '--depth', '1', '--filter=blob:none', 'origin', LP_COMMIT])
    _run(git + ['checkout', '-q', 'FETCH_HEAD'])
    shutil.rmtree(LP_SRC, ignore_errors=True)
    os.replace(tmp, LP_SRC)


def _load_lp(weights=None, cpu=False):
    """LivePortrait を準備する。顔を見つける部分は1枚に1回だけなので、GPUとの相性で止まらないようCPUで動かす"""
    global _lp
    if _lp is not None:
        return _lp
    print('顔を動かすAI（LivePortrait）を準備中…')
    _fetch_lp()
    if LP_SRC not in sys.path:
        sys.path.insert(0, LP_SRC)
    import cv2
    threads = cv2.getNumThreads()
    from src.config.inference_config import InferenceConfig
    from src.live_portrait_wrapper import LivePortraitWrapper
    root = weights or _weights()
    b, r = f'{root}/liveportrait/base_models', f'{root}/liveportrait/retargeting_models'
    wrap = LivePortraitWrapper(InferenceConfig(
        checkpoint_F=f'{b}/appearance_feature_extractor.pth', checkpoint_M=f'{b}/motion_extractor.pth',
        checkpoint_G=f'{b}/spade_generator.pth', checkpoint_W=f'{b}/warping_module.pth',
        checkpoint_S=f'{r}/stitching_retargeting_module.pth',
        flag_force_cpu=cpu, flag_use_half_precision=not cpu))
    from src.utils.face_analysis_diy import FaceAnalysisDIY
    from src.utils.human_landmark_runner import LandmarkRunner
    det = FaceAnalysisDIY(name='buffalo_l', root=f'{root}/insightface', providers=['CPUExecutionProvider'])
    lmk = LandmarkRunner(ckpt_path=f'{root}/liveportrait/landmark.onnx', onnx_provider='cpu')
    cv2.setNumThreads(threads)          # LivePortrait が画像処理を1つのCPUに絞ってしまうので、元に戻す
    _lp = (wrap, det, lmk)
    return _lp


def find_faces(rgb):
    """写っている顔の目印の点（106点）を、大きい順に返す。大きい顔も小さい顔も拾えるよう、2通りの細かさで探す"""
    import cv2
    _, det, _ = _load_lp()
    h, w = rgb.shape[:2]
    s = min(1.0, 1920 / max(h, w))
    small = cv2.resize(rgb, (round(w * s), round(h * s)), interpolation=cv2.INTER_AREA) if s < 1 else rgb
    bgr = np.ascontiguousarray(small[..., ::-1])
    out = []
    for size in (512, 1280):
        det.prepare(ctx_id=0, det_size=(size, size), det_thresh=0.5)
        for f in det.get(bgr, flag_do_landmark_2d_106=True):
            x0, y0, x1, y1 = np.asarray(f['bbox'], np.float32) / s
            c, side = ((x0 + x1) / 2, (y0 + y1) / 2), max(x1 - x0, y1 - y0)
            if side < MIN_FACE or any(math.dist(c, o[0]) < 0.5 * max(side, o[1]) for o in out):
                continue
            out.append((c, side, np.asarray(f['landmark_2d_106'], np.float32) / s))
    return [o[2] for o in sorted(out, key=lambda o: -o[1])]


class Face:
    """1人分の顔。at(目の閉じ具合, 首の向き) で、そのときの顔（512×512）を描く"""
    def __init__(self, rgb, pts):
        import cv2, torch
        from src.utils.crop import crop_image
        from src.utils.camera import get_rotation_matrix
        from src.utils.retargeting_utils import calc_eye_close_ratio
        self.rot = get_rotation_matrix
        w, _, lmk = _load_lp()
        self.w = w
        c = crop_image(rgb, pts, dsize=512, scale=2.3, vy_ratio=-0.125, flag_do_rot=True)
        self.crop, self.o2c, self.c2o = c['img_crop'], np.float64(c['M_o2c']), np.float64(c['M_c2o'])
        self.scale = float(np.hypot(self.c2o[0, 0], self.c2o[1, 0]))      # 512の1ピクセルが、写真で何ピクセルか
        with torch.no_grad():
            x = w.prepare_source(cv2.resize(self.crop, (256, 256), interpolation=cv2.INTER_AREA))
            self.info = w.get_kp_info(x)
            self.f = w.extract_feature_3d(x)
            self.xs = w.transform_keypoint(self.info)
            marks = lmk.run(rgb, pts)
            ratio = calc_eye_close_ratio(marks[None])                      # 左右の目の開き具合
            self.open = float(ratio.mean())
            eye = torch.from_numpy(np.concatenate([ratio, [[0.0]]], 1)).float().to(self.xs.device)
            self.close = w.retarget_eye(self.xs, eye)                      # 目を閉じるための動き
        self.can_blink = self.open > 0.12                                  # はじめから閉じている目は動かさない
        self.base = self.at(0.0, (0, 0, 0))

    def at(self, k, pose):
        import torch
        i = self.info
        with torch.no_grad():
            R0 = self.rot(i['pitch'], i['yaw'], i['roll'])
            R = self.rot(i['pitch'] + float(pose[1]), i['yaw'] + float(pose[0]), i['roll'] + float(pose[2]))
            xd = self.xs + i['scale'][..., None] * (i['kp'] @ (R - R0))
            if self.can_blink and k > 0:
                xd = xd + float(k) * self.close
            xd = self.w.stitching(self.xs, xd)
            return self.w.parse_output(self.w.warp_decode(self.f, self.xs, xd)['out'])[0]


# =====================================================================
# AIの顔の動きを、元の高画質の写真に移す
# =====================================================================
def _sharpen(img, scale):
    """AIが描いた顔（512）を、写真の細かさに合わせてくっきり大きくする"""
    long = int(min(2048, 512 * scale))
    if _up is None or long <= 640:
        return img
    return np.asarray(_up.upscale(Image.fromarray(img), long, UPSCALE_MIX))


class Painter:
    """1人分の顔の範囲を、写真の上に描く"""
    def __init__(self, rgb, crop, base, c2o, o2c, scale, mask):
        import cv2
        H, W = rgb.shape[:2]
        self.crop, self.base, self.scale = crop, base, scale
        ys, xs = np.nonzero(mask > 0.01)
        box = np.array([[xs.min(), ys.min()], [xs.max(), ys.min()], [xs.max(), ys.max()], [xs.min(), ys.max()]], np.float64)
        p = box @ c2o[:2, :2].T + c2o[:2, 2]
        self.x0, self.y0 = max(0, int(p[:, 0].min())), max(0, int(p[:, 1].min()))
        self.x1, self.y1 = min(W, int(np.ceil(p[:, 0].max())) + 1), min(H, int(np.ceil(p[:, 1].max())) + 1)
        self.size = (self.x1 - self.x0, self.y1 - self.y0)
        self.A = c2o[:2, :2].astype(np.float32)
        self.to_crop = np.float64(o2c[:2]).copy()                          # 写真のこの範囲 → 顔の512の座標
        self.to_crop[:, 2] += o2c[:2, :2] @ np.array([self.x0, self.y0], np.float64)
        self.fade = self._up(mask.astype(np.float32))
        gx, gy = np.meshgrid(np.arange(self.size[0], dtype=np.float32), np.arange(self.size[1], dtype=np.float32))
        self.gx, self.gy = gx + self.x0, gy + self.y0
        self.tone = cv2.GaussianBlur(crop.astype(np.float32) - base.astype(np.float32), (0, 0), 6)   # AIの絵の色のずれ
        self.dis = cv2.DISOpticalFlow_create(cv2.DISOPTICAL_FLOW_PRESET_MEDIUM)
        self.g0 = cv2.cvtColor(base, cv2.COLOR_RGB2GRAY)
        g = np.arange(512, dtype=np.float32)
        self.cx, self.cy = np.meshgrid(g, g)

    def _up(self, a):
        import cv2
        k = 512 / a.shape[1]
        M = self.to_crop.copy()
        M = np.array([[1 / k, 0, 0.5 / k - 0.5], [0, 1 / k, 0.5 / k - 0.5]]) @ np.vstack([M, [0, 0, 1]])
        return cv2.warpAffine(a, M, self.size, flags=cv2.INTER_LINEAR | cv2.WARP_INVERSE_MAP, borderMode=cv2.BORDER_REPLICATE)

    def paint(self, rgb, out, gen):
        import cv2
        # どこがどれだけ動いたか（今のコマのこの場所は、元の顔のどこから来たか）
        fl = self.dis.calc(cv2.cvtColor(gen, cv2.COLOR_RGB2GRAY), self.g0, None)
        fl = cv2.GaussianBlur(fl, (0, 0), 2.0)
        moved = cv2.remap(self.base, self.cx + fl[..., 0], self.cy + fl[..., 1], cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE)
        res = gen.astype(np.float32) - moved.astype(np.float32)
        # 動かすだけでは説明できない所（閉じたまぶたなど）は、AIの絵を使う
        d = cv2.GaussianBlur(np.abs(res).max(2), (0, 0), 3)
        d = cv2.dilate(d, np.ones((7, 7), np.uint8))
        m = np.clip((d - 9) / 14, 0, 1)
        m = cv2.GaussianBlur(m * m * (3 - 2 * m), (0, 0), 2.5)
        # 元の写真を、読み取った動きのとおりに動かす（動いていない所は1ピクセルも変わらない）
        F = self._up(fl) * self.fade[..., None]
        dx, dy = F[..., 0] * self.A[0, 0] + F[..., 1] * self.A[0, 1], F[..., 0] * self.A[1, 0] + F[..., 1] * self.A[1, 1]
        still = np.hypot(dx, dy) < 0.02
        dx[still] = dy[still] = 0
        a = cv2.remap(rgb, self.gx + dx, self.gy + dy, cv2.INTER_CUBIC, borderMode=cv2.BORDER_REPLICATE)
        if float(m.max()) > 0.05:
            face = self._up(_sharpen(gen, self.scale).astype(np.float32)) + self._up(self.tone)
            M = (self._up(m) * self.fade)[..., None]
            a = np.clip(a * (1 - M) + face * M + 0.5, 0, 255).astype(np.uint8)
        out[self.y0:self.y1, self.x0:self.x1] = np.where(
            self.fade[..., None] > 0, a, out[self.y0:self.y1, self.x0:self.x1])


# =====================================================================
# 1枚を最初から最後まで
# =====================================================================
def prepare_photo(path):
    """写真を読み込み、小さければAIで大きくし、動画にできる大きさ（横は6・縦は4の倍数）にそろえる"""
    img = ImageOps.exif_transpose(Image.open(path)).convert('RGB')
    long = max(img.size)
    before = img.size
    if long < UPSCALE_BELOW and _up is not None:
        img = _up.upscale(img, LONG, UPSCALE_MIX)
    if max(img.size) > LONG:
        img.thumbnail((LONG, LONG), Image.LANCZOS)
    w, h = img.size
    img = img.crop((0, 0, w - w % 12, h - h % 4))
    print(f'  1. 高画質化：{before[0]}×{before[1]} → {img.width}×{img.height}'
          + ('' if long < UPSCALE_BELOW else '（もともと十分大きい写真です）'))
    return np.asarray(img)


def animate(rgb, out, seed):
    """写っている人全員をまばたきさせて、動画にする。動かした顔の数を返す（0なら動画は作らない）"""
    import cv2
    pts = find_faces(rgb)
    if not pts:
        return 0
    n = int(SECONDS * FPS)
    mask = cv2.imread(f'{LP_SRC}/src/utils/resources/mask_template.png', cv2.IMREAD_GRAYSCALE)
    mask = cv2.resize(mask, (512, 512)).astype(np.float32) / 255
    cast = []
    for i, p in enumerate(pts):
        f = Face(rgb, p)
        rng = random.Random(seed + i * 7919)
        cast.append((f, Painter(rgb, f.crop, f.base, f.c2o, f.o2c, f.scale, mask), blink_curve(n, FPS, rng), head_curve(n, rng)))
    closed = sum(not c[0].can_blink for c in cast)
    print(f'  2. 顔を動かす：{len(cast)} 人' + (f'（目を閉じている {closed} 人は、首の動きだけ）' if closed else ''))
    h, w = rgb.shape[:2]
    enc = subprocess.Popen(['ffmpeg', '-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', f'{w}x{h}',
                            '-framerate', str(FPS), '-i', 'pipe:0', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '12',
                            '-pix_fmt', 'yuv420p', '-movflags', '+faststart', out], stdin=subprocess.PIPE)
    t0 = time.time()
    try:
        for i in range(n):
            frame = rgb.copy()
            for f, pt, k, pose in cast:
                if (f.can_blink and k[i] > 0) or np.abs(pose[i]).max() > 1e-3:
                    # 顔どうしが近い集合写真でも、先に描いた人を消さないよう、描いたものの上に重ねる
                    pt.paint(frame.copy() if len(cast) > 1 else rgb, frame, f.at(k[i], pose[i]))
            enc.stdin.write(frame.tobytes())
            if i % FPS == FPS - 1:
                el = time.time() - t0
                print(f'     {(i + 1) // FPS} / {SECONDS} 秒（あと {el / (i + 1) * (n - i - 1) / 60:.1f} 分ほど）')
    finally:
        try:
            enc.stdin.close()
        except BrokenPipeError:
            pass
        enc.wait()
    if enc.returncode != 0:
        raise RuntimeError('動画を書き出せませんでした')
    return len(cast)


def make(path):
    """写真1枚 → 〜_iki_3d.mp4"""
    import depth3d, loop_tool as lt
    t0 = time.time()
    stem = os.path.splitext(os.path.basename(path))[0]
    mp4 = os.path.join(OUT_DIR, f'{stem}_iki.mp4')
    rgb = prepare_photo(path)
    if not animate(rgb, mp4, zlib.crc32(stem.encode())):
        print('  顔が見つからなかったので、この写真は飛ばします')
        return None
    print('  3. 立体にする')
    keep = lt.loop_blend
    lt.loop_blend = lambda a, b, *_: (a, b)       # はじめからつながるように作ってあるので、つなぎ目のぼかしはいらない
    try:
        out = depth3d.to_3d(mp4, loop=True, log=lambda s: print('     ' + str(s)))      # できたらダウンロードも始まる
    finally:
        lt.loop_blend = keep
    print(f'  できました：{os.path.basename(out)}（{(time.time() - t0) / 60:.1f} 分）')
    return out


def start(seconds=5, head=True, size='h', quality='orig'):
    """写真を選ぶと、最後まで自動で進む
    seconds：動画の長さ。head：首もごく小さく動かす。size：Depth Pro 2 の大きさ。quality：'orig' か 'light'（たくさん並べる用）"""
    global SECONDS, HEAD, LONG, _up
    import torch
    if not torch.cuda.is_available():
        raise RuntimeError('GPUがありません。Colabなら「ランタイム → ランタイムのタイプを変更」で L4 を選んでください')
    SECONDS, HEAD = int(seconds), 1.0 if head else 0.0
    os.makedirs(IN_DIR, exist_ok=True)
    os.makedirs(OUT_DIR, exist_ok=True)
    from google.colab import files
    print('写真を選んでください（何枚でもOK）。このあとは最後まで自動です')
    paths = []
    for name, data in files.upload().items():
        p = os.path.join(IN_DIR, os.path.basename(name))
        with open(p, 'wb') as f:
            f.write(data)
        if os.path.exists(os.path.join('/content', name)):
            os.remove(os.path.join('/content', name))
        if p.lower().endswith(IMG_EXT):
            paths.append(p)
    if not paths:
        print('写真がありません。もう一度実行して選んでください')
        return
    import depth3d, upscale
    mem = torch.cuda.get_device_properties(0).total_memory / 2**30
    if size == 'h' and mem < 20:
        print('このGPUはメモリが少ないので、奥行きAIは H の代わりに L を使います')
        size = 'l'
    if size != depth3d.PRO2_SIZE:
        depth3d.PRO2_SIZE, depth3d._pro2 = size, None
    depth3d.DEPTH_AI, depth3d.MATTE_AI, depth3d.FACE_FIX, depth3d.QUALITY = 'pro2', 'ma2', True, quality
    LONG = depth3d.LIGHT_LONG if quality == 'light' else depth3d.MAX_LONG
    print('AIを準備しています…（初回はダウンロードで10分ほどかかることがあります）')
    depth3d.load_depth()                          # 部品の版の都合で、Depth Pro 2 を先に準備する
    depth3d.load_matte()
    _up = upscale
    _load_lp()
    done, bad = [], []
    for i, p in enumerate(paths, 1):
        print(f'\n[{i}/{len(paths)}] {os.path.basename(p)}')
        try:
            out = make(p)
            (done if out else bad).append(os.path.basename(p))
        except Exception as e:                    # 1枚失敗しても、残りは続ける
            print(f'  失敗しました：{e}')
            bad.append(os.path.basename(p))
        torch.cuda.empty_cache()
    print(f'\n完了：{len(done)} 本' + (f'（できなかった写真：{"、".join(bad)}）' if bad else ''))
    if done:
        print('アプリの「動画」で「〜_iki_3d.mp4」を読み込んでください'
              '（ダウンロードが始まらなければ、左のフォルダの live_out から右クリックでダウンロード）')
