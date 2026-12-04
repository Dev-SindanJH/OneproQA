# 검수 목록 '검수 책상' 장면용 스프라이트 시트 자르기
# assets/qa-desk/src/*.png (ChatGPT 생성 시트) -> assets/qa-desk/*.webp
# 사용: python tools/slice_qa_desk.py
import os
from PIL import Image

ROOT = os.path.join(os.path.dirname(__file__), '..', 'assets', 'qa-desk')
SRC = os.path.join(ROOT, 'src')
SCALE = 0.6  # 시트 단위 같은 배율(포즈·더미끼리 크기 비율 유지). 화면에선 60~110px 로 보인다


def trim(im, pad=4):
    a = im.split()[3].point(lambda v: 255 if v > 16 else 0)
    box = a.getbbox()
    if not box:
        return im
    l, t, r, b = box
    return im.crop((max(0, l - pad), max(0, t - pad), min(im.width, r + pad), min(im.height, b + pad)))


def save(im, name):
    im = trim(im)
    im = im.resize((round(im.width * SCALE), round(im.height * SCALE)), Image.LANCZOS)
    im.save(os.path.join(ROOT, name + '.webp'), quality=90, method=6)
    print(f'{name}.webp {im.size}')


def quads(sheet, names):
    im = Image.open(os.path.join(SRC, sheet)).convert('RGBA')
    w, h = im.size
    boxes = [(0, 0, w // 2, h // 2), (w // 2, 0, w, h // 2), (0, h // 2, w // 2, h), (w // 2, h // 2, w, h)]
    for box, name in zip(boxes, names):
        if name:
            save(im.crop(box), name)


def spans(profile, min_gap):
    """값이 0 이 아닌 구간들(사이 빈칸이 min_gap 보다 짧으면 이어 붙임)"""
    out, start, gap = [], None, 0
    for i, v in enumerate(profile):
        if v:
            if start is None:
                start = i
            gap = 0
        elif start is not None:
            gap += 1
            if gap >= min_gap:
                out.append((start, i - gap + 1))
                start, gap = None, 0
    if start is not None:
        out.append((start, len(profile) - gap))
    return out


def grid(sheet, rows, min_gap=18):
    im = Image.open(os.path.join(SRC, sheet)).convert('RGBA')
    a = im.split()[3].point(lambda v: 1 if v > 16 else 0)
    px = a.load()
    w, h = im.size
    row_profile = [any(px[x, y] for x in range(0, w, 2)) for y in range(h)]
    bands = spans(row_profile, min_gap)
    assert len(bands) == len(rows), f'{sheet}: rows {len(bands)} != {len(rows)}'
    for (y0, y1), names in zip(bands, rows):
        col_profile = [any(px[x, y] for y in range(y0, y1, 2)) for x in range(w)]
        cols = spans(col_profile, min_gap)
        assert len(cols) == len(names), f'{sheet} row {y0}: cols {len(cols)} != {len(names)}'
        for (x0, x1), name in zip(cols, names):
            save(im.crop((x0, y0, x1, y1)), name)


quads('bunny_sheet.png', ['inspector_idle', 'inspector_throw', 'inspector_pass', 'inspector_busy'])
quads('frog_sheet.png', ['dev_work', 'dev_swat', 'dev_tired', 'desk'])
quads('extras_sheet.png', ['extra_fox', 'extra_cat', 'extra_bear', 'extra_yellow'])
grid('props_sheet.png', [
    ['pile_1', 'pile_2', 'pile_3', 'pile_4', 'pile_5'],
    ['done_1', 'done_2', 'done_3', 'done_4'],
    ['paper_plain', 'paper_issue', 'paper_ok'],
])
