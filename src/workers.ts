import { readFileSync } from 'node:fs';
import os from 'node:os';

import { formatBytes } from './config.ts';

/**
 * Memory one worker is given before another is started. A worker is a browser with its
 * renderer and a test process; on a component-library Storybook each added worker held about
 * 1 GiB, and the rest is room for the runner, the server and a heavier story
 * (docs/decisions.md, D-052).
 */
export const MEMORY_PER_WORKER = 1.5 * 1024 ** 3;

/** What this process may use, as opposed to what the machine it runs on has. */
export interface MachineLimits {
  /** Whole CPUs the process may run on at once: its affinity and any CPU quota applied. */
  cpus: number;
  /** CPUs the host reports, whatever the process may use of them. */
  hostCpus: number;
  /** Memory the process may use, in bytes: a cgroup limit when one is set, else the machine's. */
  memory: number;
}

/** The machine as the limits are read from it; replaced in tests. */
export interface MachineProbe {
  hostCpus(): number;
  /** CPUs the OS lets this process use; absent on Node versions that cannot say. */
  availableParallelism?(): number;
  totalMemory(): number;
  /** The cgroup memory limit Node itself reads; 0 or absent when it has none. */
  constrainedMemory?(): number | undefined;
  /** A file's text, or undefined when it cannot be read. */
  read(file: string): string | undefined;
}

const systemProbe: MachineProbe = {
  hostCpus: () => os.cpus().length,
  ...(typeof os.availableParallelism === 'function'
    ? { availableParallelism: () => os.availableParallelism() }
    : {}),
  totalMemory: () => os.totalmem(),
  ...(typeof process.constrainedMemory === 'function'
    ? { constrainedMemory: () => process.constrainedMemory() }
    : {}),
  read: (file) => {
    try {
      return readFileSync(file, 'utf8');
    } catch {
      return undefined;
    }
  },
};

/**
 * The cgroups this process sits in, as `/proc/self/cgroup` names them: the v2 path, and the v1
 * path of each controller. A container with its own cgroup namespace sees itself at `/`.
 */
function ownCgroups(probe: MachineProbe): { v2?: string; v1: Map<string, string> } {
  const own: { v2?: string; v1: Map<string, string> } = { v1: new Map() };
  for (const line of (probe.read('/proc/self/cgroup') ?? '').split('\n')) {
    const match = /^\d+:([^:]*):(\/.*)$/.exec(line.trim());
    if (!match) continue;
    const [, controllers = '', cgroup = '/'] = match;
    if (controllers === '') own.v2 = cgroup;
    else for (const controller of controllers.split(',')) own.v1.set(controller, cgroup);
  }
  return own;
}

/**
 * The folders a limit on this process can sit in: its own cgroup under the mount, then each
 * ancestor up to the mount itself. A limit set on a parent applies to every group below it, and
 * the mount alone is all a container with its own cgroup namespace has.
 */
function cgroupChain(mount: string, cgroup: string | undefined): string[] {
  const parts = (cgroup ?? '/').split('/').filter((part) => part !== '' && part !== '.');
  if (parts.includes('..')) return [mount];
  const chain: string[] = [];
  for (let depth = parts.length; depth >= 0; depth -= 1) {
    chain.push([mount, ...parts.slice(0, depth)].join('/'));
  }
  return chain;
}

/** The smallest of the values found, or undefined when none was. */
function lowest(values: (number | undefined)[]): number | undefined {
  const found = values.filter((value): value is number => value !== undefined);
  return found.length > 0 ? Math.min(...found) : undefined;
}

/**
 * A CPU quota on this process, in whole CPUs: cgroup v2 writes `<quota> <period>` (or `max`),
 * v1 splits the two across files with -1 for none. The tightest quota on the process's cgroup
 * or any ancestor applies. Fractions round down — a process with 1.5 CPUs of quota keeps one
 * worker busy, not two — and never below one.
 */
function quotaCpus(probe: MachineProbe): number | undefined {
  const own = ownCgroups(probe);
  const v2 = cgroupChain('/sys/fs/cgroup', own.v2).map((dir) => {
    const [quota, period = '100000'] = probe.read(`${dir}/cpu.max`)?.trim().split(/\s+/) ?? [];
    if (quota === undefined || quota === 'max') return undefined;
    return Number(quota) > 0 && Number(period) > 0 ? Number(quota) / Number(period) : undefined;
  });
  const v1 = ['/sys/fs/cgroup/cpu', '/sys/fs/cgroup/cpu,cpuacct'].flatMap((mount) =>
    cgroupChain(mount, own.v1.get('cpu')).map((dir) => {
      const quota = Number(probe.read(`${dir}/cpu.cfs_quota_us`)?.trim());
      const period = Number(probe.read(`${dir}/cpu.cfs_period_us`)?.trim());
      return quota > 0 && period > 0 ? quota / period : undefined;
    }),
  );
  const cpus = lowest([...v2, ...v1]);
  return cpus === undefined ? undefined : Math.max(1, Math.floor(cpus));
}

