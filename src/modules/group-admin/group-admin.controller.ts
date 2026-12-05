import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Post,
  Param,
  Put,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiForbiddenResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { OauthJwtGuard } from '../../common/guards/oauth-jwt/oauth-jwt.guard';
import {
  AdminLogPageDto,
  AdminLogQueryDto,
  BanDto,
  BanViewDto,
  GroupAdminViewDto,
  MemberRightsDto,
  RestrictDto,
  RestrictionViewDto,
  SetAdminRightsDto,
  SetMemberPermsDto,
  SlowModeDto,
} from './group-admin.model';
import { GroupAdminService } from './group-admin.service';

/**
 * P4e group admin (CHAT_GROUP_ADMIN=on, else 404). The actor is always the signed-in user of the token, never a
 * body field.
 */
@ApiTags('Mobile - Group admin')
@ApiBearerAuth()
@UseGuards(OauthJwtGuard)
@Controller('v1/conversations')
export class GroupAdminController {
  constructor(private readonly groupAdmin: GroupAdminService) {}

  @Get(':conversation_hash/admin-log')
  @ApiOperation({
    summary:
      "The group's admin log, newest first (owner and admins only; 404 when off).",
  })
  @ApiOkResponse({ type: AdminLogPageDto })
  @ApiForbiddenResponse({ description: 'ADMIN_LOG_DENIED: not an admin.' })
  @ApiNotFoundResponse({ description: 'Off, or no such conversation.' })
  adminLog(
    @Req() req: any,
    @Param('conversation_hash') conversationHash: string,
    @Query() query: AdminLogQueryDto,
  ): Promise<AdminLogPageDto> {
    return this.groupAdmin.listAdminLog(req.user.id, conversationHash, query);
  }

  @Get(':conversation_hash/admin')
  @ApiOperation({
    summary:
      "F3: the group's member permissions, slow mode, and my own role, rights, permissions and waits (any member).",
  })
  @ApiOkResponse({ type: GroupAdminViewDto })
  view(
    @Req() req: any,
    @Param('conversation_hash') conversationHash: string,
  ): Promise<GroupAdminViewDto> {
    return this.groupAdmin.adminView(req.user.id, conversationHash);
  }

  @Put(':conversation_hash/permissions')
  @ApiOperation({
    summary:
      'F3: what plain members may do; only the keys sent change (needs ban_users).',
  })
  @ApiForbiddenResponse({ description: 'GROUP_RIGHT_DENIED' })
  permissions(
    @Req() req: any,
    @Param('conversation_hash') conversationHash: string,
    @Body() dto: SetMemberPermsDto,
  ) {
    return this.groupAdmin.setMemberPerms(
      req.user.id,
      conversationHash,
      dto.permissions,
    );
  }

  @Put(':conversation_hash/members/:user_id/admin-rights')
  @ApiOperation({
    summary:
      "F3: an admin's rights; only the keys sent change (owner: any admin; add_admins: admins they promoted, own rights only).",
  })
  @ApiOkResponse({ type: MemberRightsDto })
  @ApiForbiddenResponse({
    description: 'GROUP_RIGHT_DENIED, ROLE_TARGET_DENIED, RIGHTS_ABOVE_OWN',
  })
  adminRights(
    @Req() req: any,
    @Param('conversation_hash') conversationHash: string,
    @Param('user_id') userId: string,
    @Body() dto: SetAdminRightsDto,
  ): Promise<MemberRightsDto> {
    return this.groupAdmin.setAdminRights(
      req.user.id,
      conversationHash,
      userId,
      dto.rights,
    );
  }

  @Get(':conversation_hash/bans')
  @ApiOperation({ summary: 'F10: who is banned now (needs ban_users).' })
  @ApiOkResponse({ type: BanViewDto, isArray: true })
  bans(
    @Req() req: any,
    @Param('conversation_hash') conversationHash: string,
  ): Promise<BanViewDto[]> {
    return this.groupAdmin.listBans(req.user.id, conversationHash);
  }

  @Post(':conversation_hash/bans/:user_id')
  @HttpCode(200)
  @ApiOperation({
    summary:
      'F10: ban a member or former member (out of the group, not added back until it ends; needs ban_users).',
  })
  @ApiOkResponse({ type: BanViewDto })
  @ApiForbiddenResponse({
    description:
      'GROUP_RIGHT_DENIED, BAN_TARGET_DENIED (owner / an admin above you)',
  })
  ban(
    @Req() req: any,
    @Param('conversation_hash') conversationHash: string,
    @Param('user_id') userId: string,
    @Body() dto: BanDto,
  ): Promise<BanViewDto> {
    return this.groupAdmin.ban(
      req.user.id,
      conversationHash,
      userId,
      dto.until,
    );
  }

  @Delete(':conversation_hash/bans/:user_id')
  @HttpCode(204)
  @ApiOperation({ summary: 'F10: lift a ban (needs ban_users).' })
  @ApiNotFoundResponse({ description: 'NOT_BANNED' })
  unban(
    @Req() req: any,
    @Param('conversation_hash') conversationHash: string,
    @Param('user_id') userId: string,
  ): Promise<void> {
    return this.groupAdmin.unban(req.user.id, conversationHash, userId);
  }

  @Put(':conversation_hash/members/:user_id/restriction')
  @ApiOperation({
    summary:
      'F10: take permissions from a plain member until a time; no false key lifts it (needs ban_users).',
  })
  @ApiOkResponse({ type: RestrictionViewDto })
  @ApiForbiddenResponse({
    description: 'GROUP_RIGHT_DENIED, RESTRICT_TARGET_DENIED',
  })
  restriction(
    @Req() req: any,
    @Param('conversation_hash') conversationHash: string,
    @Param('user_id') userId: string,
    @Body() dto: RestrictDto,
  ): Promise<RestrictionViewDto> {
    return this.groupAdmin.restrict(
      req.user.id,
      conversationHash,
      userId,
      dto.permissions,
      dto.until,
    );
  }

  @Put(':conversation_hash/slow-mode')
  @ApiOperation({
    summary:
      'F5: slow mode, seconds a plain member waits between sends (0, 10, 30, 60, 300, 900, 3600; needs ban_users).',
  })
  @ApiForbiddenResponse({ description: 'GROUP_RIGHT_DENIED' })
  slowMode(
    @Req() req: any,
    @Param('conversation_hash') conversationHash: string,
    @Body() dto: SlowModeDto,
  ): Promise<{ slow_mode_s: number }> {
    return this.groupAdmin.setSlowMode(
      req.user.id,
      conversationHash,
      dto.seconds,
    );
  }
}
