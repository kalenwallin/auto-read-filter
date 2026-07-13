// ============================================================
// Grail Rewards Forwarder — Shelter Plugin
// ============================================================
// Forwards MESSAGE_CREATE payloads from explicitly configured
// Discord channels to the Sweepsfolio Grail Rewards API.
// ============================================================

const {
  plugin: { store, flushStore, scoped },
  ui: { SwitchItem, Header, HeaderTags, TextBox, Button, Divider },
  util: { log },
} = shelter;

const { createSignal, Show } = shelter.solid;

scoped.ui.injectCss(`
  .grf-section {
    margin-bottom: 16px;
  }
  .grf-help {
    color: var(--text-muted, #72767d);
    font-size: 12px;
    line-height: 1.45;
    margin-top: 5px;
  }
  .grf-status {
    border: 1px solid var(--background-modifier-accent, #4f545c);
    border-radius: 8px;
    color: var(--text-muted, #72767d);
    font-size: 13px;
    line-height: 1.7;
    margin: 8px 0 12px;
    padding: 10px 12px;
  }
  .grf-error {
    color: var(--text-danger, #f04747);
  }
  .grf-success {
    color: var(--text-positive, #43b581);
  }
`);

const DEFAULT_CHANNEL_ID = "1293260268645781589";
const DEFAULT_API_ENDPOINT = "https://sweepsfolio.com/api/grail-rewards";
const REQUEST_TIMEOUT_MS = 15_000;
const MAX_RECENT_MESSAGE_IDS = 500;

store.schemaVersion ??= 1;
store.enabled ??= false;
store.channelIds ??= DEFAULT_CHANNEL_ID;
store.apiEndpoint ??= DEFAULT_API_ENDPOINT;
store.apiKey ??= "";
store.debug ??= true;
store.forwardedCount ??= 0;
store.skippedCount ??= 0;
store.duplicateCount ??= 0;
store.errorCount ??= 0;
store.lastResult ??= "Waiting for a configured channel message.";
store.lastResultType ??= "muted";

const inFlightMessageIds = new Set();
const recentMessageIds = new Set();
const activeControllers = new Set();

function debugLog(...args) {
  if (store.debug) {
    console.log(
      "%c[GrailRewardsForwarder]",
      "color: #f59e0b; font-weight: bold",
      ...args,
    );
  }
}

function updateStat(key) {
  const property = {
    forwarded: "forwardedCount",
    skipped: "skippedCount",
    duplicates: "duplicateCount",
    errors: "errorCount",
  }[key];
  if (!property) return;
  store[property] = (Number(store[property]) || 0) + 1;
}

function setLastResult(message, type = "muted") {
  store.lastResult = message;
  store.lastResultType = type;
}

function parseIdList(value) {
  return new Set(
    String(value || "")
      .split(/[,\s]+/)
      .map((entry) => entry.trim())
      .filter(Boolean),
  );
}

function normalizeEndpoint(value) {
  const trimmed = String(value || "").trim();
  if (!trimmed) return null;

  try {
    const url = new URL(trimmed);
    const isLocal = url.hostname === "localhost" || url.hostname === "127.0.0.1";
    if (url.protocol !== "https:" && !(isLocal && url.protocol === "http:")) {
      return null;
    }
    return url.toString();
  } catch {
    return null;
  }
}

function rememberMessageId(messageId) {
  recentMessageIds.add(messageId);
  if (recentMessageIds.size <= MAX_RECENT_MESSAGE_IDS) return;

  const oldest = recentMessageIds.values().next().value;
  if (oldest) recentMessageIds.delete(oldest);
}

function buildApiPayload(payload) {
  const message = payload.message;
  const channelId = String(message.channel_id || payload.channelId || "");
  const guildId = message.guild_id || payload.guildId || null;
  const messageId = String(message.id);

  return {
    messageId,
    guildId: guildId ? String(guildId) : null,
    channelId,
    content: String(message.content || ""),
    timestamp: String(message.timestamp || new Date().toISOString()),
    sourceUrl: guildId
      ? `https://discord.com/channels/${guildId}/${channelId}/${messageId}`
      : null,
    author: {
      id: String(message.author?.id || "unknown"),
      username: String(message.author?.username || "Unknown Discord user"),
      displayName:
        message.author?.globalName || message.author?.global_name || message.author?.username || null,
      avatarHash: message.author?.avatar || null,
    },
    attachments: (message.attachments || []).slice(0, 10).map((attachment) => ({
      id: String(attachment.id || ""),
      filename: String(attachment.filename || "attachment"),
      url: String(attachment.url || attachment.proxy_url || ""),
      contentType: attachment.content_type || null,
      size: Number.isFinite(attachment.size) ? attachment.size : null,
    })),
  };
}

