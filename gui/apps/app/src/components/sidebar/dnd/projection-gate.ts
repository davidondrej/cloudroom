const INPUT_SIGNALS: readonly (keyof DocumentEventMap)[] = [
  "pointermove",
  "touchmove",
  "wheel",
  "keydown",
];

/**
 * Guards against layout-shift ping-pong during drag projection: within one
 * user-input epoch, each projection target key may be visited at most once.
 */
export class SectionThreadProjectionGate {
  private epochCounter = 0;
  private visitedEpochByTarget = new Map<string | null, number>();

  noteInput(): void {
    this.epochCounter += 1;
  }

  reset(): void {
    this.epochCounter += 1;
    this.visitedEpochByTarget.clear();
  }

  allow(currentTarget: string | null, nextTarget: string | null): boolean {
    const epoch = this.epochCounter;
    if (this.visitedEpochByTarget.get(nextTarget) === epoch) {
      return false;
    }
    this.visitedEpochByTarget.set(currentTarget, epoch);
    this.visitedEpochByTarget.set(nextTarget, epoch);
    return true;
  }
}

export function subscribeProjectionInputs(notifyInput: () => void): () => void {
  const unbinders = INPUT_SIGNALS.map((signal) => {
    document.addEventListener(signal, notifyInput, {
      capture: true,
      passive: true,
    });
    return () => {
      document.removeEventListener(signal, notifyInput, true);
    };
  });
  return () => {
    for (const unbind of unbinders) {
      unbind();
    }
  };
}
