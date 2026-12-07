import "open-sse/index.js";

import {
  getProviderCredentials,
  markAccountUnavailable,
  clearAccountError,
  extractApiKey,
  isValidApiKey,
} from "../services/auth.js";
import { handleAntigravityQuotaError, clearAntigravityStrikes } from "../services/antigravityQuota.js";
import { getSettings } from "@/lib/localDb";
import { getModelInfo, getComboModels } from "../services/model.js";
import { handleChatCore } from "open-sse/handlers/chatCore.js";
import { DEFAULT_HEADROOM_URL } from "@/lib/headroom/detect";
import { getTransform as getPxpipeTransform } from "@/lib/pxpipe/loader.js";
import { appendPxpipeEvent } from "@/lib/pxpipe/events.js";
import { errorResponse, unavailableResponse } from "open-sse/utils/error.js";
import { classifyClaudeError } from "open-sse/utils/claudeCloaking.js";
import { upstreamResponseHeaders } from "open-sse/utils/upstreamHeaders.js";
import { handleComboChat, handleFusionChat, detectRequiredCapabilities } from "open-sse/services/combo.js";
import { augmentModelsWithCapacityAdapter, withCapacityAdapterStripping, getActiveAdapterStrategy } from "open-sse/services/capacityAdapter.js";
import { handleBypassRequest } from "open-sse/utils/bypassHandler.js";
import { HTTP_STATUS, HEADER_TIMEOUT_MARKER } from "open-sse/config/runtimeConfig.js";
import { detectFormatByEndpoint } from "open-sse/translator/formats.js";
import { resolveSessionIdentity } from "open-sse/utils/sessionManager.js";
import * as log from "../utils/logger.js";
import { updateProviderCredentials, checkAndRefreshToken } from "../services/tokenRefresh.js";
import { getProjectIdForConnection } from "open-sse/services/projectId.js";
import { stripModelContextMarker } from "open-sse/utils/modelMarkers.js";
import { getKeyAccessContext, enforceKeyAccess, filterAdapterModels } from "../services/keyAccess.js";
import { recordRequestMetric, errorTypeForStatus, outcomeForStatus } from "@/lib/db/repos/requestMetricsRepo.js";
import { resolveSmartChoice } from "../services/systemoneRouter.js";
import { resolveFailurePolicy, breakerGate, recordProviderFailure, recordProviderSuccess, dropServerTools } from "open-sse/services/providerBreaker.js";

// Per-request ops context: which model/combo the client asked for, and how
// the last upstream stream attempt ended (set by the account loop), so the
// request row reflects mid-stream failures and normal Responses-API closes.
const requestOps = new WeakMap();

/**
 * Handle chat completion request
 * Supports: OpenAI, Claude, Gemini, OpenAI Responses API formats
 * Format detection and translation handled by translator
 *
 * Also records the ops metric for what the client got (kind "request"). A
 * streamed request is recorded when its stream ends.
 */
export async function handleChat(request, clientRawRequest = null) {
  const ops = { startedAt: Date.now(), model: null, stream: null, lastStream: null };
  requestOps.set(request, ops);
  let response;
  try {
    response = await handleChatInner(request, clientRawRequest, (model, stream) => { ops.model = model; ops.stream = stream; });
  } catch (error) {
    if (ops.model) recordRequestOutcome(request, ops, { status: request?.signal?.aborted ? 499 : 500 });
    throw error;
  }
  if (!ops.model || !response) return response;
  const status = response.status;
  const isStream = status >= 200 && status < 300 && (response.headers.get("content-type") || "").includes("text/event-stream") && response.body;
  if (!isStream) {
    recordRequestOutcome(request, ops, { status });
    return response;
  }
  return new Response(watchStreamOutcome(response.body, ops, (end) => recordRequestOutcome(request, ops, end)), {
    status: response.status, statusText: response.statusText, headers: response.headers,
  });
}

