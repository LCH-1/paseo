/** Times the consecutive steps of one operation, for a single log line. */
export class PhaseTimer<Phase extends string> {
  private readonly startedAt = performance.now();
  private lastAt = this.startedAt;
  private readonly durationsMs: Partial<Record<Phase, number>> = {};

  /** Records the time since the previous step ended, or since the timer started. */
  end(phase: Phase): void {
    const now = performance.now();
    this.durationsMs[phase] = Math.round(now - this.lastAt);
    this.lastAt = now;
  }

  durations(): Partial<Record<Phase, number>> {
    return { ...this.durationsMs };
  }

  total(): number {
    return Math.round(performance.now() - this.startedAt);
  }
}
