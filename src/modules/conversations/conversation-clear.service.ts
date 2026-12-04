import { BadRequestException, Injectable } from '@nestjs/common';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsOptional } from 'class-validator';
import { PrismaService } from '../../core/services/prisma/prisma.service';
import { ChatEventsService } from '../../common/services/chat-events/chat-events.service';
import { chatRateLimiter } from '../../common/services/rate-limit/rate-limit';
import { conversation_type } from '../../../generated/prisma/enums';
import { ConversationsService } from './conversations.service';

export type ClearAction = 'clear' | 'delete';
export type ClearScope = 'me' | 'both';

export class ClearConversationDto {
  @ApiPropertyOptional({
    enum: ['me', 'both'],
    default: 'me',
    description:
      '"me" (default) = only for you; "both" = for you and the other person (direct chats only).',
  })
  @IsOptional()
  @IsIn(['me', 'both'])
  for?: ClearScope;
}

export class ClearConversationResultDto {
  @ApiProperty() conversation_hash: string;
  @ApiProperty({ enum: ['clear', 'delete'] }) action: ClearAction;
  @ApiProperty({ enum: ['me', 'both'] }) scope: ClearScope;
  @ApiProperty({
    description:
      'Messages up to and including this id are hidden (0 = the chat had none).',
  })
  up_to_message_id: number;
  @ApiProperty({
    description: 'How many messages were newly hidden for you.',
  })
  hidden_count: number;

  constructor(r: ClearConversationResultDto) {
    this.conversation_hash = r.conversation_hash;
    this.action = r.action;
    this.scope = r.scope;
    this.up_to_message_id = r.up_to_message_id;
    this.hidden_count = r.hidden_count;
  }
}

/**
 * P3h E3: "clear history" and "delete chat" (PM rule: a soft hide, never a hard delete). Every message up to the
 * newest one is hidden per user through message_hides (the "delete for me" table every list, count, search and
 * gallery already respects); the rows stay in the DB, encrypted. "delete" also takes the chat out of that user's list
 * (conversation_members.hidden_at, read through shownInList) until a newer message arrives, and drops their pin and unread mark. "both" (direct
 * chats only) does it for both members, and each is told through conversation:cleared. Each call writes one audit
 * row (conversation_clears: who, when, up to which message, how many); nothing about content is logged.
 */
@Injectable()
export class ConversationClearService {
  constructor(
    private readonly prismaService: PrismaService,
    private readonly conversationsService: ConversationsService,
    private readonly chatEventsService: ChatEventsService,
  ) {}

  async run(
    currentUserId: string,
    conversationHash: string,
    action: ClearAction,
    scope: ClearScope = 'me',
  ): Promise<ClearConversationResultDto> {
    chatRateLimiter.assert('clear', currentUserId);
    const conversation = await this.conversationsService.assertMembership(
      conversationHash,
      currentUserId,
    );
    const direct = conversation.type === conversation_type.direct;
    if (scope === 'both' && !direct)
      throw new BadRequestException(
        'Only a direct chat can be cleared for both people!||មានតែការជជែកផ្ទាល់ប៉ុណ្ណោះដែលអាចសម្អាតសម្រាប់អ្នកទាំងពីរបាន!',
      );
    if (action === 'delete' && !direct)
      throw new BadRequestException(
        'To delete a group chat, leave the group!||ដើម្បីលុបការជជែកជាក្រុម សូមចាកចេញពីក្រុម!',
      );

    const targets =
      scope === 'both'
        ? conversation.members.filter((m) => !m.left_at)
        : conversation.members.filter(
            (m) => m.user_id === currentUserId && !m.left_at,
          );

    const newest = await this.prismaService.messages.aggregate({
      where: { conversation_id: conversation.id },
      _max: { id: true },
    });
    const upTo = newest._max.id ?? 0;

    // one batch transaction (no interactive one held across round trips); created_at in UTC like Prisma's own writes
    const results = await this.prismaService.$transaction([
      ...targets.map(
        (m) => this.prismaService.$executeRaw`
          INSERT IGNORE INTO message_hides (message_id, user_id, created_at)
          SELECT id, ${m.user_id}, UTC_TIMESTAMP(3) FROM messages
          WHERE conversation_id = ${conversation.id} AND id <= ${upTo}`,
      ),
      this.prismaService.conversation_members.updateMany({
        where: { id: { in: targets.map((m) => m.id) } },
        data:
          action === 'delete'
            ? {
                hidden_at: new Date(),
                is_pinned: false,
                pinned_at: null,
                marked_unread_at: null,
              }
            : { marked_unread_at: null },
      }),
      // a clear keeps the chat in my list, even one I deleted before and that came back with a new message
      ...(action === 'clear'
        ? [
            this.prismaService.conversation_members.updateMany({
              where: {
                conversation_id: conversation.id,
                user_id: currentUserId,
                hidden_at: { not: null },
              },
              data: { hidden_at: null },
            }),
          ]
        : []),
    ]);
    const counts = results.slice(0, targets.length) as number[];
    const mine = counts[targets.findIndex((m) => m.user_id === currentUserId)];

    await this.prismaService.conversation_clears.create({
      data: {
        conversation_id: conversation.id,
        actor_id: currentUserId,
        action,
        scope,
        up_to_message_id: upTo,
        hidden_count: counts.reduce((a, b) => a + b, 0),
      },
    });

    const payload = {
      conversation_hash: conversation.hash,
      action,
      scope,
      up_to_message_id: upTo,
      by_user_id: currentUserId,
    };
    for (const m of targets)
      this.chatEventsService.safeBroadcast(() =>
        this.chatEventsService.notifyUser(
          m.user_id,
          'conversation:cleared',
          payload,
        ),
      );

    return new ClearConversationResultDto({
      conversation_hash: conversation.hash,
      action,
      scope,
      up_to_message_id: upTo,
      hidden_count: mine ?? 0,
    });
  }
}
