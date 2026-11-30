import { Test, TestingModule } from '@nestjs/testing';
import { PrismaService } from './prisma.service';

describe('PrismaService', () => {
  let service: PrismaService;
  // The constructor only needs a DATABASE_URL to read (it connects in onModuleInit, which compile() never calls).
  // Without this the spec passed only when an earlier spec in the same jest worker had loaded .env (ConfigModule).
  const saved = process.env.DATABASE_URL;
  afterEach(() => {
    if (saved === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = saved;
  });

  beforeEach(async () => {
    process.env.DATABASE_URL = 'mysql://spec:spec@127.0.0.1:1/spec_only';
    const module: TestingModule = await Test.createTestingModule({
      providers: [PrismaService],
    }).compile();

    service = module.get<PrismaService>(PrismaService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });
});