function recordRequestOutcome(request, ops, { status, ttftMs = null, errorType = null }) {
  let endpoint = null;
  try { endpoint = new URL(request.url).pathname; } catch { /* keep null */ }
  recordRequestMetric({
    kind: "request",
    model: ops.model,
    apiKey: extractApiKey(request),
    endpoint,
    stream: ops.stream,
    status,
    outcome: outcomeForStatus(status),
    errorType: errorType || errorTypeForStatus(status),
    ttftMs,
    totalMs: Date.now() - ops.startedAt,
  });
}

// Pass a stream through unchanged and report how it ended. TTFT is measured
// from request arrival (header wait, account walk and combo probe included).
// The upstream attempt's own verdict wins where the bytes alone mislead: an
// in-band error before [DONE], or a client that closes right after a completed
// Responses-API stream (codex does that on response.completed).
function watchStreamOutcome(body, ops, report) {
  const reader = body.getReader();
  let ttft = null;
  let done = false;
  const finish = (fallback) => {
    if (done) return;
    done = true;
    const last = ops.lastStream;
    const end = last && (last.outcome === "error" || (last.outcome === "ok" && fallback.status === 499)) ? last : fallback;
    report({ status: end.status, errorType: end.errorType || null, ttftMs: ttft });
  };
  return new ReadableStream({
    async pull(controller) {
      try {
        const { done: end, value } = await reader.read();
        if (end) { finish({ status: 200 }); controller.close(); return; }
        if (ttft == null) ttft = Date.now() - ops.startedAt;
        controller.enqueue(value);
      } catch (error) {
        finish({ status: 502, errorType: "stream_error" });
        controller.error(error);
      }
    },
    cancel(reason) {
      finish({ status: 499, errorType: "client_abort" });
      return reader.cancel(reason);
    },
  });
}

