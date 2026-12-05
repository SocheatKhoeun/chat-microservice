#!/usr/bin/env python3
"""messages-tg-t3-stickers S4: the OMS Khmer-culture sticker pack, drawn as code (original art, see PROVENANCE.md).

Writes svg/<name>.svg (512 x 512, transparent, a white sticker edge and a soft shadow) for every sticker in pack.json.
No text, no human faces, no flags, no royal, religious-figure or political symbols. Standard library only.
Run: python3 assets/stickers/oms-khmer/draw.py   (then devstack/stickers-render.mjs makes webp/ and the contact sheet)
"""
import json
import math
import pathlib
import re

HERE = pathlib.Path(__file__).resolve().parent
INK = "#3b2a20"
SKIN = "#f2c08c"
SKIN_LINE = "#c98b55"


def head(extra_defs=""):
    return f"""<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" viewBox="0 0 512 512">
<defs>
<style>.o{{stroke:{INK};stroke-width:8;stroke-linejoin:round;stroke-linecap:round}}.l{{fill:none;stroke-linecap:round;stroke-linejoin:round}}</style>
<filter id="edge" x="-20%" y="-20%" width="140%" height="140%" color-interpolation-filters="sRGB">
<feMorphology in="SourceAlpha" operator="dilate" radius="12" result="d"/>
<feFlood flood-color="#ffffff"/><feComposite in2="d" operator="in" result="w"/>
<feGaussianBlur in="d" stdDeviation="6" result="b"/><feOffset in="b" dy="6" result="o"/>
<feFlood flood-color="#000000" flood-opacity="0.22"/><feComposite in2="o" operator="in" result="s"/>
<feMerge><feMergeNode in="s"/><feMergeNode in="w"/><feMergeNode in="SourceGraphic"/></feMerge>
</filter>
{extra_defs}
</defs>
<g filter="url(#edge)">
"""


TAIL = "</g>\n</svg>\n"


def star(cx, cy, r_out, r_in, n, rot=-90):
    pts = []
    for i in range(n * 2):
        r = r_out if i % 2 == 0 else r_in
        a = math.radians(rot + i * 180 / n)
        pts.append(f"{cx + r * math.cos(a):.1f},{cy + r * math.sin(a):.1f}")
    return " ".join(pts)


def sparkle(cx, cy, r, fill="#fff59d"):
    return f'<polygon class="o" style="stroke-width:5" fill="{fill}" points="{star(cx, cy, r, r * 0.36, 4)}"/>\n'


def mirror(path_d):
    """Mirror an absolute path made of M/L/C/Q/Z commands and number pairs around x = 256."""
    out, nums = [], []
    for tok in re.findall(r"[A-Za-z]|-?\d+(?:\.\d+)?", path_d):
        if tok.isalpha():
            out.append(tok)
        else:
            nums.append(float(tok))
            if len(nums) == 2:
                out.append(f"{512 - nums[0]:g} {nums[1]:g}")
                nums = []
    return " ".join(out)


def sampeah():
    s = head()
    for x1, y1, x2, y2 in [(150, 122, 118, 96), (362, 122, 394, 96), (256, 74, 256, 38), (196, 84, 182, 54), (316, 84, 330, 54)]:
        s += f'<path class="l" stroke="#f9c74f" stroke-width="12" d="M{x1} {y1} L{x2} {y2}"/>\n'
    left = "M256 96 C232 96 214 120 208 160 L196 290 C192 330 204 360 226 380 L256 392 Z"
    s += f'<path class="o" fill="{SKIN}" d="{left}"/>\n<path class="o" fill="{SKIN}" d="{mirror(left)}"/>\n'
    thumb = "M206 238 C176 248 170 296 196 316 L208 300 Z"
    s += f'<path class="o" fill="{SKIN}" d="{thumb}"/>\n<path class="o" fill="{SKIN}" d="{mirror(thumb)}"/>\n'
    for d in ["M234 150 L228 250", "M218 170 L214 230"]:
        s += f'<path class="l" stroke="{SKIN_LINE}" stroke-width="5" d="{d}"/>\n<path class="l" stroke="{SKIN_LINE}" stroke-width="5" d="{mirror(d)}"/>\n'
    sleeve = "M194 356 L256 390 L256 468 L172 468 Z"
    s += f'<path class="o" fill="#3d7cc9" d="{sleeve}"/>\n<path class="o" fill="#3d7cc9" d="{mirror(sleeve)}"/>\n'
    s += '<path class="l" stroke="#2a5a96" stroke-width="6" d="M190 392 L250 420 M318 392 L262 420"/>\n'
    return s + TAIL


