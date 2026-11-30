import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsOptional, IsString, Matches, MaxLength } from 'class-validator';

export class LoginDto {
  @ApiPropertyOptional({
    description:
      "The user's own unique identifier. Omit to log in as a new anonymous user (a random id is generated).",
    maxLength: 255,
    nullable: true,
  })
  @IsOptional()
  @IsString()
  @MaxLength(255)
  user_id!: string;

  @ApiPropertyOptional({
    description:
      'P1b: the OMS session reference (an opaque hash from the OMS api). It is put in the token and checked against the api on every socket handshake.',
    pattern: '^[A-Za-z0-9_-]{16,128}$',
  })
  @IsOptional()
  @IsString()
  @Matches(/^[A-Za-z0-9_-]{16,128}$/)
  sid?: string;
}

/** P1b2: the OMS api ends a session's sockets at once (logout, QR disconnect, re-issue). */
export class RevokeSessionDto {
  @ApiProperty({
    description: "The user's id (the OMS officer id).",
    maxLength: 255,
  })
  @IsString()
  @MaxLength(255)
  user_id!: string;

  @ApiPropertyOptional({
    description:
      'The ended OMS session reference. Omit to end every socket of this user for this client.',
    pattern: '^[A-Za-z0-9_-]{16,128}$',
  })
  @IsOptional()
  @IsString()
  @Matches(/^[A-Za-z0-9_-]{16,128}$/)
  sid?: string;
}

export class AccessTokenResponseDto {
  @ApiProperty({
    description: 'The JWT access token for the authenticated user.',
  })
  access_token: string;

  constructor(access_token: string) {
    this.access_token = access_token;
  }
}

export interface AccessTokenPayload {
  sub: string;
  client_id: number;
  /** P1b: OMS session reference, when the api logged in for an officer session */
  sid?: string;
}
