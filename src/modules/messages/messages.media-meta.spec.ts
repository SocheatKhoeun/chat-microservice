import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { attachmentMeta } from './messages.service';
import { AttachmentInputDto, MessageAttachmentDto } from './messages.model';
import { draftPreview } from '../personal/personal.model';

const errs = async (o: Record<string, unknown>) =>
  (
    await validate(plainToInstance(AttachmentInputDto, { file_url: 'u', ...o }))
  ).map((e) => e.property);

describe('P2 attachment media metadata', () => {
  it('voice + waveform stay only on audio; size/px/duration go by type; thumb_url never comes from the client', () => {
    const wave = Buffer.from([1, 2, 3]).toString('base64');
    const all = {
      is_voice: true,
      size: 9,
      width: 10,
      height: 20,
      duration_ms: 3000,
      waveform: wave,
      thumb_url: 'http://evil',
    } as never;
    expect(attachmentMeta(all, 'audio')).toEqual({
      is_voice: true,
      size: 9,
      width: null,
      height: null,
      duration_ms: 3000,
      waveform: new Uint8Array([1, 2, 3]),
    });
    expect(attachmentMeta(all, 'image')).toEqual({
      is_voice: false,
      size: 9,
      width: 10,
      height: 20,
      duration_ms: null,
      waveform: null,
    });
    expect(attachmentMeta(all, 'video')).toMatchObject({
      is_voice: false,
      width: 10,
      duration_ms: 3000,
      waveform: null,
    });
    expect(attachmentMeta(all, 'file')).toEqual({
      is_voice: false,
      size: 9,
      width: null,
      height: null,
      duration_ms: null,
      waveform: null,
    });
    expect(attachmentMeta({}, 'audio')).toEqual({
      is_voice: false,
      size: null,
      width: null,
      height: null,
      duration_ms: null,
      waveform: null,
    });
    expect('thumb_url' in attachmentMeta(all, 'image')).toBe(false);
  });

  it('input bounds: waveform base64 of 1-64 bytes, size <= 25 MB, px <= 20000, duration <= 6 h', async () => {
    expect(
      await errs({
        waveform: Buffer.alloc(64, 7).toString('base64'),
        is_voice: true,
        size: 25 * 1024 * 1024,
        width: 20000,
        duration_ms: 21_600_000,
      }),
    ).toEqual([]);
    expect(
      await errs({ waveform: Buffer.alloc(65, 7).toString('base64') }),
    ).toEqual(['waveform']);
    expect(await errs({ waveform: 'not base64!' })).toEqual(['waveform']);
    expect(await errs({ waveform: '' })).toEqual(['waveform']);
    expect(await errs({ size: 25 * 1024 * 1024 + 1 })).toEqual(['size']);
    expect(await errs({ width: 0 })).toEqual(['width']);
    expect(await errs({ height: 20001 })).toEqual(['height']);
    expect(await errs({ duration_ms: 21_600_001 })).toEqual(['duration_ms']);
    expect(await errs({ is_voice: 'yes' })).toEqual(['is_voice']);
  });

  it('the response shows the waveform as base64 and old rows (no metadata) as defaults', () => {
    const a = new MessageAttachmentDto(
      {
        id: 1,
        file_url: 'f',
        file_type: 'audio',
        waveform: new Uint8Array([255, 0]),
        is_voice: true,
        thumb_url: 't.jpg',
      } as never,
      'http://s3/',
    );
    expect(a).toMatchObject({
      is_voice: true,
      waveform: '/wA=',
      thumb_url: 'http://s3/t.jpg',
    });
    expect(
      new MessageAttachmentDto({ id: 2, file_url: 'f', file_type: 'file' }, ''),
    ).toMatchObject({
      is_voice: false,
      size: null,
      waveform: null,
      thumb_url: null,
    });
  });

  it('draft preview cuts at 100 code points, never inside an emoji', () => {
    expect(draftPreview('hi')).toBe('hi');
    const p = draftPreview('😀'.repeat(150));
    expect(Array.from(p)).toHaveLength(100);
    expect(p.endsWith('😀')).toBe(true);
  });
});