def lotus():
    s = head()
    s += '<ellipse class="o" cx="256" cy="404" rx="176" ry="46" fill="#3fa34d"/>\n<ellipse cx="256" cy="400" rx="128" ry="26" fill="#6cc072"/>\n'
    back = "M256 384 C170 374 118 304 128 228 C190 238 242 300 256 384 Z"
    mid = "M256 384 C196 354 174 262 198 178 C240 208 262 300 256 384 Z"
    s += f'<path class="o" fill="#f7a8c8" d="{back}"/>\n<path class="o" fill="#f7a8c8" d="{mirror(back)}"/>\n'
    s += f'<path class="o" fill="#ee7fb0" d="{mid}"/>\n<path class="o" fill="#ee7fb0" d="{mirror(mid)}"/>\n'
    s += '<path class="o" fill="#e8649a" d="M256 384 C218 334 216 200 256 118 C296 200 294 334 256 384 Z"/>\n'
    s += '<path class="l" stroke="#ffffff" stroke-opacity="0.55" stroke-width="6" d="M256 160 L256 340"/>\n'
    for d in ["M60 452 Q92 440 124 452", "M388 452 Q420 440 452 452"]:
        s += f'<path class="l" stroke="#4fc3f7" stroke-width="9" d="{d}"/>\n'
    return s + TAIL


def palm(x0, y0, x1, y1, r):
    s = f'<path class="l" stroke="{INK}" stroke-width="30" d="M{x0} {y0} Q{(x0 + x1) / 2 + 6} {(y0 + y1) / 2} {x1} {y1}"/>\n'
    s += f'<path class="l" stroke="#8d5a3b" stroke-width="18" d="M{x0} {y0} Q{(x0 + x1) / 2 + 6} {(y0 + y1) / 2} {x1} {y1}"/>\n'
    for t in (0.25, 0.45, 0.65):
        y = y0 + (y1 - y0) * t
        x = x0 + (x1 - x0) * t + 4
        s += f'<path class="l" stroke="#5d3a24" stroke-width="5" d="M{x - 8:.0f} {y:.0f} L{x + 8:.0f} {y - 3:.0f}"/>\n'
    s += f'<polygon class="o" fill="#2e7d32" points="{star(x1, y1 - 6, r, r * 0.58, 15)}"/>\n'
    s += f'<circle cx="{x1}" cy="{y1 - 6}" r="{r * 0.5:.0f}" fill="#43a047"/>\n'
    for dx, dy in [(-12, 24), (8, 26), (-2, 38)]:
        s += f'<circle class="o" style="stroke-width:4" cx="{x1 + dx}" cy="{y1 + dy}" r="11" fill="#5d4037"/>\n'
    return s


def palms():
    s = head()
    s += '<circle cx="340" cy="176" r="72" fill="#ffb703"/>\n'
    s += '<path class="o" fill="#7cb342" d="M56 420 Q256 378 456 420 L456 452 Q256 476 56 452 Z"/>\n'
    s += palm(318, 430, 312, 236, 60)
    s += palm(196, 436, 214, 164, 78)
    return s + TAIL


