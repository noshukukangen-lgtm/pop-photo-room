"""RunPod用ノート8本を直す
  1. 8本すべてで Global volume をおすすめにする（AIのダウンロードだけ残す。写真は残さない）
  2. Global volume が 100GB（無料の範囲）に近づいたら、いちばん長く使っていないAIから消す
  3. pip の黄色い WARNING を出さない
使い方: python3 -I patch_runpod.py <入力フォルダ> <出力フォルダ>
"""
import json, os, sys, glob

src_dir, out_dir = sys.argv[1], sys.argv[2]
os.makedirs(out_dir, exist_ok=True)

OLD_STEP2 = ('2. テンプレートは公式の **PyTorch 2.8.0**。右の「Add volume」で **Volume disk** を選び、**150GB** にする'
             '（AIのダウンロードが大きいため。Podと一緒に消えます）。Global volume・Network volume は、中身が残り続けて料金がかかることがあるので選ばない')
OLD_STEP2_POP = ('2. テンプレートは公式の **PyTorch 2.8.0**。右の「Add volume」で **Global volume** を作ってつなぐ（100GBまで無料）。'
                 'AIのダウンロードだけをここに残すので、2回目からは準備が速くなります。写真やできたものは残しません')
NEW_STEP2 = ('2. テンプレートは公式の **PyTorch 2.8.0**。「Edit Template」で **Container Disk を 100GB** にする（作業中の写真・動画・部品の置き場。Podと一緒に消えます）。'
             '右の「Add volume」で **Global volume** をつなぐ（まだなければ作る。100GBまで無料。8本のノートで同じものを使い回します）。'
             'Global volume には **AIのダウンロードだけ** を残すので、2回目からは準備が速くなります。写真やできたものは残しません。'
             '**90GBを超えそうになったら、いちばん長く使っていないAIから自動で消して**、無料の範囲に収めます（消えたAIは、次に使うときにまたダウンロードされるだけです）。'
             'Network volume は毎月料金がかかるので選ばない')

