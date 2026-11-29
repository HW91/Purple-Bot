import { describe, expect, it } from "vitest";
import { describeBotRules } from "../src/botrules";
import { defaultBotConfig } from "../src/types";

describe("describeBotRules", () => {
  it("writes the settings as plain sentences", () => {
    const c = { ...defaultBotConfig("crypto"), probThreshold: 0.85, probMax: 0.95, timeDelaySec: 120, stopLossOn: true, stopLoss: 2, stopLossHoldSec: 20 };
    const t = describeBotRules(c).join("\n");
    expect(t).toMatch(/between 85% and 95%/);
    expect(t).toMatch(/Waits 120 seconds/);
    expect(t).toMatch(/Stop loss ON: sells when a trade is down \$2, but only after the loss has lasted 20 seconds/);
    expect(t).toMatch(/Real-money bot/);
  });
  it("says what is off and marks demo bots", () => {
    const t = describeBotRules({ ...defaultBotConfig("crypto"), demo: true, takeProfitOn: false }).join("\n");
    expect(t).toMatch(/Demo bot/);
    expect(t).toMatch(/Stop loss OFF/);
    expect(t).toMatch(/Take profit OFF/);
    expect(t).toMatch(/100% \(no upper limit\)/);
  });
});
