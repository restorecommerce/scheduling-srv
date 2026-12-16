import { it, describe, beforeAll, afterAll, expect, vi } from 'vitest';
import { Job, Queue, Worker as BullWorker } from 'bullmq';
// creates jobs with the old key format
import { Queue as Queue58 } from 'bullmq-5.8';
import { createClient, RedisClientType } from 'redis';
import { OffsetStore } from '@restorecommerce/chassis-srv';
import { JobReadRequest } from '@restorecommerce/rc-grpc-clients/dist/generated-server/io/restorecommerce/job.js';
import { DeleteRequest } from '@restorecommerce/rc-grpc-clients/dist/generated-server/io/restorecommerce/resource_base.js';
import { Worker } from '../src/worker.js';
import { cfg } from './utils.js';

// TODO: remove with the BullMQ 6 upgrade, together with the bullmq-5.8 dependency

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
const CRON_JOB_ID = 'legacy-cron-job-id';
const EVERY_JOB_ID = 'legacy-every-job-id';
const OLD_KEY_CRON_JOB_ID = 'legacy-old-key-cron-job-id';
const OLD_KEY_EVERY_JOB_ID = 'legacy-old-key-every-job-id';
const ALL_JOB_IDS = [CRON_JOB_ID, EVERY_JOB_ID, OLD_KEY_CRON_JOB_ID, OLD_KEY_EVERY_JOB_ID];
const CRON = '0 0 1 * * *';
const OLD_KEY_CRON = '0 0 2 * * *';
const TZ = 'Europe/Berlin';
const EVERY = 3600000;
const OLD_KEY_EVERY = 2000;

