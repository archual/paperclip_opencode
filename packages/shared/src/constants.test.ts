import { describe, expect, it } from "vitest";
import { AGENT_DEFAULT_MAX_CONCURRENT_RUNS } from "./constants.js";

describe("AGENT_DEFAULT_MAX_CONCURRENT_RUNS", () => {
  it("defaults new agents to a single concurrent run", () => {
    expect(AGENT_DEFAULT_MAX_CONCURRENT_RUNS).toBe(1);
  });
});
