"""Regenerate the app icon. Pillow is needed only for this design tool."""

import json
from pathlib import Path

from PIL import Image, ImageDraw

destination = Path(__file__).resolve().parents[1] / "Assets/AppIcon.appiconset"
destination.mkdir(parents=True, exist_ok=True)
scale = 2
image = Image.new("RGB", (1024 * scale, 1024 * scale))
draw = ImageDraw.Draw(image)
for row in range(image.height):
    fraction = row / image.height
    color = (
        round(14 + 7 * fraction),
        round(25 + 19 * fraction),
        round(43 + 22 * fraction),
    )
    draw.line((0, row, image.width, row), fill=color)


def coordinates(values):
    return tuple(round(value * scale) for value in values)


draw.rounded_rectangle(
    coordinates((182, 248, 842, 776)), radius=66 * scale,
    fill=(24, 44, 62), outline=(224, 239, 243), width=24 * scale,
)
draw.line(coordinates((202, 356, 822, 356)), fill=(224, 239, 243), width=18 * scale)
for horizontal in (244, 294, 344):
    draw.ellipse(coordinates((horizontal - 9, 295, horizontal + 9, 313)),
                 fill=(91, 213, 186))
draw.line(coordinates((292, 452, 400, 535, 292, 618)),
          fill=(91, 227, 193), width=32 * scale, joint="curve")
draw.line(coordinates((476, 618, 684, 618)), fill=(224, 239, 243), width=30 * scale)
image = image.resize((1024, 1024), Image.Resampling.LANCZOS)
image.save(destination / "Icon-1024.png", optimize=True)
(destination / "Contents.json").write_text(json.dumps({
    "images": [{
        "filename": "Icon-1024.png", "idiom": "universal",
        "platform": "ios", "size": "1024x1024",
    }],
    "info": {"author": "xcode", "version": 1},
}, indent=2) + "\n", encoding="utf-8")
