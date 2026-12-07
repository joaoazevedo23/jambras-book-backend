import { Test, TestingModule } from '@nestjs/testing';
import { BooksService } from './books.service';
import { PrismaService } from '../prisma/prisma.service';
import { HttpService } from '@nestjs/axios';
import { ConfigService } from '@nestjs/config';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { ActivitiesService } from '../activities/activities.service';
import { NotificationsService } from '../notifications/notifications.service';
import { TrackingMode, UserBookStatus } from '@prisma/client';
import { of } from 'rxjs';

describe('BooksService', () => {
  let service: BooksService;

  const mockPrismaService = {
    book: {
      findUnique: jest.fn(),
      findMany: jest.fn(),
      create: jest.fn(),
    },
    userBook: {
      findUnique: jest.fn(),
      findFirst: jest.fn(),
      upsert: jest.fn(),
      update: jest.fn(),
    },
    readingSession: {
      create: jest.fn(),
    },
  };

  const mockHttpService = {
    get: jest.fn(),
  };

  const mockConfigService = {
    get: jest.fn((key: string) => {
      if (key === 'GOOGLE_BOOKS_API_KEY') return 'mock-api-key';
      return null;
    }),
  };

  const mockActivitiesService = {
    logActivity: jest.fn(),
  };

  const mockNotificationsService = {
    createNotification: jest.fn(),
  };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        BooksService,
        { provide: PrismaService, useValue: mockPrismaService },
        { provide: HttpService, useValue: mockHttpService },
        { provide: ConfigService, useValue: mockConfigService },
        { provide: ActivitiesService, useValue: mockActivitiesService },
        { provide: NotificationsService, useValue: mockNotificationsService },
      ],
    }).compile();

    service = module.get<BooksService>(BooksService);
    jest.clearAllMocks();
  });

  it('deve estar definido', () => {
    expect(service).toBeDefined();
  });

  describe('findById', () => {
    it('deve retornar um livro cadastrado no banco local', async () => {
      const mockBook = {
        id: 'book-uuid-1',
        title: 'Dom Casmurro',
        author: 'Machado de Assis',
        genres: ['Romance'],
      };

      mockPrismaService.book.findUnique.mockResolvedValue(mockBook);

      const result = await service.findById('book-uuid-1');

      expect(result).toEqual(mockBook);
      expect(mockPrismaService.book.findUnique).toHaveBeenCalledWith({
        where: { id: 'book-uuid-1' },
      });
    });

    it('deve lançar NotFoundException quando o livro não existir', async () => {
      mockPrismaService.book.findUnique.mockResolvedValue(null);

      try {
        await service.findById('id-inexistente');
      } catch (error) {
        expect(error).toBeInstanceOf(NotFoundException);
      }
    });
  });

  describe('searchExternal', () => {
    it('deve buscar e formatar resultados da API do Google Books', async () => {
      const mockApiResponse = {
        data: {
          items: [
            {
              id: 'google-id-1',
              volumeInfo: {
                title: 'Clean Code',
                authors: ['Robert C. Martin'],
                description: 'A Handbook of Agile Software Craftsmanship',
                imageLinks: { thumbnail: 'http://example.com/cover.jpg' },
                pageCount: 464,
                categories: ['Computers'],
              },
            },
          ],
        },
      };

      mockHttpService.get.mockReturnValue(of(mockApiResponse));

      const results = await service.searchExternal('Clean Code');

      expect(results).toBeDefined();
      if (results && results.length > 0) {
        expect(results).toHaveLength(1);
        expect(results[0]?.title).toBe('Clean Code');
        expect(results[0]?.googleBooksId).toBe('google-id-1');
      }
      expect(mockHttpService.get).toHaveBeenCalled();
    });
  });

  describe('updateShelf — timestamps (B5, B6)', () => {
    const baseExisting = {
      id: 'ub-1',
      userId: 'user-1',
      bookId: 'book-1',
      status: UserBookStatus.READING,
      currentPage: 10,
      currentChapter: 0,
      startedAt: new Date('2026-01-10T10:00:00Z'),
      finishedAt: null,
    };

    const mockBook = { id: 'book-1' };

    const lastUpsertUpdate = () =>
      (
        mockPrismaService.userBook.upsert.mock.calls as [
          [{ update: Record<string, unknown> }],
        ]
      )[0][0].update;

    it('READING -> READING preserva startedAt', async () => {
      mockPrismaService.book.findUnique.mockResolvedValue(mockBook);
      mockPrismaService.userBook.findUnique.mockResolvedValue(baseExisting);
      mockPrismaService.userBook.upsert.mockResolvedValue({});

      await service.updateShelf('user-1', 'book-1', {
        status: UserBookStatus.READING,
      });

      const update = lastUpsertUpdate();
      expect(update.startedAt).toBe(baseExisting.startedAt);
      expect(update.finishedAt).toBeNull();
    });

    it('COMPLETED -> READING limpa finishedAt e preserva startedAt', async () => {
      const completed = {
        ...baseExisting,
        status: UserBookStatus.COMPLETED,
        finishedAt: new Date('2026-01-20T10:00:00Z'),
      };
      mockPrismaService.book.findUnique.mockResolvedValue(mockBook);
      mockPrismaService.userBook.findUnique.mockResolvedValue(completed);
      mockPrismaService.userBook.upsert.mockResolvedValue({});

      await service.updateShelf('user-1', 'book-1', {
        status: UserBookStatus.READING,
      });

      const update = lastUpsertUpdate();
      expect(update.startedAt).toBe(completed.startedAt);
      expect(update.finishedAt).toBeNull();
    });

    it('READING -> COMPLETED define finishedAt', async () => {
      mockPrismaService.book.findUnique.mockResolvedValue(mockBook);
      mockPrismaService.userBook.findUnique.mockResolvedValue(baseExisting);
      mockPrismaService.userBook.upsert.mockResolvedValue({});

      await service.updateShelf('user-1', 'book-1', {
        status: UserBookStatus.COMPLETED,
      });

      const update = lastUpsertUpdate();
      expect(update.finishedAt).toBeInstanceOf(Date);
    });

    it('sem status no DTO nao toca em startedAt/finishedAt', async () => {
      mockPrismaService.book.findUnique.mockResolvedValue(mockBook);
      mockPrismaService.userBook.findUnique.mockResolvedValue(baseExisting);
      mockPrismaService.userBook.upsert.mockResolvedValue({});

      await service.updateShelf('user-1', 'book-1', { currentPage: 30 });

      const update = lastUpsertUpdate();
      expect(update).not.toHaveProperty('startedAt');
      expect(update).not.toHaveProperty('finishedAt');
    });
  });

  describe('createReadingSession — validação (B3, B4, B8)', () => {
    const userBook = {
      id: 'ub-1',
      userId: 'user-1',
      bookId: 'book-1',
      status: UserBookStatus.READING,
      currentPage: 50,
      currentChapter: 0,
      startedAt: new Date('2026-01-10T10:00:00Z'),
      finishedAt: null,
      book: { id: 'book-1', pageCount: 200, chapterCount: 10 },
    };

    const lastUserBookUpdate = () =>
      (
        mockPrismaService.userBook.update.mock.calls as [
          [{ data: Record<string, unknown> }],
        ]
      )[0][0].data;

    beforeEach(() => {
      mockPrismaService.userBook.findFirst.mockResolvedValue(userBook);
      mockPrismaService.readingSession.create.mockResolvedValue({
        id: 'session-1',
      });
      mockPrismaService.userBook.update.mockResolvedValue({});
    });

    it('rejeita endPage > pageCount', async () => {
      await expect(
        service.createReadingSession('user-1', 'ub-1', {
          mode: TrackingMode.PAGES,
          startPage: 0,
          endPage: 250,
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(mockPrismaService.readingSession.create).not.toHaveBeenCalled();
      expect(mockPrismaService.userBook.update).not.toHaveBeenCalled();
    });

    it('rejeita endPage < startPage', async () => {
      await expect(
        service.createReadingSession('user-1', 'ub-1', {
          mode: TrackingMode.PAGES,
          startPage: 80,
          endPage: 10,
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(mockPrismaService.readingSession.create).not.toHaveBeenCalled();
    });

    it('rejeita endChapter > chapterCount em modo CHAPTERS', async () => {
      await expect(
        service.createReadingSession('user-1', 'ub-1', {
          mode: TrackingMode.CHAPTERS,
          startChapter: 0,
          endChapter: 11,
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('rejeita sessao em livro COMPLETED sem gravar nada', async () => {
      mockPrismaService.userBook.findFirst.mockResolvedValue({
        ...userBook,
        status: UserBookStatus.COMPLETED,
        currentPage: 200,
        finishedAt: new Date('2026-01-20T10:00:00Z'),
      });

      await expect(
        service.createReadingSession('user-1', 'ub-1', {
          mode: TrackingMode.PAGES,
          startPage: 0,
          endPage: 10,
        }),
      ).rejects.toBeInstanceOf(BadRequestException);

      expect(mockPrismaService.readingSession.create).not.toHaveBeenCalled();
      expect(mockPrismaService.userBook.update).not.toHaveBeenCalled();
      expect(mockActivitiesService.logActivity).not.toHaveBeenCalled();
      expect(
        mockNotificationsService.createNotification,
      ).not.toHaveBeenCalled();
    });

    it('conclui ao atingir chapterCount em modo CHAPTERS', async () => {
      await service.createReadingSession('user-1', 'ub-1', {
        mode: TrackingMode.CHAPTERS,
        startChapter: 0,
        endChapter: 10,
      });

      const update = lastUserBookUpdate();
      expect(update.status).toBe(UserBookStatus.COMPLETED);
      expect(update.finishedAt).toBeInstanceOf(Date);
      expect(mockNotificationsService.createNotification).toHaveBeenCalledTimes(
        1,
      );
    });

    it('sessao CHAPTERS nao conclui pelo total de paginas', async () => {
      // currentPage=50 e book.pageCount=200: se a regra de conclusao
      // ignorasse o modo, endPage heredado poderia disparar conclusao.
      await service.createReadingSession('user-1', 'ub-1', {
        mode: TrackingMode.CHAPTERS,
        startChapter: 0,
        endChapter: 5,
      });

      const update = lastUserBookUpdate();
      expect(update.status).toBe(UserBookStatus.READING);
    });
  });
});
