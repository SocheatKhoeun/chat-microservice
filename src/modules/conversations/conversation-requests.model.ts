import { ApiProperty } from '@nestjs/swagger';
import { IsNotEmpty, IsString, MaxLength } from 'class-validator';

/** sec-oms-11b: trusted client opens a chat request (the opener text is the client's own fixed string). */
export class OpenConversationRequestDto {
  @ApiProperty({
    description: 'The requester (must belong to the calling client).',
    maxLength: 255,
  })
  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  sender_id!: string;

  @ApiProperty({
    description: 'The receiver (must belong to the calling client).',
    maxLength: 255,
  })
  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  receiver_id!: string;

  @ApiProperty({
    description: "The client's fixed opener message.",
    maxLength: 5000,
  })
  @IsString()
  @IsNotEmpty()
  @MaxLength(5000)
  message!: string;
}

/** sec-oms-11b: trusted client records that the receiver accepted. */
export class AcceptConversationRequestDto {
  @ApiProperty({
    description: 'The receiver who accepted (a member, not the requester).',
    maxLength: 255,
  })
  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  receiver_id!: string;
}