def tuktuk():
    s = head()
    for d in ["M44 262 L108 262", "M32 302 L98 302", "M50 342 L112 342"]:
        s += f'<path class="l" stroke="#90a4ae" stroke-width="12" d="{d}"/>\n'
    s += f'<path class="l" stroke="{INK}" stroke-width="10" d="M172 272 L176 172 M350 272 L346 172"/>\n'
    s += '<path class="o" fill="#fdd835" d="M138 176 L382 176 L360 112 L160 112 Z"/>\n'
    s += '<path class="l" stroke="#f9a825" stroke-width="8" d="M200 120 L192 170 M256 120 L256 170 M312 120 L320 170"/>\n'
    s += '<rect class="o" x="186" y="232" width="148" height="34" rx="10" fill="#8d6e63"/>\n'
    s += '<rect class="o" x="148" y="266" width="226" height="82" rx="16" fill="#e53935"/>\n'
    s += '<path class="l" stroke="#ffcdd2" stroke-width="6" d="M170 292 L352 292"/>\n'
    s += f'<path class="l" stroke="{INK}" stroke-width="22" d="M372 318 L428 318 L452 256"/>\n'
    s += '<path class="l" stroke="#455a64" stroke-width="12" d="M372 318 L428 318 L452 256"/>\n'
    s += f'<path class="l" stroke="{INK}" stroke-width="12" d="M436 246 L474 234"/>\n'
    s += '<circle class="o" cx="464" cy="270" r="13" fill="#fff59d"/>\n'
    for cx in (204, 322, 440):
        s += f'<circle class="o" cx="{cx}" cy="362" r="36" fill="#37474f"/>\n<circle cx="{cx}" cy="362" r="12" fill="#cfd8dc"/>\n'
    return s + TAIL


def coffee():
    defs = ('<clipPath id="bag"><path d="M170 172 L342 172 C360 262 370 360 330 430 C300 470 212 470 182 430 '
            'C142 360 152 262 170 172 Z"/></clipPath>')
    s = head(defs)
    s += f'<path class="l" stroke="{INK}" stroke-width="28" d="M300 36 L262 300"/>\n<path class="l" stroke="#43a047" stroke-width="16" d="M300 36 L262 300"/>\n'
    s += '<g clip-path="url(#bag)"><rect x="100" y="150" width="320" height="340" fill="#c68b59"/>'
    s += '<path d="M100 330 Q256 300 420 330 L420 490 L100 490 Z" fill="#6d3b1e"/>'
    s += '<path d="M100 300 Q256 270 420 300 L420 336 Q256 306 100 336 Z" fill="#e7c8a0" opacity="0.7"/>'
    for x, y, rot in [(206, 214, -12), (266, 206, 10), (226, 262, 6), (296, 256, -8)]:
        s += f'<rect x="{x}" y="{y}" width="46" height="42" rx="9" fill="#ffffff" opacity="0.6" transform="rotate({rot} {x + 23} {y + 21})"/>'
    s += '</g>\n'
    s += '<path class="o" fill="none" d="M170 172 L342 172 C360 262 370 360 330 430 C300 470 212 470 182 430 C142 360 152 262 170 172 Z"/>\n'
    s += '<path class="o" fill="#e3f2fd" fill-opacity="0.9" d="M178 176 L232 122 L282 122 L334 176 Z"/>\n'
    s += '<path class="l" stroke="#e53935" stroke-width="10" d="M236 126 C196 62 140 84 152 124 C162 154 216 144 242 128"/>\n'
    s += '<path class="l" stroke="#ffffff" stroke-opacity="0.6" stroke-width="12" d="M184 240 C176 300 180 360 200 410"/>\n'
    for cx, cy in [(372, 300), (384, 336), (128, 360)]:
        s += f'<circle cx="{cx}" cy="{cy}" r="8" fill="#81d4fa"/>\n'
    return s + TAIL


def mango():
    defs = ('<radialGradient id="mg" cx="0.7" cy="0.25" r="0.9"><stop offset="0" stop-color="#ffd54f"/>'
            '<stop offset="0.55" stop-color="#ffa726"/><stop offset="1" stop-color="#ef6c00"/></radialGradient>')
    s = head(defs)
    s += '<path class="l" stroke="#6d4c41" stroke-width="12" d="M300 146 C302 124 306 110 316 98"/>\n'
    s += '<path class="o" fill="#43a047" d="M314 104 C342 58 412 58 434 80 C404 112 352 128 314 104 Z"/>\n'
    s += '<path class="l" stroke="#2e7d32" stroke-width="5" d="M322 100 C356 88 390 82 420 82"/>\n'
    s += '<path class="o" fill="url(#mg)" d="M150 300 C130 190 230 110 330 140 C430 170 430 300 360 370 C290 440 170 420 150 300 Z"/>\n'
    s += '<path class="l" stroke="#ffffff" stroke-opacity="0.65" stroke-width="14" d="M192 268 C190 226 212 194 244 180"/>\n'
    s += sparkle(116, 168, 26) + sparkle(420, 330, 22) + sparkle(392, 420, 14)
    return s + TAIL


