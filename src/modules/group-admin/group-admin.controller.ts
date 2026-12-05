import {
  Body,
  Controller,
  Get,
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
  GroupAdminViewDto,
  MemberRightsDto,
  SetAdminRightsDto,
  SetMemberPermsDto,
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
}
