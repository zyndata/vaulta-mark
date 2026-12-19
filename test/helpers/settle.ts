import type { ChromeMock } from '../mocks/chrome.js';

/**
 * Let every message already sent be answered, and the page act on the answers.
 *
 * Turns of the event loop until nothing is unanswered, rather than a fixed count of timer ticks: a
 * `setTimeout(0)` waits for the system timer — about 15.6 ms on Windows — so the fifty these tests
 * used to wait took most of a second per call, and past the 5 s budget on a loaded machine. The page
 * sends its next request in the same turn it reads an answer, so the count only reaches zero once
 * the exchange is over, however long the worker's crypto takes.
 */
export async function messagesAnswered(mock: ChromeMock): Promise<void> {
  do await new Promise((resolve) => setImmediate(resolve));
  while (mock.messagesInFlight() > 0);
}
