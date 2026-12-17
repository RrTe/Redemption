/**
 * Manages debounced, deduplicated delayed actions across named execution slots.
 * Supports injectable timer functions for deterministic unit tests.
 */
export class ActionScheduler {
  /**
   * @param {{ setTimer?: typeof setTimeout, clearTimer?: typeof clearTimeout }} [options={}] Optional timer implementations.
   */
  constructor(options = {}) {
    this.setTimer = options.setTimer || setTimeout;
    this.clearTimer = options.clearTimer || clearTimeout;
    this.slots = new Map();
  }

  /**
   * Schedules a callback on `slot`, replacing any previously queued timer in the same slot.
   *
   * @param {string} slot Logical slot identifier (e.g. "state", "prompt:ast").
   * @param {string} key Deduplication key for the pending action.
   * @param {number} delayMs Delay before executing the callback.
   * @param {() => void} callback Action invoked when the timer expires.
   * @returns {boolean} True when a new timer was scheduled; false if the same key is already queued.
   */
  schedule(slot, key, delayMs, callback) {
    const existing = this.slots.get(slot);
    if (existing && existing.key === key) {
      return false;
    }

    this.cancel(slot);

    const safeDelay = Math.max(0, Number(delayMs) || 0);
    const timer = this.setTimer(() => {
      const current = this.slots.get(slot);
      if (current && current.timer === timer) {
        this.slots.delete(slot);
      }
      callback();
    }, safeDelay);

    this.slots.set(slot, { key, timer });
    return true;
  }

  /**
   * Returns the deduplication key currently queued on a slot, if any.
   *
   * @param {string} slot Logical slot identifier.
   * @returns {string | null} Queued action key or null.
   */
  getPendingKey(slot) {
    return this.slots.get(slot)?.key || null;
  }

  /**
   * Returns true if a slot currently has a pending timer.
   *
   * @param {string} slot Logical slot identifier.
   * @returns {boolean} True when pending.
   */
  hasPending(slot) {
    return this.slots.has(slot);
  }

  /**
   * Cancels any pending timer on the given slot.
   *
   * @param {string} slot Logical slot identifier.
   */
  cancel(slot) {
    const existing = this.slots.get(slot);
    if (!existing) return;
    this.clearTimer(existing.timer);
    this.slots.delete(slot);
  }

  /**
   * Cancels all pending timers across all slots.
   */
  cancelAll() {
    for (const entry of this.slots.values()) {
      this.clearTimer(entry.timer);
    }
    this.slots.clear();
  }
}
