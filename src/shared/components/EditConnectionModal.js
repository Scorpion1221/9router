"use client";

import { useState, useEffect } from "react";
import PropTypes from "prop-types";
import Modal from "@/shared/components/Modal";
import Input from "@/shared/components/Input";
import Button from "@/shared/components/Button";
import Badge from "@/shared/components/Badge";
import { isOpenAICompatibleProvider, isAnthropicCompatibleProvider, AI_PROVIDERS } from "@/shared/constants/providers";
import Select from "@/shared/components/Select";
import AzureDeploymentPoolFields from "@/shared/components/AzureDeploymentPoolFields";
import { getAzureDeploymentPool, parseAzureDeploymentNames } from "open-sse/providers/azureDeployment.js";

// Providers whose accounts expose live quota windows (reset-first routing).
const QUOTA_POLICY_PROVIDERS = new Set(["claude", "codex", "antigravity-enterprise"]);

function policyFromConnection(connection) {
  const keep = Number(connection?.keepPct);
  const release = Number(connection?.releaseBeforeHours);
  return {
    poolRole: connection?.poolRole === "reserve" ? "reserve" : "normal",
    keepPct: Number.isFinite(keep) && keep > 0 ? keep : 0,
    releaseEnabled: Number.isFinite(release) && release > 0,
    releaseBeforeHours: Number.isFinite(release) && release > 0 ? release : 12,
  };
}

