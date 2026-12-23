import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  chooseWorkers,
  machineLimits,
  MEMORY_PER_WORKER,
  passthroughDebugs,
  passthroughSetsWorkers,
  type MachineProbe,
} from '../src/workers.ts';

const GiB = 1024 ** 3;

/** A machine with `hostCpus` CPUs and `total` memory, and whatever cgroup files are given. */
function probe(
  over: Partial<MachineProbe> & { files?: Record<string, string> } = {},
): MachineProbe {
  const { files = {}, ...rest } = over;
  return {
    hostCpus: () => 10,
    totalMemory: () => 24 * GiB,
    read: (file) => files[file],
    ...rest,
  };
}

describe('machineLimits', () => {
  it('takes the host’s CPUs and memory when nothing limits the process', () => {
    assert.deepEqual(machineLimits(probe()), { cpus: 10, hostCpus: 10, memory: 24 * GiB });
  });

  it('reads the CPUs the process may run on, not the host’s count', () => {
    const limits = machineLimits(probe({ availableParallelism: () => 2 }));
    assert.equal(limits.cpus, 2);
    assert.equal(limits.hostCpus, 10);
  });

  it('applies a cgroup v2 CPU quota, rounded down and never below one', () => {
    const quota = (text: string) =>
      machineLimits(probe({ files: { '/sys/fs/cgroup/cpu.max': text } })).cpus;
    assert.equal(quota('200000 100000\n'), 2);
    assert.equal(quota('150000 100000'), 1);
    assert.equal(quota('50000 100000'), 1);
    assert.equal(quota('max 100000'), 10);
  });

  it('applies a cgroup v1 CPU quota, where -1 means none', () => {
    const v1 = (quota: string) =>
      machineLimits(
        probe({
          files: {
            '/sys/fs/cgroup/cpu/cpu.cfs_quota_us': quota,
            '/sys/fs/cgroup/cpu/cpu.cfs_period_us': '100000',
          },
        }),
      ).cpus;
    assert.equal(v1('300000'), 3);
    assert.equal(v1('-1'), 10);
  });

  it('keeps the smaller of the affinity and the quota', () => {
    const limits = machineLimits(
      probe({
        availableParallelism: () => 2,
        files: { '/sys/fs/cgroup/cpu.max': '400000 100000' },
      }),
    );
    assert.equal(limits.cpus, 2);
  });

  it('reads a memory limit from the cgroup or from Node, and ignores an unset one', () => {
    assert.equal(
      machineLimits(probe({ files: { '/sys/fs/cgroup/memory.max': `${4 * GiB}` } })).memory,
      4 * GiB,
    );
    assert.equal(machineLimits(probe({ files: { '/sys/fs/cgroup/memory.max': 'max' } })).memory, 24 * GiB);
    // cgroup v1 writes a near-2^63 number for "no limit".
    assert.equal(
      machineLimits(
        probe({ files: { '/sys/fs/cgroup/memory/memory.limit_in_bytes': '9223372036854771712' } }),
      ).memory,
      24 * GiB,
    );
    assert.equal(machineLimits(probe({ constrainedMemory: () => 2 * GiB })).memory, 2 * GiB);
    assert.equal(machineLimits(probe({ constrainedMemory: () => 0 })).memory, 24 * GiB);
  });

  it('reads the limits of the process’s own cgroup below the mount, not the mount alone', () => {
    // No cgroup namespace: the mount is the whole tree, and this process sits in a scope.
    const limits = machineLimits(
      probe({
        files: {
          '/proc/self/cgroup': '0::/user.slice/review.scope\n',
          '/sys/fs/cgroup/user.slice/review.scope/cpu.max': '200000 100000',
          '/sys/fs/cgroup/user.slice/review.scope/memory.max': `${3 * GiB}`,
        },
      }),
    );
    assert.equal(limits.cpus, 2);
    assert.equal(limits.memory, 3 * GiB);
  });

  it('keeps the tightest limit on the cgroup or any ancestor', () => {
    const limits = machineLimits(
      probe({
        files: {
          '/proc/self/cgroup': '0::/ci.slice/job.scope',
          '/sys/fs/cgroup/ci.slice/job.scope/cpu.max': 'max 100000',
          '/sys/fs/cgroup/ci.slice/cpu.max': '300000 100000',
          '/sys/fs/cgroup/cpu.max': '800000 100000',
          '/sys/fs/cgroup/ci.slice/job.scope/memory.max': `${8 * GiB}`,
          '/sys/fs/cgroup/ci.slice/memory.max': `${5 * GiB}`,
        },
      }),
    );
    assert.equal(limits.cpus, 3);
    assert.equal(limits.memory, 5 * GiB);
  });

  it('follows a cgroup v1 controller’s own path the same way', () => {
    const limits = machineLimits(
      probe({
        files: {
          '/proc/self/cgroup': '4:memory:/build\n3:cpu,cpuacct:/build\n',
          '/sys/fs/cgroup/cpu,cpuacct/build/cpu.cfs_quota_us': '200000',
          '/sys/fs/cgroup/cpu,cpuacct/build/cpu.cfs_period_us': '100000',
          '/sys/fs/cgroup/memory/build/memory.limit_in_bytes': `${2 * GiB}`,
        },
      }),
    );
    assert.equal(limits.cpus, 2);
    assert.equal(limits.memory, 2 * GiB);
  });

  it('reads only the mount when the process’s cgroup path climbs out of it', () => {
    const limits = machineLimits(
      probe({
        files: {
          '/proc/self/cgroup': '0::/../elsewhere',
          '/sys/fs/cgroup/../elsewhere/cpu.max': '100000 100000',
          '/sys/fs/cgroup/cpu.max': '400000 100000',
        },
      }),
    );
    assert.equal(limits.cpus, 4);
  });
});

