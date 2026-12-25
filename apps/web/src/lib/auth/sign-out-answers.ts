// Every sign-out request for a session gets one answer: for a minute, the address the first was led to. In
// memory, by the session's own id; asked for by nothing but sign-out (flow.ts), and never logged. Bounded, the oldest first.

/** How long the same answer is given, in seconds. */
export const SAME_ANSWER_SECONDS = 60;

/** Where sign-out leads, and whether that asks the provider to end its session too. */
export interface Answer {
  location: string;
  asked: boolean;
}

interface Kept {
  /** A promise: two requests at once wait for the one answer. */
  answer: Promise<Answer>;
  until: number;
  timer: NodeJS.Timeout;
}

export class SignOutAnswers {
  readonly #kept = new Map<string, Kept>();
  constructor(private readonly cap = 10_000) {}

  /** `answer` must not reject. @param now seconds */
  keep(sid: string, answer: Promise<Answer>, now: number): void {
    if (this.#kept.size >= this.cap) {
      const [oldest, { timer }] = this.#kept.entries().next().value as [string, Kept];
      clearTimeout(timer);
      this.#kept.delete(oldest);
    }
    const timer = setTimeout(() => this.#kept.delete(sid), SAME_ANSWER_SECONDS * 1000).unref();
    this.#kept.set(sid, { answer, until: now + SAME_ANSWER_SECONDS, timer });
  }

  /** The answer, within the minute. @param now seconds */
  find(sid: string, now: number): Promise<Answer> | undefined {
    const kept = this.#kept.get(sid);
    return kept && now < kept.until ? kept.answer : undefined;
  }

  /** How many answers are held. */
  get held(): number {
    return this.#kept.size;
  }
}