describe('converting legacy repeatable jobs to job schedulers', () => {
  let worker: Worker;
  let legacyQueue: Queue;
  let oldKeyLegacyQueue: Queue58;
  let repeatIdClient: RedisClientType;
  let reccurTimeClient: RedisClientType;
  let queue: Queue;
  const legacy: Record<string, { repeatId: string; next: number }> = {};
  let overdueRun: number;

  // same as the old create()
  const seedLegacyRepeatable = async (seedQueue: Queue | Queue58, id: string, repeat: Record<string, unknown>) => {
    const options = { jobId: id, attempts: 1, priority: 25, repeat: { ...repeat, jobId: id } };
    const data = {
      payload: { type_url: '', value: JSON.stringify({ testValue: 'test-value' }) },
      meta: { created: new Date(), modified: new Date(), owners: [] as any[] },
    };
    const job = await (seedQueue as Queue).add(QUEUE_NAME, data, options as any);
    const [, repeatId, next] = job.id!.split(':');
    await repeatIdClient.set(repeatId, id);
    await repeatIdClient.set(id, JSON.stringify({ repeatId, options }));
    return { repeatId, next: Number(next) };
  };

  const mappingOf = async (id: string) => JSON.parse((await repeatIdClient.get(id))!);

  const schedulerOf = async (id: string) => (await queue.getJobScheduler((await mappingOf(id)).repeatId))!;

  const legacyEntries = async () => (await queue.getJobSchedulers())
    .filter(entry => !entry.template && entry.iterationCount === undefined);

  beforeAll(async () => {
    const redisUrl = cfg.get('redis:url');
    repeatIdClient = createClient({ url: redisUrl, database: cfg.get('redis:db-indexes:db-repeatJobId') });
    reccurTimeClient = createClient({ url: redisUrl, database: cfg.get('redis:db-indexes:db-reccurTime') });
    await repeatIdClient.connect();
    await reccurTimeClient.connect();

    const { hostname, port } = new URL(redisUrl);
    const connection = { host: hostname, port: Number(port), db: cfg.get('redis:db-indexes:db-jobStore') };
    legacyQueue = new Queue(QUEUE_NAME, { connection });
    oldKeyLegacyQueue = new Queue58(QUEUE_NAME, { connection });
    await legacyQueue.obliterate({ force: true });
    await reccurTimeClient.del(QUEUE_NAME);

    legacy[OLD_KEY_CRON_JOB_ID] = await seedLegacyRepeatable(oldKeyLegacyQueue, OLD_KEY_CRON_JOB_ID, { cron: OLD_KEY_CRON, tz: TZ });
    legacy[OLD_KEY_EVERY_JOB_ID] = await seedLegacyRepeatable(oldKeyLegacyQueue, OLD_KEY_EVERY_JOB_ID, { every: OLD_KEY_EVERY });
    const bullWorker = new BullWorker(QUEUE_NAME, async (): Promise<void> => undefined, { connection });
    await new Promise(resolve => bullWorker.once('completed', resolve));
    await bullWorker.close();
    overdueRun = (await legacyQueue.getJobSchedulers()).find(s => s.key.includes(OLD_KEY_EVERY_JOB_ID))!.next!;
    await new Promise(resolve => setTimeout(resolve, Math.max(0, overdueRun - Date.now() + 100)));

    // add these after the worker ran, it would convert them itself
    legacy[CRON_JOB_ID] = await seedLegacyRepeatable(legacyQueue, CRON_JOB_ID, { cron: CRON });
    legacy[EVERY_JOB_ID] = await seedLegacyRepeatable(legacyQueue, EVERY_JOB_ID, { every: EVERY });
    expect((await legacyQueue.getJobSchedulers()).filter(s => !s.template)).toHaveLength(4);
    expect((await legacyQueue.getJobSchedulers()).filter(s => s.key.includes(':'))).toHaveLength(2);

    // stop() doesn't cancel this timer, so it would run after Kafka is closed
    vi.spyOn(OffsetStore.prototype, 'updateTopicOffsets').mockResolvedValue();
    worker = new Worker();
    cfg.set('events:kafka:groupId', 'convert-repeatables');
    await worker.start(cfg);
    queue = worker.schedulingService.queuesList.find(q => q.name === QUEUE_NAME)!;
  }, 40000);

  afterAll(async () => {
    await legacyQueue?.obliterate({ force: true });
    await legacyQueue?.close();
    await oldKeyLegacyQueue?.close();
    await repeatIdClient?.quit();
    await reccurTimeClient?.quit();
    await worker?.stop();
  }, 20000);

  it('should replace every legacy repeatable job with a job scheduler', async () => {
    expect(await legacyEntries()).toHaveLength(0);
    const schedulers = await queue.getJobSchedulers();
    expect(schedulers).toHaveLength(4);
    for (const scheduler of schedulers) {
      expect(scheduler.key).not.toContain(':');
      expect(scheduler.template?.data?.payload?.value).toBe(JSON.stringify({ testValue: 'test-value' }));
      expect(scheduler.template?.opts?.attempts).toBe(1);
      expect(scheduler.template?.opts?.priority).toBe(25);
    }
  });

  it('should keep the schedule and the pending run time', async () => {
    const cronScheduler = await schedulerOf(CRON_JOB_ID);
    expect(cronScheduler.pattern).toBe(CRON);
    expect(cronScheduler.next).toBe(legacy[CRON_JOB_ID].next);

    const everyScheduler = await schedulerOf(EVERY_JOB_ID);
    expect(everyScheduler.every).toBe(EVERY);
    expect(everyScheduler.next).toBe(legacy[EVERY_JOB_ID].next);

    const oldKeyCronScheduler = await schedulerOf(OLD_KEY_CRON_JOB_ID);
    expect(oldKeyCronScheduler.pattern).toBe(OLD_KEY_CRON);
    expect(oldKeyCronScheduler.tz).toBe(TZ);
    expect(oldKeyCronScheduler.next).toBe(legacy[OLD_KEY_CRON_JOB_ID].next);

    const oldKeyEveryScheduler = await schedulerOf(OLD_KEY_EVERY_JOB_ID);
    expect(oldKeyEveryScheduler.every).toBe(OLD_KEY_EVERY);
    expect(oldKeyEveryScheduler.next).toBeGreaterThan(overdueRun);
    expect(oldKeyEveryScheduler.next! % OLD_KEY_EVERY).toBe(0);
    expect(await queue.getJob(`repeat:${oldKeyEveryScheduler.key}:${oldKeyEveryScheduler.next}`)).toBeTruthy();
  });

  it('should run an overdue run once', async () => {
    const scheduler = await schedulerOf(OLD_KEY_EVERY_JOB_ID);
    const overdueJob = (await queue.getJob(`${scheduler.key}-${overdueRun}`))!;
    expect(overdueJob.data.payload.value).toBe(JSON.stringify({ testValue: 'test-value' }));
    expect(overdueJob.opts.repeat).toBeUndefined();
    expect(overdueJob.opts.attempts).toBe(1);
  });

  it('should map the SCS job ids to the new schedulers and drop the legacy keys', async () => {
    for (const id of ALL_JOB_IDS) {
      const mapping = await mappingOf(id);
      expect(mapping.repeatId).not.toBe(legacy[id].repeatId);
      expect(mapping.options.repeat.jobId).toBe(id);
      expect(await repeatIdClient.get(mapping.repeatId)).toBe(id);
      expect(await repeatIdClient.get(legacy[id].repeatId)).toBeNull();
    }
  });

  it('should read converted jobs by their SCS job id', async () => {
    const result = await worker.schedulingService.read(JobReadRequest.fromPartial({
      filter: { job_ids: ALL_JOB_IDS },
      subject: {}
    }), {});
    expect(result.operation_status!.code).toBe(200);
    expect(result.items).toHaveLength(4);
    const byId = Object.fromEntries(result.items!.map(item => [item.payload!.id, item]));
    for (const id of ALL_JOB_IDS) {
      expect(byId[id].status.code).toBe(200);
      expect(byId[id].payload.options.repeat.jobId).toBe(id);
    }
    expect(byId[CRON_JOB_ID].payload.options.repeat.cron).toBe(CRON);
    expect(byId[EVERY_JOB_ID].payload.options.repeat.every).toBe(EVERY);
    expect(byId[OLD_KEY_CRON_JOB_ID].payload.options.repeat.cron).toBe(OLD_KEY_CRON);
    expect(byId[OLD_KEY_CRON_JOB_ID].payload.options.repeat.tz).toBe(TZ);
    expect(byId[OLD_KEY_EVERY_JOB_ID].payload.options.repeat.every).toBe(OLD_KEY_EVERY);
  });

  it('should not change anything when run again', async () => {
    const before = (await queue.getJobSchedulers()).map(s => s.key).sort();
    await (worker.schedulingService as any).convertLegacyRepeatables();
    const after = (await queue.getJobSchedulers()).map(s => s.key).sort();
    expect(after).toEqual(before);
  });

  it('should not add a second job scheduler when a conversion was interrupted', async () => {
    const before = (await queue.getJobSchedulers()).map(s => s.key).sort();
    await seedLegacyRepeatable(legacyQueue, CRON_JOB_ID, { cron: CRON });
    expect(await legacyEntries()).toHaveLength(1);

    await (worker.schedulingService as any).convertLegacyRepeatables();
    expect(await legacyEntries()).toHaveLength(0);
    expect((await queue.getJobSchedulers()).map(s => s.key).sort()).toEqual(before);
    const mapping = await mappingOf(CRON_JOB_ID);
    expect(before).toContain(mapping.repeatId);
    expect(await repeatIdClient.get(mapping.repeatId)).toBe(CRON_JOB_ID);
  });

  it('should complete a conversion that was interrupted after the legacy job was stopped', async () => {
    const before = (await queue.getJobSchedulers()).map(s => s.key).sort();
    const { repeatId } = await seedLegacyRepeatable(oldKeyLegacyQueue, OLD_KEY_CRON_JOB_ID, { cron: OLD_KEY_CRON, tz: TZ });
    const [entry] = await legacyEntries();
    const pendingJobs = (await queue.getDelayed()).filter(job => job.repeatJobKey === entry.key);
    expect(pendingJobs).toHaveLength(1);
    await pendingJobs[0].remove();

    await (worker.schedulingService as any).convertLegacyRepeatables();
    expect(await legacyEntries()).toHaveLength(0);
    expect((await queue.getJobSchedulers()).map(s => s.key).sort()).toEqual(before);
    const mapping = await mappingOf(OLD_KEY_CRON_JOB_ID);
    expect(before).toContain(mapping.repeatId);
    expect(await repeatIdClient.get(repeatId)).toBeNull();
  });

  it('should keep an old-key job whose pending run a worker has just taken, and convert it on the next start', async () => {
    const before = (await queue.getJobSchedulers()).map(s => s.key).sort();
    const { repeatId } = await seedLegacyRepeatable(oldKeyLegacyQueue, OLD_KEY_CRON_JOB_ID, { cron: OLD_KEY_CRON, tz: TZ });
    const [entry] = await legacyEntries();
    const remove = vi.spyOn(Job.prototype, 'remove').mockRejectedValueOnce(new Error('Job is locked'));
    await (worker.schedulingService as any).convertLegacyRepeatables();
    remove.mockRestore();

    expect((await legacyEntries()).map(e => e.key)).toEqual([entry.key]);
    expect((await mappingOf(OLD_KEY_CRON_JOB_ID)).repeatId).toBe(repeatId);
    expect((await queue.getJobSchedulers()).filter(s => s.template)).toHaveLength(before.length - 1);

    await (worker.schedulingService as any).convertLegacyRepeatables();
    expect(await legacyEntries()).toHaveLength(0);
    expect((await queue.getJobSchedulers()).map(s => s.key).sort()).toEqual(before);
  });

  it('should not convert an old-key job whose run a worker has just finished', async () => {
    const { connection } = legacyQueue.opts;
    const raceQueue = new Queue('convert-repeatables-finished', { connection });
    const oldKeyRaceQueue = new Queue58(raceQueue.name, { connection: connection as any });
    try {
      await raceQueue.obliterate({ force: true });
      const jobId = 'legacy-finished-job-id';
      const { repeatId } = await seedLegacyRepeatable(oldKeyRaceQueue, jobId, { every: 1000 });
      const [entry] = await raceQueue.getJobSchedulers();
      const pendingJobs = await raceQueue.getDelayed();
      const bullWorker = new BullWorker(raceQueue.name, async (): Promise<void> => undefined, { connection });
      await new Promise(resolve => bullWorker.once('completed', resolve));
      await bullWorker.close();

      await expect((worker.schedulingService as any).convertLegacyRepeatable(raceQueue, entry, pendingJobs))
        .rejects.toThrow('was just finished by a worker');
      expect((await raceQueue.getJobSchedulers()).map(s => s.key)).toEqual([entry.key]);
      const open = await raceQueue.getJobs(['delayed', 'prioritized', 'waiting']);
      expect(open).toHaveLength(1);
      await repeatIdClient.del([jobId, repeatId]);
    } finally {
      await raceQueue.obliterate({ force: true });
      await raceQueue.close();
      await oldKeyRaceQueue.close();
    }
  });

  it('should convert the other jobs of a queue that has a broken entry', async () => {
    const client: any = await queue.client;
    const brokenKey = 'a'.repeat(32);
    await client.zadd(queue.toKey('repeat'), Date.now(), brokenKey);
    try {
      await seedLegacyRepeatable(legacyQueue, CRON_JOB_ID, { cron: CRON });
      await (worker.schedulingService as any).convertLegacyRepeatables();
      const entries = (await queue.getJobSchedulers()).filter(Boolean);
      expect(entries.filter(entry => !entry.template)).toHaveLength(0);
    } finally {
      await client.zrem(queue.toKey('repeat'), brokenKey);
    }
  });

  it('should neither repeat nor continue a hashed-key run that a worker takes during the conversion', async () => {
    const jobId = 'legacy-race-job-id';
    const { connection } = legacyQueue.opts;
    const raceQueue = new Queue('convert-repeatables-race', { connection });
    const bullWorker = new BullWorker(raceQueue.name, null, { connection, autorun: false });
    try {
      await raceQueue.obliterate({ force: true });
      const { next } = await seedLegacyRepeatable(raceQueue, jobId, { every: 1000 });
      await new Promise(resolve => setTimeout(resolve, Math.max(0, next - Date.now() + 50)));
      const [entry] = await raceQueue.getJobSchedulers();
      const pendingJobs = await raceQueue.getDelayed();
      const running = (await bullWorker.getNextJob('token'))!;
      expect(running.id).toBe(pendingJobs[0].id);

      await (worker.schedulingService as any).convertLegacyRepeatable(raceQueue, entry, pendingJobs);
      await running.moveToCompleted(undefined, 'token', false);

      const schedulers = await raceQueue.getJobSchedulers();
      expect(schedulers.map(s => s.key)).toEqual([(await mappingOf(jobId)).repeatId]);
      expect(schedulers[0].key).not.toBe(entry.key);
      const open = await raceQueue.getJobs(['delayed', 'prioritized', 'waiting', 'active']);
      expect(open.map(job => job.repeatJobKey)).toEqual([schedulers[0].key]);
      await repeatIdClient.del([jobId, schedulers[0].key]);
    } finally {
      await bullWorker.close();
      await raceQueue.obliterate({ force: true });
      await raceQueue.close();
    }
  });

  it('should delete converted jobs by their SCS job id', async () => {
    const result = await worker.schedulingService.delete(DeleteRequest.fromPartial({
      ids: ALL_JOB_IDS,
      subject: {}
    }), {});
    expect(result.operation_status!.code).toBe(200);
    expect(await queue.getJobSchedulers()).toHaveLength(0);
    expect(await queue.getDelayedCount()).toBe(0);
  });
});