/**
 * v1's `memory.limit_in_bytes` prints the page-counter maximum, a number larger than any
 * machine's memory, when no limit is set; a value this large is unset, not a limit. `max`, the
 * v2 wording, parses to NaN and needs no bound of its own.
 */
const UNSET_MEMORY_ABOVE = 2 ** 52;

/** A memory limit on this process in bytes, read the same two ways; unset reads as none. */
function cgroupMemory(probe: MachineProbe): number | undefined {
  const own = ownCgroups(probe);
  const read = (file: string): number | undefined => {
    const value = Number(probe.read(file)?.trim());
    return Number.isFinite(value) && value > 0 && value < UNSET_MEMORY_ABOVE ? value : undefined;
  };
  return lowest([
    ...cgroupChain('/sys/fs/cgroup', own.v2).map((dir) => read(`${dir}/memory.max`)),
    ...cgroupChain('/sys/fs/cgroup/memory', own.v1.get('memory')).map((dir) =>
      read(`${dir}/memory.limit_in_bytes`),
    ),
  ]);
}

/**
 * The CPUs and memory this process may really use. A container limited to two CPUs still
 * reports every CPU of its host through `os.cpus()`, which is what a runner sizing itself from
 * that count reads; affinity, a CPU quota and a memory limit are each read here instead.
 */
export function machineLimits(probe: MachineProbe = systemProbe): MachineLimits {
  const hostCpus = Math.max(1, probe.hostCpus());
  // Node reports affinity from 18.14; before that only a quota narrows the host's count.
  const affinity = probe.availableParallelism?.() ?? hostCpus;
  const quota = quotaCpus(probe);
  const cpus = Math.max(1, Math.min(affinity, quota ?? affinity));

  const total = probe.totalMemory();
  const limits = [probe.constrainedMemory?.(), cgroupMemory(probe)].filter(
    (value): value is number => typeof value === 'number' && value > 0 && value < total,
  );
  const memory = Math.min(total, ...limits);
  return { cpus, hostCpus, memory };
}

export interface WorkerChoice {
  workers: number;
  /** Why this many, in the words the run header and `doctor` print. */
  reason: string;
}

const cpuCount = (count: number): string => `${count} ${count === 1 ? 'CPU' : 'CPUs'}`;

const memoryText = (bytes: number): string =>
  bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(1).replace(/\.0$/, '')} GB` : formatBytes(bytes);

/**
 * How many workers a run starts. A count in the config is used as written; a percentage is
 * taken of the CPUs the process may use, not of the host's. With neither, one worker per
 * available CPU — a capture is CPU work in a browser and a test process, so a second worker on
 * one CPU only queues behind the first — and no more than the memory holds (docs/decisions.md,
 * D-052).
 */
export function chooseWorkers(
  configured: number | string | undefined,
  limits: MachineLimits,
): WorkerChoice {
  const host = limits.hostCpus > limits.cpus ? `, ${limits.hostCpus} on the host` : '';
  if (typeof configured === 'number') return { workers: configured, reason: 'set in the config' };
  if (typeof configured === 'string') {
    const percent = Number.parseInt(configured, 10);
    return {
      workers: Math.max(1, Math.floor((limits.cpus * percent) / 100)),
      reason: `${configured} of ${limits.cpus} available ${limits.cpus === 1 ? 'CPU' : 'CPUs'}, set in the config`,
    };
  }
  const byMemory = Math.max(1, Math.floor(limits.memory / MEMORY_PER_WORKER));
  if (byMemory < limits.cpus) {
    return {
      workers: byMemory,
      reason: `${memoryText(limits.memory)} of memory for ${cpuCount(limits.cpus)}`,
    };
  }
  return { workers: limits.cpus, reason: `${cpuCount(limits.cpus)} available${host}` };
}

/** Whether Playwright arguments passed through after `--` already set the worker count. */
/** Whether Playwright's `--debug`, which runs one worker whatever else is set, was passed through. */
export function passthroughDebugs(args: readonly string[] | undefined): boolean {
  return (args ?? []).includes('--debug') && !(args ?? []).includes('--ui');
}

export function passthroughSetsWorkers(args: readonly string[] | undefined): boolean {
  return (args ?? []).some((arg) => /^(--workers(=|$)|-j(\d|$))/.test(arg));
}
