import 'dotenv/config';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { Logger, ValidationPipe } from '@nestjs/common';
import { checkMessageKeyringAtBoot } from './common/utils/message-keyring';
import { chatPublicUrl } from './common/utils/file-ticket.util';
import { serverTimingMiddleware } from './common/middleware/server-timing';
import { FileTicketSessionInterceptor } from './common/utils/file-ticket-session';

async function bootstrap() {
  // P1c: a bad keyring stops chat before it serves; key ids only in the log
  const keys = checkMessageKeyringAtBoot();
  const keyLog = new Logger('MessageKeys');
  if (keys.rotationDue)
    keyLog.warn(
      `message key ${keys.activeId} is due for rotation (pnpm keys add --id <new> --activate)`,
    );
  if (keys.mode === 'wrapped')
    keyLog.log(
      `message keys wrapped with ${keys.activeId} (keyring: ${keys.keyIds.join(', ')})`,
    );
  else
    keyLog.warn(
      'no CHAT_MESSAGE_KEYS_FILE: new message keys are stored unwrapped in the database (legacy)',
    );

  // P1d: files are encrypted and served by chat only when it has a keyring and CHAT_PUBLIC_URL
  if (!chatPublicUrl())
    keyLog.warn(
      'no CHAT_PUBLIC_URL: file links point at the storage bucket and new files are stored unencrypted',
    );
  else if (keys.mode === 'wrapped')
    keyLog.log(
      'files are stored encrypted and served by chat (/api/v1/attachments/f)',
    );

  const app = await NestFactory.create(AppModule);

  // chat-p3-timing-server-side: first, so Server-Timing covers the whole app time of every answer
  app.use(serverTimingMiddleware());

  app.setGlobalPrefix('api');

  app.useGlobalPipes(new ValidationPipe({ transform: true, whitelist: true }));

  // chat-file-links: file addresses in a REST answer carry the OMS session of its token
  app.useGlobalInterceptors(new FileTicketSessionInterceptor());

  // Enable CORS
  const allowedOrigins = (process.env.ALLOW_CORS ?? 'http://localhost:5000')
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean);

  app.enableCors({
    origin: allowedOrigins.length === 1 ? allowedOrigins[0] : allowedOrigins,
  });

  // Only expose Swagger in non-production
  if (process.env.NODE_ENV !== 'production') {
    const config = new DocumentBuilder()
      .setTitle('Chat Service API')
      .setDescription('API documentation')
      .setVersion('1.0')
      .addBearerAuth()
      .addBasicAuth()
      .build();
    const document = SwaggerModule.createDocument(app, config);
    SwaggerModule.setup('swagger', app, document);
  }

  await app.listen(process.env.PORT ?? 3000, '0.0.0.0');
  console.log('\n----------------------------------------------');
  console.log(`Application is running on port: ${process.env.PORT ?? 3000}`);
  console.log(
    `UTC Time: ${new Date().toLocaleString('en-US', { timeZone: 'UTC' })}`,
  );
  console.log(
    `Cambodia Time: ${new Date().toLocaleString('en-US', { timeZone: 'Asia/Phnom_Penh' })}`,
  );
  console.log('----------------------------------------------');
}
bootstrap();
