import { it, describe, beforeAll, afterAll, expect, vi } from 'vitest';
import { Queue, Worker as BullWorker } from 'bullmq';
import { createClient, RedisClientType } from 'redis';
import { OffsetStore } from '@restorecommerce/chassis-srv';
import { JobList, JobReadRequest } from '@restorecommerce/rc-grpc-clients/dist/generated-server/io/restorecommerce/job.js';
import { Worker } from '../src/worker.js';
import { marshallProtobufAny } from '../src/utilts.js';
import { cfg } from './utils.js';

vi.mock('../src/utilts.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../src/utilts.js')>();
  const { Response_Decision } = await import(
    '@restorecommerce/rc-grpc-clients/dist/generated-server/io/restorecommerce/access_control.js'
  );
  return {
    ...original,
    checkAccessRequest: async () => ({
      decision: Response_Decision.PERMIT,
      operation_status: { code: 200, message: 'success' },
    }),
  };
});

const QUEUE_NAME = 'test-job';
const DAY = 24 * 3600 * 1000;

const recurringJob = (id: string, repeat: Record<string, unknown>) => ({
  id,
  type: 'test-job',
  queue_name: QUEUE_NAME,
  data: { payload: marshallProtobufAny({ testValue: 'test-value' }) },
  options: { attempts: 1, repeat },
});

