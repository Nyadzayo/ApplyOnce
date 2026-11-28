"""Build a hard scanned-resume test set from the synthetic fixtures (fictional people).

Each output reproduces a real-world scan problem. The expected answers are the
matching entries in fixtures/cv/bin/golden.json (see EXPECTED.md).

usage (from the repo root):  python3 fixtures/cv/hard-scan/make_hard_scans.py
needs: pdftoppm (poppler) and Pillow
"""
import random
import subprocess
import tempfile
from pathlib import Path

from PIL import Image, ImageDraw, ImageFilter, ImageOps

HERE = Path(__file__).parent
BIN = HERE.parent / "bin"
random.seed(7)  # same output every run


def render(pdf: str, dpi: int) -> Image.Image:
    """render page 1 of a fixture PDF to an RGB image"""
    with tempfile.TemporaryDirectory() as tmp:
        subprocess.run(["pdftoppm", "-r", str(dpi), "-f", "1", "-l", "1", "-png",
                        str(BIN / pdf), f"{tmp}/p"], check=True)
        return Image.open(next(Path(tmp).glob("p*.png"))).convert("RGB")


def noise(img: Image.Image, amount: float) -> Image.Image:
    """sprinkle black and white specks, like a dirty copier glass"""
    img = img.copy()
    px = img.load()
    w, h = img.size
    for _ in range(int(w * h * amount)):
        x, y = random.randrange(w), random.randrange(h)
        px[x, y] = (0, 0, 0) if random.random() < 0.5 else (255, 255, 255)
    return img


def shadow(img: Image.Image) -> Image.Image:
    """darken one side, like a phone held over the page under a lamp"""
    w, h = img.size
    mask = Image.linear_gradient("L").rotate(-90).resize((w, h))  # dark on the left
    dark = Image.new("RGB", (w, h), (90, 85, 80))
    return Image.composite(img, dark, mask.point(lambda v: 110 + v * 145 // 255))


def save(img: Image.Image, name: str, **kw):
    img.save(HERE / name, **kw)
    print(f"{name:40} {img.size[0]}x{img.size[1]}")


# 1. two-column sidebar layout, otherwise a clean 200 dpi scan
save(render("sidebar--marcus.pdf", 200), "01-two-column-sidebar.png")

# 2. low resolution: ~600 px wide, the case PLAN.md says stays unreadable
save(render("ats-plain--sofia.pdf", 72), "02-low-res-600px.png")

# 3. phone photo: tilted, lamp shadow, soft focus, heavy JPEG
img = render("classic-right-dates--marcus.pdf", 170)
img = img.rotate(2.5, expand=True, fillcolor=(235, 232, 225), resample=Image.BICUBIC)
img = shadow(img).filter(ImageFilter.GaussianBlur(1.1))
save(img, "03-phone-photo-skew-shadow.jpg", quality=55)

# 4. photocopy / fax: 150 dpi, grey, hard black-and-white threshold, specks
img = ImageOps.grayscale(render("europass--sofia.pdf", 150))
img = img.point(lambda v: 0 if v < 150 else 255).convert("RGB")
save(noise(img, 0.004), "04-photocopy-fax-noise.png")

# 5. German CV with umlauts (Latin recognizer only), slightly blurred
img = render("german--lena.pdf", 200).filter(ImageFilter.GaussianBlur(0.8))
save(img, "05-german-umlauts-blur.png")

# 6. image-only PDF (no text layer): exercises the PDF render -> OCR path
img = render("academic--priya.pdf", 200)
save(img, "06-image-only.pdf", resolution=200)

# 7. upside-down page: scanned the wrong way round
save(render("ats-plain--marcus.pdf", 200).rotate(180), "07-upside-down.png")
