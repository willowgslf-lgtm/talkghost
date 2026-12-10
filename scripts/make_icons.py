"""生成 PWA 应用图标。"""
from pathlib import Path

from PIL import Image, ImageDraw

OUT = Path(__file__).resolve().parents[1] / "icons"


def make(size: int) -> None:
    img = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    draw = ImageDraw.Draw(img)

    s = size / 512
    # 渐变背景
    bg = Image.new("RGB", (size, size))
    px = bg.load()
    for y in range(size):
        for x in range(size):
            t = (x + y) / (2 * size)
            px[x, y] = (
                int(82 - 60 * t),
                int(30 - 18 * t),
                int(34 - 19 * t),
            )
    mask = Image.new("L", (size, size), 0)
    ImageDraw.Draw(mask).rounded_rectangle([0, 0, size - 1, size - 1], radius=int(112 * s), fill=255)
    img.paste(bg, (0, 0), mask)

    # 幽灵轮廓
    cx, cy = size / 2, size * 0.47
    w, h = 150 * s, 176 * s
    draw.rounded_rectangle(
        [cx - w / 2, cy - h / 2, cx + w / 2, cy + h / 2],
        radius=int(70 * s),
        fill=(255, 248, 242, 245),
    )
    draw.rectangle([cx - w / 2, cy, cx + w / 2, cy + h / 2], fill=(255, 248, 242, 245))
    foot = 26 * s
    for i in range(4):
        x0 = cx - w / 2 + i * (w / 4)
        draw.ellipse([x0, cy + h / 2 - foot, x0 + w / 4, cy + h / 2 + foot * 0.55], fill=(255, 248, 242, 245))

    # 眼睛
    eye_w, eye_h = 28 * s, 40 * s
    for ex in (cx - 40 * s, cx + 40 * s):
        draw.ellipse([ex - eye_w / 2, cy - 18 * s - eye_h / 2, ex + eye_w / 2, cy - 18 * s + eye_h / 2], fill=(201, 72, 66, 255))

    # 顶部小星光
    star_x, star_y, r = cx + 104 * s, cy - 104 * s, 20 * s
    draw.polygon(
        [
            (star_x, star_y - r),
            (star_x + r * 0.28, star_y - r * 0.28),
            (star_x + r, star_y),
            (star_x + r * 0.28, star_y + r * 0.28),
            (star_x, star_y + r),
            (star_x - r * 0.28, star_y + r * 0.28),
            (star_x - r, star_y),
            (star_x - r * 0.28, star_y - r * 0.28),
        ],
        fill=(255, 224, 152, 255),
    )

    OUT.mkdir(parents=True, exist_ok=True)
    img.save(OUT / f"icon-{size}.png")


if __name__ == "__main__":
    make(192)
    make(512)
    print("icons written to", OUT)