describe('chooseWorkers', () => {
  const limits = { cpus: 2, hostCpus: 10, memory: 4 * GiB };

  it('starts one worker per available CPU, and says the host has more', () => {
    assert.deepEqual(chooseWorkers(undefined, limits), {
      workers: 2,
      reason: '2 CPUs available, 10 on the host',
    });
    assert.deepEqual(chooseWorkers(undefined, { cpus: 1, hostCpus: 1, memory: 4 * GiB }), {
      workers: 1,
      reason: '1 CPU available',
    });
  });

  it('starts no more workers than the memory holds, and never fewer than one', () => {
    const many = { cpus: 8, hostCpus: 8, memory: 4 * GiB };
    assert.equal(chooseWorkers(undefined, many).workers, Math.floor((4 * GiB) / MEMORY_PER_WORKER));
    assert.match(chooseWorkers(undefined, many).reason, /^4 GB of memory for 8 CPUs$/);
    assert.equal(chooseWorkers(undefined, { cpus: 4, hostCpus: 4, memory: GiB / 2 }).workers, 1);
  });

  it('uses a configured count as written', () => {
    assert.deepEqual(chooseWorkers(6, limits), { workers: 6, reason: 'set in the config' });
  });

  it('takes a configured percentage of the CPUs the process may use', () => {
    assert.deepEqual(chooseWorkers('50%', limits), {
      workers: 1,
      reason: '50% of 2 available CPUs, set in the config',
    });
    assert.equal(chooseWorkers('10%', limits).workers, 1);
    assert.equal(chooseWorkers('100%', { ...limits, cpus: 6 }).workers, 6);
  });
});

describe('passthroughSetsWorkers', () => {
  it('recognises every spelling Playwright accepts', () => {
    assert.equal(passthroughSetsWorkers(['--workers=2']), true);
    assert.equal(passthroughSetsWorkers(['--workers', '2']), true);
    assert.equal(passthroughSetsWorkers(['-j', '2']), true);
    assert.equal(passthroughSetsWorkers(['-j2']), true);
  });

  it('ignores everything else', () => {
    assert.equal(passthroughSetsWorkers(undefined), false);
    assert.equal(passthroughSetsWorkers(['--headed', '--workers-file=x', '-x']), false);
  });
});

describe('passthroughDebugs', () => {
  it('sees Playwright’s --debug, which runs one worker, but not under --ui', () => {
    assert.equal(passthroughDebugs(['--debug']), true);
    assert.equal(passthroughDebugs(['--debug', '--ui']), false);
    assert.equal(passthroughDebugs(['--workers=4']), false);
    assert.equal(passthroughDebugs(undefined), false);
  });
});
