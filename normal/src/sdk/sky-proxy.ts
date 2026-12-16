import { randomUUID } from "node:crypto";

import type { TrustedServiceRequest } from "../shared/index.js";

import { isRecord, type NodeReplRpcLike } from "./types.js";

interface SetupState {
  target: string;
  methods: string[];
}

function nodeReplRpc(): NodeReplRpcLike["rpc"] | undefined {
  const holder = globalThis as { nodeRepl?: NodeReplRpcLike };
  return typeof holder.nodeRepl?.rpc === "function" ? holder.nodeRepl.rpc.bind(holder.nodeRepl) : undefined;
}

function unwrapRpcResult(response: unknown): unknown {
  if (!isRecord(response) || typeof response.ok !== "boolean") {
    return response;
  }
  if (response.ok) {
    return response.value;
  }
  const error = isRecord(response.error) ? response.error : {};
  const message = typeof error.message === "string" ? error.message : "Trusted sky service call failed";
  const failure = new Error(message) as Error & { code?: string; retryable?: boolean };
  if (typeof error.code === "string") {
    failure.code = error.code;
  }
  if (typeof error.retryable === "boolean") {
    failure.retryable = error.retryable;
  }
  throw failure;
}

export function createSkyProxy<T extends object>(standaloneClient: T): T {
  const rpc = nodeReplRpc();
  if (!rpc) {
    return standaloneClient;
  }

  let setupPromise: Promise<SetupState> | null = null;
  const ensureSetup = (): Promise<SetupState> => {
    setupPromise ??= rpc("sky", { type: "setup" })
      .then((response) => {
        const value = unwrapRpcResult(response);
        if (
          !isRecord(value) ||
          typeof value.target !== "string" ||
          !Array.isArray(value.methods) ||
          value.methods.some((method) => typeof method !== "string")
        ) {
          throw new Error("Invalid sky service setup response");
        }
        return { target: value.target, methods: value.methods as string[] };
      })
      .catch((error) => {
        setupPromise = null;
        throw error;
      });
    return setupPromise;
  };

  const execute = async (method: string, args: unknown[]): Promise<unknown> => {
    const setup = await ensureSetup();
    if (!setup.methods.includes(method)) {
      throw new Error(`Method is not available on sky target ${setup.target}: ${method}`);
    }
    return unwrapRpcResult(await rpc("sky", { type: "execute", method, args }));
  };

  const dragRpc = async (
    type: "drag_start" | "drag_move" | "drag_end",
    handleId: string,
    point?: unknown,
  ): Promise<unknown> => {
    const setup = await ensureSetup();
    if (!setup.methods.includes("drag_handle")) {
      throw new Error(`Method is not available on sky target ${setup.target}: drag_handle`);
    }
    const request = { type, handleId, point } as TrustedServiceRequest;
    return unwrapRpcResult(await rpc("sky", request));
  };

  return new Proxy(
    {},
    {
      get(_target, property) {
        if (property === "then" || typeof property !== "string") {
          return undefined;
        }
        if (property === "drag_handle") {
          return () => {
            const handleId = randomUUID();
            return {
              start: (point: unknown) => dragRpc("drag_start", handleId, point),
              move_to: (point: unknown) => dragRpc("drag_move", handleId, point),
              end: (point?: unknown) => dragRpc("drag_end", handleId, point),
            };
          };
        }
        return (...args: unknown[]) => execute(property, args);
      },
    },
  ) as T;
}
