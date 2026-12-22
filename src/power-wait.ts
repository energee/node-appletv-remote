/** A finite, opt-in wait for device-reported power, not physical panel/CEC confirmation. */
export interface PowerWaitOptions {
  timeoutMs: number;
  signal?: AbortSignal;
  /** Accept an already-satisfied observation this recent; default 0 requires a new report. */
  maxAgeMs?: number;
}

export interface PowerObservation<State> { state: State; observedAt: number }

export function waitForPower<State>(target: State, options: PowerWaitOptions, source: {
  current: () => PowerObservation<State> | undefined;
  observe: (report: (state: State) => void, lost: () => void) => () => void;
  prepare?: (signal: AbortSignal) => Promise<void>;
  subscribe: () => void;
  dispatch: () => Promise<void>;
}): Promise<void> {
  const { timeoutMs, signal, maxAgeMs = 0 } = options;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647) {
    return Promise.reject(new RangeError('Power timeoutMs must be finite and in 1..2147483647'));
  }
  if (!Number.isFinite(maxAgeMs) || maxAgeMs < 0) return Promise.reject(new RangeError('Power maxAgeMs must be finite and nonnegative'));
  if (signal?.aborted) return Promise.reject(signal.reason);
  const cached = source.current();
  if (maxAgeMs > 0 && cached?.state === target && performance.now() - cached.observedAt <= maxAgeMs) return Promise.resolve();

  return new Promise<void>((resolve, reject) => {
    const preparation = source.prepare && new AbortController();
    let finished = false;
    let acknowledged = false;
    let observed = false;
    let detach = () => {};
    const finish = (succeeded: boolean, error?: unknown) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      preparation?.abort();
      detach();
      signal?.removeEventListener('abort', abort);
      if (succeeded) resolve(); else reject(error);
    };
    const abort = () => finish(false, signal?.reason);
    const timer = setTimeout(() => finish(false, new Error(`Timed out waiting for reported power ${String(target)}`)), timeoutMs);
    signal?.addEventListener('abort', abort, { once: true });
    detach = source.observe(state => {
      observed = state === target;
      if (observed && acknowledged) finish(true);
    }, () => finish(false, new Error('Connection closed while waiting for reported power')));
    // Observation precedes subscription and dispatch, including synchronous early reports.
    void (async () => {
      try {
        if (source.prepare && preparation) {
          await source.prepare(preparation.signal);
          if (finished) return;
          // A status seen before dispatch (e.g. still asleep during wake) cannot confirm this request.
          observed = false;
        }
        source.subscribe();
        if (finished) return;
        await source.dispatch();
        acknowledged = true;
        if (observed) finish(true);
      } catch (error) { finish(false, error); }
    })();
  });
}
