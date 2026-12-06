import { Global, Module } from '@nestjs/common';
import { PrismaService } from './prisma.service';

/**
 * chat-one-db-pool: the one database client of the service. Global, so modules inject PrismaService without listing it:
 * a module that lists it as its own provider makes another client with another pool (16 of them before this, up to
 * 320 connections instead of the pool's limit). prisma.module.spec.ts keeps it that way.
 */
@Global()
@Module({ providers: [PrismaService], exports: [PrismaService] })
export class PrismaModule {}
