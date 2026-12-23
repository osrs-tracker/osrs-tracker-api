import { ArgumentsHost, Catch, HttpException } from '@nestjs/common';
import { BaseExceptionFilter } from '@nestjs/core';
import { Response } from 'express';
import { CACHE_CONTROL } from './cache-control';

/**
 * Nest's own exception filter, except that a 5xx never keeps the `Cache-Control` its route had set for a success
 * (`@Header`, or a `res.setHeader` before the read): browsers honour `max-age` on an error too, so one failed read during
 * a MongoDB restart would stay broken for up to a day. A response without a `Cache-Control` is left without one.
 */
@Catch()
export class ServerErrorFilter extends BaseExceptionFilter {
  override catch(exception: unknown, host: ArgumentsHost): void {
    const response = host.switchToHttp().getResponse<Response>();
    const isClientError = exception instanceof HttpException && exception.getStatus() < 500;

    if (!isClientError && !response.headersSent && response.hasHeader('Cache-Control')) {
      response.setHeader('Cache-Control', CACHE_CONTROL.REVALIDATE);
    }
    super.catch(exception, host);
  }
}
