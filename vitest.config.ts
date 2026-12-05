import { defineConfig } from 'vitest/config';

// The sandbox enforces wall-clock deadlines (250ms by default) and several tests, in sandbox.test.ts and in
// foundry.test.ts (code specs), assert on them. Files running in parallel starve each other of CPU and turn
// a correct guest into a "timeout", so files run one after another. Test timeouts and deadlines are untouched.
export default defineConfig({
  test: { fileParallelism: false },
});
