import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiCreatedResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { ConversationListResponseDto } from '../conversations/conversations.model';
import { OauthJwtGuard } from '../../common/guards/oauth-jwt/oauth-jwt.guard';
import {
  AddConversationsToFolderDto,
  FolderListResponseDto,
  FolderDto,
  FolderConversationsQueryDto,
  CreateFolderDto,
  FolderMessageResponseDto,
  ListFoldersQueryDto,
  MarkFolderReadResponseDto,
  ReorderFoldersDto,
  UpdateFolderDto,
} from './folders.model';
import { FoldersService } from './folders.service';

@ApiTags('Mobile - Folders')
@ApiBearerAuth()
@UseGuards(OauthJwtGuard)
@Controller('v1/folders')
export class FoldersController {
  constructor(private readonly foldersService: FoldersService) {}

  @Get()
  @ApiOperation({ summary: 'List your folders.' })
  @ApiOkResponse({ type: FolderListResponseDto })
  listFolders(@Req() req: any, @Query() query: ListFoldersQueryDto) {
    return this.foldersService.listFolders(req.user.id, query);
  }

  // Declared before the ':folder_hash' routes so 'order' is never read as a hash.
  @Patch('order')
  @ApiOperation({ summary: 'Reorder your folders.' })
  @ApiOkResponse({ type: FolderListResponseDto })
  reorderFolders(@Req() req: any, @Body() dto: ReorderFoldersDto) {
    return this.foldersService.reorderFolders(req.user.id, dto);
  }

  @Get(':folder_hash')
  @ApiOperation({ summary: "Get a folder's conversations." })
  @ApiOkResponse({ type: ConversationListResponseDto })
  getFolder(
    @Req() req: any,
    @Param('folder_hash') folderHash: string,
    @Query() query: FolderConversationsQueryDto,
  ) {
    return this.foldersService.getFolder(req.user.id, folderHash, query);
  }

  @Post()
  @ApiOperation({ summary: 'Create a folder.' })
  @ApiCreatedResponse({ type: FolderDto })
  createFolder(@Req() req: any, @Body() dto: CreateFolderDto) {
    return this.foldersService.createFolder(req.user.id, dto);
  }

  @Patch(':folder_hash')
  @ApiOperation({ summary: 'Update a folder.' })
  @ApiOkResponse({ type: FolderDto })
  updateFolder(
    @Req() req: any,
    @Param('folder_hash') folderHash: string,
    @Body() dto: UpdateFolderDto,
  ) {
    return this.foldersService.updateFolder(req.user.id, folderHash, dto);
  }

  @Delete(':folder_hash')
  @ApiOperation({ summary: 'Delete a folder.' })
  @ApiOkResponse({ type: FolderMessageResponseDto })
  deleteFolder(@Req() req: any, @Param('folder_hash') folderHash: string) {
    return this.foldersService.deleteFolder(req.user.id, folderHash);
  }

  @Post(':folder_hash/conversations')
  @ApiOperation({ summary: 'Add conversations to a folder.' })
  @ApiOkResponse({ type: FolderDto })
  addConversations(
    @Req() req: any,
    @Param('folder_hash') folderHash: string,
    @Body() dto: AddConversationsToFolderDto,
  ) {
    return this.foldersService.addConversations(req.user.id, folderHash, dto);
  }

  @Post(':folder_hash/read')
  @ApiOperation({ summary: 'Mark all conversations in a folder as read.' })
  @ApiCreatedResponse({ type: MarkFolderReadResponseDto })
  markFolderRead(@Req() req: any, @Param('folder_hash') folderHash: string) {
    return this.foldersService.markFolderRead(req.user.id, folderHash);
  }

  @Post(':folder_hash/conversations/:conversation_hash/pin')
  @ApiOperation({ summary: 'Pin a conversation in this folder.' })
  @ApiCreatedResponse({ type: FolderMessageResponseDto })
  pinConversation(
    @Req() req: any,
    @Param('folder_hash') folderHash: string,
    @Param('conversation_hash') conversationHash: string,
  ) {
    return this.foldersService.pinConversation(
      req.user.id,
      folderHash,
      conversationHash,
    );
  }

  @Post(':folder_hash/conversations/:conversation_hash/unpin')
  @ApiOperation({ summary: 'Unpin a conversation in this folder.' })
  @ApiCreatedResponse({ type: FolderMessageResponseDto })
  unpinConversation(
    @Req() req: any,
    @Param('folder_hash') folderHash: string,
    @Param('conversation_hash') conversationHash: string,
  ) {
    return this.foldersService.unpinConversation(
      req.user.id,
      folderHash,
      conversationHash,
    );
  }

  @Delete(':folder_hash/conversations/:conversation_hash')
  @ApiOperation({ summary: 'Remove a conversation from a folder.' })
  @ApiOkResponse({ type: FolderMessageResponseDto })
  removeConversation(
    @Req() req: any,
    @Param('folder_hash') folderHash: string,
    @Param('conversation_hash') conversationHash: string,
  ) {
    return this.foldersService.removeConversation(
      req.user.id,
      folderHash,
      conversationHash,
    );
  }
}
