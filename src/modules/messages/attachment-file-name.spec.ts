import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { AttachmentInputDto, MessageAttachmentDto } from './messages.model';
import {
  FILE_NAME_MAX,
  attachmentFileName,
  displayFileName,
} from './media-kinds';

const PDF =
  '/files/abc123-0123456789abcdef0123456789abcdef-AAAAAAAAAAAAAAAAAAAAAA.pdf';

describe('chat-attachment-file-name displayFileName', () => {
  it('keeps a plain name with the right extension as it is (Khmer too)', () => {
    expect(displayFileName('Monthly report.pdf', PDF)).toBe(
      'Monthly report.pdf',
    );
    expect(displayFileName('របាយការណ៍.PDF', PDF)).toBe('របាយការណ៍.PDF');
  });

  it('drops any folder part (unix or windows)', () => {
    expect(displayFileName('../../etc/passwd.pdf', PDF)).toBe('passwd.pdf');
    expect(displayFileName('C:\\Users\\x\\a.pdf', PDF)).toBe('a.pdf');
  });

  it('removes control, zero-width and bidi-override characters (no "exe.doc" spoofing)', () => {
    expect(displayFileName('invoice\u202Efdp.exe', PDF)).toBe(
      'invoicefdp.exe.pdf',
    );
    expect(displayFileName('a\u0000b\u200B\nc.pdf', PDF)).toBe('abc.pdf');
  });

  it("always ends in the stored file's real extension", () => {
    expect(displayFileName('photo.jpg', PDF)).toBe('photo.jpg.pdf');
    expect(displayFileName('notes', PDF)).toBe('notes.pdf');
  });

  it('caps at 255 characters, the extension kept, never splitting a character', () => {
    const r = displayFileName('ក'.repeat(400) + '.pdf', PDF)!;
    expect([...r].length).toBe(FILE_NAME_MAX);
    expect(r.endsWith('.pdf')).toBe(true);
  });

  it('nothing usable: null', () => {
    for (const bad of [undefined, null, '', '   ', '/', 'a/', '..', '\u202E'])
      expect(displayFileName(bad as never, PDF)).toBeNull();
    expect(displayFileName(42 as never, PDF)).toBeNull();
  });

  it('attachmentFileName: the stored name first, else the path', () => {
    expect(attachmentFileName(PDF, 'Plan.pdf')).toBe('Plan.pdf');
    expect(attachmentFileName('a/My%20File.pdf', null)).toBe('My File.pdf');
  });
});

describe('chat-attachment-file-name DTOs', () => {
  it('the answer carries file_name (stored, else from the path)', () => {
    const base = { id: 1, file_url: PDF, file_type: 'file' };
    expect(
      new MessageAttachmentDto({ ...base, file_name: 'Plan.pdf' }, 'http://s3')
        .file_name,
    ).toBe('Plan.pdf');
    expect(new MessageAttachmentDto(base, 'http://s3').file_name).toBe(
      PDF.split('/').pop(),
    );
  });

  it('the send input takes an optional string of at most 1024', async () => {
    const errs = async (file_name: unknown) =>
      (
        await validate(
          plainToInstance(AttachmentInputDto, { file_url: PDF, file_name }),
        )
      ).map((e) => e.property);
    expect(await errs(undefined)).toEqual([]);
    expect(await errs('a.pdf')).toEqual([]);
    expect(await errs('x'.repeat(1025))).toEqual(['file_name']);
    expect(await errs(5)).toEqual(['file_name']);
  });
});