async function handleChatInner(request, clientRawRequest = null, noteTarget = () => {}) {
  let body;
  try {
    body = await request.json();
  } catch {
    log.warn("CHAT", "Invalid JSON body");
    return errorResponse(HTTP_STATUS.BAD_REQUEST, "Invalid JSON body");
  }

  // Build clientRawRequest for logging (if not provided)
  if (!clientRawRequest) {
    const url = new URL(request.url);
    clientRawRequest = {
      endpoint: url.pathname,
      body,
      headers: Object.fromEntries(request.headers.entries())
    };
  }
  // Claude Code marks a 1M-context request as `<model>[1m]`; the marker matches
  // no combo, alias or provider/model pair, so it must not reach resolution.
  // The capability travels in the anthropic-beta header, forwarded as-is.
  const { model: modelStr, contextMarker } = stripModelContextMarker(body.model);
  if (contextMarker) body.model = modelStr;

  const session = resolveSessionIdentity({ headers: clientRawRequest?.headers, body });
  const sessionId = session?.sessionId || null;

  // Request summary is emitted as the unified "▶" line in chatCore (has fmt/thinking/account)

  // Log API key (masked)
  const authHeader = request.headers.get("Authorization");
  const apiKey = extractApiKey(request);
  if (authHeader && apiKey) {
    const masked = log.maskKey(apiKey);
    log.debug("AUTH", `API Key: ${masked}`);
  } else {
    log.debug("AUTH", "No API key provided (local mode)");
  }

  // Enforce API key if enabled in settings
  const settings = await getSettings();
  if (settings.requireApiKey) {
    if (!apiKey) {
      log.warn("AUTH", "Missing API key (requireApiKey=true)");
      return errorResponse(HTTP_STATUS.UNAUTHORIZED, "Missing API key");
    }
    const valid = await isValidApiKey(apiKey);
    if (!valid) {
      log.warn("AUTH", "Invalid API key (requireApiKey=true)");
      return errorResponse(HTTP_STATUS.UNAUTHORIZED, "Invalid API key");
    }
  }

  if (!modelStr) {
    log.warn("CHAT", "Missing model");
    return errorResponse(HTTP_STATUS.BAD_REQUEST, "Missing model");
  }
  noteTarget(modelStr, body.stream === true);

  // Per-key access control: a restricted key may call only its listed combos and
  // models. Checked once on the requested target, before bypass, combo expansion
  // and any credential lookup; an allowed combo grants the members it routes to.
  const keyAccess = await getKeyAccessContext(request);
  const keyAccessDenied = await enforceKeyAccess(keyAccess, modelStr);
  if (keyAccessDenied) return keyAccessDenied;

  // Bypass naming/warmup requests before combo rotation to avoid wasting rotation slots
  const userAgent = request?.headers?.get("user-agent") || "";
  const bypassResponse = handleBypassRequest(body, modelStr, userAgent, !!settings.ccFilterNaming);
  if (bypassResponse) {
    noteTarget(null); // answered locally, never reached an upstream: not ops traffic
    return bypassResponse.response || bypassResponse;
  }

  const requiredCapabilities = detectRequiredCapabilities(body);

  // Check if model is a combo (has multiple models with fallback)
  const comboModels = await getComboModels(modelStr);
  if (comboModels) {
    // Check for combo-specific strategy first, fallback to global
    const comboStrategies = settings.comboStrategies || {};
    const comboSpecificStrategy = comboStrategies[modelStr]?.fallbackStrategy;
    const comboStrategy = comboSpecificStrategy || settings.comboStrategy || "fallback";
    const augmentedModels = await filterAdapterModels(keyAccess, augmentModelsWithCapacityAdapter(comboModels, requiredCapabilities, settings), comboModels);
    const adapterAdded = augmentedModels.filter((m) => !comboModels.includes(m));

    if (comboStrategy === "fusion") {
      log.info("CHAT", `Combo "${modelStr}" with ${comboModels.length} models (strategy: fusion)`);
      return handleFusionChat({
        body,
        models: comboModels,
        handleSingleModel: (b, m, isPanel) => {
          let cleanRawReq = clientRawRequest;
          if (isPanel && clientRawRequest) {
            const { tools, tool_choice, ...cleanBody } = clientRawRequest.body || {};
            cleanRawReq = { ...clientRawRequest, body: cleanBody };
          }
          return handleSingleModelChat(b, m, cleanRawReq, request, apiKey);
        },
        log,
        comboName: modelStr,
        judgeModel: comboStrategies[modelStr]?.judgeModel,
        tuning: comboStrategies[modelStr]?.fusionTuning,
      });
    }

    const comboStickyLimit = settings.comboStickyRoundRobinLimit;
    const comboCfg = comboStrategies[modelStr] || {};
    log.info("CHAT", `Combo "${modelStr}" with ${augmentedModels.length} models (strategy: ${comboStrategy}, sticky: ${comboStickyLimit})`);
    return handleComboChat({
      body,
      models: augmentedModels,
      handleSingleModel: withCapacityAdapterStripping(
        (b, m) => handleSingleModelChat(b, m, clientRawRequest, request, apiKey),
        adapterAdded
      ),
      log,
      comboName: modelStr,
      comboStrategy,
      comboStickyLimit,
      signal: request?.signal,
      sessionId,
      smartPolicy: comboCfg.smartPolicy || "smart",
      sessionSticky: comboCfg.sessionSticky !== false,
      confidenceThreshold: typeof comboCfg.confidenceThreshold === "number" ? comboCfg.confidenceThreshold : 0.8,
      resolveSmartChoice: comboStrategy === "smart"
        ? (b, m) => resolveSmartChoice({
            body: b,
            models: m,
            routerModel: comboCfg.routerModel,
            log,
          })
        : null,
    });
  }

  // Single model request — may still switch to a capacity-adapter model if the
  // target lacks a capability the request needs (e.g. no vision, request has an image).
  const soloAugmented = await filterAdapterModels(keyAccess, augmentModelsWithCapacityAdapter([modelStr], requiredCapabilities, settings), [modelStr]);
  if (soloAugmented.length > 1) {
    const adapterAdded = soloAugmented.filter((m) => m !== modelStr);
    log.info("CHAT", `Capacity adapter for [${[...requiredCapabilities].join(",")}] on "${modelStr}" → trying ${soloAugmented.join(", ")}`);
    return handleComboChat({
      body,
      models: soloAugmented,
      handleSingleModel: withCapacityAdapterStripping(
        (b, m) => handleSingleModelChat(b, m, clientRawRequest, request, apiKey),
        adapterAdded
      ),
      log,
      comboName: modelStr,
      comboStrategy: getActiveAdapterStrategy(requiredCapabilities, settings),
      signal: request?.signal
    });
  }

  return handleSingleModelChat(body, modelStr, clientRawRequest, request, apiKey, contextMarker ? `${modelStr.slice(modelStr.indexOf("/") + 1)}[${contextMarker}]` : null);
}

