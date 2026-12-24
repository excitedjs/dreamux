import type { KoffiFunc } from 'koffi';
import { promisify } from 'node:util';
import { withWindowsOwnerOnlySecurityDescriptor } from './windows-security.js';

async function loadApi() {
  const { default: koffi } = await import('koffi');
  // Anonymous ABI descriptions keep this native owner independent of other DLL users.
  const basicLimits = koffi.struct({
    PerProcessUserTimeLimit: 'int64_t',
    PerJobUserTimeLimit: 'int64_t',
    LimitFlags: 'uint32_t',
    MinimumWorkingSetSize: 'size_t',
    MaximumWorkingSetSize: 'size_t',
    ActiveProcessLimit: 'uint32_t',
    Affinity: 'uintptr_t',
    PriorityClass: 'uint32_t',
    SchedulingClass: 'uint32_t',
  });
  const extendedLimits = koffi.struct({
    BasicLimitInformation: basicLimits,
    IoInfo: koffi.array('uint64_t', 6),
    ProcessMemoryLimit: 'size_t',
    JobMemoryLimit: 'size_t',
    PeakProcessMemoryUsed: 'size_t',
    PeakJobMemoryUsed: 'size_t',
  });
  const securityAttributes = koffi.struct({
    nLength: 'uint32_t',
    lpSecurityDescriptor: 'void *',
    bInheritHandle: 'int',
  });
  const kernel = koffi.load('kernel32.dll');
  const createJob = kernel.func('__stdcall', 'CreateJobObjectW', 'void *', [
    koffi.pointer(securityAttributes),
    'str16',
  ]) as KoffiFunc<(security: object, name: string | null) => bigint | null>;
  const openJob = kernel.func(
    'void * __stdcall OpenJobObjectW(uint32_t, int, const char16_t *)',
  ) as KoffiFunc<
    (access: number, inherit: number, name: string) => bigint | null
  >;
  const currentProcess = kernel.func(
    'void * __stdcall GetCurrentProcess()',
  ) as KoffiFunc<() => bigint>;
  const setInformation = kernel.func(
    '__stdcall',
    'SetInformationJobObject',
    'int',
    ['void *', 'int', koffi.pointer(extendedLimits), 'uint32_t'],
  ) as KoffiFunc<
    (job: bigint, kind: number, limits: object, size: number) => number
  >;
  const openProcess = kernel.func(
    'void * __stdcall OpenProcess(uint32_t, int, uint32_t)',
  ) as KoffiFunc<
    (access: number, inherit: number, pid: number) => bigint | null
  >;
  const assignProcess = kernel.func(
    'int __stdcall AssignProcessToJobObject(void *, void *)',
  ) as KoffiFunc<(job: bigint, process: bigint) => number>;
  const terminateJob = kernel.func(
    'int __stdcall TerminateJobObject(void *, uint32_t)',
  ) as KoffiFunc<(job: bigint, code: number) => number>;
  const queryInformation = kernel.func(
    'int __stdcall QueryInformationJobObject(void *, int, void *, uint32_t, void *)',
  ) as KoffiFunc<
    (
      job: bigint,
      kind: number,
      info: Buffer,
      size: number,
      returned: null,
    ) => number
  >;
  const isProcessInJob = kernel.func(
    'int __stdcall IsProcessInJob(void *, void *, _Out_ int *)',
  ) as KoffiFunc<(process: bigint, job: bigint, member: number[]) => number>;
  const wait = kernel.func(
    'uint32_t __stdcall WaitForSingleObject(void *, uint32_t)',
  ) as KoffiFunc<(process: bigint, timeout: number) => number>;
  const closeHandle = kernel.func(
    'int __stdcall CloseHandle(void *)',
  ) as KoffiFunc<(handle: bigint) => number>;
  const lastError = kernel.func(
    'uint32_t __stdcall GetLastError()',
  ) as KoffiFunc<() => number>;
  return {
    securityAttributesSize: koffi.sizeof(securityAttributes),
    extendedLimitsSize: koffi.sizeof(extendedLimits),
    pointerSize: koffi.sizeof('uintptr_t'),
    createJob,
    openJob,
    currentProcess,
    setInformation,
    openProcess,
    assignProcess,
    terminateJob,
    queryInformation,
    isProcessInJob,
    wait,
    closeHandle,
    lastError,
  };
}

let api: ReturnType<typeof loadApi> | undefined;
function native() {
  return (api ??= loadApi());
}

function checked(
  result: number | bigint | null,
  operation: string,
  code?: number,
): void {
  if (!result)
    throw new Error(
      `${operation} failed${code === undefined ? '' : ` (Windows error ${code})`}`,
    );
}

/** Launch-owned Windows process tree. Mutations use retained, owned process objects. */
export class WindowsJob {
  private root: bigint | null = null;

  private constructor(
    private job: bigint | null,
    private readonly api: Awaited<ReturnType<typeof loadApi>>,
  ) {}