def quad(p0, p1, p2, t):
    x = (1 - t) ** 2 * p0[0] + 2 * (1 - t) * t * p1[0] + t * t * p2[0]
    y = (1 - t) ** 2 * p0[1] + 2 * (1 - t) * t * p1[1] + t * t * p2[1]
    dx = 2 * (1 - t) * (p1[0] - p0[0]) + 2 * t * (p2[0] - p1[0])
    dy = 2 * (1 - t) * (p1[1] - p0[1]) + 2 * t * (p2[1] - p1[1])
    return x, y, math.degrees(math.atan2(dy, dx))


def rice():
    s = head()
    tips = [(132, 176), (168, 112), (226, 78), (290, 82), (346, 106), (392, 146), (414, 206)]
    stalks = []
    for i, tip in enumerate(tips):
        base = (232 + i * 8, 452)
        ctrl = (base[0] + (tip[0] - base[0]) * 0.15, tip[1] + 90)
        stalks.append((base, ctrl, tip))
    for base, ctrl, tip in stalks:
        d = f"M{base[0]} {base[1]} Q{ctrl[0]:.0f} {ctrl[1]:.0f} {tip[0]} {tip[1]}"
        s += f'<path class="l" stroke="{INK}" stroke-width="16" d="{d}"/>\n<path class="l" stroke="#c49a2c" stroke-width="8" d="{d}"/>\n'
    for base, ctrl, tip in stalks:
        for k in range(7):
            t = 0.5 + k * 0.075
            x, y, ang = quad(base, ctrl, tip, t)
            off = 13 if k % 2 == 0 else -13
            nx, ny = -math.sin(math.radians(ang)) * off, math.cos(math.radians(ang)) * off
            s += (f'<ellipse class="o" style="stroke-width:4" cx="{x + nx:.0f}" cy="{y + ny:.0f}" rx="14" ry="8" '
                  f'fill="#f9a825" transform="rotate({ang + (35 if off > 0 else -35):.0f} {x + nx:.0f} {y + ny:.0f})"/>\n')
    s += '<rect class="o" x="214" y="350" width="104" height="34" rx="10" fill="#c62828"/>\n'
    s += '<path class="l" stroke="#ffcdd2" stroke-width="5" d="M232 367 L300 367"/>\n'
    return s + TAIL


def buffalo():
    s = head()
    horn = "M170 196 C78 196 44 124 86 70 C100 128 146 160 206 166 Z"
    s += f'<path class="o" fill="#eceff1" d="{horn}"/>\n<path class="o" fill="#eceff1" d="{mirror(horn)}"/>\n'
    s += f'<ellipse class="o" cx="160" cy="228" rx="42" ry="20" fill="#546e7a" transform="rotate(-18 160 228)"/>\n'
    s += f'<ellipse class="o" cx="352" cy="228" rx="42" ry="20" fill="#546e7a" transform="rotate(18 352 228)"/>\n'
    s += '<path class="o" fill="#607d8b" d="M182 160 C204 136 308 136 330 160 C360 204 350 300 332 360 C320 404 192 404 180 360 C162 300 152 204 182 160 Z"/>\n'
    s += '<path class="o" fill="#546e7a" d="M220 150 C236 126 276 126 292 150 C276 166 236 166 220 150 Z"/>\n'
    s += '<ellipse class="o" cx="256" cy="372" rx="72" ry="48" fill="#90a4ae"/>\n'
    s += '<ellipse cx="232" cy="374" rx="9" ry="13" fill="#37474f"/><ellipse cx="280" cy="374" rx="9" ry="13" fill="#37474f"/>\n'
    for cx in (216, 296):
        s += f'<circle cx="{cx}" cy="262" r="15" fill="#263238"/><circle cx="{cx + 5}" cy="256" r="5" fill="#ffffff"/>\n'
    s += '<path class="l" stroke="#263238" stroke-width="8" d="M196 246 L232 236 M316 246 L280 236"/>\n'
    for d in ["M178 418 Q160 438 140 432", "M334 418 Q352 438 372 432"]:
        s += f'<path class="l" stroke="#b0bec5" stroke-width="9" d="{d}"/>\n'
    return s + TAIL


