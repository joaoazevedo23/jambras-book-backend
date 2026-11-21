/* eslint-disable @typescript-eslint/no-unsafe-argument */
import 'dotenv/config';
import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import request from 'supertest';
import { randomUUID } from 'crypto';
import { AppModule } from './../src/app.module';
import { PrismaService } from './../src/prisma/prisma.service';
import { UserBookStatus, NotificationType, ActivityType } from '@prisma/client';

/**
 * Regressão dos bugs B3–B8 da auditoria de contratos (2026-11-21):
 * validação de limites das sessões de leitura, conclusão por capítulos,
 * preservação de startedAt, limpeza de finishedAt na reabertura e
 * validação do filtro ?status= da estante.
 *
 * Isolamento: esta suíte só roda contra um banco de teste dedicado.
 * Exige E2E_DATABASE_URL apontando para um banco cujo nome contenha
 * "test"; todo identificador é único por execução e a limpeza remove
 * apenas os registros criados nesta run (por id), nunca dados de
 * terceiros nem de execuções anteriores.
 */
describe('Reading Progress & Shelf Integrity (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;

  let accessToken: string;
  let userId: string;
  let otherAccessToken: string;

  const RUN_ID = randomUUID().replace(/-/g, '').slice(0, 12);
  const EMAILS = [
    `e2e-integrity-${RUN_ID}@teste.dev`,
    `e2e-integrity-other-${RUN_ID}@teste.dev`,
  ];
  const USERNAMES = [`e2eint${RUN_ID}`, `e2eintother${RUN_ID}`];
  const ISBN_PAGED = `e2e-paged-${RUN_ID}`;
  const ISBN_CHAPTERS = `e2e-chapters-${RUN_ID}`;
  const ISBN_PARTIAL = `e2e-partial-${RUN_ID}`;
  const ISBN_UNBOUNDED = `e2e-unbounded-${RUN_ID}`;

  const createdUserIds: string[] = [];
  const createdBookIds: string[] = [];

  let pagedBookId: string; // pageCount=200, chapterCount=10
  let chapterBookId: string; // pageCount=null, chapterCount=12
  let partialBookId: string; // pageCount=200, chapterCount=null
  let unboundedBookId: string; // sem totais

  const addToShelf = async (
    bookId: string,
    status: string,
  ): Promise<string> => {
    const response = await request(app.getHttpServer())
      .patch(`/books/${bookId}/shelf`)
      .set('Authorization', `Bearer ${accessToken}`)
      .send({ status })
      .expect(200);
    return (response.body as { id: string }).id;
  };

  const getUserBook = async (userBookId: string) =>
    prisma.userBook.findUnique({ where: { id: userBookId } });

  const countCompletedNotifications = async () =>
    prisma.notification.count({
      where: { userId, type: NotificationType.BOOK_COMPLETED },
    });

  beforeAll(async () => {
    // Falha rápida quando não há banco de teste isolado configurado:
    // esta suíte faz setup e cleanup destrutivos e nunca pode apontar
    // para o banco de desenvolvimento/produção.
    const testDatabaseUrl = process.env.E2E_DATABASE_URL;
    if (!testDatabaseUrl) {
      throw new Error(
        'E2E_DATABASE_URL não configurada. Esta suíte exige um banco ' +
          'de teste isolado; defina E2E_DATABASE_URL no .env.',
      );
    }
    const testDbName = new URL(testDatabaseUrl).pathname.split('/').pop();
    if (!testDbName || !/test/i.test(testDbName)) {
      throw new Error(
        `E2E_DATABASE_URL deve apontar para um banco de teste isolado ` +
          `(nome contendo "test"), recebido: "${testDbName ?? ''}"`,
      );
    }

    // Proteção adicional: além do nome, compara os destinos efetivos
    // (host, porta e banco) das duas URLs. Se E2E_DATABASE_URL resolver
    // para o mesmo banco de DATABASE_URL, a suíte recusa rodar — nunca
    // pode haver cleanup destrutivo no banco de desenvolvimento.
    const parseDestino = (rawUrl: string) => {
      const parsed = new URL(rawUrl);
      return {
        host: parsed.hostname.toLowerCase(),
        port: parsed.port || '5432',
        db: decodeURIComponent(parsed.pathname.replace(/^\//, '')),
      };
    };
    const devDatabaseUrl = process.env.DATABASE_URL;
    if (devDatabaseUrl) {
      const dev = parseDestino(devDatabaseUrl);
      const test = parseDestino(testDatabaseUrl);
      if (
        dev.host === test.host &&
        dev.port === test.port &&
        dev.db === test.db
      ) {
        throw new Error(
          'E2E_DATABASE_URL aponta para o mesmo banco de DATABASE_URL ' +
            `(${test.host}:${test.port}/${test.db}). Esta suíte exige um ` +
            'banco de teste isolado e foi abortada.',
        );
      }
    }
    process.env.DATABASE_URL = testDatabaseUrl;

    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleFixture.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    );
    await app.init();

    prisma = app.get<PrismaService>(PrismaService);

    const resA = await request(app.getHttpServer())
      .post('/auth/register')
      .send({
        email: EMAILS[0],
        username: USERNAMES[0],
        name: 'Integrity User',
        password: 'password123',
      })
      .expect(201);
    accessToken = (resA.body as { tokens: { accessToken: string } }).tokens
      .accessToken;
    userId = (resA.body as { user: { id: string } }).user.id;
    createdUserIds.push(userId);

    const resB = await request(app.getHttpServer())
      .post('/auth/register')
      .send({
        email: EMAILS[1],
        username: USERNAMES[1],
        name: 'Integrity Other',
        password: 'password123',
      })
      .expect(201);
    otherAccessToken = (resB.body as { tokens: { accessToken: string } }).tokens
      .accessToken;
    createdUserIds.push((resB.body as { user: { id: string } }).user.id);

    const [paged, chapters, partial, unbounded] = await Promise.all([
      prisma.book.create({
        data: {
          title: 'Livro Paginado E2E',
          author: 'Autor E2E',
          isbn: ISBN_PAGED,
          pageCount: 200,
          chapterCount: 10,
        },
      }),
      prisma.book.create({
        data: {
          title: 'Livro de Capitulos E2E',
          author: 'Autor E2E',
          isbn: ISBN_CHAPTERS,
          chapterCount: 12,
        },
      }),
      prisma.book.create({
        data: {
          title: 'Livro Parcial E2E',
          author: 'Autor E2E',
          isbn: ISBN_PARTIAL,
          pageCount: 200,
        },
      }),
      prisma.book.create({
        data: {
          title: 'Livro Sem Totais E2E',
          author: 'Autor E2E',
          isbn: ISBN_UNBOUNDED,
        },
      }),
    ]);
    pagedBookId = paged.id;
    chapterBookId = chapters.id;
    partialBookId = partial.id;
    unboundedBookId = unbounded.id;
    createdBookIds.push(
      pagedBookId,
      chapterBookId,
      partialBookId,
      unboundedBookId,
    );
  });

  afterAll(async () => {
    // Tolerante a falha do beforeAll: se prisma/app nunca foram
    // inicializados (ex.: guarda do banco de teste abortou), não há
    // nada a limpar nem conexão a fechar.
    if (prisma) {
      // Remove apenas os registros criados por esta execução (por id).
      // UserBook, ReadingSession, Notification e Activity caem em
      // cascata com o usuário; UserBooks também caem com o Book.
      await prisma.user.deleteMany({
        where: { id: { in: createdUserIds } },
      });
      await prisma.book.deleteMany({
        where: { id: { in: createdBookIds } },
      });
    }
    if (app) {
      await app.close();
    }
  });

  describe('Validacao de sessoes de leitura (B4, B8)', () => {
    it('rejeita endPage > pageCount com 400 e nao grava nada', async () => {
      const userBookId = await addToShelf(pagedBookId, 'READING');
      const sessionsBefore = await prisma.readingSession.count({
        where: { userBookId },
      });

      await request(app.getHttpServer())
        .post(`/books/user-books/${userBookId}/sessions`)
        .set('Authorization', `Bearer ${accessToken}`)
        .send({ mode: 'PAGES', startPage: 0, endPage: 250 })
        .expect(400);

      const ub = await getUserBook(userBookId);
      expect(ub?.currentPage).toBe(0);
      expect(ub?.status).toBe(UserBookStatus.READING);
      expect(ub?.finishedAt).toBeNull();
      expect(await prisma.readingSession.count({ where: { userBookId } })).toBe(
        sessionsBefore,
      );
    });

    it('rejeita endPage < startPage com 400 e nao grava nada', async () => {
      const userBookId = await addToShelf(partialBookId, 'READING');

      await request(app.getHttpServer())
        .post(`/books/user-books/${userBookId}/sessions`)
        .set('Authorization', `Bearer ${accessToken}`)
        .send({ mode: 'PAGES', startPage: 80, endPage: 10 })
        .expect(400);

      const ub = await getUserBook(userBookId);
      expect(ub?.currentPage).toBe(0);
      expect(await prisma.readingSession.count({ where: { userBookId } })).toBe(
        0,
      );
    });

    it('rejeita endChapter > chapterCount com 400', async () => {
      const userBookId = await addToShelf(chapterBookId, 'READING');

      await request(app.getHttpServer())
        .post(`/books/user-books/${userBookId}/sessions`)
        .set('Authorization', `Bearer ${accessToken}`)
        .send({ mode: 'CHAPTERS', startChapter: 10, endChapter: 15 })
        .expect(400);

      const ub = await getUserBook(userBookId);
      expect(ub?.currentChapter).toBe(0);
      expect(await prisma.readingSession.count({ where: { userBookId } })).toBe(
        0,
      );
    });

    it('rejeita endChapter < startChapter com 400', async () => {
      const userBookId = await addToShelf(chapterBookId, 'READING');

      await request(app.getHttpServer())
        .post(`/books/user-books/${userBookId}/sessions`)
        .set('Authorization', `Bearer ${accessToken}`)
        .send({ mode: 'CHAPTERS', startChapter: 9, endChapter: 3 })
        .expect(400);
    });

    it('rejeita valores fracionarios e negativos com 400', async () => {
      const userBookId = await addToShelf(partialBookId, 'READING');

      await request(app.getHttpServer())
        .post(`/books/user-books/${userBookId}/sessions`)
        .set('Authorization', `Bearer ${accessToken}`)
        .send({ mode: 'PAGES', endPage: 10.5 })
        .expect(400);

      await request(app.getHttpServer())
        .post(`/books/user-books/${userBookId}/sessions`)
        .set('Authorization', `Bearer ${accessToken}`)
        .send({ mode: 'PAGES', endPage: -5 })
        .expect(400);
    });

    it('nao inventa limites quando pageCount/chapterCount sao nulos', async () => {
      const userBookId = await addToShelf(unboundedBookId, 'READING');

      await request(app.getHttpServer())
        .post(`/books/user-books/${userBookId}/sessions`)
        .set('Authorization', `Bearer ${accessToken}`)
        .send({ mode: 'PAGES', startPage: 0, endPage: 9999 })
        .expect(201);

      const ub = await getUserBook(userBookId);
      // Sem totais conhecidos, o progresso e registrado mas o livro
      // nunca e concluido automaticamente.
      expect(ub?.currentPage).toBe(9999);
      expect(ub?.status).toBe(UserBookStatus.READING);
      expect(ub?.finishedAt).toBeNull();
    });
  });

  describe('Conclusao automatica (B3)', () => {
    it('conclui no limite exato de paginas e emite BOOK_COMPLETED uma vez', async () => {
      const userBookId = await addToShelf(pagedBookId, 'READING');
      const notificationsBefore = await countCompletedNotifications();

      await request(app.getHttpServer())
        .post(`/books/user-books/${userBookId}/sessions`)
        .set('Authorization', `Bearer ${accessToken}`)
        .send({ mode: 'PAGES', startPage: 0, endPage: 200 })
        .expect(201);

      const ub = await getUserBook(userBookId);
      expect(ub?.status).toBe(UserBookStatus.COMPLETED);
      expect(ub?.finishedAt).not.toBeNull();
      expect(await countCompletedNotifications()).toBe(notificationsBefore + 1);

      // Sessao apos a conclusao e rejeitada: nao grava sessao, nao
      // duplica evento e nao altera a data de conclusao.
      await request(app.getHttpServer())
        .post(`/books/user-books/${userBookId}/sessions`)
        .set('Authorization', `Bearer ${accessToken}`)
        .send({ mode: 'PAGES', startPage: 200, endPage: 200 })
        .expect(400);

      const ubAfter = await getUserBook(userBookId);
      expect(ubAfter?.finishedAt?.getTime()).toBe(ub?.finishedAt?.getTime());
      expect(await prisma.readingSession.count({ where: { userBookId } })).toBe(
        1,
      );
      expect(await countCompletedNotifications()).toBe(notificationsBefore + 1);
    });

    it('conclui ao atingir o ultimo capitulo em modo CHAPTERS', async () => {
      const userBookId = await addToShelf(chapterBookId, 'READING');
      const notificationsBefore = await countCompletedNotifications();

      await request(app.getHttpServer())
        .post(`/books/user-books/${userBookId}/sessions`)
        .set('Authorization', `Bearer ${accessToken}`)
        .send({ mode: 'CHAPTERS', startChapter: 0, endChapter: 12 })
        .expect(201);

      const ub = await getUserBook(userBookId);
      expect(ub?.status).toBe(UserBookStatus.COMPLETED);
      expect(ub?.finishedAt).not.toBeNull();
      expect(await countCompletedNotifications()).toBe(notificationsBefore + 1);
    });

    it('nao conclui prematuramente (endPage < pageCount)', async () => {
      const userBookId = await addToShelf(partialBookId, 'READING');

      await request(app.getHttpServer())
        .post(`/books/user-books/${userBookId}/sessions`)
        .set('Authorization', `Bearer ${accessToken}`)
        .send({ mode: 'PAGES', startPage: 0, endPage: 199 })
        .expect(201);

      const ub = await getUserBook(userBookId);
      expect(ub?.status).toBe(UserBookStatus.READING);
      expect(ub?.finishedAt).toBeNull();
    });

    it('sessao CHAPTERS nao e concluida pela dimensao de paginas', async () => {
      // Livro com pageCount=200 e chapterCount=10: uma sessao de capitulos
      // herda startPage=endPage=currentPage e nao deve disparar conclusao
      // mesmo quando o progresso de paginas ja esta no maximo.
      const userBookId = await addToShelf(pagedBookId, 'READING');
      await request(app.getHttpServer())
        .post(`/books/user-books/${userBookId}/sessions`)
        .set('Authorization', `Bearer ${accessToken}`)
        .send({ mode: 'PAGES', startPage: 0, endPage: 200 })
        .expect(201);
      expect((await getUserBook(userBookId))?.status).toBe(
        UserBookStatus.COMPLETED,
      );

      // Reabre a leitura (finishedAt limpo) para registrar a sessao de
      // capitulos com progresso de paginas ja no limite.
      await request(app.getHttpServer())
        .patch(`/books/${pagedBookId}/shelf`)
        .set('Authorization', `Bearer ${accessToken}`)
        .send({ status: 'READING' })
        .expect(200);

      await request(app.getHttpServer())
        .post(`/books/user-books/${userBookId}/sessions`)
        .set('Authorization', `Bearer ${accessToken}`)
        .send({ mode: 'CHAPTERS', startChapter: 0, endChapter: 5 })
        .expect(201);

      const ub = await getUserBook(userBookId);
      // O livro permanece READING: endChapter=5 < chapterCount=10 e a
      // dimensao de paginas (ja em 200/200) nao conclui sessao CHAPTERS.
      expect(ub?.status).toBe(UserBookStatus.READING);
      expect(ub?.finishedAt).toBeNull();
      expect(ub?.currentChapter).toBe(5);
    });

    it('rejeita sessao em livro COMPLETED sem efeitos colaterais', async () => {
      const userBookId = await addToShelf(partialBookId, 'COMPLETED');
      const before = await getUserBook(userBookId);
      const notificationsBefore = await countCompletedNotifications();
      const activitiesBefore = await prisma.activity.count({
        where: { userId, type: ActivityType.READING_SESSION },
      });
      const sessionsBefore = await prisma.readingSession.count({
        where: { userBookId },
      });

      await request(app.getHttpServer())
        .post(`/books/user-books/${userBookId}/sessions`)
        .set('Authorization', `Bearer ${accessToken}`)
        .send({ mode: 'PAGES', startPage: 0, endPage: 10 })
        .expect(400);

      const after = await getUserBook(userBookId);
      expect(after?.status).toBe(UserBookStatus.COMPLETED);
      expect(after?.currentPage).toBe(before?.currentPage);
      expect(after?.finishedAt?.getTime()).toBe(before?.finishedAt?.getTime());
      expect(after?.startedAt?.getTime()).toBe(before?.startedAt?.getTime());
      expect(await prisma.readingSession.count({ where: { userBookId } })).toBe(
        sessionsBefore,
      );
      expect(
        await prisma.activity.count({
          where: { userId, type: ActivityType.READING_SESSION },
        }),
      ).toBe(activitiesBefore);
      expect(await countCompletedNotifications()).toBe(notificationsBefore);
    });
  });

  describe('Timestamps da estante (B5, B6)', () => {
    it('preserva startedAt em atualizacoes repetidas com READING', async () => {
      const userBookId = await addToShelf(partialBookId, 'READING');
      const first = await getUserBook(userBookId);
      expect(first?.startedAt).not.toBeNull();

      await new Promise((r) => setTimeout(r, 1100));

      const res = await request(app.getHttpServer())
        .patch(`/books/${partialBookId}/shelf`)
        .set('Authorization', `Bearer ${accessToken}`)
        .send({ status: 'READING', currentPage: 42 })
        .expect(200);

      const body = res.body as { startedAt: string | null };
      expect(body.startedAt).toBe(first?.startedAt?.toISOString());
    });

    it('WANT_TO_READ -> READING define startedAt uma unica vez', async () => {
      const userBookId = await addToShelf(partialBookId, 'WANT_TO_READ');
      const created = await getUserBook(userBookId);
      expect(created?.startedAt).toBeNull();

      const res = await request(app.getHttpServer())
        .patch(`/books/${partialBookId}/shelf`)
        .set('Authorization', `Bearer ${accessToken}`)
        .send({ status: 'READING' })
        .expect(200);
      const started = (res.body as { startedAt: string }).startedAt;
      expect(started).not.toBeNull();
    });

    it('PAUSED -> READING preserva o startedAt original (retomada)', async () => {
      const userBookId = await addToShelf(partialBookId, 'READING');
      const started = (await getUserBook(userBookId))?.startedAt;

      await request(app.getHttpServer())
        .patch(`/books/${partialBookId}/shelf`)
        .set('Authorization', `Bearer ${accessToken}`)
        .send({ status: 'PAUSED' })
        .expect(200);

      await new Promise((r) => setTimeout(r, 1100));

      const res = await request(app.getHttpServer())
        .patch(`/books/${partialBookId}/shelf`)
        .set('Authorization', `Bearer ${accessToken}`)
        .send({ status: 'READING' })
        .expect(200);
      expect((res.body as { startedAt: string }).startedAt).toBe(
        started?.toISOString(),
      );
    });

    it('COMPLETED -> READING limpa finishedAt e reconclusao registra nova data', async () => {
      const userBookId = await addToShelf(partialBookId, 'COMPLETED');
      const completed = await getUserBook(userBookId);
      expect(completed?.finishedAt).not.toBeNull();

      // Reabertura: finishedAt deve ser limpo.
      const reopen = await request(app.getHttpServer())
        .patch(`/books/${partialBookId}/shelf`)
        .set('Authorization', `Bearer ${accessToken}`)
        .send({ status: 'READING' })
        .expect(200);
      expect(
        (reopen.body as { finishedAt: string | null }).finishedAt,
      ).toBeNull();

      const reopened = await getUserBook(userBookId);
      expect(reopened?.status).toBe(UserBookStatus.READING);
      expect(reopened?.finishedAt).toBeNull();
      // startedAt original e preservado na reabertura.
      expect(reopened?.startedAt?.getTime()).toBe(
        completed?.startedAt?.getTime(),
      );

      await new Promise((r) => setTimeout(r, 1100));

      // Reconclusao registra uma nova data de conclusao.
      const recomplete = await request(app.getHttpServer())
        .patch(`/books/${partialBookId}/shelf`)
        .set('Authorization', `Bearer ${accessToken}`)
        .send({ status: 'COMPLETED' })
        .expect(200);
      const newFinished = (recomplete.body as { finishedAt: string })
        .finishedAt;
      expect(newFinished).not.toBeNull();
      expect(new Date(newFinished).getTime()).toBeGreaterThan(
        completed.finishedAt.getTime(),
      );
    });

    it('completedThisMonth acompanha reabertura e reconclusao', async () => {
      await addToShelf(pagedBookId, 'COMPLETED');

      const statsCompleted = (
        await request(app.getHttpServer())
          .get('/users/me/stats')
          .set('Authorization', `Bearer ${accessToken}`)
          .expect(200)
      ).body as { completedBooksCount: number; completedThisMonth: number };

      await request(app.getHttpServer())
        .patch(`/books/${pagedBookId}/shelf`)
        .set('Authorization', `Bearer ${accessToken}`)
        .send({ status: 'READING' })
        .expect(200);

      const statsReopened = (
        await request(app.getHttpServer())
          .get('/users/me/stats')
          .set('Authorization', `Bearer ${accessToken}`)
          .expect(200)
      ).body as { completedBooksCount: number; completedThisMonth: number };

      expect(statsReopened.completedBooksCount).toBe(
        statsCompleted.completedBooksCount - 1,
      );
      expect(statsReopened.completedThisMonth).toBe(
        statsCompleted.completedThisMonth - 1,
      );
    });
  });

  describe('Filtro ?status= da estante (B7)', () => {
    it('rejeita status invalido com 400 (nunca 500)', async () => {
      const res = await request(app.getHttpServer())
        .get('/books/user/shelf?status=NAO_EXISTE')
        .set('Authorization', `Bearer ${accessToken}`)
        .expect(400);
      expect(res.body).toHaveProperty('statusCode', 400);
    });

    it('aceita todos os status do enum', async () => {
      for (const status of [
        'WANT_TO_READ',
        'READING',
        'COMPLETED',
        'PAUSED',
        'ABANDONED',
      ]) {
        const res = await request(app.getHttpServer())
          .get(`/books/user/shelf?status=${status}`)
          .set('Authorization', `Bearer ${accessToken}`)
          .expect(200);
        const items = res.body as Array<{ status: string }>;
        expect(items.every((i) => i.status === status)).toBe(true);
      }
    });

    it('lista sem filtro continua funcionando', async () => {
      const res = await request(app.getHttpServer())
        .get('/books/user/shelf')
        .set('Authorization', `Bearer ${accessToken}`)
        .expect(200);
      expect(Array.isArray(res.body)).toBe(true);
    });
  });

  describe('Propriedade do UserBook', () => {
    it('outro usuario nao registra nem lista sessoes do userBook alheio', async () => {
      const userBookId = await addToShelf(partialBookId, 'READING');

      await request(app.getHttpServer())
        .post(`/books/user-books/${userBookId}/sessions`)
        .set('Authorization', `Bearer ${otherAccessToken}`)
        .send({ mode: 'PAGES', startPage: 0, endPage: 10 })
        .expect(404);

      await request(app.getHttpServer())
        .get(`/books/user-books/${userBookId}/sessions`)
        .set('Authorization', `Bearer ${otherAccessToken}`)
        .expect(404);
    });
  });
});
