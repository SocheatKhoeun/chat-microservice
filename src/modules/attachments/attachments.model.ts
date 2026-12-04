import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { attachment_type } from '../../../generated/prisma/enums';

export class UploadedAttachmentDto {
  @ApiProperty({
    description:
      "URL of the uploaded file — pass this straight into a message's `attachments`.",
  })
  file_url: string;

  @ApiProperty({
    enum: attachment_type,
    description: "Detected from the file's content type.",
  })
  file_type: attachment_type;

  @ApiPropertyOptional({
    description:
      "C4: path of the server-made preview of a PDF's first page (WebP, served like file_url). Absent when there is none; the message gets it on send, never from the client.",
  })
  thumb_url?: string;

  @ApiPropertyOptional({ description: 'C4: preview width in pixels.' })
  width?: number;

  @ApiPropertyOptional({ description: 'C4: preview height in pixels.' })
  height?: number;

  constructor(input: {
    file_url: string;
    file_type: attachment_type;
    thumb_url?: string;
    width?: number;
    height?: number;
  }) {
    this.file_url = input.file_url;
    this.file_type = input.file_type;
    if (input.thumb_url) {
      this.thumb_url = input.thumb_url;
      this.width = input.width;
      this.height = input.height;
    }
  }
}
