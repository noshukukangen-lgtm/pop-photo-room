# heads.py — 写真・動画の中の「顔の範囲」を見つけて、顔を守る（pop_tool・depth3d から使う。Colab用）
#   顔を見つけるAI：Keypoint R-CNN（torchvision に入っているもの）。人の鼻・目・耳・肩の位置が分かるので、
#   横顔（目が1つ・耳が1つ）でも顔の範囲が分かる
#   1. fill：顔の範囲の中で、切り抜きが欠けた所を埋める（顔が切れないように）
#   2. reshape：顔の範囲だけ、ふくらみ（風船の形）を弱めて、奥行きAIの形（鼻・口・あご）を出す（動画用。写真はアプリでする）
import numpy as np

SCORE = 0.7          # 人として信じる強さ
KP_SCORE = 0.5       # 鼻・目・耳が「見えている」とする強さ
FACE_BULGE = 0.7     # 顔の範囲で、ふくらみの形をどれだけ弱めるか（1で消す）
FACE_RELIEF = 0.6    # 顔の範囲で、奥行きAIの凹凸をどれだけ強めるか（0.6で1.6倍）
_kp = None


def _model():
    global _kp
    if _kp is None:
        from torchvision.models.detection import keypointrcnn_resnet50_fpn, KeypointRCNN_ResNet50_FPN_Weights
        _kp = keypointrcnn_resnet50_fpn(weights=KeypointRCNN_ResNet50_FPN_Weights.DEFAULT).to('cuda').eval()
    return _kp


def find(rgb, max_side=960):
    """顔の範囲（楕円）を見つける。[(中心x, 中心y, 横の半径, 縦の半径), …]（ピクセル）"""
    import torch
    import torch.nn.functional as F
    h, w = rgb.shape[:2]
    k = min(1.0, max_side / max(h, w))
    x = torch.from_numpy(np.ascontiguousarray(rgb)).to('cuda').permute(2, 0, 1).float() / 255
    if k < 1:
        x = F.interpolate(x[None], scale_factor=k, mode='bilinear', antialias=True, align_corners=False)[0]
    with torch.inference_mode():
        o = _model()([x])[0]
    heads = []
    for s, kp, ks in zip(o['scores'].tolist(), o['keypoints'].cpu().numpy(), o['keypoints_scores'].cpu().numpy()):
        if s < SCORE:
            continue
        kp = kp[:, :2] / k
        vis = [i for i in range(5) if ks[i] > KP_SCORE]        # 0鼻 1左目 2右目 3左耳 4右耳
        if len(vis) < 2:
            continue
        P = kp[vis]
        span = max(np.linalg.norm(P[i] - P[j]) for i in range(len(P)) for j in range(i + 1, len(P)))
        r = span * 0.8
        if ks[1] > KP_SCORE and ks[2] > KP_SCORE:                # 正面：両目の間の約2倍
            r = max(r, np.linalg.norm(kp[1] - kp[2]) * 2.0)
        if ks[5] > KP_SCORE and ks[6] > KP_SCORE:                # 肩が見えていれば、肩幅の約0.3倍は下回らない
            r = max(r, np.linalg.norm(kp[5] - kp[6]) * 0.3)
        if r < 6:
            continue
        c = P.mean(0)
        # 目・耳は顔の上半分にあるので、口とあごが入るよう少し下にずらす
        heads.append((float(c[0]), float(c[1] + 0.25 * r), float(r), float(r * 1.2)))
    return heads


def _box(shape, hd, m=1.2):
    h, w = shape
    cx, cy, rx, ry = hd
    x0, x1 = max(0, int(cx - rx * m)), min(w, int(np.ceil(cx + rx * m)) + 1)
    y0, y1 = max(0, int(cy - ry * m)), min(h, int(np.ceil(cy + ry * m)) + 1)
    if x1 - x0 < 2 or y1 - y0 < 2:
        return None
    yy, xx = np.mgrid[y0:y1, x0:x1].astype(np.float32)
    q = np.hypot((xx - cx) / rx, (yy - cy) / ry)
    return y0, y1, x0, x1, q, yy


