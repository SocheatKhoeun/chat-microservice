import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { readStickerImage } from './sticker-image';
import {
  STICKER_KEYWORDS_MAX,
  STICKER_NAME_MAX,
  STICKERS_PER_PACK_MAX,
  cleanEmoji,
  cleanText,
} from './stickers.model';

/** messages-tg-t3-stickers S4: the OMS Khmer pack (assets/stickers/oms-khmer) must pass the same checks as an upload. */
const DIR = join(__dirname, '../../../assets/stickers/oms-khmer');
type Item = {
  name: string;
  emoji: string;
  title_km: string;
  title_en: string;
  keywords_km: string;
  keywords_en: string;
};
const pack = JSON.parse(readFileSync(join(DIR, 'pack.json'), 'utf8')) as {
  pack: { name_km: string; name_en: string; scope: string; cover: string };
  stickers: Item[];
};

describe('OMS Khmer sticker pack (S4 assets)', () => {
  it('has 16 stickers with unique names and a cover among them', () => {
    const names = pack.stickers.map((s) => s.name);
    expect(names).toHaveLength(16);
    expect(names.length).toBeLessThanOrEqual(STICKERS_PER_PACK_MAX);
    expect(new Set(names).size).toBe(names.length);
    expect(names).toContain(pack.pack.cover);
    expect(pack.pack.scope).toBe('oms');
  });

  it('names, titles and keywords are clean text within the limits; one emoji each', () => {
    for (const t of [pack.pack.name_km, pack.pack.name_en])
      expect(cleanText(t, STICKER_NAME_MAX)).toBe(t);
    for (const s of pack.stickers) {
      expect(s.name).toMatch(/^[a-z]{2,16}$/);
      expect(cleanEmoji(s.emoji)).toBe(s.emoji);
      expect(cleanText(s.title_km, STICKER_NAME_MAX)).toBe(s.title_km);
      expect(cleanText(s.title_en, STICKER_NAME_MAX)).toBe(s.title_en);
      expect(cleanText(s.keywords_km, STICKER_KEYWORDS_MAX)).toBe(
        s.keywords_km,
      );
      expect(cleanText(s.keywords_en, STICKER_KEYWORDS_MAX)).toBe(
        s.keywords_en,
      );
      expect(s.title_km).toMatch(/[ក-៿]/);
    }
  });

  it('every sticker has an svg source and a webp that the upload check accepts (static, 512 px, <= 300 KB)', () => {
    const names = pack.stickers.map((s) => s.name).sort();
    const files = (sub: string, ext: string) =>
      readdirSync(join(DIR, sub))
        .filter((f) => f.endsWith(ext))
        .map((f) => f.slice(0, -ext.length))
        .sort();
    expect(files('svg', '.svg')).toEqual(names);
    expect(files('webp', '.webp')).toEqual(names);
    for (const n of names) {
      const img = readStickerImage(
        readFileSync(join(DIR, 'webp', `${n}.webp`)),
      );
      expect([img.mime, img.width, img.height]).toEqual([
        'image/webp',
        512,
        512,
      ]);
    }
  });

  it('the svg sources hold only our own vector shapes (no text, embedded images, links or scripts)', () => {
    for (const s of pack.stickers) {
      const svg = readFileSync(join(DIR, 'svg', `${s.name}.svg`), 'utf8');
      expect(svg).not.toMatch(/<(text|image|script|foreignObject)\b/);
      expect(svg).not.toMatch(/xlink:href|href="(?!#)/);
      expect(svg.match(/https?:\/\/[^"]+/g) ?? []).toEqual([
        'http://www.w3.org/2000/svg',
      ]);
    }
  });
});
