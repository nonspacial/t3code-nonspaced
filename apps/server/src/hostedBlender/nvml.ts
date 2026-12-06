import * as Effect from "effect/Effect";

import type { Nvml, NvmlDevice } from "./gpuMemory.ts";

/** The part of Node's experimental `node:ffi` NVML needs; absent from older Node and Electron. */
interface Ffi {
  readonly dlopen: (
    path: string,
    definitions: Record<
      string,
      { readonly arguments: ReadonlyArray<string>; readonly return: string }
    >,
  ) => { readonly functions: Record<string, (...args: ReadonlyArray<unknown>) => unknown> };
  readonly getRawPointer: (view: ArrayBufferView | ArrayBuffer) => unknown;
}

const LIBRARY = "libnvidia-ml.so.1";
const NVML_SUCCESS = 0;
const NVML_ERROR_INSUFFICIENT_SIZE = 7;
// nvmlProcessInfo_t from driver 510 on: pid, 4 bytes padding, usedGpuMemory, two instance ids.
const PROCESS_INFO_BYTES = 24;
const NAME_BYTES = 96;
const NOT_AVAILABLE = 0xffff_ffff_ffff_ffffn;

const isFfi = (module: unknown): module is Ffi =>
  typeof module === "object" &&
  module !== null &&
  typeof Reflect.get(module, "dlopen") === "function" &&
  typeof Reflect.get(module, "getRawPointer") === "function";

const signatures = {
  nvmlInit_v2: { arguments: [], return: "int32" },
  nvmlDeviceGetCount_v2: { arguments: ["pointer"], return: "int32" },
  nvmlDeviceGetHandleByIndex_v2: { arguments: ["uint32", "pointer"], return: "int32" },
  nvmlDeviceGetName: { arguments: ["pointer", "pointer", "uint32"], return: "int32" },
  nvmlDeviceGetMemoryInfo: { arguments: ["pointer", "pointer"], return: "int32" },
  nvmlDeviceGetComputeRunningProcesses_v3: {
    arguments: ["pointer", "pointer", "pointer"],
    return: "int32",
  },
  nvmlDeviceGetGraphicsRunningProcesses_v3: {
    arguments: ["pointer", "pointer", "pointer"],
    return: "int32",
  },
} as const;

/**
 * NVML through Node's FFI: no addon to build, and every call is a few microseconds. Fails with
 * why where the runtime has no FFI or the library or driver is missing, for nvidia-smi to stand in.
 */
export const loadNvml: Effect.Effect<Nvml, string> = Effect.gen(function* () {
  // Named at run time: bundlers and Node versions without it must not resolve it ahead.
  const specifier = ["node", "ffi"].join(":");
  const module: unknown = yield* Effect.tryPromise({
    try: () => import(specifier),
    catch: () => "Node's FFI isn't available in this T3 server's runtime",
  });
  if (!isFfi(module))
    return yield* Effect.fail("Node's FFI isn't available in this T3 server's runtime");
  const ffi = module;
  const call = yield* Effect.try({
    try: () => ffi.dlopen(LIBRARY, signatures).functions,
    catch: () => `${LIBRARY} couldn't be opened`,
  });
  const invoke = (name: keyof typeof signatures, ...args: ReadonlyArray<unknown>) =>
    Number(call[name]!(...args));
  const pointer = (view: ArrayBufferView | ArrayBuffer) => ffi.getRawPointer(view);
  const initialized = yield* Effect.try({
    try: () => invoke("nvmlInit_v2"),
    catch: () => "NVML couldn't start",
  });
  if (initialized !== NVML_SUCCESS)
    return yield* Effect.fail(`NVML couldn't start (error ${initialized})`);

  const check = (what: string, code: number) => {
    if (code !== NVML_SUCCESS) throw new Error(`NVML couldn't read ${what} (error ${code})`);
  };
  const processes = (
    name: "nvmlDeviceGetComputeRunningProcesses_v3" | "nvmlDeviceGetGraphicsRunningProcesses_v3",
    handle: bigint,
  ) => {
    let capacity = 64;
    for (;;) {
      const count = new Uint32Array([capacity]);
      const buffer = new ArrayBuffer(PROCESS_INFO_BYTES * capacity);
      const code = invoke(name, handle, pointer(count), pointer(buffer));
      if (code === NVML_ERROR_INSUFFICIENT_SIZE && count[0]! > capacity) {
        capacity = count[0]! + 16;
        continue;
      }
      check("its processes", code);
      const view = new DataView(buffer);
      return Array.from({ length: count[0]! }, (_, index) => {
        const used = view.getBigUint64(index * PROCESS_INFO_BYTES + 8, true);
        return {
          pid: view.getUint32(index * PROCESS_INFO_BYTES, true),
          usedBytes: used === NOT_AVAILABLE ? 0 : Number(used),
        };
      });
    }
  };
  const devices = (): ReadonlyArray<NvmlDevice> => {
    const count = new Uint32Array(1);
    check("its GPUs", invoke("nvmlDeviceGetCount_v2", pointer(count)));
    return Array.from({ length: count[0]! }, (_, index) => {
      const handle = new BigUint64Array(1);
      check("a GPU", invoke("nvmlDeviceGetHandleByIndex_v2", index, pointer(handle)));
      const name = new Uint8Array(NAME_BYTES);
      check("a GPU's name", invoke("nvmlDeviceGetName", handle[0], pointer(name), NAME_BYTES));
      // nvmlMemory_t: total, free, used.
      const memory = new BigUint64Array(3);
      check("a GPU's memory", invoke("nvmlDeviceGetMemoryInfo", handle[0], pointer(memory)));
      return {
        name: new TextDecoder().decode(name.subarray(0, Math.max(0, name.indexOf(0)))),
        totalBytes: Number(memory[0]),
        usedBytes: Number(memory[2]),
        processes: [
          ...processes("nvmlDeviceGetComputeRunningProcesses_v3", handle[0]!),
          ...processes("nvmlDeviceGetGraphicsRunningProcesses_v3", handle[0]!),
        ],
      };
    });
  };
  // A driver that can't list its GPUs now won't later either: fall back from the start.
  yield* Effect.try({
    try: devices,
    catch: (cause) => (cause instanceof Error ? cause.message : String(cause)),
  });
  return { devices };
});
