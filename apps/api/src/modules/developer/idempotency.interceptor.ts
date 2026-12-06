import { BadRequestException, CallHandler, ConflictException, ExecutionContext, HttpStatus, Injectable, Logger, NestInterceptor, UnprocessableEntityException } from '@nestjs/common';
import { HTTP_CODE_METADATA } from '@nestjs/common/constants';
import { Reflector } from '@nestjs/core';
import { Prisma } from '@prisma/client';
import { createHash } from 'node:crypto';
import { catchError, from, mergeMap, Observable, of, tap, throwError } from 'rxjs';
import type { Response } from 'express';
import { AdminPrismaService } from '../../admin/admin-prisma.service';
import type { ApiKeyRequest } from './api-key.middleware';

const KEY_PATTERN = /^[A-Za-z0-9_\-:.]{1,255}$/;
const TTL_MS = 24 * 3600_000;

/**
 * `Idempotency-Key` support for the developer API's POST routes (optional
 * header). The first request with a given key runs normally and its response
 * is stored for 24 h; a retry with the same key and the same body gets that
 * stored response back (header `Idempotent-Replayed: true`) instead of
 * creating a second order / delivery / invoice. The same key with a
 * different body is refused (422), and a retry while the first one is still
 * running gets 409. A failed request frees its key, so it can be retried.
 * Keys are per API key: two integrations can't collide.
 */
@Injectable()
export class IdempotencyInterceptor implements NestInterceptor {
  private readonly logger = new Logger(IdempotencyInterceptor.name);

  constructor(
    private readonly db: AdminPrismaService,
    private readonly reflector: Reflector,
  ) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const req = context.switchToHttp().getRequest<ApiKeyRequest>();
    const res = context.switchToHttp().getResponse<Response>();
    const raw = req.headers['idempotency-key'];
    if (req.method !== 'POST' || !req.apiKey || raw === undefined) return next.handle();
    const key = Array.isArray(raw) ? raw[0] : raw;
    if (!KEY_PATTERN.test(key)) {
      throw new BadRequestException({ statusCode: 400, error: 'invalid_idempotency_key', message: 'Idempotency-Key : 1 à 255 caractères parmi A-Z a-z 0-9 _ - : .' });
    }
    const apiKeyId = req.apiKey.id;
    const requestHash = createHash('sha256')
      .update(`${req.method} ${req.originalUrl.split('?')[0]}\n${JSON.stringify(req.body ?? null)}`)
      .digest('hex');
    const status = this.reflector.get<number | undefined>(HTTP_CODE_METADATA, context.getHandler()) ?? HttpStatus.CREATED;

    return from(this.begin(apiKeyId, key, requestHash)).pipe(
      mergeMap((started) => {
        if (started.replay) {
          res.setHeader('Idempotent-Replayed', 'true');
          res.status(started.replay.statusCode);
          return of(started.replay.body);
        }
        const rowId = started.rowId;
        return next.handle().pipe(
          tap((body) => {
            this.db.apiIdempotencyKey
              .update({ where: { id: rowId }, data: { statusCode: status, response: (body ?? null) as Prisma.InputJsonValue } })
              .catch((err) => this.logger.error(`Could not store idempotent response: ${err}`));
          }),
          catchError((err) => {
            this.db.apiIdempotencyKey.delete({ where: { id: rowId } }).catch(() => undefined);
            return throwError(() => err);
          }),
        );
      }),
    );
  }

  private async begin(apiKeyId: string, key: string, requestHash: string): Promise<{ rowId: string; replay?: undefined } | { replay: { statusCode: number; body: unknown }; rowId?: undefined }> {
    await this.db.apiIdempotencyKey.deleteMany({ where: { apiKeyId, createdAt: { lt: new Date(Date.now() - TTL_MS) } } });
    try {
      const row = await this.db.apiIdempotencyKey.create({ data: { apiKeyId, key, requestHash } });
      return { rowId: row.id };
    } catch (err) {
      if (!(err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002')) throw err;
    }
    const existing = await this.db.apiIdempotencyKey.findUnique({ where: { apiKeyId_key: { apiKeyId, key } } });
    if (!existing) throw new ConflictException({ statusCode: 409, error: 'idempotency_in_progress', message: 'Une requête avec cette Idempotency-Key est en cours. Réessayez dans un instant.' });
    if (existing.requestHash !== requestHash) {
      throw new UnprocessableEntityException({
        statusCode: 422,
        error: 'idempotency_key_reused',
        message: 'Cette Idempotency-Key a déjà servi pour une requête différente.',
      });
    }
    if (existing.statusCode == null) {
      throw new ConflictException({ statusCode: 409, error: 'idempotency_in_progress', message: 'Une requête avec cette Idempotency-Key est en cours. Réessayez dans un instant.' });
    }
    return { replay: { statusCode: existing.statusCode, body: existing.response } };
  }
}
