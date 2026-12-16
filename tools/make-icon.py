#!/usr/bin/env python3
"""BackupForge icon by A.R.J. Flat 2D, transparent outside the frame,
glossy black only inside, gold vault ring, red restore arrow. No white."""
from PIL import Image, ImageDraw
import math, os

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
S = 4096  # supersample canvas, downscaled for clean edges
img = Image.new("RGBA", (S, S), (0, 0, 0, 0))
d = ImageDraw.Draw(img)
u = S / 512.0

def rr(box, r, **kw): d.rounded_rectangle([v * u for v in box], radius=r * u, **kw)

# Frame: glossy black rounded square with gold rim, inset so masks never crop it.
rr([36, 36, 476, 476], 104, fill=(10, 10, 12, 255))
rr([36, 36, 476, 476], 104, outline=(212, 160, 32, 255), width=int(10 * u))
# Gloss: soft diagonal sheen inside the frame only.
sheen = Image.new("RGBA", (S, S), (0, 0, 0, 0))
sd = ImageDraw.Draw(sheen)
sd.polygon([(70 * u, 470 * u), (300 * u, 42 * u), (430 * u, 42 * u), (200 * u, 470 * u)],
           fill=(255, 205, 80, 13))
mask = Image.new("L", (S, S), 0)
ImageDraw.Draw(mask).rounded_rectangle([44 * u, 44 * u, 468 * u, 468 * u], radius=98 * u, fill=255)
img.paste(Image.composite(sheen, Image.new("RGBA", (S, S), (0, 0, 0, 0)), mask), (0, 0), mask)
d = ImageDraw.Draw(img)

cx = cy = 256
# Vault ring (gold) with tick marks.
d.ellipse([(cx - 128) * u, (cy - 128) * u, (cx + 128) * u, (cy + 128) * u],
          outline=(230, 178, 45, 255), width=int(30 * u))
for i in range(12):
    a = math.radians(i * 30)
    x1, y1 = cx + 128 * math.cos(a), cy + 128 * math.sin(a)
    x2, y2 = cx + 148 * math.cos(a), cy + 148 * math.sin(a)
    d.line([x1 * u, y1 * u, x2 * u, y2 * u], fill=(230, 178, 45, 255), width=int(12 * u))
# Inner archive box (gold) with red lid line.
rr([196, 216, 316, 316], 18, fill=(196, 138, 24, 255))
rr([186, 196, 326, 236], 14, fill=(230, 178, 45, 255))
d.rectangle([186 * u, 232 * u, 326 * u, 244 * u], fill=(200, 24, 34, 255))
rr([232, 262, 280, 288], 10, fill=(10, 10, 12, 255))
# Red circular restore arrow around the ring (top-right arc + head).
d.arc([(cx - 168) * u, (cy - 168) * u, (cx + 168) * u, (cy + 168) * u],
      start=-58, end=38, fill=(216, 28, 40, 255), width=int(34 * u))
a = math.radians(-58)
hx, hy = cx + 168 * math.cos(a), cy + 168 * math.sin(a)
# Arrowhead pointing along the arc direction (counterclockwise travel at head).
tip = (hx + 52 * math.sin(a) * -1, hy - 52 * math.cos(a) * -1)
# Simpler explicit head: triangle at arc start, pointing up-right.
d.polygon([((hx + 58) * u, (hy - 6) * u), ((hx - 34) * u, (hy - 44) * u),
           ((hx - 6) * u, (hy + 52) * u)], fill=(216, 28, 40, 255))

master = img.resize((1024, 1024), Image.LANCZOS)
master.save(os.path.join(ROOT, "icon-1024.png"))
for size, name in [(512, "icon-512.png"), (192, "icon-192.png"),
                   (180, "apple-touch-icon.png"), (512, "icon-maskable-512.png")]:
    master.resize((size, size), Image.LANCZOS).save(os.path.join(ROOT, name))
master.resize((64, 64), Image.LANCZOS).save(os.path.join(ROOT, "favicon.ico"),
                                            sizes=[(16, 16), (32, 32), (48, 48), (64, 64)])

# Framing contact sheet: circle / squircle / rounded masks at several sizes,
# on a mid-gray backdrop so transparency and cropping are visible.
sheet = Image.new("RGB", (1400, 900), (70, 70, 78))
sd = ImageDraw.Draw(sheet)
def masked(size, shape):
    im = master.resize((size, size), Image.LANCZOS)
    m = Image.new("L", (size, size), 0)
    md = ImageDraw.Draw(m)
    if shape == "circle": md.ellipse([0, 0, size, size], fill=255)
    elif shape == "squircle": md.rounded_rectangle([0, 0, size, size], radius=int(size * 0.36), fill=255)
    else: md.rounded_rectangle([0, 0, size, size], radius=int(size * 0.22), fill=255)
    out = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    out.paste(im, (0, 0), m)
    return out
x = 40
for shape in ["circle", "squircle", "rounded"]:
    sheet.paste(masked(300, shape), (x, 40), masked(300, shape))
    sd.text((x + 90, 355), shape, fill=(240, 220, 160))
    x += 340
x = 40
for size in [192, 128, 96, 64, 48, 32]:
    im = master.resize((size, size), Image.LANCZOS)
    sheet.paste(im, (x, 460), im)
    sd.text((x, 470 + size), f"{size}px", fill=(240, 220, 160))
    x += size + 60
sheet.save(os.path.join(ROOT, "icon-contact-sheet.png"))
print("icons written")
