import assert from "node:assert/strict";
import test from "node:test";
import { anySignal } from "../lib/abort-any";
import { keepScreenOn } from "../lib/wake-lock";

test("the stand-in for AbortSignal.any stops with the first signal, keeps its reason and lets the others go", () => {
  const user = new AbortController(), timeout = new AbortController(), reason = new Error("left"), removed: string[] = [];
  const remove = timeout.signal.removeEventListener.bind(timeout.signal); timeout.signal.removeEventListener = (type: string, listener: EventListener) => { removed.push(type); remove(type, listener); };
  const signal = anySignal([timeout.signal, user.signal]); let heard = 0; signal.addEventListener("abort", () => { heard++; });
  assert(signal instanceof AbortSignal && !signal.aborted); user.abort(reason);
  assert.equal(signal.reason, reason); assert.deepEqual(removed, ["abort"]); timeout.abort(new Error("late")); assert.equal(signal.reason, reason); assert.equal(heard, 1);
  assert.equal(anySignal([new AbortController().signal, user.signal]).reason, reason); assert.equal(anySignal([]).aborted, false);
});

test("the screen stays on while the camera is on, comes back with the page, and is let go afterwards", async () => {
  const saved = [Object.getOwnPropertyDescriptor(globalThis, "document"), Object.getOwnPropertyDescriptor(globalThis, "navigator")], page = Object.assign(new EventTarget(), { hidden: false });
  const locks: { released: boolean; release(): Promise<void> }[] = []; let refuse = false;
  const request = async (type: string) => { assert.equal(type, "screen"); if (refuse) throw new Error("low battery"); const lock = { released: false, release: async () => { lock.released = true; } }; locks.push(lock); return lock; };
  const settle = () => new Promise(resolve => setImmediate(resolve)), turn = async (hidden: boolean) => { page.hidden = hidden; page.dispatchEvent(new Event("visibilitychange")); await settle(); };
  Object.defineProperty(globalThis, "document", { configurable: true, value: page }); Object.defineProperty(globalThis, "navigator", { configurable: true, value: { wakeLock: { request } } });
  try {
    const stop = keepScreenOn(); await settle(); assert.equal(locks.length, 1); await turn(false); assert.equal(locks.length, 1);
    locks[0].released = true; await turn(true); assert.equal(locks.length, 1); await turn(false); assert.equal(locks.length, 2);
    stop(); await settle(); assert(locks[1].released); await turn(false); assert.equal(locks.length, 2);
    keepScreenOn()(); await settle(); assert(locks[2].released);
    refuse = true; keepScreenOn()(); await settle(); Object.defineProperty(globalThis, "navigator", { configurable: true, value: {} }); keepScreenOn()();
  } finally { for (const [index, name] of (["document", "navigator"] as const).entries()) if (saved[index]) Object.defineProperty(globalThis, name, saved[index]!); else Reflect.deleteProperty(globalThis, name); }
});
