import { describe, expect, it } from "vitest";

import { getModelsByProviderId } from "../../open-sse/config/providerModels.js";
import { normalizeKiroUpstreamModelId } from "../../open-sse/config/kiroConstants.js";
import { DefaultExecutor } from "../../open-sse/executors/default.js";
import { getCapabilitiesForModel } from "../../open-sse/providers/capabilities.js";
import { getPricingForModel } from "../../open-sse/providers/pricing.js";
import { getThinkingLevels } from "../../open-sse/providers/thinkingLevels.js";
import { stripUnsupportedParams } from "../../open-sse/translator/concerns/paramSupport.js";
import { applyThinking } from "../../open-sse/translator/concerns/thinkingUnified.js";
import { normalizeClaudePassthrough, prepareClaudeRequest } from "../../open-sse/translator/formats/claude.js";
import { translateRequest } from "../../open-sse/translator/index.js";
import { FORMATS } from "../../open-sse/translator/formats.js";
import "../translator/registerAll.js";

// Sonnet 5.6 (released 2026-12-21): $2 / $10 per 1M, cache read $0.10, 5m cache write $2.50.
// 1M context, 128K max output, always-on adaptive thinking (default medium, low..max),
// rejects thinking.type "disabled"/"enabled", forced tool_choice (any/tool), and sampling params.
const SONNET_56_PRICING = { input: 2, output: 10, cached: 0.1, reasoning: 10, cache_creation: 2.5 };
const SONNET_56_CAPS = {
  vision: true,
  pdf: true,
  reasoning: true,
  search: true,
  thinkingFormat: "claude-adaptive",
  thinkingCanDisable: false,
  forcedToolChoice: false,
  samplingParams: false,
  contextWindow: 1000000,
  maxOutput: 128000,
};

describe("Claude Sonnet 5.6 registries", () => {
  it("is listed for Claude Code, Bedrock, GitHub Copilot, and OpenCode Zen", () => {
    expect(getModelsByProviderId("claude").some((m) => m.id === "claude-sonnet-5-6")).toBe(true);
    expect(getModelsByProviderId("bedrock").some((m) => m.id === "us.anthropic.claude-sonnet-5-6")).toBe(true);
    expect(getModelsByProviderId("bedrock").some((m) => m.id === "global.anthropic.claude-sonnet-5-6")).toBe(true);
    expect(getModelsByProviderId("github").some((m) => m.id === "claude-sonnet-5.6")).toBe(true);
    expect(getModelsByProviderId("opencode-zen").some((m) => m.id === "claude-sonnet-5-6")).toBe(true);
  });

  it("does not downgrade Sonnet 5.6 to Sonnet 5 in Kiro upstream normalization", () => {
    expect(normalizeKiroUpstreamModelId("claude-sonnet-5-6")).toBe("claude-sonnet-5.6");
    expect(normalizeKiroUpstreamModelId("claude-sonnet-5.6")).toBe("claude-sonnet-5.6");
    expect(normalizeKiroUpstreamModelId("claude-sonnet-5-6-20261221")).toBe("claude-sonnet-5.6");
  });
});

describe("Claude Sonnet 5.6 capabilities, thinking levels, and pricing", () => {
  it.each([
    ["claude", "claude-sonnet-5-6"],
    ["claude", "claude-sonnet-5-6-high"],
    ["claude", "claude-sonnet-5-6-medium"],
    ["claude", "claude-sonnet-5-6-low"],
    ["github", "claude-sonnet-5.6"],
    ["openrouter", "anthropic/claude-sonnet-5.6"],
    ["bedrock", "us.anthropic.claude-sonnet-5-6"],
    ["bedrock", "global.anthropic.claude-sonnet-5-6"],
    ["bedrock", "eu.anthropic.claude-sonnet-5-6"],
    ["vertex", "claude-sonnet-5-6@default"],
  ])("%s/%s resolves to always-on adaptive thinking with 1M/128K and strict guards", (provider, model) => {
    const caps = getCapabilitiesForModel(provider, model);
    expect(caps).toMatchObject(SONNET_56_CAPS);
    // Unlike Sonnet 5.5, Sonnet 5.6 does not use thinkingOffType "between_tools"
    expect(caps.thinkingOffType).toBeUndefined();
  });

  it("advertises low..max thinking levels without none", () => {
    expect(getThinkingLevels("claude", "claude-sonnet-5-6")).toEqual(["low", "medium", "high", "xhigh", "max"]);
    expect(getThinkingLevels("github", "claude-sonnet-5.6")).toEqual(["low", "medium", "high", "xhigh", "max"]);
    expect(getThinkingLevels("bedrock", "global.anthropic.claude-sonnet-5-6")).toEqual(["low", "medium", "high", "xhigh", "max"]);
  });

  it.each([
    ["claude", "claude-sonnet-5-6"],
    ["claude", "claude-sonnet-5-6-high"],
    ["github", "claude-sonnet-5.6"],
    ["openrouter", "anthropic/claude-sonnet-5.6"],
    ["bedrock", "us.anthropic.claude-sonnet-5-6"],
    ["bedrock", "global.anthropic.claude-sonnet-5-6"],
  ])("prices %s/%s at exact Sonnet 5.6 rates", (provider, model) => {
    expect(getPricingForModel(provider, model)).toEqual(SONNET_56_PRICING);
  });

  it("prices regional Bedrock and Vertex variants via Sonnet 5.6 pattern instead of $3/$15 fallback", () => {
    expect(getPricingForModel("bedrock", "eu.anthropic.claude-sonnet-5-6")).toMatchObject(SONNET_56_PRICING);
    expect(getPricingForModel("vertex", "claude-sonnet-5-6@default")).toMatchObject(SONNET_56_PRICING);
  });
});

