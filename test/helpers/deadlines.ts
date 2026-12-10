/**
 * Request deadlines a test can make pass (ARCHITECTURE §13.6).
 *
 * The Drive client gives every request an `AbortSignal.timeout`, and the platform's timer is not
 * one Vitest's fake timers reach — a test that waited for a real one would spend a minute proving
 * that a minute passes. So `AbortSignal.timeout` is replaced for the test: each signal it hands out
 * remembers the milliseconds it was asked for, and passes only when the test says so, with the
 * `TimeoutError` the real one aborts with.
 */

import { vi } from 'vitest';

export interface Deadlines {
  /** The milliseconds a signal was asked for, or `undefined` for one that is not a deadline. */
  of(signal: AbortSignal | null | undefined): number | undefined;
  /** Let the deadline behind `signal` pass. */
  expire(signal: AbortSignal): void;
}

/** Replace `AbortSignal.timeout` until `vi.restoreAllMocks()`. */
export function fakeDeadlines(): Deadlines {
  const controllers = new Map<AbortSignal, AbortController>();
  const asked = new Map<AbortSignal, number>();
  vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms: number) => {
    const controller = new AbortController();
    controllers.set(controller.signal, controller);
    asked.set(controller.signal, ms);
    return controller.signal;
  });
  return {
    of: (signal) => (signal == null ? undefined : asked.get(signal)),
    expire: (signal) => {
      controllers.get(signal)?.abort(new DOMException('The operation timed out.', 'TimeoutError'));
    },
  };
}

/**
 * A `fetch` that is never answered — a connection that went quiet — and that rejects the way the
 * real one does once its signal aborts. Each request's signal is pushed to `sent`; one sent with no
 * signal at all would hang for good, so it is refused at once instead and pushes nothing.
 */
export function silentFetch(sent: AbortSignal[]): typeof fetch {
  return (_input, init) => {
    const signal = init?.signal;
    if (signal == null) return Promise.reject(new Error('sent with no deadline'));
    sent.push(signal);
    return new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => {
        reject(signal.reason as Error);
      });
    });
  };
}

/**
 * A response whose body starts and then stops: the connection dropped, or the deadline passed. A
 * refusal (`status` other than 200) stops part way through Drive's error object, before its reason.
 */
export function cutOff(
  reason: Error,
  headers: Record<string, string> = {},
  status = 200,
): Response {
  const start = status === 200 ? '{"files":[' : '{"error":{"errors":[{"reason":"rateLim';
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(start));
      queueMicrotask(() => {
        controller.error(reason);
      });
    },
  });
  return new Response(body, { status, headers });
}
