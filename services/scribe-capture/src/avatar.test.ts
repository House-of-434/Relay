import assert from "node:assert/strict";
import test from "node:test";

import { AvatarReactor, gestureForText } from "./avatar.js";

test("keyword rules map a segment to one gesture", () => {
  assert.equal(gestureForText("That is exactly right"), "nod");
  assert.equal(gestureForText("Thank you, great work"), "happy");
  assert.equal(gestureForText("Wow, no way"), "surprised");
  assert.equal(gestureForText("Hmm, maybe we should reconsider"), "thinking");
  assert.equal(gestureForText("Hello everyone"), "listen");
});

test("first match wins", () => {
  // Both happy and nod match; happy is the earlier rule.
  assert.equal(gestureForText("thanks, that's right"), "happy");
});

test("a question with no keyword reads as thinking", () => {
  assert.equal(gestureForText("what do you think?"), "thinking");
  assert.equal(gestureForText("is that the final number? "), "thinking");
});

test("empty or unmatched text is silent", () => {
  assert.equal(gestureForText("   "), null);
  assert.equal(gestureForText("we shipped the build to staging"), null);
});

test("cooldown suppresses repeats and recovers", () => {
  let now = 1_000;
  const reactor = new AvatarReactor({ cooldownMs: 4_000, now: () => now });
  assert.equal(reactor.react("yes, correct"), "nod");
  now += 1_000;
  assert.equal(reactor.react("great job"), null);
  now += 3_001;
  assert.equal(reactor.react("great job"), "happy");
});

test("a non-trigger does not consume the cooldown", () => {
  let now = 1_000;
  const reactor = new AvatarReactor({ cooldownMs: 4_000, now: () => now });
  assert.equal(reactor.react("just a sentence"), null);
  assert.equal(reactor.react("yes"), "nod");
});
