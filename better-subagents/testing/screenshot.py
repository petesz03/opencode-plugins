#!/usr/bin/env python3
"""Render a screen dumped by tui-harness.ts (tui.dump) to a PNG.

    python3 testing/screenshot.py screen.json screen.png
"""
import json
import sys

from PIL import Image, ImageDraw, ImageFont

FONT = "/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf"
FONT_BOLD = "/usr/share/fonts/truetype/dejavu/DejaVuSansMono-Bold.ttf"
SIZE = 15
DEFAULT_FG = (208, 208, 208)
DEFAULT_BG = (10, 10, 10)
ANSI = [
    (0, 0, 0), (205, 49, 49), (13, 188, 121), (229, 229, 16), (36, 114, 200), (188, 63, 188), (17, 168, 205), (229, 229, 229),
    (102, 102, 102), (241, 76, 76), (35, 209, 139), (245, 245, 67), (59, 142, 234), (214, 112, 214), (41, 184, 219), (255, 255, 255),
]


def palette(index):
    if index < 16:
        return ANSI[index]
    if index < 232:
        index -= 16
        steps = [0, 95, 135, 175, 215, 255]
        return (steps[index // 36], steps[(index // 6) % 6], steps[index % 6])
    gray = 8 + (index - 232) * 10
    return (gray, gray, gray)


def color(value, default):
    if value is None:
        return default
    if isinstance(value, int):
        return palette(value)
    return tuple(int(value[i : i + 2], 16) for i in (1, 3, 5))


def main():
    data = json.load(open(sys.argv[1]))
    regular = ImageFont.truetype(FONT, SIZE)
    try:
        bold = ImageFont.truetype(FONT_BOLD, SIZE)
    except OSError:
        bold = regular
    cell_w = round(regular.getlength("M"))
    cell_h = SIZE + 6
    image = Image.new("RGB", (data["cols"] * cell_w, data["rows"] * cell_h), DEFAULT_BG)
    draw = ImageDraw.Draw(image)
    for y, row in enumerate(data["grid"]):
        x = 0
        for cell in row:
            fg, bg = color(cell["f"], DEFAULT_FG), color(cell["b"], DEFAULT_BG)
            if cell["i"]:
                fg, bg = bg, fg
            if cell["d"]:
                fg = tuple((a + b) // 2 for a, b in zip(fg, bg))
            left, top = x * cell_w, y * cell_h
            if bg != DEFAULT_BG:
                draw.rectangle([left, top, left + cell_w * cell["w"] - 1, top + cell_h - 1], fill=bg)
            if cell["c"].strip():
                draw.text((left, top + 2), cell["c"], font=bold if cell["o"] else regular, fill=fg)
            x += cell["w"]
    image.save(sys.argv[2])


if __name__ == "__main__":
    main()
