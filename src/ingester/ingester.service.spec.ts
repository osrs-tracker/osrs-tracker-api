import { DeleteMessageCommand, Message, ReceiveMessageCommand, SQSClient } from '@aws-sdk/client-sqs';
import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Db, MongoClient } from 'mongodb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IngesterEnv } from '../config/env';
import { HEARTBEAT_MAX_AGE_MS, POLL_INTERVAL_MS } from './ingester.config';
import { IngesterMetrics } from './ingester-metrics';
import { IngesterService } from './ingester.service';
import { ScrapeResultsService } from './scrape-results.service';

const playerCount = (id: string, body: object = { v: 1, type: 'playerCount', playerCount: { date: '2026-12-01' } }) =>
  ({ MessageId: id, ReceiptHandle: id, Body: JSON.stringify(body) }) satisfies Message;

/** A started ingester on a fake queue that answers `batches` in turn, then stays empty. */
function start(batches: Message[][], { ping = vi.fn(async () => ({})), apply = vi.fn(async () => 'applied') } = {}) {
  /** `receive`, and `delete <id>` per message deleted. */
  const calls: string[] = [];
  vi.spyOn(SQSClient.prototype, 'send').mockImplementation(async (command: unknown) => {
    if (command instanceof DeleteMessageCommand) calls.push(`delete ${command.input.ReceiptHandle}`);
    if (command instanceof ReceiveMessageCommand) {
      calls.push('receive');
      return { Messages: batches.shift() };
    }
    return {};
  });

  const metrics = { message: vi.fn(), jobSucceeded: vi.fn() };
  const service = new IngesterService(
    { get: () => 'https://sqs.example/queue.fifo' } as unknown as ConfigService<IngesterEnv, true>,
    { connect: async () => undefined } as unknown as MongoClient,
    { command: ping } as unknown as Db,
    { apply, ensureIndexes: async () => undefined } as unknown as ScrapeResultsService,
    metrics as unknown as IngesterMetrics,
  );
  service.onApplicationBootstrap();
  return { service, calls, metrics, apply };
}

describe('IngesterService poll loop', () => {
  let service: IngesterService | undefined;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    for (const level of ['log', 'warn', 'error'] as const) {
      vi.spyOn(Logger.prototype, level).mockImplementation(() => undefined);
    }
  });

  afterEach(async () => {
    await service?.beforeApplicationShutdown(); // Also ends the wait between polls
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('deletes each message after applying it, and receives again at once until the queue is empty', async () => {
    const started = start([[playerCount('a'), playerCount('b')], [playerCount('c')]]);
    service = started.service;

    await vi.waitFor(() => expect(started.metrics.jobSucceeded).toHaveBeenCalledTimes(3));
    expect(started.calls).toEqual(['receive', 'delete a', 'delete b', 'receive', 'delete c', 'receive']);
    expect(started.metrics.message).toHaveBeenCalledTimes(3);
  });

  it('receives nothing while MongoDB is down, since every receive counts towards the dead-letter limit', async () => {
    const ping = vi.fn(async () => Promise.reject(new Error('down')));
    const started = start([[playerCount('a')]], { ping });
    service = started.service;

    await vi.waitFor(() => expect(Logger.prototype.warn).toHaveBeenCalled());
    expect(started.calls).toEqual([]);
    expect(started.metrics.jobSucceeded).not.toHaveBeenCalled();
  });

  it('leaves a message whose write fails, and those after it, on the queue', async () => {
    const apply = vi
      .fn(async () => 'applied')
      .mockResolvedValueOnce('applied')
      .mockRejectedValueOnce(new Error('down'));
    const started = start([[playerCount('a'), playerCount('b'), playerCount('c')]], { apply });
    service = started.service;

    await vi.waitFor(() => expect(Logger.prototype.error).toHaveBeenCalled());
    expect(started.calls).toEqual(['receive', 'delete a']);
    expect(apply).toHaveBeenCalledTimes(2);
    expect(started.metrics.message).toHaveBeenLastCalledWith('playerCount', 'failed');
    expect(started.metrics.jobSucceeded).not.toHaveBeenCalled();
  });

  it("never deletes a message it can't read", async () => {
    const started = start([[playerCount('a', { v: 2 })]]);
    service = started.service;

    await vi.waitFor(() => expect(started.metrics.message).toHaveBeenCalledWith('unknown', 'failed'));
    expect(started.calls).toEqual(['receive']);
    expect(started.apply).not.toHaveBeenCalled();
  });

  it("doesn't take the messages received with a failing one to the dead-letter queue", async () => {
    const MAX_RECEIVES = 10; // The queue's redrive policy
    const queue = [playerCount('bad', { v: 2 }), ...[...'abcdefghi'].map((id) => playerCount(id))];
    const receives: Record<string, number> = {};
    const deadLetters: string[] = [];
    const deleted: string[] = [];
    const { service: idle } = start([]);
    await idle.beforeApplicationShutdown(); // Its cycles are run by hand below, on this queue
    vi.mocked(SQSClient.prototype.send).mockImplementation(async (command: unknown) => {
      if (command instanceof DeleteMessageCommand) {
        const id = command.input.ReceiptHandle!;
        deleted.push(id);
        queue.splice(
          queue.findIndex(({ MessageId }) => MessageId === id),
          1,
        );
      }
      if (command instanceof ReceiveMessageCommand) {
        const spent = queue.filter(({ MessageId }) => receives[MessageId] >= MAX_RECEIVES);
        for (const message of spent) deadLetters.push(queue.splice(queue.indexOf(message), 1)[0].MessageId);
        const Messages = queue.slice(0, command.input.MaxNumberOfMessages);
        for (const { MessageId } of Messages) receives[MessageId] = (receives[MessageId] ?? 0) + 1;
        return { Messages };
      }
      return {};
    });

    for (let i = 0; i < 25; i++) await idle['cycle']();

    expect(deadLetters).toEqual(['bad']);
    expect(deleted).toEqual([...'abcdefghi']);
    expect(Math.max(...deleted.map((id) => receives[id]))).toBe(2);
  });

  it('is alive between polls, and not once the loop made no progress for too long', async () => {
    const started = start([]);
    service = started.service;
    await vi.waitFor(() => expect(started.metrics.jobSucceeded).toHaveBeenCalled());

    expect(service.isAlive(Date.now() + POLL_INTERVAL_MS)).toBe(true);
    expect(service.isAlive(Date.now() + HEARTBEAT_MAX_AGE_MS)).toBe(false);
  });
});
