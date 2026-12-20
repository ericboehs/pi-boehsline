import assert from "node:assert/strict";
import test from "node:test";
import { nexusDisplay } from "../extensions/provider-usage/nexus.ts";

const now = Date.UTC(2030, 0, 1);
const flight = data => `<script>self.__next_f.push([1,${JSON.stringify(data)}])</script>`;

test("Nexus: split Flight strings, nested props, sub-percent windows and no invented pace", () => {
  const data = "2:" + JSON.stringify({
    planUsage: {
      overageStatus: { note: 'escaped " and }' },
      session: { usedPercent: 0.25, resetsAtMs: now + 6 * 3600000 },
      monthly: { usedPercent: "<1%", resetsAtMs: Date.UTC(2030, 1, 1) },
    },
    planTierLabel: "Example", planEndLabel: "Feb 1", creditsBalanceUsd: 2.5,
  });
  const result = nexusDisplay(`<html>${flight(data.slice(0, 10))}${flight(data.slice(10))}</html>`, now);
  assert.equal(result.value, "5H: <1% 1M: <1%");
  assert.match(result.commandText, /Plan: Example\nPlan end: Feb 1\nCredits: \$2.50/);
  assert.equal(result.windows[1].resets_at, "2030-02-01T00:00:00.000Z");
});

test("Nexus: null session and date-only monthly reset", () => {
  const result = nexusDisplay('1:{"planUsage":{"session":null,"monthly":{"usedPercent":0}},"monthlyResetLabel":"Feb 1"}');
  assert.equal(result.value, "1M: 0%");
  assert.match(result.commandText, /resets Feb 1/);
  assert.equal(result.windows[0].resets_at, undefined);
});

test("Nexus: unknown session span and missing plan", () => {
  assert.equal(nexusDisplay('{"planUsage":{"session":{"usedPercent":10},"monthly":{"usedPercent":21}}}').value, "session: 10% 1M: 21%");
  assert.throws(() => nexusDisplay('<html><a href="/login">Login</a></html>'), /cookie invalid or expired/);
});
