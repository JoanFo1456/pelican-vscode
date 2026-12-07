// Runs a script written by an AI inside QuickJS compiled to WebAssembly. The script gets a separate
// JavaScript engine with its own heap: no Node, no require, no process, no files, no network. Its only
// way out is the `host` function. (Node's vm module would not do: it shares objects with the extension.)
import variant from '@jitl/quickjs-singlefile-cjs-release-sync';
import { newQuickJSWASMModuleFromVariant, QuickJSDeferredPromise, QuickJSHandle } from 'quickjs-emscripten-core';

export interface Limits {
    timeMs: number;
    /** Longest uninterrupted run, as the script shares the extension's thread. */
    sliceMs: number;
    memoryBytes: number;
    resultChars: number;
    logChars: number;
}

export const LIMITS: Limits = { timeMs: 60_000, sliceMs: 2000, memoryBytes: 64 * 1024 * 1024, resultChars: 50_000, logChars: 10_000 };

export interface RunResult {
    result?: string;
    error?: string;
    logs: string;
}

export type Host = (name: string, args: unknown[]) => Promise<unknown>;

const PRELUDE = `(() => {
    const call = globalThis.__call, write = globalThis.__log;
    delete globalThis.__call;
    delete globalThis.__log;
    const send = (name, args) => call(name, JSON.stringify(args)).then(JSON.parse);
    const print = (...values) => write(values.map((v) => (typeof v === 'string' ? v : JSON.stringify(v))).join(' '));
    globalThis.console = Object.freeze({ log: print, info: print, warn: print, error: print, debug: print });
    const request = (method, path, options) => send('request', [method, path, options || {}]);
    globalThis.pelican = Object.freeze({
        panels: () => send('panels', []),
        request,
        servers: async (panel) => (await request('GET', '/', { panel, query: { per_page: 100 } })).data.map((s) => s.attributes),
        listFiles: async (server, directory, panel) =>
            (await request('GET', '/servers/' + server + '/files/list', { panel, query: { directory: directory || '/' } })).data.map((f) => f.attributes),
        readFile: (server, file, panel) => request('GET', '/servers/' + server + '/files/contents', { panel, query: { file } }),
        writeFile: (server, file, content, panel) =>
            request('POST', '/servers/' + server + '/files/write', { panel, query: { file }, body: String(content) }),
    });
})()`;

const cap = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}\n[truncated ${text.length - max} characters]` : text);

export async function runScript(code: string, host: Host, signal?: AbortSignal, limits: Limits = LIMITS): Promise<RunResult> {
    // A fresh engine for every run, so nothing carries over.
    const engine = await newQuickJSWASMModuleFromVariant(variant);
    const runtime = engine.newRuntime();
    runtime.setMemoryLimit(limits.memoryBytes);
    runtime.setMaxStackSize(512 * 1024);
    const deadline = Date.now() + limits.timeMs;
    let sliceEnd = deadline;
    runtime.setInterruptHandler(() => Date.now() > sliceEnd || !!signal?.aborted);
    const context = runtime.newContext();

    let logs = '';
    let outstanding = 0;
    let finished = false;
    let wake = () => {};
    const deferred = new Set<QuickJSDeferredPromise>();
    // Every handle must be released before the engine is, or it aborts.
    const handles: QuickJSHandle[] = [];
    const keep = (handle: QuickJSHandle) => (handles.push(handle), handle);

    const log = context.newFunction('__log', (value) => {
        if (logs.length <= limits.logChars) {
            logs += `${context.getString(value)}\n`;
        }
    });
    const call = context.newFunction('__call', (nameHandle, argsHandle) => {
        const name = context.getString(nameHandle);
        const args = JSON.parse(context.getString(argsHandle)) as unknown[];
        const promise = context.newPromise();
        deferred.add(promise);
        outstanding++;
        const settle = (apply: () => void) => {
            outstanding--;
            if (!finished) {
                try {
                    apply();
                } catch {
                    // Out of memory while handing over the answer; the script stays pending and ends.
                }
                wake();
            }
        };
        host(name, args).then(
            (value) =>
                settle(() => {
                    const text = context.newString(JSON.stringify(value ?? null));
                    promise.resolve(text);
                    text.dispose();
                }),
            (error: Error) =>
                settle(() => {
                    const failure = context.newError(error.message);
                    promise.reject(failure);
                    failure.dispose();
                }),
        );
        return promise.handle;
    });
    context.setProp(context.global, '__log', log);
    context.setProp(context.global, '__call', call);
    log.dispose();
    call.dispose();

    const slice = <T>(work: () => T): T => {
        sliceEnd = Math.min(deadline, Date.now() + limits.sliceMs);
        return work();
    };
    const describe = (error: unknown) => {
        const value = error as { name?: string; message?: string } | string;
        const text = typeof value === 'string' ? value : `${value?.name ?? 'Error'}: ${value?.message ?? ''}`;
        if (signal?.aborted) {
            return 'Cancelled.';
        }
        return /interrupted/.test(text) ? 'The script ran too long and was stopped.' : cap(text, 2000);
    };
    const done = (outcome: { result?: string; error?: string }): RunResult => ({ ...outcome, logs: cap(logs, limits.logChars) });

    try {
        slice(() => context.unwrapResult(context.evalCode(PRELUDE)).dispose());
        const evaluated = slice(() =>
            context.evalCode(`(async () => {
                const script = (${code.trim().replace(/;$/, '')}
                );
                const value = typeof script === 'function' ? await script(pelican) : script;
                return JSON.stringify(value === undefined ? null : value);
            })()`),
        );
        if (evaluated.error) {
            return done({ error: describe(context.dump(keep(evaluated.error))) });
        }
        const promise = keep(evaluated.value);
        for (;;) {
            const jobs = slice(() => runtime.executePendingJobs());
            if (jobs.error) {
                return done({ error: describe(context.dump(keep(jobs.error))) });
            }
            const state = context.getPromiseState(promise);
            if (state.type === 'fulfilled') {
                return done({ result: cap(context.getString(keep(state.value)), limits.resultChars) });
            }
            if (state.type === 'rejected') {
                return done({ error: describe(context.dump(keep(state.error))) });
            }
            if (signal?.aborted || Date.now() >= deadline) {
                return done({ error: signal?.aborted ? 'Cancelled.' : 'The script ran too long and was stopped.' });
            }
            if (runtime.hasPendingJob()) {
                continue;
            }
            if (outstanding === 0) {
                return done({ error: 'The script waits for something that will never happen.' });
            }
            let timer: ReturnType<typeof setTimeout> | undefined;
            const abort = () => wake();
            await new Promise<void>((resolve) => {
                wake = resolve;
                timer = setTimeout(resolve, deadline - Date.now());
                signal?.addEventListener('abort', abort);
            });
            clearTimeout(timer);
            signal?.removeEventListener('abort', abort);
        }
    } catch (error) {
        return done({ error: describe(error) });
    } finally {
        finished = true;
        try {
            handles.forEach((h) => h.alive && h.dispose());
            deferred.forEach((d) => d.dispose());
            context.dispose();
            runtime.dispose();
        } catch {
            // The engine is thrown away with this run either way.
        }
    }
}