# ---------- 準備のプログラム（runpod_env.py）への追加 ----------
REPL = [
    # pip の黄色い WARNING（root で動かしている・新しい版がある）を出さない。部品の控えは Pod の中に置く
    ("""    os.environ.update(HF_HOME=f'{CACHE}/hf', TORCH_HOME=f'{CACHE}/torch', HF_TOKEN_PATH='/root/.hf_token')
""",
     """    os.environ.update(HF_HOME=f'{CACHE}/hf', TORCH_HOME=f'{CACHE}/torch', HF_TOKEN_PATH='/root/.hf_token',
                      PIP_ROOT_USER_ACTION='ignore', PIP_DISABLE_PIP_VERSION_CHECK='1',
                      PIP_CACHE_DIR='/root/.cache/pip', HF_HUB_DISABLE_PROGRESS_BARS='0')
"""),
    # 準備のときに、Global volume を無料の範囲に収める
    ("""    _watch_start()
    fs = _cache_kind()
""",
     """    _watch_start()
    fs = _cache_kind()
    if fs:
        trim_cache(verbose=True)
"""),
    # Podを消す前にも収める（このPodで増えた分）
    ("""    _log('Podを消します')
""",
     """    _log('Podを消します')
    try:
        trim_cache()
    except Exception:
        pass
"""),
    # 見張りでも10分ごとに確かめる（使っている最中のAIは消さない）
    ("""    last = time.time()
    _log(f'見張りを始めました""",
     """    last = time.time()
    n = 0
    _log(f'見張りを始めました"""),
    ("""        time.sleep(60)
        now = time.time()
""",
     """        time.sleep(60)
        now = time.time()
        n += 1
        if n % 10 == 0:
            try:
                trim_cache()
            except Exception:
                pass
"""),
    # 本体：いちばん長く使っていないAIから消す
    ("""# ---------- アップロード・ダウンロード ----------
""",
     """# ---------- Global volume を無料の範囲（100GB）に収める ----------
CACHE_LIMIT_GB = 90      # これを超えたら消し始める（無料は100GBまで。余裕をみて90GB）
CACHE_KEEP_GB = 80       # 消すときは、ここまで減らす
RECENT_HOURS = 2         # この時間内に使ったAIは消さない（使っている最中のものを消さないため）


def _cache_items():
    \"\"\"AIのダウンロード置き場を「AIごと」に分けて、(最後に使った時刻, 大きさ, 場所) の一覧にする\"\"\"
    items = []
    groups = [f'{CACHE}/hf/hub', f'{CACHE}/torch/hub/checkpoints', f'{CACHE}/torch/hub']
    seen = set()
    for g in groups:
        if not os.path.isdir(g):
            continue
        for name in os.listdir(g):
            p = os.path.join(g, name)
            if p in groups or name.startswith('.') or name == 'version.txt':
                continue
            items.append(p)
            seen.add(p)
    # それ以外に直接置かれたもの（hf/xet や torch/kernels など）もまとめて1つずつ扱う
    for top in [CACHE, f'{CACHE}/hf', f'{CACHE}/torch']:
        if not os.path.isdir(top):
            continue
        for name in os.listdir(top):
            p = os.path.join(top, name)
            if p in groups or p in (f'{CACHE}/hf', f'{CACHE}/torch') or p in seen or name.startswith('.'):
                continue
            if any(g.startswith(p + '/') for g in groups):
                continue
            items.append(p)
    out = []
    for p in items:
        size, used = 0, 0
        for root, _, files in os.walk(p) if os.path.isdir(p) else [(os.path.dirname(p), [], [os.path.basename(p)])]:
            for f in files:
                fp = os.path.join(root, f)
                try:
                    st = os.lstat(fp)
                except OSError:
                    continue
                if not os.path.islink(fp):
                    size += st.st_size
                used = max(used, st.st_atime, st.st_mtime)
        try:
            used = max(used, os.stat(p).st_mtime)
        except OSError:
            pass
        out.append((used, size, p))
    return out


def trim_cache(limit_gb=CACHE_LIMIT_GB, keep_gb=CACHE_KEEP_GB, verbose=False):
    \"\"\"Global volume が limit_gb を超えていたら、いちばん長く使っていないAIから消して keep_gb まで減らす\"\"\"
    if not _cache_kind() or not os.path.isdir(CACHE):
        return
    items = _cache_items()
    total = sum(s for _, s, _ in items)
    GB = 1024 ** 3
    if verbose:
        print(f'Global volume に残っているAI：{total / GB:.1f} GB（{limit_gb}GBを超えたら、古いものから自動で消します）')
    if total <= limit_gb * GB:
        return
    now = time.time()
    gone = []
    for used, size, p in sorted(items):
        if total <= keep_gb * GB:
            break
        if now - used < RECENT_HOURS * 3600:
            continue
        shutil.rmtree(p, ignore_errors=True) if os.path.isdir(p) and not os.path.islink(p) else os.remove(p)
        total -= size
        gone.append(f'{os.path.basename(p)}（{size / GB:.1f} GB）')
    if gone:
        msg = '容量を空けるため、しばらく使っていないAIを消しました：' + '、'.join(gone)
        _log(msg)
        if verbose:
            print(msg + '（次に使うときに、またダウンロードされます）')
    if total > limit_gb * GB:
        msg = (f'いま使っているAIだけで {total / GB:.0f} GB あり、無料の100GBに近い（または超えています）。'
               '超えた分は料金がかかるので、このノートでは Global volume をはずして Volume disk（150GB）を使ってください')
        _log(msg)
        if verbose:
            print('⚠ ' + msg)


# ---------- アップロード・ダウンロード ----------
"""),
]

ENV_HEADER_OLD = "#       AIのダウンロードだけを /workspace に置く。/workspace が Global volume なら次回も残り、準備が速くなる\n"
ENV_HEADER_NEW = ("#       AIのダウンロードだけを /workspace に置く。/workspace が Global volume なら次回も残り、準備が速くなる\n"
                  "#       Global volume が90GBを超えたら、いちばん長く使っていないAIから消して、無料の100GBに収める\n")

for path in sorted(glob.glob(os.path.join(src_dir, '*.ipynb'))):
    nb = json.load(open(path))
    md = ''.join(nb['cells'][0]['source'])
    if OLD_STEP2 in md:
        md = md.replace(OLD_STEP2, NEW_STEP2)
    elif OLD_STEP2_POP in md:
        md = md.replace(OLD_STEP2_POP, NEW_STEP2)
    else:
        raise SystemExit(f'手順2が見つかりません: {path}')
    nb['cells'][0]['source'] = md.splitlines(keepends=True)

    code = ''.join(nb['cells'][1]['source'])
    assert code.count(ENV_HEADER_OLD) == 1, path
    code = code.replace(ENV_HEADER_OLD, ENV_HEADER_NEW)
    for a, b in REPL:
        assert code.count(a) == 1, (path, a[:60])
        code = code.replace(a, b)
    nb['cells'][1]['source'] = code.splitlines(keepends=True)
    json.dump(nb, open(os.path.join(out_dir, os.path.basename(path)), 'w'), ensure_ascii=False, indent=1)
    open(os.path.join(out_dir, os.path.basename(path)), 'a').write('\n')
    print('ok', os.path.basename(path))