/**
 * Handle single model chat request
 */
async function handleSingleModelChat(body, modelStr, clientRawRequest = null, request = null, apiKey = null, requestedModel = null) {
  const modelInfo = await getModelInfo(modelStr);

  // If provider is null, this might be a combo name - check and handle
  if (!modelInfo.provider) {
    const comboModels = await getComboModels(modelStr);
    if (comboModels) {
      const chatSettings = await getSettings();
      // Check for combo-specific strategy first, fallback to global
      const comboStrategies = chatSettings.comboStrategies || {};
      const comboSpecificStrategy = comboStrategies[modelStr]?.fallbackStrategy;
      const comboStrategy = comboSpecificStrategy || chatSettings.comboStrategy || "fallback";
      const requiredCapabilities = detectRequiredCapabilities(body);
      // Nested combo (a combo member that is itself a combo): the access decision
      // was made on the outer target; only drop adapter models the key may not call.
      const keyAccess = await getKeyAccessContext(request);
      const augmentedModels = await filterAdapterModels(keyAccess, augmentModelsWithCapacityAdapter(comboModels, requiredCapabilities, chatSettings), comboModels);
      const adapterAdded = augmentedModels.filter((m) => !comboModels.includes(m));

      if (comboStrategy === "fusion") {
        log.info("CHAT", `Combo "${modelStr}" with ${comboModels.length} models (strategy: fusion)`);
        return handleFusionChat({
          body,
          models: comboModels,
          handleSingleModel: (b, m, isPanel) => {
            let cleanRawReq = clientRawRequest;
            if (isPanel && clientRawRequest) {
              const { tools, tool_choice, ...cleanBody } = clientRawRequest.body || {};
              cleanRawReq = { ...clientRawRequest, body: cleanBody };
            }
            return handleSingleModelChat(b, m, cleanRawReq, request, apiKey);
          },
          log,
          comboName: modelStr,
          judgeModel: comboStrategies[modelStr]?.judgeModel,
          tuning: comboStrategies[modelStr]?.fusionTuning,
        });
      }

      const comboStickyLimit = chatSettings.comboStickyRoundRobinLimit;
      const comboCfg = comboStrategies[modelStr] || {};
      const nestedSession = resolveSessionIdentity({ headers: clientRawRequest?.headers, body });
      const nestedSessionId = nestedSession?.sessionId || null;
      log.info("CHAT", `Combo "${modelStr}" with ${augmentedModels.length} models (strategy: ${comboStrategy}, sticky: ${comboStickyLimit})`);
      return handleComboChat({
        body,
        models: augmentedModels,
        handleSingleModel: withCapacityAdapterStripping(
          (b, m) => handleSingleModelChat(b, m, clientRawRequest, request, apiKey),
          adapterAdded
        ),
        log,
        comboName: modelStr,
        comboStrategy,
        comboStickyLimit,
        signal: request?.signal,
        sessionId: nestedSessionId,
        smartPolicy: comboCfg.smartPolicy || "smart",
        sessionSticky: comboCfg.sessionSticky !== false,
        confidenceThreshold: typeof comboCfg.confidenceThreshold === "number" ? comboCfg.confidenceThreshold : 0.8,
        resolveSmartChoice: comboStrategy === "smart"
          ? (b, m) => resolveSmartChoice({
              body: b,
              models: m,
              routerModel: comboCfg.routerModel,
              log,
            })
          : null,
      });
    }
    log.warn("CHAT", "Invalid model format", { model: modelStr });
    return errorResponse(HTTP_STATUS.BAD_REQUEST, "Invalid model format");
  }

  const { provider, model } = modelInfo;

  // Routing shown in the unified "▶" line (client model → provider/model)

  // Extract userAgent from request
  const userAgent = request?.headers?.get("user-agent") || "";

  // Client disconnect: stop walking accounts and don't blame the account for it.
  const clientSignal = request?.signal;
  const clientGone = () => {
    log.info("CHAT", `client closed → stop ${provider}/${model}`);
    return errorResponse(499, "Client closed request");
  };

  // Try with available accounts (fallback on errors)
  const excludeConnectionIds = new Set();
  let lastError = null;
  let lastStatus = null;
  let lastHeaders = null;

  const failurePolicy = resolveFailurePolicy(await getSettings(), provider);
  const gate = breakerGate(provider, failurePolicy);
  if (gate.open) {
    log.warn("BREAKER", `${provider} open, skipping (${Math.ceil(gate.retryAfterMs / 1000)}s left)`);
    return unavailableResponse(HTTP_STATUS.SERVICE_UNAVAILABLE, `[${provider}/${model}] circuit breaker open`,
      new Date(Date.now() + gate.retryAfterMs).toISOString(), `${Math.ceil(gate.retryAfterMs / 1000)}s`);
  }
  if (gate.probe) log.info("BREAKER", `${provider} half-open, sending a probe`);

  if (failurePolicy.noServerTools) {
    const st = dropServerTools(body);
    if (st.reject) {
      log.warn("CHAT", `[${provider}/${model}] server tools not supported here (${st.dropped.join(", ")}) → 400`);
      return errorResponse(HTTP_STATUS.BAD_REQUEST,
        `[${provider}/${model}] The ${st.dropped.join(", ")} tool is not available on this route. Do the task another way (for web search, use a different search tool such as a Tavily or other MCP/CLI web search).`);
    }
    if (st.body !== body) {
      log.info("CHAT", `[${provider}/${model}] dropped server tools not supported here: ${st.dropped.join(", ")}`);
      body = st.body;
    }
  }

  while (true) {
    if (clientSignal?.aborted) return clientGone();
    const credentials = await getProviderCredentials(provider, excludeConnectionIds, model, { requestedModel: requestedModel || model });

    // All accounts unavailable
    if (!credentials || credentials.allRateLimited) {
      if (credentials?.allRateLimited) {
        const errorMsg = lastError || credentials.lastError || "Unavailable";
        const status = HTTP_STATUS.SERVICE_UNAVAILABLE;
        log.warn("CHAT", `[${provider}/${model}] ${errorMsg} (${credentials.retryAfterHuman})`);
        return unavailableResponse(status, `[${provider}/${model}] ${errorMsg}`, credentials.retryAfter, credentials.retryAfterHuman, lastHeaders);
      }
      if (excludeConnectionIds.size === 0) {
        log.warn("AUTH", `No active credentials for provider: ${provider}`);
        return errorResponse(HTTP_STATUS.NOT_FOUND, `No active credentials for provider: ${provider}`);
      }
      log.warn("CHAT", "No more accounts available", { provider });
      return errorResponse(lastStatus || HTTP_STATUS.SERVICE_UNAVAILABLE, lastError || "All accounts unavailable", lastHeaders);
    }

    // Account selection shown in the unified "▶" line (acc:...)
    const refreshedCredentials = await checkAndRefreshToken(provider, credentials);
    if (provider === "codex") {
      // Bind capabilities to this request's selected account, not a process-wide
      // union: new models must not lose reasoning or image input to stale tables.
      const { resolveCodexModels } = await import("@/lib/codexModels");
      const catalog = await resolveCodexModels({ ...credentials._connection, ...refreshedCredentials, id: credentials.connectionId });
      const baseModel = model.replace(/\([^()]+\)\s*$/, "").trim();
      refreshedCredentials.codexModelMetadata = catalog.models.find((entry) => entry.id === baseModel);
    }

    // Ensure real project ID is available for providers that need it (P0 fix: cold miss)
    if ((provider === "antigravity" || provider === "gemini-cli") && !refreshedCredentials.projectId) {
      const pid = await getProjectIdForConnection(credentials.connectionId, refreshedCredentials.accessToken, provider);
      if (pid) {
        refreshedCredentials.projectId = pid;
        // Persist to DB in background so subsequent requests have it immediately
        updateProviderCredentials(credentials.connectionId, { projectId: pid }).catch(() => { });
      }
    }

    // Use shared chatCore
    const chatSettings = await getSettings();
    const providerThinking = (chatSettings.providerThinking || {})[provider] || null;
    const attemptStart = Date.now();
    let attemptRecorded = false;
    const recordAttempt = (m) => {
      if (attemptRecorded) return;
      attemptRecorded = true;
      const ops = request ? requestOps.get(request) : null;
      if (ops) ops.lastStream = m;
      recordRequestMetric({
        kind: "attempt", provider, model, connectionId: credentials.connectionId,
        apiKey, stream: body.stream === true, totalMs: Date.now() - attemptStart, ...m,
      });
    };
    let result;
    try {
    result = await handleChatCore({
      body: { ...body, model: `${provider}/${model}` },
      modelInfo: { provider, model },
      credentials: refreshedCredentials,
      log,
      clientRawRequest,
      connectionId: credentials.connectionId,
      userAgent,
      apiKey,
      ccFilterNaming: !!chatSettings.ccFilterNaming,
      rtkEnabled: !!chatSettings.rtkEnabled,
      headroomEnabled: !!chatSettings.headroomEnabled,
      headroomUrl: chatSettings.headroomUrl || DEFAULT_HEADROOM_URL,
      headroomCompressUserMessages: !!chatSettings.headroomCompressUserMessages,
      headroomTimeoutMs: chatSettings.headroomTimeoutMs,
      cavemanEnabled: !!chatSettings.cavemanEnabled,
      cavemanLevel: chatSettings.cavemanLevel || "full",
      ponytailEnabled: !!chatSettings.ponytailEnabled,
      ponytailLevel: chatSettings.ponytailLevel || "full",
      customPromptEnabled: !!chatSettings.customPromptEnabled,
      customPrompt: chatSettings.customPrompt || "",
      reaAllowEnabled: !!chatSettings.reaAllowEnabled,
      pxpipeEnabled: !!chatSettings.pxpipeEnabled,
      pxpipeMinChars: chatSettings.pxpipeMinChars,
      pxpipeTimeoutMs: chatSettings.pxpipeTimeoutMs,
      // Lazily warms the in-process module on first use; null when not installed (fail-open)
      pxpipeTransform: chatSettings.pxpipeEnabled ? await getPxpipeTransform() : null,
      onPxpipeEvent: appendPxpipeEvent,
      providerThinking,
      // Per-provider user overrides (custom headers) from settings
      providerOverrides: (chatSettings.providerOverrides || {})[provider] || null,
      // Detect source format by endpoint + body
      sourceFormatOverride: request?.url ? detectFormatByEndpoint(new URL(request.url).pathname, body) : null,
      clientSignal,
      onStreamOutcome: recordAttempt,
      onCredentialsRefreshed: async (newCreds) => {
        await updateProviderCredentials(credentials.connectionId, {
          ...newCreds,
          existingProviderSpecificData: credentials.providerSpecificData,
          testStatus: "active"
        });
      },
      onRequestSuccess: async () => {
        recordProviderSuccess(provider);
        await clearAccountError(credentials.connectionId, credentials, model);
        // "Consecutive" strikes: a success clears the breaker for this pair.
        clearAntigravityStrikes(credentials.connectionId, model);
      }
    });
    } catch (error) {
      recordAttempt(clientSignal?.aborted
        ? { status: 499, outcome: "aborted", errorType: "client_abort" }
        : { status: 502, outcome: "error", errorType: "upstream_exception" });
      throw error;
    }

    // Checked before any account bookkeeping: an abort mid-body surfaces as a 502
    // that would otherwise lock a healthy account and move on to the next one.
    if (clientSignal?.aborted) {
      result.response?.body?.cancel?.().catch(() => { });
      recordAttempt({ status: 499, outcome: "aborted", errorType: "client_abort" });
      return clientGone();
    }

    // Streams report their own end through onStreamOutcome; everything else ends here.
    const isStream = result.success && (result.response?.headers?.get?.("content-type") || "").includes("text/event-stream");
    if (!isStream) {
      const status = result.success ? (result.response?.status || 200) : result.status;
      recordAttempt({ status, outcome: outcomeForStatus(status), errorType: errorTypeForStatus(status) });
    }

    if (result.success) return result.response;

    const headerTimeout = result.status === HTTP_STATUS.BAD_GATEWAY && String(result.error).includes(HEADER_TIMEOUT_MARKER);
    if (headerTimeout || result.status >= 500) {
      if (recordProviderFailure(provider, failurePolicy)) {
        log.warn("BREAKER", `${provider} open for ${failurePolicy.breaker.cooldownMs / 1000}s after ${failurePolicy.breaker.threshold} failures`);
      }
    }

    // Opt-in per provider (noLockOnTimeout): a header timeout says this request was slow,
    // not that the account is unhealthy. Skip the account for this request only.
    if (headerTimeout && failurePolicy.noLockOnTimeout) {
      log.warn("FALLBACK", `⇄ ACC:${credentials.connectionName} header timeout → NEXT ACCOUNT (not locked)`);
      excludeConnectionIds.add(credentials.connectionId);
      lastError = result.error;
      lastStatus = result.status;
      lastHeaders = upstreamResponseHeaders(result.response?.headers);
      continue;
    }

    // A request-scoped Claude failure (model-level 429, entitlement refusal,
    // transport error) belongs to this request. Rotating accounts or cooling
    // the credential down would evict a healthy connection.
    const claudeError = provider === "claude"
      ? classifyClaudeError(result.status, result.error, result.response?.headers)
      : null;
    if (claudeError?.requestScoped) return result.response;

    // Antigravity 409/429: refresh live quota to get exact resetAt before locking
    let quotaResetMs = null;
    let resetsAtMs = result.resetsAtMs || claudeError?.resetsAtMs;
    if (provider === "antigravity" && (result.status === 409 || result.status === 429)) {
      quotaResetMs = await handleAntigravityQuotaError(
        credentials.connectionId, result.status, model,
        refreshedCredentials.accessToken, credentials.providerSpecificData
      );
      if (quotaResetMs) resetsAtMs = quotaResetMs;
    }

    // Exhausted Antigravity model is blocked only in RAM cache until upstream resetAt.
    // Do not persist a modelLock_* for this path.
    const shouldFallback = provider === "antigravity" && quotaResetMs
      ? true
      : (await markAccountUnavailable(credentials.connectionId, result.status, result.error, provider, model, resetsAtMs, result.quota || null)).shouldFallback;

    if (shouldFallback) {
      log.warn("FALLBACK", `⇄ ACC:${credentials.connectionName} UNAVAILABLE (${result.status}) → NEXT ACCOUNT`);
      excludeConnectionIds.add(credentials.connectionId);
      lastError = result.error;
      lastStatus = result.status;
      lastHeaders = upstreamResponseHeaders(result.response?.headers);
      continue;
    }

    return result.response;
  }
}