def boat():
    s = head()
    for i in range(7):
        x = 124 + i * 46
        s += f'<path class="l" stroke="{INK}" stroke-width="16" d="M{x + 24} 286 L{x - 8} 404"/>\n'
        s += f'<path class="l" stroke="#a1887f" stroke-width="8" d="M{x + 24} 286 L{x - 8} 404"/>\n'
    s += '<path class="o" fill="#4fc3f7" d="M40 402 Q90 382 140 402 T240 402 T340 402 T440 402 L472 402 L472 458 L40 458 Z"/>\n'
    s += '<path class="o" fill="#fbc02d" d="M436 364 C458 332 468 290 452 258 C440 290 426 322 414 364 Z"/>\n'
    s += '<path class="o" fill="#fbc02d" d="M64 364 C50 334 52 302 64 282 C72 312 80 342 94 364 Z"/>\n'
    s += '<path class="o" fill="#c62828" d="M60 362 L442 362 C432 392 402 402 372 402 L122 402 C92 402 70 392 60 362 Z"/>\n'
    s += '<path class="l" stroke="#fbc02d" stroke-width="8" d="M96 380 L414 380"/>\n'
    for i in range(7):
        x = 124 + i * 46
        s += f'<ellipse class="o" style="stroke-width:5" cx="{x - 12}" cy="414" rx="10" ry="18" fill="#8d6e63" transform="rotate(16 {x - 12} 414)"/>\n'
        s += f'<circle cx="{x - 30}" cy="398" r="5" fill="#ffffff"/>\n'
    for d in ["M60 250 L120 250", "M44 290 L96 290"]:
        s += f'<path class="l" stroke="#90a4ae" stroke-width="10" d="{d}"/>\n'
    return s + TAIL


def krama():
    defs = ('<pattern id="k" width="44" height="44" patternUnits="userSpaceOnUse" patternTransform="rotate(-4)">'
            '<rect width="44" height="44" fill="#ffffff"/><rect width="44" height="16" fill="#c62828" opacity="0.85"/>'
            '<rect width="16" height="44" fill="#c62828" opacity="0.85"/><rect width="16" height="16" fill="#7f1414"/></pattern>')
    s = head(defs)
    for i in range(12):
        y0 = 152 + i * 17
        s += f'<path class="l" stroke="#c62828" stroke-width="6" d="M{112 - i * 0.2:.0f} {y0 + i * 0.4:.0f} L90 {y0 + 6 + i * 0.4:.0f}"/>\n'
        s += f'<path class="l" stroke="#c62828" stroke-width="6" d="M{402} {y0 - 22:.0f} L424 {y0 - 18:.0f}"/>\n'
    s += '<path class="o" fill="url(#k)" d="M110 148 L400 126 L414 330 L124 352 Z"/>\n'
    s += '<path class="o" fill="url(#k)" d="M124 352 L414 330 L404 386 L134 410 Z"/>\n'
    s += '<path fill="#000000" opacity="0.16" d="M124 352 L414 330 L404 386 L134 410 Z"/>\n'
    s += sparkle(430, 120, 24) + sparkle(84, 420, 18)
    return s + TAIL


def fireworks():
    s = head()
    s += '<circle class="o" cx="256" cy="256" r="212" fill="#1a237e"/>\n'
    for cx, cy, r, col in [(184, 196, 108, "#ffd54f"), (340, 160, 82, "#ef5350"), (324, 326, 92, "#4fc3f7"), (170, 352, 56, "#aed581")]:
        n = 12
        for i in range(n):
            a = math.radians(i * 360 / n + 8)
            x1, y1 = cx + r * 0.32 * math.cos(a), cy + r * 0.32 * math.sin(a)
            x2, y2 = cx + r * 0.84 * math.cos(a), cy + r * 0.84 * math.sin(a)
            s += f'<path class="l" stroke="{col}" stroke-width="10" d="M{x1:.0f} {y1:.0f} L{x2:.0f} {y2:.0f}"/>\n'
            s += f'<circle cx="{cx + r * math.cos(a):.0f}" cy="{cy + r * math.sin(a):.0f}" r="6" fill="{col}"/>\n'
        s += f'<circle cx="{cx}" cy="{cy}" r="9" fill="#ffffff"/>\n'
    return s + TAIL