def weight(q):
    """楕円の中で1、外に向かってなめらかに0"""
    t = np.clip((q - 0.7) / 0.45, 0, 1)
    return 1 - t * t * (3 - 2 * t)


def fill(alpha, heads):
    """顔の範囲の中で、切り抜きが欠けた所（かじられたような所）を埋める。
    顔の部分の外形をゴムで包んだ形（凸包）まで埋めるので、四角く背景が残ることはない。首と肩の間は埋めない"""
    import cv2
    full = 255 if (alpha.dtype == np.uint8 or alpha.max() > 1.5) else 1.0
    out = alpha.copy()
    for hd in heads:
        b = _box(alpha.shape[:2], hd, 1.0)
        if b is None:
            continue
        y0, y1, x0, x1, q, yy = b
        E = q < 1.0
        part = (alpha[y0:y1, x0:x1] > full / 2) & E
        if part.sum() < 0.15 * E.sum():     # 顔の範囲がほとんど切り抜かれていない（人ではない所かも）→ 何もしない
            continue
        hull = cv2.convexHull(cv2.findNonZero(part.astype(np.uint8)))
        hm = np.zeros(part.shape, np.uint8)
        cv2.fillConvexPoly(hm, hull, 1)
        add = (hm > 0) & (q < 0.95) & (yy < hd[1] + 0.6 * hd[3])
        sub = out[y0:y1, x0:x1]
        sub[add] = full
    return out


def reshape(D, B, alpha, heads, strength=1.0):
    """動画の1コマ：顔の範囲だけ、ふくらみの形を平らにして（平均の厚みは残す）、奥行きAIの凹凸を強める
    heads は [((cx, cy, rx, ry), 強さ0〜1), …]"""
    D, B = D.copy(), B.copy()
    wm = np.clip((alpha.astype(np.float32) / (255 if alpha.dtype == np.uint8 or alpha.max() > 1.5 else 1) - 0.3) / 0.4, 0, 1)
    for hd, s in heads:
        b = _box(D.shape[:2], hd)
        if b is None or s <= 0:
            continue
        y0, y1, x0, x1, q, _ = b
        H = weight(q) * wm[y0:y1, x0:x1] * s * strength
        tot = H.sum()
        if tot < 20:
            continue
        d, bb = D[y0:y1, x0:x1], B[y0:y1, x0:x1]
        dh, bh = (d * H).sum() / tot, (bb * H).sum() / tot
        kb = H * FACE_BULGE
        B[y0:y1, x0:x1] = bb * (1 - kb) + bh * kb
        D[y0:y1, x0:x1] = np.clip(d + (d - dh) * H * FACE_RELIEF, 0, 1)
    return D, B


class Tracker:
    """動画で、顔の範囲がコマごとにぶれたり一瞬消えたりしても、形がぴくぴくしないように追いかける"""
    def __init__(self):
        self.t = []

    def __call__(self, found):
        found = [np.array(f, np.float32) for f in found]
        used = set()
        for tr in self.t:
            best, bd = None, 1e9
            for j, f in enumerate(found):
                if j in used:
                    continue
                d = float(np.hypot(*(f[:2] - tr['p'][:2])))
                if d < tr['p'][2] and d < bd:
                    best, bd = j, d
            if best is None:
                tr['miss'] += 1
                tr['s'] *= 0.8
            else:
                used.add(best)
                tr['p'] = tr['p'] * 0.6 + found[best] * 0.4
                tr['s'] = min(1.0, tr['s'] + 0.25)
                tr['miss'] = 0
        self.t = [tr for tr in self.t if tr['miss'] <= 10]
        for j, f in enumerate(found):
            if j not in used:
                self.t.append({'p': f, 's': 0.25, 'miss': 0})
        return [(tuple(float(v) for v in tr['p']), tr['s']) for tr in self.t]


def solid(tracked, s=0.5):
    """切り抜きを埋めるのは、しっかり見えている顔だけ"""
    return [p for p, k in tracked if k >= s]
