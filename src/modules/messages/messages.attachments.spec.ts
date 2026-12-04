import { HttpException } from '@nestjs/common';
import { attachment_type } from '../../../generated/prisma/enums';
import {
  signUploadPath,
  uploadProofKey,
} from '../../common/utils/upload-proof.util';
import { MessagesService } from './messages.service';
import type { SendMessageDto } from './messages.model';

const SECRET = 'svc-secret';
const key = uploadProofKey(SECRET);
const member = (id: string) => ({ user_id: id, left_at: null, role: 'member' });

function make(usedUrls: string[] = []) {
  const create = jest
    .fn<Promise<unknown>, [{ data: { attachments?: unknown } }]>()
    .mockResolvedValue({
      id: 1,
      hash: 'm',
      conversation_id: 7,
      sender_id: 'user-a',
      type: 'text',
      content: null,
      attachments: [],
      reactions: [],
      reads: [],
      deliveries: [],
      replied_message: null,
      created_at: new Date(),
      updated_at: new Date(),
    });
  const findFirst = jest.fn(
    ({ where }: { where: { file_url: { in: string[] } } }) =>
      Promise.resolve(
        where.file_url.in.some((u) => usedUrls.includes(u)) ? { id: 9 } : null,
      ),
  );
  const svc = new MessagesService(
    { messages: { create }, message_attachments: { findFirst } } as never,
    {
      getSecret: jest.fn().mockResolvedValue(SECRET),
      getS3PublicUrl: jest.fn().mockResolvedValue('http://s3'),
      getFileBaseUrl: jest.fn().mockResolvedValue('http://s3'),
    } as never,
    {
      assertNotPendingRequester: jest.fn(),
      assertMembership: jest.fn().mockResolvedValue({
        id: 7,
        hash: 'c',
        type: 'group',
        members: [member('user-a'), member('user-b')],
      }),
    } as never,
    { emitToUsers: jest.fn(), emitToUser: jest.fn(), emit: jest.fn() } as never,
    { assertNotBlocked: jest.fn() } as never,
  );
  (
    svc as unknown as { broadcastToConversation: () => void }
  ).broadcastToConversation = jest.fn();
  return { svc, create };
}
const dto = (
  attachments: { file_url: string; file_type?: attachment_type }[],
): SendMessageDto => ({ attachments });
const fail = async (p: Promise<unknown>) => {
  const e = (await p.catch((x: unknown) => x)) as HttpException;
  expect(e).toBeInstanceOf(HttpException);
  return [e.getStatus(), (e.getResponse() as { code: string }).code];
};

/** P2: an attachment sent without media hints stores the defaults. */
const NO_META = {
  is_voice: false,
  size: null,
  width: null,
  height: null,
  duration_ms: null,
  waveform: null,
};

describe('MessagesService attachments (P0c)', () => {
  it('stores the proof url and the folder type, ignoring the client type', async () => {
    const { svc, create } = make();
    const p = signUploadPath(key, 'user-a', attachment_type.file, 'pdf');
    await svc.sendMessage(
      'user-a',
      'c',
      dto([{ file_url: p, file_type: attachment_type.image }]),
    );
    expect(create.mock.calls[0][0].data.attachments).toEqual({
      create: [{ file_url: p, file_type: 'file', ...NO_META, file_name: null }],
    });
  });

  it('a foreign upload id -> 403 ATTACHMENT_NOT_YOURS, nothing stored', async () => {
    const { svc, create } = make();
    const p = signUploadPath(key, 'user-b', attachment_type.image, 'png');
    expect(
      await fail(svc.sendMessage('user-a', 'c', dto([{ file_url: p }]))),
    ).toEqual([403, 'ATTACHMENT_NOT_YOURS']);
    expect(create).not.toHaveBeenCalled();
  });

  it('an outside url -> 400 ATTACHMENT_INVALID', async () => {
    const { svc, create } = make();
    expect(
      await fail(
        svc.sendMessage(
          'user-a',
          'c',
          dto([{ file_url: 'https://evil.example/a.png' }]),
        ),
      ),
    ).toEqual([400, 'ATTACHMENT_INVALID']);
    expect(create).not.toHaveBeenCalled();
  });

  it('a type spoof (path moved to images/) -> 403', async () => {
    const { svc } = make();
    const p = signUploadPath(
      key,
      'user-a',
      attachment_type.file,
      'pdf',
    ).replace('/files/', '/images/');
    expect(
      await fail(
        svc.sendMessage(
          'user-a',
          'c',
          dto([{ file_url: p, file_type: attachment_type.image }]),
        ),
      ),
    ).toEqual([403, 'ATTACHMENT_NOT_YOURS']);
  });

  it('reuse of an upload already on a message -> 409 ATTACHMENT_ALREADY_USED', async () => {
    const p = signUploadPath(key, 'user-a', attachment_type.image, 'png');
    const { svc, create } = make([p]);
    expect(
      await fail(svc.sendMessage('user-a', 'c', dto([{ file_url: p }]))),
    ).toEqual([409, 'ATTACHMENT_ALREADY_USED']);
    expect(create).not.toHaveBeenCalled();
  });

  it('the same upload twice in one message -> 409', async () => {
    const { svc } = make();
    const p = signUploadPath(key, 'user-a', attachment_type.image, 'png');
    expect(
      await fail(
        svc.sendMessage('user-a', 'c', dto([{ file_url: p }, { file_url: p }])),
      ),
    ).toEqual([409, 'ATTACHMENT_ALREADY_USED']);
  });
});
