import 'dotenv/config';
import {
  decryptMessageContent,
  encryptMessageContent,
} from '../src/common/utils/message-crypto.util';
import { PrismaService } from '../src/core/services/prisma/prisma.service';

const BATCH_SIZE = 500;

async function main() {
  const dryRun = process.argv.includes('--dry-run');
  const prisma = new PrismaService();
  let lastId = 0;
  let encrypted = 0;
  let skipped = 0;

  try {
    for (;;) {
      // Raw SQL: `content` is gone from the Prisma schema, not yet from the table.
      const batch = await prisma.$queryRaw<{ id: number; content: string }[]>`
        SELECT id, content FROM messages
        WHERE id > ${lastId} AND message_conent IS NULL AND content IS NOT NULL
        ORDER BY id LIMIT ${BATCH_SIZE}`;

      if (!batch.length) break;
      lastId = batch[batch.length - 1].id;

      if (dryRun) {
        encrypted += batch.length;
        continue;
      }

      for (const message of batch) {
        const fields = encryptMessageContent(message.content);

        if (decryptMessageContent(fields) !== message.content)
          throw new Error(`Round trip failed for message ${message.id}`);

        // Matching on content skips a message edited since the batch was read.
        // updated_at = updated_at stops ON UPDATE CURRENT_TIMESTAMP bumping it.
        const count = await prisma.$executeRaw`
          UPDATE messages
          SET message_conent = ${fields.message_conent},
              message_key = ${fields.message_key},
              updated_at = updated_at
          WHERE id = ${message.id} AND message_conent IS NULL AND content = ${message.content}`;

        encrypted += count;
        skipped += 1 - count;
      }

      console.log(`Encrypted ${encrypted} so far (last id ${lastId})`);
    }
  } finally {
    await prisma.$disconnect();
  }

  console.log(
    dryRun
      ? `Dry run: ${encrypted} messages would be encrypted`
      : `Done: ${encrypted} encrypted, ${skipped} skipped`,
  );
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
