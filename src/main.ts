import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { CodedValidationPipe } from './common/i18n/coded-validation';
import { SwaggerModule, DocumentBuilder } from '@nestjs/swagger';
import helmet from 'helmet';
import { AppModule } from './app.module';
import { bodyParsers, signedInCheck } from './common/http/body-limits';
import { httpCompression } from './http-compression';
import { logUnseenGenerationRejects } from './generations/generation-reject-log.interceptor';

async function bootstrap() {
  const app = await NestFactory.create(AppModule, {
    rawBody: true,
    bodyParser: false,
  });

  // a API fica atrás de um proxy (1 salto): req.ip é o IP do visitante, não o do proxy (TKT-044)
  app.getHttpAdapter().getInstance().set('trust proxy', 1);

  // No SIGTERM do redeploy, roda os hooks de desligamento: o GracefulShutdownService
  // espera as gerações em andamento terminarem antes de a API cair (TKT-306).
  app.enableShutdownHooks();

  // Security headers (configured to not interfere with CORS)
  app.use(helmet({
    crossOriginResourcePolicy: { policy: 'cross-origin' },
  }));

  // gzip/br nas respostas (fora SSE): ver http-compression.ts
  app.use(httpCompression());

  // TKT-514: recusa de pedido de geração que não chega ao controller (guarda, limite, corpo grande) também deixa linha
  // [GEN_REJECT]; antes dos parsers para ver o 413 deles
  app.use(logUnseenGenerationRejects);

  // Body parsers that preserve rawBody for Stripe webhook verification; o teto do corpo depende da rota e do login (TKT-045)
  app.use(...bodyParsers(signedInCheck(app.get(ConfigService).getOrThrow<string>('JWT_ACCESS_SECRET'))));

  // Enable CORS — allow any origin (reflects the request Origin so it works with credentials)
  app.enableCors({
    origin: true,
    methods: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'x-lang'],
    credentials: true,
  });

  // Global validation pipe
  app.useGlobalPipes(new CodedValidationPipe({
    whitelist: true,
    transform: true,
    forbidNonWhitelisted: true,
  }));

  // Swagger configuration — only in non-production environments
  if (process.env.NODE_ENV !== 'production') {
    const config = new DocumentBuilder()
      .setTitle('The AI Model Lab API')
      .setDescription('API para geração de imagens e vídeos com IA')
      .setVersion('1.0')
      .addBearerAuth()
      .build();
    const document = SwaggerModule.createDocument(app, config);
    SwaggerModule.setup('api/docs', app, document);
  }

  const port = process.env.PORT || 3000;
  await app.listen(port);

  console.log(`API running on http://localhost:${port}`);
  if (process.env.NODE_ENV !== 'production') {
    console.log(`Swagger docs available at http://localhost:${port}/api/docs`);
  }
}
bootstrap();