def bowl():
    s = head()
    for d in ["M206 150 C186 124 226 104 206 76", "M256 140 C236 112 276 92 256 62", "M306 150 C286 124 326 104 306 76"]:
        s += f'<path class="l" stroke="#b0bec5" stroke-width="10" d="{d}"/>\n'
    s += f'<path class="l" stroke="{INK}" stroke-width="26" d="M352 214 L436 120"/>\n<path class="l" stroke="#cfd8dc" stroke-width="14" d="M352 214 L436 120"/>\n'
    s += '<path class="o" fill="#ffffff" d="M118 284 C128 204 198 172 256 172 C314 172 384 204 394 284 Z"/>\n'
    for x, y, r in [(200, 230, 20), (240, 206, -10), (290, 222, 30), (330, 250, -25), (170, 262, 10), (262, 252, 0)]:
        s += f'<ellipse cx="{x}" cy="{y}" rx="9" ry="5" fill="#e0e0e0" transform="rotate({r} {x} {y})"/>\n'
    s += '<ellipse class="o" cx="338" cy="236" rx="30" ry="20" fill="#cfd8dc" transform="rotate(-40 338 236)"/>\n'
    s += '<path class="o" fill="#e3f2fd" d="M104 282 L408 282 C408 374 344 424 256 424 C168 424 104 374 104 282 Z"/>\n'
    s += '<path class="l" stroke="#1565c0" stroke-width="10" d="M118 314 L394 314"/>\n'
    for x in range(150, 380, 38):
        s += f'<circle cx="{x}" cy="350" r="7" fill="#1565c0"/>\n'
    s += '<rect class="o" x="206" y="418" width="100" height="26" rx="8" fill="#bbdefb"/>\n'
    return s + TAIL


def sunrise():
    defs = ('<clipPath id="c"><circle cx="256" cy="256" r="212"/></clipPath>'
            '<linearGradient id="sky" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#ffe082"/>'
            '<stop offset="1" stop-color="#ffab40"/></linearGradient>')
    s = head(defs)
    s += '<circle cx="256" cy="256" r="212" fill="url(#sky)"/>\n<g clip-path="url(#c)">\n'
    for i in range(9):
        a = math.radians(180 + 22.5 * i)
        s += (f'<path class="l" stroke="#ff8a65" stroke-width="12" d="M{256 + 118 * math.cos(a):.0f} {318 + 118 * math.sin(a):.0f} '
              f'L{256 + 170 * math.cos(a):.0f} {318 + 170 * math.sin(a):.0f}"/>\n')
    s += '<circle cx="256" cy="318" r="96" fill="#ff7043"/>\n'
    s += '<rect x="30" y="318" width="460" height="200" fill="#8bc34a"/>\n'
    for x in range(-200, 760, 70):
        s += f'<path class="l" stroke="#689f38" stroke-width="7" d="M256 322 L{x} 520"/>\n'
    s += '<path class="l" stroke="#689f38" stroke-width="7" d="M30 372 L490 372 M30 430 L490 430"/>\n'
    s += f'<path class="l" stroke="#33691e" stroke-width="12" d="M118 330 Q122 260 126 196"/>\n'
    s += f'<polygon fill="#33691e" points="{star(126, 192, 46, 26, 13)}"/>\n'
    s += '</g>\n<circle class="o" cx="256" cy="256" r="212" fill="none"/>\n'
    return s + TAIL


def night():
    defs = ('<clipPath id="c"><circle cx="256" cy="256" r="212"/></clipPath>'
            '<mask id="moon"><rect width="512" height="512" fill="#000"/><circle cx="318" cy="168" r="70" fill="#fff"/>'
            '<circle cx="346" cy="146" r="60" fill="#000"/></mask>')
    s = head(defs)
    s += '<circle cx="256" cy="256" r="212" fill="#283593"/>\n<g clip-path="url(#c)">\n'
    s += '<rect width="512" height="512" fill="#fff59d" mask="url(#moon)"/>\n'
    for cx, cy, r in [(150, 130, 16), (204, 196, 10), (408, 248, 12), (118, 236, 9), (250, 110, 8)]:
        s += f'<polygon fill="#fff59d" points="{star(cx, cy, r, r * 0.45, 5)}"/>\n'
    s += '<rect x="30" y="410" width="460" height="120" fill="#1a1f4d"/>\n'
    for x in (186, 230, 282, 326):
        s += f'<rect x="{x}" y="356" width="10" height="64" fill="#141a46"/>\n'
    s += '<rect x="170" y="296" width="178" height="66" fill="#141a46"/>\n'
    s += '<path fill="#141a46" d="M146 302 L190 238 L328 238 L372 302 L356 300 L338 270 L180 270 L162 300 Z"/>\n'
    s += '<path fill="#141a46" d="M180 248 L144 222 L170 236 Z M338 248 L374 222 L348 236 Z"/>\n'
    s += '<rect x="212" y="314" width="30" height="26" fill="#ffd54f"/><rect x="276" y="314" width="30" height="26" fill="#ffd54f"/>\n'
    s += '<path class="l" stroke="#141a46" stroke-width="12" d="M412 414 Q408 360 414 304"/>\n'
    s += f'<polygon fill="#141a46" points="{star(414, 300, 40, 22, 13)}"/>\n'
    s += '</g>\n<circle class="o" cx="256" cy="256" r="212" fill="none"/>\n'
    return s + TAIL