export default function EditConnectionModal({ isOpen, connection, proxyPools, onSave, onClose, onReconnect }) {
  const [formData, setFormData] = useState({
    name: "",
    priority: 1,
    apiKey: "",
  });
  const [azureData, setAzureData] = useState({
    azureEndpoint: "",
    apiVersion: "2024-10-01-preview",
    deployment: "",
    deploymentMode: "fixed",
    deploymentNames: "",
    organization: "",
  });
  const azurePool = parseAzureDeploymentNames(azureData.deploymentNames);
  const [cloudflareData, setCloudflareData] = useState({ accountId: "" });
  const [vertexData, setVertexData] = useState({ llmLocation: "global", embeddingLocation: "us-central1", projectId: "" });
  const [awsData, setAwsData] = useState({ profile: "", region: "", accessKeyId: "", sessionToken: "" });
  const [clearAwsSessionToken, setClearAwsSessionToken] = useState(false);
  const [region, setRegion] = useState("");
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState(null);
  const [validating, setValidating] = useState(false);
  const [validationResult, setValidationResult] = useState(null);
  const [saving, setSaving] = useState(false);
  const [policy, setPolicy] = useState(policyFromConnection(null));

  useEffect(() => {
    if (connection) {
      setFormData({
        name: connection.name || "",
        priority: connection.priority || 1,
        apiKey: "",
      });
      setPolicy(policyFromConnection(connection));
      // Load Azure-specific data if present
      if (connection.provider === "azure" && connection.providerSpecificData) {
        setAzureData({
          azureEndpoint: connection.providerSpecificData.azureEndpoint || "",
          apiVersion: connection.providerSpecificData.apiVersion || "2024-10-01-preview",
          deployment: connection.providerSpecificData.deployment || "",
          deploymentMode: connection.providerSpecificData.deploymentMode === "pool" ? "pool" : "fixed",
          deploymentNames: getAzureDeploymentPool(connection.providerSpecificData).join(", "),
          organization: connection.providerSpecificData.organization || "",
        });
      }
      if (connection.provider === "cloudflare-ai" && connection.providerSpecificData) {
        setCloudflareData({ accountId: connection.providerSpecificData.accountId || "" });
      }
      if ((connection.provider === "vertex" || connection.provider === "vertex-partner") && connection.providerSpecificData) {
        const psd = connection.providerSpecificData;
        setVertexData({
          // Migrate legacy `location` → both fields, but prefer new ones if set.
          llmLocation: psd.llmLocation || psd.location || "global",
          embeddingLocation: psd.embeddingLocation || psd.location || "us-central1",
          projectId: psd.projectId || "",
        });
      }
      if (AI_PROVIDERS?.[connection.provider]?.credentialForm === "aws") {
        const psd = connection.providerSpecificData || {};
        setAwsData({
          profile: psd.profile || "",
          region: psd.region || "",
          accessKeyId: psd.accessKeyId || "",
          sessionToken: "",
        });
        setClearAwsSessionToken(false);
      }
      // Load region for providers that support it (e.g. xiaomi-tokenplan)
      const providerCfg = AI_PROVIDERS?.[connection.provider];
      if (providerCfg?.regions) {
        const savedRegion = connection.providerSpecificData?.region || providerCfg.defaultRegion || providerCfg.regions[0]?.id || "";
        setRegion(savedRegion);
      }
      setTestResult(null);
      setValidationResult(null);
    }
  }, [connection, isOpen]);

  const isOAuth = connection?.authType === "oauth";
  const showPolicy = isOAuth && QUOTA_POLICY_PROVIDERS.has(connection?.provider);
  const isAzure = connection?.provider === "azure";
  const isCloudflareAi = connection?.provider === "cloudflare-ai";
  const isVertex = connection?.provider === "vertex" || connection?.provider === "vertex-partner";
  const usesAwsCredentialForm = AI_PROVIDERS?.[connection?.provider]?.credentialForm === "aws";
  const isCompatible = connection
    ? (isOpenAICompatibleProvider(connection.provider) || isAnthropicCompatibleProvider(connection.provider))
    : false;
  const providerRegions = connection ? (AI_PROVIDERS?.[connection.provider]?.regions || null) : null;

  // Build providerSpecificData for region-aware providers
  const buildRegionSpecificData = () => {
    if (providerRegions && region) return { ...((connection?.providerSpecificData) || {}), region };
    return undefined;
  };

  // The server keeps a saved session token when this password field is blank. Other empty
  // fields still clear their saved values so a profile can be switched to static keys.
  const buildAwsSpecificData = () => ({
    profile: awsData.profile.trim(),
    region: awsData.region.trim(),
    accessKeyId: awsData.accessKeyId.trim(),
    sessionToken: clearAwsSessionToken ? null : awsData.sessionToken.trim(),
  });

  const handleTest = async () => {
    if (!connection?.provider) return;
    setTesting(true);
    setTestResult(null);
    try {
      const res = await fetch(`/api/providers/${connection.id}/test`, { method: "POST" });
      const data = await res.json();
      setTestResult(data.valid ? "success" : "failed");
    } catch {
      setTestResult("failed");
    } finally {
      setTesting(false);
    }
  };

  const handleValidate = async () => {
    if (!connection?.provider || !formData.apiKey) return;
    setValidating(true);
    setValidationResult(null);
    try {
      const res = await fetch("/api/providers/validate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          provider: connection.provider,
          apiKey: formData.apiKey,
          ...(isAzure ? { providerSpecificData: azureData } : {}),
          ...(isCloudflareAi ? { providerSpecificData: cloudflareData } : {}),
          ...(isVertex
            ? { providerSpecificData: vertexData }
            : usesAwsCredentialForm
              ? { providerSpecificData: buildAwsSpecificData() }
              : providerRegions
                ? { providerSpecificData: buildRegionSpecificData() }
                : {}),
        }),
      });
      const data = await res.json();
      setValidationResult(data.valid ? "success" : "failed");
    } catch {
      setValidationResult("failed");
    } finally {
      setValidating(false);
    }
  };

  const policyError = (() => {
    if (!showPolicy) return null;
    const keep = Number(policy.keepPct);
    if (policy.keepPct === "" || !Number.isInteger(keep) || keep < 0 || keep > 100) return "Keep must be a whole number from 0 to 100.";
    const hours = Number(policy.releaseBeforeHours);
    if (policy.releaseEnabled && (policy.releaseBeforeHours === "" || !(hours > 0) || hours > 168)) return "Hours before the weekly reset must be from 1 to 168.";
    return null;
  })();

  const handleSubmit = async () => {
    if (!connection || policyError) return;
    setSaving(true);
    try {
      const updates = {
        name: formData.name,
        priority: formData.priority,
      };
      if (showPolicy) {
        // Send only what changed, so an edit elsewhere never rewrites the policy.
        const before = policyFromConnection(connection);
        const releaseHours = (p) => (p.releaseEnabled ? Number(p.releaseBeforeHours) || 0 : 0);
        if (policy.poolRole !== before.poolRole) updates.poolRole = policy.poolRole;
        if (Number(policy.keepPct) !== before.keepPct) updates.keepPct = Number(policy.keepPct);
        if (releaseHours(policy) !== releaseHours(before)) updates.releaseBeforeHours = releaseHours(policy);
      }
      if (!isOAuth && formData.apiKey) {
        updates.apiKey = formData.apiKey;
        let isValid = validationResult === "success";
        if (!isValid) {
          try {
            setValidating(true);
            setValidationResult(null);
            const res = await fetch("/api/providers/validate", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                provider: connection.provider,
                apiKey: formData.apiKey,
                ...(isAzure ? { providerSpecificData: azureData } : {}),
                ...(isCloudflareAi ? { providerSpecificData: cloudflareData } : {}),
                ...(isVertex
                  ? { providerSpecificData: vertexData }
                  : usesAwsCredentialForm
                    ? { providerSpecificData: buildAwsSpecificData() }
                    : providerRegions
                      ? { providerSpecificData: buildRegionSpecificData() }
                      : {}),
              }),
            });
            const data = await res.json();
            isValid = !!data.valid;
            setValidationResult(isValid ? "success" : "failed");
          } catch {
            setValidationResult("failed");
          } finally {
            setValidating(false);
          }
        }
        if (isValid) {
          updates.testStatus = "active";
          updates.lastError = null;
          updates.lastErrorAt = null;
        }
      }
      
      // Add Azure-specific data if this is an Azure connection
      if (isAzure) {
        updates.providerSpecificData = {
          ...connection.providerSpecificData,
          azureEndpoint: azureData.azureEndpoint,
          apiVersion: azureData.apiVersion,
          deployment: azureData.deployment,
          deploymentMode: azureData.deploymentMode,
          ...(azureData.deploymentMode === "pool" ? { enabledModels: azurePool } : {}),
          ...(azureData.deploymentMode === "fixed" && connection.providerSpecificData?.deploymentMode === "pool" ? { enabledModels: [] } : {}),
          organization: azureData.organization,
        };
      }
      if (isCloudflareAi) {
        updates.providerSpecificData = { accountId: cloudflareData.accountId };
      }
      if (isVertex) {
        const psd = {};
        if (vertexData.llmLocation?.trim()) psd.llmLocation = vertexData.llmLocation.trim();
        if (vertexData.embeddingLocation?.trim()) psd.embeddingLocation = vertexData.embeddingLocation.trim();
        if (vertexData.projectId?.trim()) psd.projectId = vertexData.projectId.trim();
        updates.providerSpecificData = psd;
      }
      else if (usesAwsCredentialForm) {
        updates.providerSpecificData = buildAwsSpecificData();
      }
      // Persist updated region for region-aware providers
      else if (providerRegions && region) {
        updates.providerSpecificData = buildRegionSpecificData();
      }
      
      await onSave(updates);
    } finally {
      setSaving(false);
    }
  };

  if (!connection) return null;

  return (
    <Modal isOpen={isOpen} title="Edit Connection" onClose={onClose}>
      <div className="flex flex-col gap-4">
        <Input
          label="Name"
          value={formData.name}
          onChange={(e) => setFormData({ ...formData, name: e.target.value })}
          placeholder={isOAuth ? "Account name" : "Production Key"}
        />
        {isOAuth && connection.email && (
          <div className="bg-sidebar/50 p-3 rounded-lg">
            <p className="text-sm text-text-muted mb-1">Email</p>
            <p className="font-medium">{connection.email}</p>
          </div>
        )}
        <Input
          label="Priority"
          type="number"
          value={formData.priority}
          onChange={(e) => setFormData({ ...formData, priority: Number.parseInt(e.target.value, 10) || 1 })}
        />

        {!isOAuth && !isVertex && (
          <>
            <div className="flex gap-2">
              <Input
                label="API Key"
                type="password"
                value={formData.apiKey}
                onChange={(e) => setFormData({ ...formData, apiKey: e.target.value })}
                placeholder="Enter new API key"
                hint="Leave blank to keep the current API key."
                className="flex-1"
              />
              <div className="pt-6">
                <Button onClick={handleValidate} disabled={!formData.apiKey || validating || saving} variant="secondary">
                  {validating ? "Checking..." : "Check"}
                </Button>
              </div>
            </div>
            {validationResult && (
              <Badge variant={validationResult === "success" ? "success" : "error"}>
                {validationResult === "success" ? "Valid" : "Invalid"}
              </Badge>
            )}
          </>
        )}

        {!isOAuth && isVertex && (
          <>
            <div className="flex flex-col gap-2">
              <label className="text-xs text-text-muted">Service Account JSON or raw API Key (leave blank to keep current)</label>
              <textarea
                className="w-full rounded border border-accent/30 bg-sidebar p-2 text-sm font-mono resize-y min-h-[120px] focus:outline-none focus:ring-1 focus:ring-primary"
                placeholder={'Paste either:\n  • Full Service Account JSON — { "type": "service_account", ... }\n  • Or a raw Vertex API key'}
                value={formData.apiKey}
                onChange={(e) => setFormData({ ...formData, apiKey: e.target.value })}
              />
              <div className="flex gap-2 justify-end">
                <Button onClick={handleValidate} disabled={!formData.apiKey || validating || saving} variant="secondary" size="sm">
                  {validating ? "Checking..." : "Check"}
                </Button>
              </div>
            </div>
            {validationResult && (
              <Badge variant={validationResult === "success" ? "success" : "error"}>
                {validationResult === "success" ? "Valid" : "Invalid"}
              </Badge>
            )}
          </>
        )}

        {isVertex && (
          <div className="bg-sidebar/50 p-4 rounded-lg border border-accent/20">
            <h3 className="font-semibold mb-3 text-sm">Vertex AI Configuration</h3>
            <div className="flex flex-col gap-3">
              <Input
                label="LLM Location"
                value={vertexData.llmLocation}
                onChange={(e) => setVertexData({ ...vertexData, llmLocation: e.target.value })}
                placeholder="global"
                hint="Region used for chat / generateContent. 'global' is Google's recommended default."
              />
              <Input
                label="Embedding Location"
                value={vertexData.embeddingLocation}
                onChange={(e) => setVertexData({ ...vertexData, embeddingLocation: e.target.value })}
                placeholder="us-central1"
                hint="Region used for embeddings. Must be a real region (e.g. us-central1) — 'global' does not work for embeddings."
              />
              <Input
                label="Project ID"
                value={vertexData.projectId}
                onChange={(e) => setVertexData({ ...vertexData, projectId: e.target.value })}
                placeholder="my-gcp-project"
                hint="Optional — SA JSON includes project_id automatically; only needed for raw API keys."
              />
            </div>
          </div>
        )}

        {isAzure && (
          <div className="bg-sidebar/50 p-4 rounded-lg border border-accent/20">
            <h3 className="font-semibold mb-3 text-sm">Azure OpenAI Configuration</h3>
            <div className="flex flex-col gap-3">
              <Input
                label="Azure Endpoint"
                value={azureData.azureEndpoint}
                onChange={(e) => setAzureData({ ...azureData, azureEndpoint: e.target.value })}
                placeholder="https://your-resource.openai.azure.com"
                hint="Your Azure OpenAI resource endpoint URL"
              />
              <Input
                label="Deployment Name"
                value={azureData.deployment}
                onChange={(e) => setAzureData({ ...azureData, deployment: e.target.value })}
                placeholder="gpt-4"
                hint="The deployment name in your Azure resource"
              />
              <Input
                label="API Version"
                value={azureData.apiVersion}
                onChange={(e) => setAzureData({ ...azureData, apiVersion: e.target.value })}
                placeholder="2024-10-01-preview"
                hint="Azure OpenAI API version to use"
              />
              <AzureDeploymentPoolFields data={azureData} onChange={setAzureData} />
              <Input
                label="Organization"
                value={azureData.organization}
                onChange={(e) => setAzureData({ ...azureData, organization: e.target.value })}
                placeholder="Organization ID"
                hint="Required for billing"
              />
            </div>
          </div>
        )}

        {usesAwsCredentialForm && (
          <div className="bg-sidebar/50 p-4 rounded-lg border border-accent/20">
            <h3 className="font-semibold mb-3 text-sm">AWS Bedrock Credentials</h3>
            <div className="flex flex-col gap-3">
              <Input
                label="AWS Profile (SSO — recommended)"
                value={awsData.profile}
                onChange={(e) => setAwsData({ ...awsData, profile: e.target.value })}
                placeholder="my-sso-profile"
                hint="Clear this to use static keys instead; a profile takes precedence."
              />
              <Input
                label="Region"
                value={awsData.region}
                onChange={(e) => setAwsData({ ...awsData, region: e.target.value })}
                placeholder="us-east-1"
              />
              <Input
                label="Access Key ID (only for static keys)"
                value={awsData.accessKeyId}
                onChange={(e) => setAwsData({ ...awsData, accessKeyId: e.target.value })}
                placeholder="AKIA..."
              />
              <Input
                label="Session Token (only for temporary ASIA… keys)"
                type="password"
                value={awsData.sessionToken}
                onChange={(e) => setAwsData({ ...awsData, sessionToken: e.target.value })}
                placeholder="FwoGZXIvYXdz..."
                hint="Leave blank to keep the saved token. Enter a new token to replace it."
                disabled={clearAwsSessionToken}
              />
              <label className="flex items-center gap-2 text-sm text-text-muted">
                <input
                  type="checkbox"
                  checked={clearAwsSessionToken}
                  onChange={(e) => {
                    setClearAwsSessionToken(e.target.checked);
                    if (e.target.checked) setAwsData({ ...awsData, sessionToken: "" });
                  }}
                />
                Remove saved session token
              </label>
            </div>
          </div>
        )}

        {providerRegions && (
          <Select
            label="Region"
            value={region}
            onChange={(e) => setRegion(e.target.value)}
            options={providerRegions.map((r) => ({ value: r.id, label: r.label }))}
          />
        )}

        {showPolicy && (
          <div className="flex flex-col gap-3 rounded-lg border border-border p-3">
            <div>
              <p className="text-sm font-semibold">Gateway usage</p>
              <p className="text-xs text-text-muted">Applies when the provider uses the Reset first strategy.</p>
            </div>
            <div className="grid grid-cols-2 gap-2">
              {[
                { value: "normal", label: "Normal", hint: "Used by the strategy" },
                { value: "reserve", label: "Reserve", hint: "Only when no normal account can" },
              ].map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => setPolicy({ ...policy, poolRole: opt.value })}
                  className={`rounded-lg border p-2 text-left text-xs transition-colors ${policy.poolRole === opt.value ? "border-primary bg-primary/5" : "border-border hover:border-primary/50"}`}
                >
                  <span className="block text-sm font-medium">{opt.label}</span>
                  <span className="text-text-muted">{opt.hint}</span>
                </button>
              ))}
            </div>
            <Input
              label="Keep (%)"
              type="number"
              min={0}
              max={100}
              value={policy.keepPct}
              onChange={(e) => setPolicy({ ...policy, keepPct: e.target.value === "" ? "" : Number(e.target.value) })}
              hint="Stop routing to this account once any window (5h or weekly) has less than this left. 0 uses it all."
            />
            <label className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={policy.releaseEnabled}
                onChange={(e) => setPolicy({ ...policy, releaseEnabled: e.target.checked })}
              />
              <span>Ignore Keep in the last</span>
              <input
                type="number"
                min={1}
                max={168}
                value={policy.releaseBeforeHours}
                disabled={!policy.releaseEnabled}
                onChange={(e) => setPolicy({ ...policy, releaseBeforeHours: e.target.value === "" ? "" : Number(e.target.value) })}
                className="w-16 rounded-md border border-border bg-background px-2 py-1 text-xs disabled:opacity-50"
              />
              <span>hours before the weekly reset</span>
            </label>
            {policyError && <p className="text-xs text-red-500">{policyError}</p>}
          </div>
        )}

        {!isCompatible && !isAzure && !isCloudflareAi && !isVertex && (
          <div className="flex items-center gap-3">
            <Button onClick={handleTest} variant="secondary" disabled={testing}>
              {testing ? "Testing..." : "Test Connection"}
            </Button>
            {isOAuth && onReconnect && (
              <Button onClick={() => onReconnect(connection)} variant="secondary" icon="sync" disabled={saving}>
                Reconnect
              </Button>
            )}
            {testResult && (
              <Badge variant={testResult === "success" ? "success" : "error"}>
                {testResult === "success" ? "Valid" : "Failed"}
              </Badge>
            )}
          </div>
        )}

        <div className="flex gap-2">
          <Button onClick={handleSubmit} fullWidth disabled={saving || !!policyError || (isAzure && azureData.deploymentMode === "pool" && !azurePool.length)}>{saving ? "Saving..." : "Save"}</Button>
          <Button onClick={onClose} variant="ghost" fullWidth>Cancel</Button>
        </div>
      </div>
    </Modal>
  );
}

EditConnectionModal.propTypes = {
  isOpen: PropTypes.bool.isRequired,
  connection: PropTypes.shape({
    id: PropTypes.string,
    name: PropTypes.string,
    email: PropTypes.string,
    priority: PropTypes.number,
    authType: PropTypes.string,
    provider: PropTypes.string,
    providerSpecificData: PropTypes.object,
    poolRole: PropTypes.string,
    keepPct: PropTypes.number,
    releaseBeforeHours: PropTypes.number,
  }),
  proxyPools: PropTypes.arrayOf(PropTypes.shape({
    id: PropTypes.string,
    name: PropTypes.string,
  })),
  onSave: PropTypes.func.isRequired,
  onClose: PropTypes.func.isRequired,
  /** Re-runs the provider's OAuth login and refreshes this connection's tokens in place */
  onReconnect: PropTypes.func,
};
