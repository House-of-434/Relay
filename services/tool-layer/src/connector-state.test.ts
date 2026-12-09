import assert from "node:assert/strict";
import test from "node:test";

import { NO_CONNECTORS, parseConnectorState } from "./infra/connector-state.js";

test("connector state carries both Google services and fails closed when absent", () => {
  assert.deepEqual(parseConnectorState({
    gmail: { connected: true },
    calendar: { connected: true },
  }), {
    github: { connected: false },
    notion: { connected: false },
    slack: { connected: false },
    gmail: { connected: true },
    calendar: { connected: true },
  });

  // A payload from a BFF that predates these fields is not connected.
  assert.deepEqual(parseConnectorState({
    github: { connected: true },
    notion: { connected: false },
    slack: { connected: true },
  }), {
    github: { connected: true },
    notion: { connected: false },
    slack: { connected: true },
    gmail: { connected: false },
    calendar: { connected: false },
  });
  assert.deepEqual(parseConnectorState({}), NO_CONNECTORS);
  assert.deepEqual(parseConnectorState(null), NO_CONNECTORS);
});