def thumbs():
    defs = ('<pattern id="k" width="28" height="28" patternUnits="userSpaceOnUse"><rect width="28" height="28" fill="#ffffff"/>'
            '<rect width="28" height="10" fill="#1e5aa8" opacity="0.85"/><rect width="10" height="28" fill="#1e5aa8" opacity="0.85"/>'
            '<rect width="10" height="10" fill="#0d3570"/></pattern>')
    s = head(defs)
    s += f'<path class="o" fill="{SKIN}" d="M232 254 C222 200 228 150 256 120 C276 100 306 110 302 142 C298 172 292 212 302 254 Z"/>\n'
    s += f'<path class="o" fill="{SKIN}" d="M190 250 L334 250 C360 250 374 270 370 296 L360 394 C356 416 338 430 316 430 L190 430 Z"/>\n'
    for y in (292, 334, 376):
        s += f'<path class="l" stroke="{SKIN_LINE}" stroke-width="6" d="M262 {y} Q320 {y - 6} 364 {y}"/>\n'
    s += '<rect class="o" x="124" y="236" width="70" height="208" rx="14" fill="url(#k)"/>\n'
    s += sparkle(392, 150, 30) + sparkle(110, 150, 20) + sparkle(420, 250, 16)
    return s + TAIL


def heart():
    s = head()
    s += '<path class="o" fill="#e53935" d="M256 432 C180 372 88 312 88 210 C88 140 150 98 202 110 C232 116 248 136 256 156 C264 136 280 116 310 110 C362 98 424 140 424 210 C424 312 332 372 256 432 Z"/>\n'
    s += '<path class="l" stroke="#ffffff" stroke-opacity="0.5" stroke-width="14" d="M128 206 C128 168 156 144 186 144"/>\n'
    side = "M256 330 C226 326 206 304 208 280 C232 282 250 300 256 330 Z"
    s += f'<path class="o" style="stroke-width:5" fill="#f8bbd0" d="{side}"/>\n<path class="o" style="stroke-width:5" fill="#f8bbd0" d="{mirror(side)}"/>\n'
    s += '<path class="o" style="stroke-width:5" fill="#f48fb1" d="M256 330 C240 310 240 270 256 246 C272 270 272 310 256 330 Z"/>\n'
    s += sparkle(430, 96, 26) + sparkle(76, 392, 18)
    return s + TAIL


DRAW = {
    "sampeah": sampeah, "lotus": lotus, "palms": palms, "tuktuk": tuktuk, "coffee": coffee, "mango": mango,
    "rice": rice, "buffalo": buffalo, "boat": boat, "krama": krama, "fireworks": fireworks, "bowl": bowl,
    "sunrise": sunrise, "night": night, "thumbs": thumbs, "heart": heart,
}


def main():
    pack = json.loads((HERE / "pack.json").read_text(encoding="utf-8"))
    out = HERE / "svg"
    out.mkdir(exist_ok=True)
    names = [s["name"] for s in pack["stickers"]]
    assert sorted(names) == sorted(DRAW), "pack.json and the drawings must list the same stickers"
    for name in names:
        (out / f"{name}.svg").write_text(DRAW[name](), encoding="utf-8")
    print(f"draw.py: {len(names)} svg written to {out}")


if __name__ == "__main__":
    main()
