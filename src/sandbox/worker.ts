import { parentPort } from 'node:worker_threads';
import { getQuickJS } from 'quickjs-emscripten';
import { executeGuest, health, type GuestReply } from './guest.ts';

// Sandbox worker thread: runs one job at a time, each in a fresh QuickJS runtime.
// The host terminates this thread if it overruns the wall-clock watchdog.

const port = parentPort;
if (!port) throw new Error('worker.ts must run as a worker thread');

await getQuickJS(); // warm the wasm module and JIT the runtime/prelude path so the first job is not charged for it
await executeGuest('function transform(x) { return x; }', 'null', {
  deadlineMs: 5000,
  memoryBytes: 8 * 1024 * 1024,
  stackBytes: 256 * 1024,
  maxOutputBytes: 64 * 1024,
});
port.postMessage({ type: 'ready' });

port.on('message', async (m: { type: 'job'; id: number; code: string; inputText: string; limits: Parameters<typeof executeGuest>[2] }) => {
  let reply: GuestReply;
  try {
    reply = await executeGuest(m.code, m.inputText, m.limits);
  } catch {
    reply = { ok: false, kind: 'error', message: 'sandbox failure' };
    health.poisoned = true;
  }
  port.postMessage({ type: 'result', id: m.id, reply, poisoned: health.poisoned });
});