async function forwardMessage(payload) {
  const messageId = String(payload.message.id);
  const endpoint = normalizeEndpoint(store.apiEndpoint);
  const apiKey = String(store.apiKey || "").trim();

  if (!endpoint || !apiKey) {
    updateStat("errors");
    setLastResult("Set a valid API endpoint and ingest key before enabling forwarding.", "error");
    debugLog("Forward skipped because endpoint or ingest key is missing.");
    return;
  }

  inFlightMessageIds.add(messageId);
  const controller = new AbortController();
  activeControllers.add(controller);
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  try {
    const response = await fetch(endpoint, {
      method: "POST",
      mode: "cors",
      credentials: "omit",
      signal: controller.signal,
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(buildApiPayload(payload)),
    });

    const result = await response.json().catch(() => null);
    if (!response.ok) {
      const detail = result?.error || `HTTP ${response.status}`;
      throw new Error(detail);
    }

    rememberMessageId(messageId);
    updateStat(result?.duplicate ? "duplicates" : "forwarded");
    const casino = result?.casino?.name || "Unmatched casino";
    setLastResult(
      result?.duplicate
        ? `Message ${messageId} was already in the Grail Rewards feed.`
        : `Forwarded message ${messageId}. Casino: ${casino}.`,
      "success",
    );
    debugLog("Forward complete", {
      messageId,
      duplicate: Boolean(result?.duplicate),
      casino,
    });
  } catch (error) {
    updateStat("errors");
    const message =
      error?.name === "AbortError"
        ? "The Sweepsfolio request timed out."
        : error?.message || "Unknown forwarding error.";
    setLastResult(message, "error");
    debugLog("Forward failed", { messageId, error: message });
  } finally {
    clearTimeout(timeout);
    activeControllers.delete(controller);
    inFlightMessageIds.delete(messageId);
  }
}

function onMessageCreate(payload) {
  if (!store.enabled) return;

  try {
    const message = payload.message;
    const channelId = String(message?.channel_id || payload.channelId || "");
    const configuredChannelIds = parseIdList(store.channelIds);

    if (
      !message?.id ||
      !channelId ||
      !message.content?.trim() ||
      message.webhook_id ||
      !configuredChannelIds.has(channelId)
    ) {
      updateStat("skipped");
      return;
    }

    const messageId = String(message.id);
    if (inFlightMessageIds.has(messageId) || recentMessageIds.has(messageId)) {
      updateStat("duplicates");
      return;
    }

    debugLog("Forwarding configured channel message", { messageId, channelId });
    void forwardMessage(payload);
  } catch (error) {
    updateStat("errors");
    setLastResult(error?.message || "Unable to process the Discord event.", "error");
    debugLog("MESSAGE_CREATE handler failed", error);
  }
}

function abortActiveRequests() {
  for (const controller of activeControllers) controller.abort();
  activeControllers.clear();
  inFlightMessageIds.clear();
}

scoped.flux.subscribe("MESSAGE_CREATE", onMessageCreate);
scoped.onDispose(abortActiveRequests);

export function onLoad() {
  log("[GrailRewardsForwarder] Plugin loaded");
}

export function onUnload() {
  abortActiveRequests();
  log("[GrailRewardsForwarder] Plugin unloaded");
}

