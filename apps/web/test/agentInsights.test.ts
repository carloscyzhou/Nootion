import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { curvePoints, heatLevel } from "../src/agents/AgentInsights";

const src = path.join(import.meta.dirname, "../src/agents");

describe("CLI insights", () => {
  it("maps heatmap intensity from fill to accent in five steps", () => {
    expect(heatLevel(0, 100)).toBe(0);
    expect(heatLevel(10, 100)).toBe(1);
    expect(heatLevel(40, 100)).toBe(2);
    expect(heatLevel(60, 100)).toBe(3);
    expect(heatLevel(100, 100)).toBe(4);
  });

  it("builds a stable SVG polyline", () => {
    expect(curvePoints([0, 50, 100], 100)).toBe("0.00,38.00 50.00,20.00 100.00,2.00");
  });

  it("replaces CLI task tabs with the insights pane and keeps settings", () => {
    const view = fs.readFileSync(path.join(src, "AgentView.tsx"), "utf8");
    expect(view).toContain("AgentInsightsPane");
    expect(view).toContain("data-agent-model");
    expect(view).toContain("{!cli && (");
    const insights = fs.readFileSync(path.join(src, "AgentInsights.tsx"), "utf8");
    expect(insights).toContain("data-insights-curve");
    expect(insights).toContain("data-insights-heat");
    expect(insights).toContain("agents.insights.quota");
    expect(insights).toContain("tabular-nums");
  });
});