describe("Claude Sonnet 5.6 request shape & headers", () => {
  const prepare = (body, provider = "claude") =>
    prepareClaudeRequest({ max_tokens: 1024, messages: [{ role: "user", content: "hi" }], ...body }, provider);
  const think = (body) => applyThinking("claude", "claude-sonnet-5-6", body, "claude");

  it("clamps thinking off to low effort and never sends disabled or between_tools", () => {
    const body = think({ reasoning_effort: "none" });
    expect(body.thinking).toBeUndefined();
    expect(body.output_config).toEqual({ effort: "low" });
  });

  it("strips temperature, top_p, and top_k on prepareClaudeRequest, stripUnsupportedParams, and passthrough", () => {
    const prepared = prepare({
      model: "claude-sonnet-5-6",
      temperature: 0.7,
      top_p: 0.9,
      top_k: 40,
      thinking: { type: "disabled" },
      tool_choice: { type: "any" },
    });
    expect(prepared.temperature).toBeUndefined();
    expect(prepared.top_p).toBeUndefined();
    expect(prepared.top_k).toBeUndefined();
    expect(prepared.thinking).toBeUndefined();
    expect(prepared.output_config).toEqual({ effort: "low" });
    expect(prepared.tool_choice).toEqual({ type: "auto" });

    expect(stripUnsupportedParams("claude", "claude-sonnet-5-6", {
      temperature: 0.5,
      top_p: 0.9,
      top_k: 40,
      max_tokens: 1024,
    })).toEqual({ max_tokens: 1024 });

    const passthrough = normalizeClaudePassthrough({
      model: "claude-sonnet-5-6",
      thinking: { type: "disabled" },
      tool_choice: { type: "tool", name: "Bash" },
      temperature: 0.2,
      top_p: 0.8,
      top_k: 10,
      messages: [{ role: "user", content: "hi" }],
    }, "claude-sonnet-5-6");
    expect(passthrough.thinking).toBeUndefined();
    expect(passthrough.output_config).toEqual({ effort: "low" });
    expect(passthrough.tool_choice).toEqual({ type: "auto" });
    expect(passthrough.temperature).toBeUndefined();
    expect(passthrough.top_p).toBeUndefined();
    expect(passthrough.top_k).toBeUndefined();
  });

  it("covers the OpenAI-client and GitHub Copilot /v1/messages paths end to end", () => {
    const out = translateRequest(FORMATS.OPENAI, FORMATS.CLAUDE, "claude-sonnet-5-6", {
      model: "claude-sonnet-5-6",
      reasoning_effort: "none",
      temperature: 0.5,
      tool_choice: "required",
      tools: [{ type: "function", function: { name: "run", parameters: { type: "object", properties: {} } } }],
      messages: [{ role: "user", content: "hi" }],
    }, true, null, "claude");
    expect(out.thinking).toBeUndefined();
    expect(out.output_config).toEqual({ effort: "low" });
    expect(out.tool_choice.type).toBe("auto");
    expect(out.temperature).toBeUndefined();

    const openai = translateRequest(FORMATS.CLAUDE, FORMATS.OPENAI, "claude-sonnet-5.6", {
      max_tokens: 4096,
      stream: false,
      thinking: { type: "disabled" },
      tool_choice: { type: "any" },
      tools: [{ name: "Bash", description: "Run", input_schema: { type: "object", properties: {} } }],
      messages: [{ role: "user", content: "hi" }],
    }, false, null, "github");
    delete openai._toolNameMap;
    delete openai._customToolNames;
    openai.model = "claude-sonnet-5.6";
    const claude = translateRequest(FORMATS.OPENAI, FORMATS.CLAUDE, "claude-sonnet-5.6", openai, true, null, "github");
    expect(claude.thinking).toBeUndefined();
    expect(claude.output_config).toEqual({ effort: "low" });
    expect(claude.tool_choice?.type).toBe("auto");
  });

  it("includes heavy-agent beta flags for claude-sonnet-5-6", () => {
    const executor = new DefaultExecutor("claude");
    const headers = executor.buildHeaders({ apiKey: "sk-test" }, true, undefined, "claude-sonnet-5-6");
    const betaFlags = headers["Anthropic-Beta"].split(",").map((s) => s.trim());
    expect(betaFlags).toContain("advanced-tool-use-2025-11-20");
    expect(betaFlags).toContain("effort-2025-11-24");
  });
});