describe('recurring jobs as job schedulers', () => {
  let worker: Worker;
  let queue: Queue;
  let repeatIdClient: RedisClientType;
  const ids = [
    'tz-cron-job-id', 'start-every-job-id', 'slot-every-job-id', 'twice-created-job-id', 'ended-job-id', 'cron-and-every-job-id',
    'recreated-job-id', 'delete-scheduled-job-id', 'cleared-job-id', 'empty-fields-job-id'
  ];

  const schedulerOf = async (id: string) => {
    const mapping = JSON.parse(await repeatIdClient.get(id) as string);
    return (await queue.getJobScheduler(mapping.repeatId))!;
  };

  beforeAll(async () => {
    repeatIdClient = createClient({
      url: cfg.get('redis:url'),
      database: cfg.get('redis:db-indexes:db-repeatJobId'),
    });
    await repeatIdClient.connect();
    await repeatIdClient.del(ids);

    // its 5s timer outlives worker.stop()
    vi.spyOn(OffsetStore.prototype, 'updateTopicOffsets').mockResolvedValue();
    worker = new Worker();
    cfg.set('events:kafka:groupId', 'job-schedulers');
    await worker.start(cfg);
    queue = worker.schedulingService.queuesList.find(q => q.name === QUEUE_NAME)!;
    await queue.obliterate({ force: true });
  }, 40000);

  afterAll(async () => {
    await queue?.obliterate({ force: true });
    await repeatIdClient?.del(ids);
    await repeatIdClient?.close();
    await worker?.stop();
  }, 20000);

  it('should pass cron, time zone, start and end date to the scheduler', async () => {
    const startDate = new Date(Date.now() + DAY).toISOString();
    const endDate = new Date(Date.now() + 30 * DAY).toISOString();
    const result = await worker.schedulingService.create(JobList.fromPartial({
      items: [recurringJob('tz-cron-job-id', { cron: '0 30 8 * * *', tz: 'Europe/Berlin', startDate, endDate })],
      subject: {},
    }));
    expect(result.items![0]!.status!.code).toBe(200);

    const scheduler = await schedulerOf('tz-cron-job-id');
    expect(scheduler.pattern).toBe('0 30 8 * * *');
    expect(scheduler.tz).toBe('Europe/Berlin');
    expect(scheduler.startDate).toBe(Date.parse(startDate));
    expect(scheduler.endDate).toBe(Date.parse(endDate));
    expect(scheduler.next).toBeGreaterThanOrEqual(Date.parse(startDate));

    const read = await worker.schedulingService.read(JobReadRequest.fromPartial({
      filter: { job_ids: ['tz-cron-job-id'] }, subject: {},
    }), {});
    const repeat = read.items![0]!.payload!.options!.repeat!;
    expect(repeat.cron).toBe('0 30 8 * * *');
    expect(repeat.tz).toBe('Europe/Berlin');
    expect(repeat.startDate).toBe(startDate);
    expect(repeat.endDate).toBe(endDate);
  });

  it('should ignore the start date of an `every` job, as before', async () => {
    const startDate = new Date(Date.now() + DAY).toISOString();
    const result = await worker.schedulingService.create(JobList.fromPartial({
      items: [recurringJob('start-every-job-id', { every: 60000, startDate })],
      subject: {},
    }));
    expect(result.items![0]!.status!.code).toBe(200);
    expect(result.items![0]!.payload!.options!.repeat!.startDate).toBeUndefined();
    expect((await schedulerOf('start-every-job-id')).next).toBeLessThanOrEqual(Date.now() + 60000);
  });

  it('should run an `every` job at multiples of the interval, as before', async () => {
    const every = 60000;
    const createdAt = Date.now();
    const result = await worker.schedulingService.create(JobList.fromPartial({
      items: [recurringJob('slot-every-job-id', { every })],
      subject: {},
    }));
    const createdBy = Date.now();
    expect(result.items![0]!.status!.code).toBe(200);
    const nextSlot = (millis: number) => Math.floor(millis / every) * every + every;
    expect([nextSlot(createdAt), nextSlot(createdBy)]).toContain((await schedulerOf('slot-every-job-id')).next);
  });

  it('should ignore repeat fields that are sent empty', async () => {
    const result = await worker.schedulingService.create(JobList.fromPartial({
      items: [recurringJob('empty-fields-job-id', { cron: '0 0 3 1 1 *', every: 0, tz: '', startDate: '', endDate: '' })],
      subject: {},
    }));
    expect(result.items![0]!.status!.code).toBe(200);

    const scheduler = await schedulerOf('empty-fields-job-id');
    expect(scheduler.pattern).toBe('0 0 3 1 1 *');
    expect(scheduler.every).toBeUndefined();
    expect(scheduler.tz).toBeUndefined();
    expect(scheduler.next).toBeGreaterThan(Date.now() + 60000);
  });

  it('should add one job scheduler when the same job is created twice at once', async () => {
    const before = (await queue.getJobSchedulers()).length;
    const create = () => worker.schedulingService.create(JobList.fromPartial({
      items: [recurringJob('twice-created-job-id', { cron: '0 0 3 * * *' })],
      subject: {},
    }));
    await Promise.all([create(), create()]);
    expect(await queue.getJobSchedulers()).toHaveLength(before + 1);
  });

  it('should reject a recurring job whose end date has passed', async () => {
    const result = await worker.schedulingService.create(JobList.fromPartial({
      items: [recurringJob('ended-job-id', { cron: '0 0 1 * * *', endDate: new Date(Date.now() - DAY).toISOString() })],
      subject: {},
    }));
    expect(result.items![0]!.status!.code).toBe(400);
    expect(result.items![0]!.status!.message).toBe('End date must be greater than current timestamp');
    expect(result.operation_status!.code).toBe(207);
    expect(await repeatIdClient.get('ended-job-id')).toBeNull();
  });

  it('should create a recurring job again after its end date', async () => {
    const create = (repeat: Record<string, unknown>) => worker.schedulingService.create(JobList.fromPartial({
      items: [recurringJob('recreated-job-id', repeat)],
      subject: {},
    }));
    const created = await create({ every: 1000, endDate: new Date(Date.now() + 2500).toISOString() });
    expect(created.items![0]!.status!.code).toBe(200);
    const { key } = await schedulerOf('recreated-job-id');

    const bullWorker = new BullWorker(QUEUE_NAME, async (): Promise<void> => undefined, { connection: queue.opts.connection });
    try {
      await vi.waitFor(async () => {
        const lastRun = await queue.getJob(`repeat:${key}:${(await queue.getJobScheduler(key))!.next}`);
        expect(lastRun!.finishedOn).toBeDefined();
      }, { timeout: 8000, interval: 100 });
    } finally {
      await bullWorker.close();
    }

    const recreated = await create({ cron: '0 0 4 * * *' });
    expect(recreated.items![0]!.status!.code).toBe(200);
    expect((await schedulerOf('recreated-job-id')).pattern).toBe('0 0 4 * * *');
  }, 15000);

  it('should reject a recurring job with both cron and every', async () => {
    const result = await worker.schedulingService.create(JobList.fromPartial({
      items: [recurringJob('cron-and-every-job-id', { cron: '0 0 1 * * *', every: 60000 })],
      subject: {},
    }));
    expect(result.items![0]!.status!.code).toBe(400);
    expect(result.items![0]!.status!.message).toBe('Both .pattern and .every options are defined for this repeatable job');
    expect(result.operation_status!.code).toBe(207);
  });

  it('should remove the scheduler on delete_scheduled, even when the job is already removed', async () => {
    const result = await worker.schedulingService.create(JobList.fromPartial({
      items: [recurringJob('delete-scheduled-job-id', { cron: '0 0 6 * * *' })],
      subject: {},
    }));
    expect(result.items![0]!.status!.code).toBe(200);
    const { key } = await schedulerOf('delete-scheduled-job-id');

    // id of an already removed run
    const jobTopic = await worker.events.topic(cfg.get('events:kafka:topics:jobs:topic'));
    await jobTopic.emit('jobDone', { id: `repeat:${key}:1`, type: QUEUE_NAME, delete_scheduled: true });
    await vi.waitFor(async () => {
      expect(await queue.getJobScheduler(key)).toBeUndefined();
    }, { timeout: 8000, interval: 100 });
  }, 15000);

  it('should log an error, not crash, when removing the scheduler fails', async () => {
    const remove = vi.spyOn(Queue.prototype, 'removeJobScheduler').mockRejectedValueOnce(new Error('Redis is down'));
    const logError = vi.spyOn(worker.logger, 'error');
    try {
      const jobTopic = await worker.events.topic(cfg.get('events:kafka:topics:jobs:topic'));
      await jobTopic.emit('jobDone', { id: 'repeat:failing-scheduler:1', type: QUEUE_NAME, delete_scheduled: true });
      await vi.waitFor(() => {
        expect(logError).toHaveBeenCalledWith('Error removing the scheduler of job repeat:failing-scheduler:1', expect.anything());
      }, { timeout: 8000, interval: 100 });
    } finally {
      remove.mockRestore();
      logError.mockRestore();
    }
  }, 15000);

  it('should remove recurring jobs on clear', async () => {
    const result = await worker.schedulingService.create(JobList.fromPartial({
      items: [recurringJob('cleared-job-id', { cron: '0 0 5 * * *' })],
      subject: {},
    }));
    expect(result.items![0]!.status!.code).toBe(200);

    await worker.schedulingService.clear();
    expect(await queue.getJobSchedulers()).toHaveLength(0);
    expect(await queue.getJobs(['delayed'])).toHaveLength(0);
  });
});