  static async create(name?: string): Promise<WindowsJob> {
    return WindowsJob.createHandle(name, false);
  }

  /** Hold a service's existing Job, or reserve its name before startup can launch work. */
  static async acquire(name: string): Promise<WindowsJob> {
    return WindowsJob.createHandle(name, true);
  }

  private static async createHandle(
    name: string | undefined,
    acceptExisting: boolean,
  ): Promise<WindowsJob> {
    const api = await native();
    return withWindowsOwnerOnlySecurityDescriptor(async (descriptor) => {
      const handle = api.createJob(
        {
          nLength: api.securityAttributesSize,
          lpSecurityDescriptor: descriptor,
          bInheritHandle: 0,
        },
        name ?? null,
      );
      // Non-waiting handle acquisition keeps GetLastError on the same thread.
      // Assignment, mutation, queries and waiting use async native calls.
      const code = api.lastError();
      const existed = code === 183;
      checked(handle, 'CreateJobObjectW', code);
      if (name !== undefined && existed) {
        // Opening an existing Job must not alter its limits or security.
        if (acceptExisting) return new WindowsJob(handle, api);
        api.closeHandle(handle!);
        throw new Error(`Windows Job already exists: ${name}`);
      }
      const job = new WindowsJob(handle, api);
      try {
        checked(
          await promisify(api.setInformation.async)(
            handle!,
            9,
            { BasicLimitInformation: { LimitFlags: 0x2000 } },
            api.extendedLimitsSize,
          ),
          'SetInformationJobObject',
        );
      } catch (error) {
        job.close();
        throw error;
      }
      return job;
    });
  }

  static async open(
    name: string,
    access: 'query' | 'control' = 'control',
  ): Promise<WindowsJob | null> {
    const api = await native();
    const handle = api.openJob(
      access === 'query' ? 0x0004 : 0x0002 | 0x0004 | 0x0008,
      0,
      name,
    );
    const code = api.lastError();
    if (handle === null && code === 2) return null;
    checked(handle, 'OpenJobObjectW', code);
    return new WindowsJob(handle, api);
  }

  /** Service entrypoints call this before launching any application work. */
  async assignCurrentProcess(): Promise<void> {
    if (this.job === null) throw new Error('Windows Job is closed');
    checked(
      await promisify(this.api.assignProcess.async)(
        this.job,
        this.api.currentProcess(),
      ),
      'AssignProcessToJobObject',
    );
  }

  /** Test membership against this exact Job, without resolving a process ID. */
  async containsCurrentProcess(): Promise<boolean> {
    if (this.job === null) throw new Error('Windows Job is closed');
    const member = [0];
    checked(
      await promisify(this.api.isProcessInJob.async)(
        this.api.currentProcess(),
        this.job,
        member,
      ),
      'IsProcessInJob',
    );
    return member[0] !== 0;
  }

  /** Observe the PID's current object; membership is not authority to mutate it. */
  async containsProcess(pid: number): Promise<boolean> {
    if (this.job === null) throw new Error('Windows Job is closed');
    const handle = this.api.openProcess(0x1000, 0, pid);
    const code = this.api.lastError();
    if (handle === null && code === 87) return false;
    checked(handle, 'OpenProcess', code);
    try {
      const member = [0];
      checked(
        await promisify(this.api.isProcessInJob.async)(
          handle!,
          this.job,
          member,
        ),
        'IsProcessInJob',
      );
      // A retained object can outlive process exit. The Job list excludes exited
      // members; IsProcessInJob above also rejects an unrelated reused PID.
      return member[0] !== 0 && (await this.memberIds()).includes(pid);
    } finally {
      this.api.closeHandle(handle!);
    }
  }

  /** Retain a verified member, or null if gone. Await each wait before close(). */
  async retainMember(pid: number): Promise<{
    waitForExit(timeoutMs: number): Promise<boolean>;
    close(): void;
  } | null> {
    if (this.job === null) throw new Error('Windows Job is closed');
    let handle = this.api.openProcess(0x1000 | 0x00100000, 0, pid);
    const code = this.api.lastError();
    if (handle === null && code === 87) return null;
    checked(handle, 'OpenProcess', code);
    try {
      const member = [0];
      checked(
        await promisify(this.api.isProcessInJob.async)(
          handle!,
          this.job,
          member,
        ),
        'IsProcessInJob',
      );
      if (member[0] === 0) {
        throw new Error('The process does not belong to the Windows Job');
      }
    } catch (error) {
      this.api.closeHandle(handle!);
      throw error;
    }
    return {
      waitForExit: async (timeoutMs) => {
        if (handle === null)
          throw new Error('Windows process observation is closed');
        const result = await promisify(this.api.wait.async)(handle, timeoutMs);
        if (result === 0) return true;
        if (result === 258) return false;
        throw new Error(`WaitForSingleObject failed (${result})`);
      },
      close: () => {
        if (handle !== null) this.api.closeHandle(handle);
        handle = null;
      },
    };
  }

