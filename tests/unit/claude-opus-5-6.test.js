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

// Opus 5.6 (released 2026-12-21): $4 / $20 per 1M, cache read $0.20, 5m cache write $5.
// 1M context, 128K max output, always-on adaptive thinking (default medium, low..max),
// rejects thinking.type "disabled"/"enabled", forced tool_choice (any/tool), and sampling params.
const OPUS_56_PRICING = { input: 4, output: 20, cached: 0.2, reasoning: 20, cache_creation: 5 };
const OPUS_56_CAPS = {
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

describe("Claude Opus 5.6 registries", () => {
  it("is listed for Claude Code, Bedrock, GitHub Copilot, and OpenCode Zen", () => {
    expect(getModelsByProviderId("claude").some((m) => m.id === "claude-opus-5-6")).toBe(true);
    expect(getModelsByProviderId("bedrock").some((m) => m.id === "us.anthropic.claude-opus-5-6")).toBe(true);
    expect(getModelsByProviderId("bedrock").some((m) => m.id === "global.anthropic.claude-opus-5-6")).toBe(true);
    expect(getModelsByProviderId("github").some((m) => m.id === "claude-opus-5.6")).toBe(true);
    expect(getModelsByProviderId("opencode-zen").some((m) => m.id === "claude-opus-5-6")).toBe(true);
  });

  it("does not downgrade Opus 5.6 to Opus 5 in Kiro upstream normalization", () => {
    expect(normalizeKiroUpstreamModelId("claude-opus-5-6")).toBe("claude-opus-5.6");
    expect(normalizeKiroUpstreamModelId("claude-opus-5.6")).toBe("claude-opus-5.6");
    expect(normalizeKiroUpstreamModelId("claude-opus-5-6-20261221")).toBe("claude-opus-5.6");
  });
});

describe("Claude Opus 5.6 capabilities, thinking levels, and pricing", () => {
  it.each([
    ["claude", "claude-opus-5-6"],
    ["claude", "claude-opus-5-6-high"],
    ["claude", "claude-opus-5-6-medium"],
    ["claude", "claude-opus-5-6-low"],
    ["github", "claude-opus-5.6"],
    ["openrouter", "anthropic/claude-opus-5.6"],
    ["bedrock", "us.anthropic.claude-opus-5-6"],
    ["bedrock", "global.anthropic.claude-opus-5-6"],
    ["bedrock", "eu.anthropic.claude-opus-5-6"],
    ["vertex", "claude-opus-5-6@default"],
  ])("%s/%s resolves to always-on adaptive thinking with 1M/128K and strict guards", (provider, model) => {
    expect(getCapabilitiesForModel(provider, model)).toMatchObject(OPUS_56_CAPS);
  });

  it("advertises low..max thinking levels without none", () => {
    expect(getThinkingLevels("claude", "claude-opus-5-6")).toEqual(["low", "medium", "high", "xhigh", "max"]);
    expect(getThinkingLevels("github", "claude-opus-5.6")).toEqual(["low", "medium", "high", "xhigh", "max"]);
    expect(getThinkingLevels("bedrock", "global.anthropic.claude-opus-5-6")).toEqual(["low", "medium", "high", "xhigh", "max"]);
  });

  it.each([
    ["claude", "claude-opus-5-6"],
    ["claude", "claude-opus-5-6-high"],
    ["github", "claude-opus-5.6"],
    ["openrouter", "anthropic/claude-opus-5.6"],
    ["bedrock", "us.anthropic.claude-opus-5-6"],
    ["bedrock", "global.anthropic.claude-opus-5-6"],
  ])("prices %s/%s at exact Opus 5.6 rates", (provider, model) => {
    expect(getPricingForModel(provider, model)).toEqual(OPUS_56_PRICING);
  });

  it("prices regional Bedrock and Vertex variants via Opus 5.6 pattern instead of $5/$25 fallback", () => {
    expect(getPricingForModel("bedrock", "eu.anthropic.claude-opus-5-6")).toMatchObject(OPUS_56_PRICING);
    expect(getPricingForModel("vertex", "claude-opus-5-6@default")).toMatchObject(OPUS_56_PRICING);
  });
});

describe("Claude Opus 5.6 request shape & headers", () => {
  const prepare = (body, provider = "claude") =>
    prepareClaudeRequest({ max_tokens: 1024, messages: [{ role: "user", content: "hi" }], ...body }, provider);
  const think = (body) => applyThinking("claude", "claude-opus-5-6", body, "claude");

  it("clamps thinking off to low effort and never sends a thinking switch", () => {
    const body = think({ reasoning_effort: "none" });
    expect(body.thinking).toBeUndefined();
    expect(body.output_config).toEqual({ effort: "low" });
  });

  it("preserves explicit display summarized and supports xhigh/max effort", () => {
    const out = translateRequest(FORMATS.CLAUDE, FORMATS.CLAUDE, "claude-opus-5-6", {
      model: "claude-opus-5-6",
      max_tokens: 4096,
      stream: true,
      thinking: { type: "adaptive", display: "summarized" },
      output_config: { effort: "xhigh" },
      messages: [{ role: "user", content: "hi" }],
    }, true, null, "claude");
    expect(out.thinking).toEqual({ type: "adaptive", display: "summarized" });
    expect(out.output_config).toEqual({ effort: "xhigh" });
  });

  it("strips temperature, top_p, and top_k on both prepareClaudeRequest and stripUnsupportedParams", () => {
    const prepared = prepare({
      model: "claude-opus-5-6",
      temperature: 0.7,
      top_p: 0.9,
      top_k: 40,
    });
    expect(prepared.temperature).toBeUndefined();
    expect(prepared.top_p).toBeUndefined();
    expect(prepared.top_k).toBeUndefined();

    const bedrockPrepared = prepare({
      model: "global.anthropic.claude-opus-5-6",
      temperature: 0.5,
      top_p: 0.95,
      top_k: 20,
      thinking: { type: "disabled" },
      tool_choice: { type: "any" },
    }, "bedrock");
    expect(bedrockPrepared.temperature).toBeUndefined();
    expect(bedrockPrepared.top_p).toBeUndefined();
    expect(bedrockPrepared.top_k).toBeUndefined();
    expect(bedrockPrepared.thinking).toBeUndefined();
    expect(bedrockPrepared.output_config).toEqual({ effort: "low" });
    expect(bedrockPrepared.tool_choice).toEqual({ type: "auto" });

    const stripped = stripUnsupportedParams("claude", "claude-opus-5-6", {
      temperature: 0.5,
      top_p: 0.9,
      top_k: 40,
      max_tokens: 1024,
    });
    expect(stripped).toEqual({ max_tokens: 1024 });
  });

  it("guards native Claude Code passthrough requests against 400s", () => {
    const disabledOut = normalizeClaudePassthrough({
      model: "claude-opus-5-6",
      thinking: { type: "disabled" },
      tool_choice: { type: "tool", name: "Bash", disable_parallel_tool_use: true },
      temperature: 0.2,
      top_p: 0.9,
      top_k: 50,
      messages: [{ role: "user", content: "hi" }],
    }, "claude-opus-5-6");
    expect(disabledOut.thinking).toBeUndefined();
    expect(disabledOut.output_config).toEqual({ effort: "low" });
    expect(disabledOut.tool_choice).toEqual({ type: "auto", disable_parallel_tool_use: true });
    expect(disabledOut.temperature).toBeUndefined();
    expect(disabledOut.top_p).toBeUndefined();
    expect(disabledOut.top_k).toBeUndefined();

    const enabledOut = normalizeClaudePassthrough({
      model: "claude-opus-5-6",
      thinking: { type: "enabled", budget_tokens: 8192, display: "summarized" },
      messages: [{ role: "user", content: "hi" }],
    }, "claude-opus-5-6");
    expect(enabledOut.thinking).toEqual({ type: "adaptive", display: "summarized" });
  });

  it("covers the OpenAI-client path end to end", () => {
    const out = translateRequest(FORMATS.OPENAI, FORMATS.CLAUDE, "claude-opus-5-6", {
      model: "claude-opus-5-6",
      reasoning_effort: "none",
      temperature: 0.7,
      tool_choice: "required",
      tools: [{ type: "function", function: { name: "run", parameters: { type: "object", properties: {} } } }],
      messages: [{ role: "user", content: "hi" }],
    }, true, null, "claude");
    expect(out.thinking?.type).not.toBe("disabled");
    expect(out.output_config).toEqual({ effort: "low" });
    expect(out.tool_choice.type).toBe("auto");
    expect(out.temperature).toBeUndefined();
  });

  it("covers the GitHub Copilot /v1/messages path for claude-opus-5.6", () => {
    const openai = translateRequest(FORMATS.CLAUDE, FORMATS.OPENAI, "claude-opus-5.6", {
      max_tokens: 4096,
      stream: false,
      thinking: { type: "disabled" },
      tool_choice: { type: "any" },
      tools: [{ name: "Bash", description: "Run", input_schema: { type: "object", properties: {} } }],
      messages: [{ role: "user", content: "hi" }],
    }, false, null, "github");
    delete openai._toolNameMap;
    delete openai._customToolNames;
    openai.model = "claude-opus-5.6";
    const claude = translateRequest(FORMATS.OPENAI, FORMATS.CLAUDE, "claude-opus-5.6", openai, true, null, "github");
    expect(claude.thinking).toBeUndefined();
    expect(claude.output_config).toEqual({ effort: "low" });
    expect(claude.tool_choice?.type).toBe("auto");
  });

  it("sends heavy-agent beta flags and drops redact-thinking when display is summarized", () => {
    const executor = new DefaultExecutor("claude");
    const headers = executor.buildHeaders(
      { apiKey: "sk-test" },
      true,
      undefined,
      "claude-opus-5-6",
      { thinking: { type: "adaptive", display: "summarized" } },
    );
    const betaFlags = headers["Anthropic-Beta"].split(",").map((s) => s.trim());
    expect(betaFlags).toContain("advanced-tool-use-2025-11-20");
    expect(betaFlags).toContain("effort-2025-11-24");
    expect(betaFlags).not.toContain("redact-thinking-2026-02-12");
  });
});
