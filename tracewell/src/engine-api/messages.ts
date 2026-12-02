/**
 * Internal helpers shared by the transports and serve(): recognising RPC messages, finding the
 * buffers a result can hand over without copying, and the errors the RPC layer itself raises.
 */
import { EngineError, type EngineErrorData, tx } from '@tw/model';
import {
  isEngineMethod,
  type EngineApi,
  type EngineEvent,
  type EngineImpl,
  type RpcEvent,
  type RpcRequest,
  type RpcResponse,
} from './protocol';

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null;
}

export function isRpcRequest(v: unknown): v is RpcRequest {
  return (
    isRecord(v) &&
    v['kind'] === 'call' &&
    Number.isSafeInteger(v['id']) &&
    isEngineMethod(v['method']) &&
    Array.isArray(v['params'])
  );
}

/** A call whose method or parameters are wrong but whose id lets serve() still answer it. */
export function isAnswerableCall(v: unknown): v is { kind: 'call'; id: number; method?: unknown } {
  return isRecord(v) && v['kind'] === 'call' && Number.isSafeInteger(v['id']);
}

export function isRpcResponse(v: unknown): v is RpcResponse {
  return isRecord(v) && v['kind'] === 'result' && Number.isSafeInteger(v['id']) && typeof v['ok'] === 'boolean';
}

export function isRpcEvent(v: unknown): v is RpcEvent {
  return isRecord(v) && v['kind'] === 'event' && isRecord(v['event']) && typeof v['event']['type'] === 'string';
}

/**
 * The buffers of every Uint8Array in `value` that can be transferred rather than copied. A view
 * onto part of a larger buffer is left to be copied, because transferring it would detach the
 * rest of that buffer, which its owner may still be using.
 */
export function transferables(value: unknown): ArrayBuffer[] {
  const found = new Set<ArrayBuffer>();
  const seen = new Set<object>();
  const visit = (v: unknown): void => {
    if (!isRecord(v) || seen.has(v)) return;
    seen.add(v);
    if (ArrayBuffer.isView(v)) {
      if (v instanceof Uint8Array && ownsWholeBuffer(v)) found.add(v.buffer);
      return;
    }
    for (const child of Array.isArray(v) ? v : Object.values(v)) visit(child);
  };
  visit(value);
  return [...found];
}

function ownsWholeBuffer(bytes: Uint8Array): bytes is Uint8Array<ArrayBuffer> {
  return (
    bytes.buffer instanceof ArrayBuffer &&
    bytes.byteOffset === 0 &&
    bytes.byteLength === bytes.buffer.byteLength &&
    bytes.byteLength > 0
  );
}

export function closedError(method: keyof EngineApi): EngineError {
  return new EngineError(
    'PROTOCOL_MISMATCH',
    tx`The connection to the engine was closed before the call ${method} finished.`,
    tx`Reload Tracewell to restart the engine, then repeat the operation.`,
  );
}

/** awaitJob has no call of its own in flight while it waits for events, so close() settles it with this. */
export function jobClosedError(jobId: string): EngineError {
  return new EngineError(
    'PROTOCOL_MISMATCH',
    tx`The connection to the engine was closed before job ${jobId} finished.`,
    tx`Reload Tracewell to restart the engine, then check the Jobs panel before repeating the operation.`,
  );
}

/** awaitJob understands only the outcomes the protocol defines; waiting on anything else would never end. */
export function unexpectedOutcomeError(jobId: string): EngineError {
  return new EngineError(
    'PROTOCOL_MISMATCH',
    tx`The engine answered with an outcome for job ${jobId} that this version of Tracewell does not understand.`,
    tx`Use a Tracewell user interface built for the same engine protocol version as the engine.`,
  );
}

export function unknownMethodError(method: unknown): EngineError {
  const name = typeof method === 'string' ? method : String(typeof method);
  return new EngineError(
    'PROTOCOL_MISMATCH',
    tx`The engine does not support the call '${name}'.`,
    tx`Use a Tracewell user interface built for the same engine protocol version as the engine.`,
  );
}

export function unsendableCallError(method: keyof EngineApi, e: unknown): EngineError {
  return new EngineError(
    'INVALID_INPUT',
    tx`The call ${method} could not be sent to the engine: ${describe(e)}`,
    tx`Pass only plain data, files and byte arrays to the engine; functions and class instances cannot be sent.`,
  );
}

export function unsendableResultError(method: keyof EngineApi, e: unknown): EngineError {
  return new EngineError(
    'INTERNAL',
    tx`The engine could not send the result of ${method}: ${describe(e)}`,
    tx`Try the operation again. If it fails again, save the project and report the steps that led to this error.`,
  );
}

export function workerError(message: string): EngineError {
  const text =
    message === '' ? tx`The engine worker reported an error.` : tx`The engine worker reported an error: ${message}`;
  return new EngineError('INTERNAL', text, tx`Reload Tracewell to restart the engine, then repeat the operation.`);
}

function describe(e: unknown): string {
  if (isRecord(e) && typeof e['message'] === 'string' && e['message'] !== '') return e['message'];
  return typeof e === 'string' && e !== '' ? e : 'unknown reason';
}

export type CallOutcome = { ok: true; value: unknown } | { ok: false; error: EngineErrorData };

/**
 * Runs one call on an implementation and never rejects: whatever the implementation throws comes
 * back as EngineErrorData, the only error form that crosses the protocol. Only protocol methods
 * run, whichever transport asks, so a name such as `on` or `constructor` never reaches the engine.
 */
export async function execute(impl: EngineImpl, method: keyof EngineApi, params: unknown[]): Promise<CallOutcome> {
  if (!isEngineMethod(method)) return { ok: false, error: unknownMethodError(method).toData() };
  const fn: unknown = impl[method];
  if (typeof fn !== 'function') return { ok: false, error: unknownMethodError(method).toData() };
  try {
    const value: unknown = await (fn as (...a: unknown[]) => unknown).apply(impl, params);
    return { ok: true, value };
  } catch (e) {
    return { ok: false, error: sendableError(EngineError.from(e).toData()) };
  }
}

/**
 * The error as it can cross the boundary. Only `detail` can hold something structured clone
 * refuses; without this, the answer could not be posted and the caller would wait forever, so
 * the detail is left out and the code, message and fix still arrive.
 */
function sendableError(error: EngineErrorData): EngineErrorData {
  if (error.detail === undefined) return error;
  try {
    structuredClone(error.detail);
    return error;
  } catch {
    const { detail: _unsendable, ...rest } = error;
    return rest;
  }
}

/**
 * Surfaces an error thrown by a listener without stopping the caller's loop, the way EventTarget
 * reports a throwing listener: later listeners still run and the error is still seen.
 */
export function reportAsync(e: unknown): void {
  queueMicrotask(() => {
    throw e;
  });
}

/** Event subscribers. Each subscription is its own entry, so subscribing one callback twice works as expected. */
export class Listeners {
  private readonly entries = new Set<{ cb: (e: EngineEvent) => void }>();

  add(cb: (e: EngineEvent) => void): () => void {
    const entry = { cb };
    this.entries.add(entry);
    return () => {
      this.entries.delete(entry);
    };
  }

  emit(event: EngineEvent): void {
    // A snapshot, so a listener may unsubscribe (itself or others) while the event is delivered.
    for (const { cb } of [...this.entries]) {
      try {
        cb(event);
      } catch (e) {
        reportAsync(e);
      }
    }
  }

  clear(): void {
    this.entries.clear();
  }
}
