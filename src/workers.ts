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
 * A container's CPU quota, in whole CPUs: cgroup v2 writes `<quota> <period>` (or `max`),
 * v1 splits the two across files with -1 for none. Fractions round down — a process with 1.5
 * CPUs of quota keeps one worker busy, not two — and never below one.
 */
function quotaCpus(probe: MachineProbe): number | undefined {
  const v2 = probe.read('/sys/fs/cgroup/cpu.max')?.trim().split(/\s+/);
  if (v2 && v2[0] !== undefined && v2[0] !== 'max') {
    const quota = Number(v2[0]);
    const period = Number(v2[1] ?? 100_000);
    if (quota > 0 && period > 0) return Math.max(1, Math.floor(quota / period));
  }
  for (const dir of ['/sys/fs/cgroup/cpu', '/sys/fs/cgroup/cpu,cpuacct']) {
    const quota = Number(probe.read(`${dir}/cpu.cfs_quota_us`)?.trim());
    const period = Number(probe.read(`${dir}/cpu.cfs_period_us`)?.trim());
    if (quota > 0 && period > 0) return Math.max(1, Math.floor(quota / period));
  }
  return undefined;
}

/** A container's memory limit in bytes, read the same two ways; an unset limit reads as none. */
function cgroupMemory(probe: MachineProbe): number | undefined {
  for (const file of [
    '/sys/fs/cgroup/memory.max',
    '/sys/fs/cgroup/memory/memory.limit_in_bytes',
  ]) {
    const value = Number(probe.read(file)?.trim());
    if (Number.isFinite(value) && value > 0) return value;
  }
  return undefined;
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
export function passthroughSetsWorkers(args: readonly string[] | undefined): boolean {
  return (args ?? []).some((arg) => /^(--workers(=|$)|-j(\d|$))/.test(arg));
}