  /** Hold the candidate object; the caller must prove identity over its child IPC before assign(). */
  async openRoot(pid: number): Promise<void> {
    this.root = await promisify(this.api.openProcess.async)(
      0x0100 | 0x0001 | 0x1000 | 0x00100000,
      0,
      pid,
    );
    checked(this.root, 'OpenProcess');
  }

  async assign(): Promise<void> {
    if (this.job === null || this.root === null)
      throw new Error('Windows Job has no held root');
    checked(
      await promisify(this.api.assignProcess.async)(this.job, this.root),
      'AssignProcessToJobObject',
    );
  }

  async terminate(): Promise<void> {
    if (this.job === null) return;
    // Prevent new members before capturing wait handles. TerminateJobObject
    // clears the active count/list before those processes have actually exited.
    checked(
      await promisify(this.api.setInformation.async)(
        this.job,
        9,
        {
          BasicLimitInformation: { LimitFlags: 0x2008, ActiveProcessLimit: 0 },
        },
        this.api.extendedLimitsSize,
      ),
      'SetInformationJobObject',
    );
    const members: bigint[] = [];
    try {
      const rootMember = [0];
      if (this.root !== null) {
        checked(
          await promisify(this.api.isProcessInJob.async)(
            this.root,
            this.job,
            rootMember,
          ),
          'IsProcessInJob',
        );
      }
      for (const pid of await this.memberIds()) {
        const handle = await promisify(this.api.openProcess.async)(
          0x00100000 | 0x1000,
          0,
          pid,
        );
        if (handle === null) {
          // A process can finish naturally between the Job query and OpenProcess.
          if ((await this.memberIds()).includes(pid))
            throw new Error(
              'OpenProcess could not retain a Windows Job member',
            );
          continue;
        }
        const member = [0];
        try {
          checked(
            await promisify(this.api.isProcessInJob.async)(
              handle,
              this.job,
              member,
            ),
            'IsProcessInJob',
          );
          if (member[0] !== 0) members.push(handle);
          else this.api.closeHandle(handle);
        } catch (error) {
          this.api.closeHandle(handle);
          throw error;
        }
      }
      checked(
        await promisify(this.api.terminateJob.async)(this.job, 1),
        'TerminateJobObject',
      );
      // Failed bootstrap identity/assignment leaves only a candidate handle;
      // it is never authority to wait on an unrelated reused PID generation.
      const waits =
        this.root !== null && rootMember[0] !== 0
          ? [...members, this.root]
          : members;
      // The whole tree is already terminating. Await each held object without
      // filling Koffi's async call queue when the Job has many members.
      for (const handle of waits) {
        const result = await promisify(this.api.wait.async)(handle, 0xffffffff);
        if (result !== 0)
          throw new Error(`WaitForSingleObject failed (${result})`);
      }
    } finally {
      for (const handle of members) this.api.closeHandle(handle);
    }
  }

  private async memberIds(): Promise<number[]> {
    if (this.job === null) return [];
    const pointerSize = this.api.pointerSize;
    let buffer = Buffer.alloc(8 + pointerSize);
    for (;;) {
      const result = await promisify(this.api.queryInformation.async)(
        this.job,
        3,
        buffer,
        buffer.length,
        null,
      );
      const assigned = buffer.readUInt32LE(0);
      const listed = buffer.readUInt32LE(4);
      if (assigned > listed) {
        buffer = Buffer.alloc(8 + assigned * pointerSize);
        continue;
      }
      checked(result, 'QueryInformationJobObject');
      return Array.from({ length: listed }, (_, index) =>
        pointerSize === 8
          ? Number(buffer.readBigUInt64LE(8 + index * pointerSize))
          : buffer.readUInt32LE(8 + index * pointerSize),
      );
    }
  }

  /**
   * Release this Job handle without terminating surviving members (for a
   * foreground command that exited cleanly while leaving detached descendants).
   */
  async release(): Promise<void> {
    if (this.job === null) {
      this.close();
      return;
    }
    const ok = await promisify(this.api.setInformation.async)(
      this.job,
      9,
      { BasicLimitInformation: { LimitFlags: 0 } },
      this.api.extendedLimitsSize,
    );
    if (!ok) {
      const code = this.api.lastError();
      // Do NOT close the Job handle if KILL_ON_JOB_CLOSE could not be cleared:
      // closing it would kill surviving detached descendants.
      throw new Error(
        `SetInformationJobObject failed while releasing Windows Job${code === undefined ? '' : ` (Windows error ${code})`}`,
      );
    }
    this.close();
  }

  close(): void {
    if (this.root !== null) this.api.closeHandle(this.root);
    if (this.job !== null) this.api.closeHandle(this.job);
    this.root = null;
    this.job = null;
  }
}
