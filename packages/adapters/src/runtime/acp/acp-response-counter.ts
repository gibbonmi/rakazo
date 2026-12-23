const ANSWER_READ_MS = 100;
/**
 * At most one new model response counts in this time. No CLI says where a response starts, and one
 * may run a response's calls while the model still writes more of them. A longer time stops a stuck
 * bot later. A shorter one can stop a bot that works.
 */
const RESPONSE_SPACING_MS = 2_000;

export function responseCounter() {
  let startedAt = 0;
  const counter = {
    current: 0,
    callAfterAnswer(answeredAt: number) {
      const now = Date.now();
      if (now - answeredAt < ANSWER_READ_MS || now - startedAt < RESPONSE_SPACING_MS) return;
      counter.current += 1;
      startedAt = now;
    },
  };
  return counter;
}
