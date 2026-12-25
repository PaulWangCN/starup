"""生成 StarUp 桌面应用图标（build/icon.png、build/icon.ico、build/icon.icns）。

用法：python scripts/generate-icons.py
依赖：Pillow + numpy。图标为蓝紫渐变的圆角方块 + 双星芒，与 Web 控制台 favicon 同一视觉语言。
"""
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFilter

ROOT = Path(__file__).resolve().parent.parent
BUILD = ROOT / "build"
BUILD.mkdir(exist_ok=True)
S = 1024
SS = 2  # 超采样


def lerp(a, b, t):
    return a + (b - a) * t


def gradient_square(size: int) -> Image.Image:
    yy, xx = np.mgrid[0:size, 0:size].astype(np.float32)
    u = xx / (size - 1)
    v = yy / (size - 1)
    t = np.clip(0.58 * u + 0.42 * v, 0, 1)
    top = np.array([69, 118, 245], dtype=np.float32)  # #4576F5
    bottom = np.array([124, 88, 248], dtype=np.float32)  # #7C58F8
    rgb = top[None, None, :] * (1 - t[..., None]) + bottom[None, None, :] * t[..., None]
    # 左上角柔和高光
    d = np.sqrt((u - 0.18) ** 2 + (v - 0.1) ** 2)
    glow = np.clip(1 - d / 0.75, 0, 1) ** 2 * 0.22
    rgb = rgb + (255 - rgb) * glow[..., None]
    # 右下角柔和暗部，增加体积感
    d2 = np.sqrt((u - 0.92) ** 2 + (v - 1.02) ** 2)
    shade = np.clip(1 - d2 / 0.8, 0, 1) ** 2 * 0.18
    rgb = rgb * (1 - shade[..., None])
    return Image.fromarray(np.clip(rgb, 0, 255).astype(np.uint8), "RGB").convert("RGBA")


def sparkle_points(cx, cy, radius, waist=0.16, steps=48):
    """四角星芒：四个尖端之间用二次贝塞尔曲线在靠近星心处收腰，形成柔和的凹边。"""
    tips = [(cx, cy - radius), (cx + radius, cy), (cx, cy + radius), (cx - radius, cy)]
    ctrl = [(cx + radius * waist, cy - radius * waist), (cx + radius * waist, cy + radius * waist),
            (cx - radius * waist, cy + radius * waist), (cx - radius * waist, cy - radius * waist)]
    pts = []
    for i in range(4):
        p0 = tips[i]
        p1 = ctrl[i]
        p2 = tips[(i + 1) % 4]
        for k in range(steps):
            t = k / steps
            x = (1 - t) ** 2 * p0[0] + 2 * (1 - t) * t * p1[0] + t ** 2 * p2[0]
            y = (1 - t) ** 2 * p0[1] + 2 * (1 - t) * t * p1[1] + t ** 2 * p2[1]
            pts.append((x, y))
    return pts


def rounded_mask(size, box, radius):
    mask = Image.new("L", (size, size), 0)
    d = ImageDraw.Draw(mask)
    d.rounded_rectangle(box, radius=radius, fill=255)
    return mask


def render() -> Image.Image:
    big = S * SS
    k = SS
    img = Image.new("RGBA", (big, big), (0, 0, 0, 0))

    # 主体圆角方块（留出 macOS 标准边距）
    box = (72 * k, 72 * k, 952 * k, 952 * k)
    mask = rounded_mask(big, box, 208 * k)
    # 柔和的底部投影
    shadow = Image.new("RGBA", (big, big), (0, 0, 0, 0))
    ImageDraw.Draw(shadow).rounded_rectangle((76 * k, 96 * k, 948 * k, 968 * k), radius=208 * k, fill=(18, 24, 64, 120))
    shadow = shadow.filter(ImageFilter.GaussianBlur(34 * k))
    img.alpha_composite(shadow)

    grad = gradient_square(big)
    img.paste(grad, (0, 0), mask)

    # 内侧描边高光
    stroke = Image.new("RGBA", (big, big), (0, 0, 0, 0))
    ImageDraw.Draw(stroke).rounded_rectangle(box, radius=208 * k, outline=(255, 255, 255, 58), width=4 * k)
    img.alpha_composite(stroke)

    # 星芒层：轻微发光 + 纯白主体
    stars = Image.new("RGBA", (big, big), (0, 0, 0, 0))
    sd = ImageDraw.Draw(stars)
    # 主星
    main = sparkle_points(472 * k, 556 * k, 292 * k)
    sd.polygon(main, fill=(255, 255, 255, 255))
    # 右上副星
    small = sparkle_points(730 * k, 318 * k, 104 * k, waist=0.2)
    sd.polygon(small, fill=(255, 255, 255, 238))
    # 左下微星
    tiny = sparkle_points(300 * k, 800 * k, 38 * k, waist=0.22)
    sd.polygon(tiny, fill=(255, 255, 255, 205))

    glow = stars.filter(ImageFilter.GaussianBlur(16 * k))
    glow_alpha = glow.split()[3].point(lambda a: int(a * 0.55))
    glow.putalpha(glow_alpha)
    img.alpha_composite(glow)
    img.alpha_composite(stars)

    return img.resize((S, S), Image.LANCZOS)


def main():
    icon = render()
    icon.save(BUILD / "icon.png", "PNG")
    # Windows: 多尺寸 ICO（Pillow 会选择最接近的尺寸）
    ico_sizes = [(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)]
    icon.save(BUILD / "icon.ico", format="ICO", sizes=ico_sizes)
    # macOS: ICNS（取 16/32/64/128/256/512/1024 等尺寸；用临时目录存放）
    tmp = BUILD / "_icns_src"
    tmp.mkdir(exist_ok=True)
    for sz in [16, 32, 64, 128, 256, 512, 1024]:
        icon.resize((sz, sz), Image.LANCZOS).save(tmp / f"icon_{sz}.png")
    try:
        icon.save(BUILD / "icon.icns", format="ICNS")
    except Exception as e:  # pragma: no cover - 仅在某些 Pillow 构建下不可用
        print("ICNS 由 Pillow 直接保存失败：", e)
    # 给 Linux / 文档用的若干尺寸
    (BUILD / "icons").mkdir(exist_ok=True)
    for sz in [16, 32, 48, 64, 128, 256, 512, 1024]:
        icon.resize((sz, sz), Image.LANCZOS).save(BUILD / "icons" / f"{sz}x{sz}.png")
    for p in tmp.glob("*"):
        p.unlink()
    tmp.rmdir()
    print("图标已生成：", ", ".join(p.name for p in sorted(BUILD.iterdir()) if p.is_file()))


if __name__ == "__main__":
    main()
