# upscale.py — 小さい写真を、AI（Real-ESRGAN x4plus）で大きくする部品
#   インスタやLINEで届いた横1080くらいの写真を、スマホで撮った写真と同じくらい（長い辺4000）にしてから立体にするため
#   ・写真は外に出さない。AIはColab・RunPodのGPUの上で動かす
#   ・AIの学習済みデータ（約64MB）は TORCH_HOME/checkpoints に置く（RunPodでは Global volume のAI置き場。写真は置かない）
#   ・T4（メモリ16GB）でも動くように、写真を小さな区画に分けて計算してつなぐ
#   ・AIの仕組み（RRDBNet）は Real-ESRGAN（BSD-3-Clause、https://github.com/xinntao/Real-ESRGAN）と同じ形をここに書いてある
#     （basicsr などの部品を入れなくて済むように）
import numpy as np
from PIL import Image

WEIGHTS_URL = 'https://github.com/xinntao/Real-ESRGAN/releases/download/v0.1.0/RealESRGAN_x4plus.pth'
WEIGHTS_SHA256 = '4fa0d38905f75ac06eb49a7951b426670021be3018265fd191d2125df9d682f1'
NAME = 'Real-ESRGAN x4plus'
SCALE = 4

_net = None
_tile = 512


def _arch():
    import torch
    from torch import nn
    import torch.nn.functional as F

    class RDB5(nn.Module):
        def __init__(self, f=64, g=32):
            super().__init__()
            self.conv1 = nn.Conv2d(f, g, 3, 1, 1)
            self.conv2 = nn.Conv2d(f + g, g, 3, 1, 1)
            self.conv3 = nn.Conv2d(f + 2 * g, g, 3, 1, 1)
            self.conv4 = nn.Conv2d(f + 3 * g, g, 3, 1, 1)
            self.conv5 = nn.Conv2d(f + 4 * g, f, 3, 1, 1)
            self.lrelu = nn.LeakyReLU(0.2, inplace=True)

        def forward(self, x):
            x1 = self.lrelu(self.conv1(x))
            x2 = self.lrelu(self.conv2(torch.cat((x, x1), 1)))
            x3 = self.lrelu(self.conv3(torch.cat((x, x1, x2), 1)))
            x4 = self.lrelu(self.conv4(torch.cat((x, x1, x2, x3), 1)))
            x5 = self.conv5(torch.cat((x, x1, x2, x3, x4), 1))
            return x5 * 0.2 + x

    class RRDB(nn.Module):
        def __init__(self, f=64, g=32):
            super().__init__()
            self.rdb1, self.rdb2, self.rdb3 = RDB5(f, g), RDB5(f, g), RDB5(f, g)

        def forward(self, x):
            return self.rdb3(self.rdb2(self.rdb1(x))) * 0.2 + x

    class RRDBNet(nn.Module):
        def __init__(self, f=64, blocks=23, g=32):
            super().__init__()
            self.conv_first = nn.Conv2d(3, f, 3, 1, 1)
            self.body = nn.Sequential(*[RRDB(f, g) for _ in range(blocks)])
            self.conv_body = nn.Conv2d(f, f, 3, 1, 1)
            self.conv_up1 = nn.Conv2d(f, f, 3, 1, 1)
            self.conv_up2 = nn.Conv2d(f, f, 3, 1, 1)
            self.conv_hr = nn.Conv2d(f, f, 3, 1, 1)
            self.conv_last = nn.Conv2d(f, 3, 3, 1, 1)
            self.lrelu = nn.LeakyReLU(0.2, inplace=True)

        def forward(self, x):
            feat = self.conv_first(x)
            feat = feat + self.conv_body(self.body(feat))
            feat = self.lrelu(self.conv_up1(F.interpolate(feat, scale_factor=2, mode='nearest')))
            feat = self.lrelu(self.conv_up2(F.interpolate(feat, scale_factor=2, mode='nearest')))
            return self.conv_last(self.lrelu(self.conv_hr(feat)))

    return RRDBNet()


