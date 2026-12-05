# OMS Khmer sticker pack: where the art comes from

- **Pack:** ខ្មែរ OMS / OMS Khmer. There are 16 stickers, and the platform's own OMS pack is scope `oms` (messages-tg-t3-stickers S4).
- **Author:** the OMS project. Every sticker was drawn as code in [`draw.py`](draw.py), which uses only the Python standard library and plain SVG shapes (paths, circles, gradients). No source picture, photo, font, clip-art, icon set, AI image model or third-party artwork was used, traced or embedded.
- **Licence:** original OMS artwork, owned by the OMS project. It may be used in OMS products. Nothing in it needs credit to a third party.
- **Content rules:**
  - no text inside the art;
  - no real person's face or likeness;
  - no flag, coat of arms, royal or religious-figure symbol, temple or political sign.
  - Hands appear only as a generic sampeah and thumbs-up. The buffalo is the only face, and it is an animal's.
- **Files:**
  - `pack.json`: the names (km + en), emoji and keywords.
  - `svg/`: the source drawings, 512 x 512, made by `draw.py`.
  - `webp/`: the stickers to upload. Each is a static WebP, 512 x 512 with a transparent edge, 20–42 KB. They are made from `svg/` by devstack `stickers-render.mjs`, which draws them in a local headless Chrome canvas.
  - `contact-sheet.png`: the review sheet.
- **Checks:** `src/modules/stickers/oms-khmer-pack.spec.ts` runs every webp through the same `readStickerImage` check as an upload. It also checks the names, keywords and emoji against the chat limits, and that the svg files contain no text, embedded images, links or scripts.
- **Status:** the CEO reviews this pack before it is seeded anywhere. It is local/vox only until the CEO approves it.

To redraw:

```sh
python3 assets/stickers/oms-khmer/draw.py
node <devstack>/stickers-render.mjs assets/stickers/oms-khmer
```