export function settings() {
  const [enabled, setEnabled] = createSignal(store.enabled === true);
  // Read the persisted status once, outside Solid's reactive owner. Shelter's
  // persistent-store proxy can throw when a newly-added key is first tracked
  // from JSX after a plugin update. Local signals keep the settings renderer
  // stable while still letting the reset action update the visible counters.
  const [displayedLastResult, setDisplayedLastResult] = createSignal(
    String(store.lastResult || "Waiting for a configured channel message."),
  );
  const [displayedLastResultType] = createSignal(String(store.lastResultType || "muted"));
  const [displayedForwardedCount, setDisplayedForwardedCount] = createSignal(
    Number(store.forwardedCount) || 0,
  );
  const [displayedSkippedCount, setDisplayedSkippedCount] = createSignal(
    Number(store.skippedCount) || 0,
  );
  const [displayedDuplicateCount, setDisplayedDuplicateCount] = createSignal(
    Number(store.duplicateCount) || 0,
  );
  const [displayedErrorCount, setDisplayedErrorCount] = createSignal(
    Number(store.errorCount) || 0,
  );
  const statusClass = () =>
    displayedLastResultType() === "error"
      ? "grf-error"
      : displayedLastResultType() === "success"
        ? "grf-success"
        : "";

  function handleEnabledChange(value) {
    // Shelter UI versions normally pass a boolean. Normalizing here also
    // supports older/injector-specific builds that pass a change event.
    const nextEnabled = typeof value === "boolean" ? value : !enabled();
    setEnabled(nextEnabled);
    store.enabled = nextEnabled;
    flushStore();
    debugLog(`Forwarding ${nextEnabled ? "enabled" : "disabled"} from settings.`);
  }

  return (
    <div>
      <SwitchItem
        checked={enabled()}
        onChange={handleEnabledChange}
        note="Only messages created in the configured channel IDs are sent to Sweepsfolio."
      >
        Enable Grail Rewards forwarding
      </SwitchItem>

      <Divider mt mb />

      <div class="grf-section">
        <Header tag={HeaderTags.H5}>CHANNEL IDS</Header>
        <TextBox
          value={store.channelIds}
          onInput={(value) => (store.channelIds = value)}
          placeholder={DEFAULT_CHANNEL_ID}
        />
        <div class="grf-help">
          Comma- or whitespace-separated Discord channel IDs. An empty list forwards nothing.
        </div>
      </div>

      <div class="grf-section">
        <Header tag={HeaderTags.H5}>SWEEPSFOLIO API ENDPOINT</Header>
        <TextBox
          value={store.apiEndpoint}
          onInput={(value) => (store.apiEndpoint = value)}
          placeholder={DEFAULT_API_ENDPOINT}
        />
        <div class="grf-help">Production default: {DEFAULT_API_ENDPOINT}</div>
      </div>

      <div class="grf-section">
        <Header tag={HeaderTags.H5}>INGEST KEY</Header>
        <TextBox
          type="password"
          value={store.apiKey}
          onInput={(value) => (store.apiKey = value)}
          placeholder="GRAIL_REWARDS_INGEST_SECRET"
        />
        <div class="grf-help">
          Use the same secret configured on the Sweepsfolio Convex deployment. Never use a Discord
          user token here.
        </div>
      </div>

      <Divider mt mb />

      <Header tag={HeaderTags.H5}>STATUS</Header>
      <div class="grf-status">
        <div class={statusClass()}>{displayedLastResult()}</div>
        <div>Forwarded: {displayedForwardedCount()}</div>
        <div>Duplicates: {displayedDuplicateCount()}</div>
        <div>Skipped: {displayedSkippedCount()}</div>
        <div>Errors: {displayedErrorCount()}</div>
      </div>
      <Button
        onClick={() => {
          store.forwardedCount = 0;
          store.skippedCount = 0;
          store.duplicateCount = 0;
          store.errorCount = 0;
          setLastResult("Counters reset. Waiting for a configured channel message.");
          setDisplayedForwardedCount(0);
          setDisplayedSkippedCount(0);
          setDisplayedDuplicateCount(0);
          setDisplayedErrorCount(0);
          setDisplayedLastResult("Counters reset. Waiting for a configured channel message.");
        }}
      >
        Reset counters
      </Button>

      <Divider mt mb />

      <SwitchItem
        checked={store.debug}
        onChange={(value) => (store.debug = value)}
        note="Logs event IDs, channel IDs, match results, and errors without logging the ingest key."
      >
        Debug logging
      </SwitchItem>

      <Show when={!normalizeEndpoint(store.apiEndpoint)}>
        <div class="grf-error">Enter an HTTPS endpoint, or HTTP only when using localhost.</div>
      </Show>
    </div>
  );
}