def _weights_path():
    """学習済みデータを（なければ）ダウンロードして、中身が正しいか確かめる"""
    import hashlib, os, torch, urllib.request
    folder = os.path.join(torch.hub.get_dir(), 'checkpoints')
    os.makedirs(folder, exist_ok=True)
    dst = os.path.join(folder, WEIGHTS_URL.rsplit('/', 1)[-1])

    def ok(p):
        h = hashlib.sha256()
        with open(p, 'rb') as f:
            for b in iter(lambda: f.read(8 << 20), b''):
                h.update(b)
        return h.hexdigest() == WEIGHTS_SHA256

    if os.path.exists(dst) and ok(dst):
        os.utime(dst)                                   # 「最近使った」にする（RunPodの古いAIから消す仕組み向け）
        return dst
    part = dst + '.part'
    for n in range(3):
        try:
            urllib.request.urlretrieve(WEIGHTS_URL, part)
            if ok(part):
                os.replace(part, dst)
                return dst
            raise RuntimeError('ダウンロードした中身が正しくありません')
        except Exception as e:
            err = e
    raise RuntimeError(f'アップスケールのAIをダウンロードできませんでした（{err}）。少し待ってからもう一度実行してください')


def model():
    """AIを準備する（初回は約64MBのダウンロード）"""
    global _net, _tile
    if _net is None:
        import torch
        print(f'アップスケールのAI（{NAME}）を準備中…')
        net = _arch()
        sd = torch.load(_weights_path(), map_location='cpu', weights_only=True)
        sd = sd.get('params_ema', sd.get('params', sd))
        net.load_state_dict(sd, strict=True)
        net.eval()
        if torch.cuda.is_available():
            net = net.cuda().half()                     # T4 でも速く、メモリも少なくて済む
            mem = torch.cuda.get_device_properties(0).total_memory / 2**30
            _tile = 768 if mem >= 20 else 512
        _net = net
    return _net


def _run_tiles(a, tile, pad=32):
    """写真（H×W×3、0〜1）を区画に分けて4倍にし、つなぎ目が出ないよう重ねた部分を捨ててつなぐ"""
    import torch
    net = model()
    dev = next(net.parameters()).device
    dt = next(net.parameters()).dtype
    h, w, _ = a.shape
    out = np.zeros((h * SCALE, w * SCALE, 3), np.float32)
    x = torch.from_numpy(np.ascontiguousarray(a.transpose(2, 0, 1)))[None]
    for y0 in range(0, h, tile):
        for x0 in range(0, w, tile):
            y1, x1 = min(y0 + tile, h), min(x0 + tile, w)
            ya, xa = max(y0 - pad, 0), max(x0 - pad, 0)
            yb, xb = min(y1 + pad, h), min(x1 + pad, w)
            with torch.no_grad():
                t = net(x[:, :, ya:yb, xa:xb].to(dev, dt)).float().clamp_(0, 1)[0].cpu().numpy()
            t = t.transpose(1, 2, 0)
            oy, ox = (y0 - ya) * SCALE, (x0 - xa) * SCALE
            out[y0 * SCALE:y1 * SCALE, x0 * SCALE:x1 * SCALE] = t[oy:oy + (y1 - y0) * SCALE, ox:ox + (x1 - x0) * SCALE]
    return out


def upscale(img, target_long, mix=1.0):
    """img（PIL・RGB）を、長い辺が target_long になるように大きくする
    AIは4倍で計算して、目標の大きさまで高品質に縮める（4倍より大きくはしない）
    mix：AIの強さ（0〜1）。1未満にすると、ふつうの拡大と混ぜて、顔の作り物っぽさをやわらげる"""
    import torch
    w, h = img.size
    s = min(SCALE, target_long / max(w, h))
    if s <= 1:
        return img
    size = (max(1, round(w * s)), max(1, round(h * s)))
    a = np.asarray(img, dtype=np.float32) / 255.0
    try:
        big = _run_tiles(a, _tile)
    except torch.cuda.OutOfMemoryError:
        torch.cuda.empty_cache()
        big = _run_tiles(a, 256)                        # メモリが足りないときは区画を小さくしてやり直す
    finally:
        if torch.cuda.is_available():
            torch.cuda.empty_cache()
    big = Image.fromarray((big * 255.0).round().clip(0, 255).astype(np.uint8))
    if big.size != size:
        big = big.resize(size, Image.LANCZOS)
    mix = float(min(1.0, max(0.0, mix)))
    if mix < 1.0:
        plain = img.resize(size, Image.LANCZOS)
        big = Image.blend(plain, big, mix)
    return big
