import { Controller, Get, Param, Query, Req, UseGuards } from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiForbiddenResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { OauthJwtGuard } from '../../common/guards/oauth-jwt/oauth-jwt.guard';
import { AdminLogPageDto, AdminLogQueryDto } from './group-admin.model';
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
}
