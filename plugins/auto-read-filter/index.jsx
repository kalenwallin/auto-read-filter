// ============================================================
// AutoReadFilter — Shelter Plugin
// ============================================================
// Automatically marks mentions as read when the incoming
// message content matches one or more configurable rules.
// ============================================================

const {
  flux: { dispatcher, storesFlat },
  plugin: { store, flushStore, scoped },
  ui: {
    SwitchItem,
    Header,
    HeaderTags,
    TextBox,
    Button,
    ButtonColors,
    ButtonSizes,
    Divider,
    Text,
    showToast,
  },
  util: { log },
} = shelter;

const { createSignal, createMemo, Index, Show, For } = shelter.solid;

// ============================================================
// CSS (auto-removed on plugin unload via scoped API)
// ============================================================

scoped.ui.injectCss(`
  .arf-rule {
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding: 10px 12px;
    margin-bottom: 8px;
    border: 1px solid var(--background-modifier-accent, #4f545c);
    border-radius: 8px;
    background: var(--background-secondary, #2f3136);
  }
  .arf-rule-row {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .arf-rule-row > :first-child {
    flex: 1;
    min-width: 0;
  }
  .arf-rule-opts {
    display: flex;
    gap: 14px;
    align-items: center;
    font-size: 13px;
    color: var(--text-normal, #dcddde);
    user-select: none;
  }
  .arf-rule-opts label {
    display: flex;
    align-items: center;
    gap: 4px;
    cursor: pointer;
  }
  .arf-rule-opts input[type="checkbox"] {
    cursor: pointer;
  }
  .arf-error {
    color: var(--text-danger, #f04747);
    font-size: 12px;
  }
  .arf-success {
    color: var(--text-positive, #43b581);
    font-size: 12px;
    margin-top: 4px;
  }
  .arf-muted {
    color: var(--text-muted, #72767d);
    font-size: 12px;
    margin-top: 4px;
  }
  .arf-test-box {
    margin-top: 8px;
    margin-bottom: 12px;
  }
  .arf-stats {
    font-size: 13px;
    color: var(--text-muted, #72767d);
    line-height: 2;
    margin-bottom: 8px;
  }
  .arf-section {
    margin-bottom: 12px;
  }
  .arf-btn-row {
    margin-bottom: 16px;
  }
`);

// ============================================================
// Settings defaults & schema migration
// ============================================================

const SCHEMA_VERSION = 1;

store.schemaVersion ??= SCHEMA_VERSION;
store.enabled ??= false;
store.rules ??= [];
store.nextRuleId ??= 1;

// Mention types
store.mentionDirect ??= true;
store.mentionRole ??= false;
store.mentionEveryone ??= false;

// Scope
store.scopeServers ??= true;
store.scopeDMs ??= false;
store.scopeThreads ??= true;

// Inclusion / exclusion
store.inclusionMode ??= "exclude"; // "exclude" | "include"
store.excludedGuildIds ??= "";
store.excludedChannelIds ??= "";
store.includedChannelIds ??= "";

// Options
store.ignoreBots ??= false;
store.debug ??= false;
store.stats ??= { matched: 0, acked: 0, skipped: 0, errors: 0 };

// Future-proof: migration goes here
// if (store.schemaVersion < 2) { /* migrate */ store.schemaVersion = 2; }

// ============================================================
// Helpers
// ============================================================

function debugLog(...args) {
  if (store.debug) {
    log("[AutoReadFilter] " + args.join(" "));
  }
}

function updateStat(key) {
  const s = { ...(store.stats || { matched: 0, acked: 0, skipped: 0, errors: 0 }) };
  s[key] = (s[key] || 0) + 1;
  store.stats = s;
}

function parseIdList(str) {
  if (!str) return [];
  return str
    .split(/[,\s]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function getCurrentUserId() {
  try {
    return storesFlat.UserStore?.getCurrentUser()?.id ?? null;
  } catch {
    return null;
  }
}

function getUserRolesInGuild(guildId, userId) {
  try {
    const member = storesFlat.GuildMemberStore?.getMember(guildId, userId);
    return member?.roles || [];
  } catch {
    return [];
  }
}

function getChannel(channelId) {
  try {
    return storesFlat.ChannelStore?.getChannel(channelId) ?? null;
  } catch {
    return null;
  }
}

// Discord channel type constants
const THREAD_TYPES = new Set([10, 11, 12]); // Announcement, Public, Private threads
const DM_TYPES = new Set([1, 3]); // DM, Group DM

// ============================================================
// Matching logic
// ============================================================

function checkScope(channel) {
  if (!channel) return true; // If we can't resolve channel, allow (fail open)
  const t = channel.type;

  if (DM_TYPES.has(t) && !store.scopeDMs) {
    debugLog("Skip: DM/Group DM scope disabled");
    return false;
  }
  if (THREAD_TYPES.has(t) && !store.scopeThreads) {
    debugLog("Skip: thread scope disabled");
    return false;
  }
  if (!DM_TYPES.has(t) && !THREAD_TYPES.has(t) && !store.scopeServers) {
    debugLog("Skip: server scope disabled");
    return false;
  }
  return true;
}

function checkInclusion(channelId, guildId) {
  if (store.inclusionMode === "include") {
    const list = parseIdList(store.includedChannelIds);
    if (list.length > 0 && !list.includes(channelId)) {
      debugLog(`Skip: channel ${channelId} not in inclusion list`);
      return false;
    }
  } else {
    // "exclude" mode
    if (parseIdList(store.excludedChannelIds).includes(channelId)) {
      debugLog(`Skip: channel ${channelId} is excluded`);
      return false;
    }
    if (guildId && parseIdList(store.excludedGuildIds).includes(guildId)) {
      debugLog(`Skip: guild ${guildId} is excluded`);
      return false;
    }
  }
  return true;
}

function checkMention(message, currentUserId, guildId) {
  // Direct @mention
  if (store.mentionDirect) {
    const direct = message.mentions?.some(
      (m) => (typeof m === "string" ? m : m?.id) === currentUserId,
    );
    if (direct) {
      debugLog("Mention: direct @mention");
      return true;
    }
  }

  // Role mentions
  if (store.mentionRole && guildId) {
    const userRoles = getUserRolesInGuild(guildId, currentUserId);
    if (
      userRoles.length > 0 &&
      message.mention_roles?.some((rid) => userRoles.includes(rid))
    ) {
      debugLog("Mention: role mention");
      return true;
    }
  }

  // @everyone / @here
  if (store.mentionEveryone && message.mention_everyone) {
    debugLog("Mention: @everyone/@here");
    return true;
  }

  debugLog("Skip: no matching mention type");
  return false;
}

function ruleMatchesContent(rule, content) {
  if (!rule.text) return false;
  try {
    if (rule.isRegex) {
      return new RegExp(rule.text, rule.caseInsensitive ? "i" : "").test(
        content,
      );
    }
    const haystack = rule.caseInsensitive ? content.toLowerCase() : content;
    const needle = rule.caseInsensitive ? rule.text.toLowerCase() : rule.text;
    return haystack.includes(needle);
  } catch {
    return false;
  }
}

function checkRules(content) {
  const rules = store.rules || [];
  if (rules.length === 0) {
    debugLog("Skip: no rules configured");
    return false;
  }
  for (const rule of rules) {
    if (ruleMatchesContent(rule, content)) {
      debugLog(`Rule matched: "${rule.text}" (regex=${rule.isRegex}, ci=${rule.caseInsensitive})`);
      return true;
    }
  }
  debugLog("Skip: no rule matched content");
  return false;
}

function isMessageEligible(payload) {
  const msg = payload.message;
  if (!msg?.id || !msg.channel_id || msg.content == null) {
    debugLog("Skip: invalid message structure");
    return false;
  }

  const uid = getCurrentUserId();
  if (!uid) {
    debugLog("Skip: cannot resolve current user");
    return false;
  }

  // Ignore own messages
  if (msg.author?.id === uid) return false;

  // Ignore bots (if configured)
  if (store.ignoreBots && msg.author?.bot) {
    debugLog("Skip: bot author (ignoreBots on)");
    return false;
  }

  const channel = getChannel(msg.channel_id);
  const guildId = channel?.guild_id || msg.guild_id || null;

  if (!checkScope(channel)) return false;
  if (!checkInclusion(msg.channel_id, guildId)) return false;
  if (!checkMention(msg, uid, guildId)) return false;
  if (!checkRules(msg.content)) return false;

  return true;
}

// ============================================================
// Ack with debounce / coalescing
// ============================================================

const DEBOUNCE_MS = 300;
const pendingAcks = new Map(); // channelId → { messageId, timer }

function ackMessage(channelId, messageId) {
  try {
    debugLog(`Acking channel=${channelId} message=${messageId}`);

    // Dispatch BULK_ACK to update local read-state and trigger
    // Discord's internal ack pipeline.
    dispatcher.dispatch({
      type: "BULK_ACK",
      channels: [{ channelId, messageId, readStateType: 0 }],
      context: "APP",
    });

    updateStat("acked");
    debugLog("Ack dispatched successfully");
  } catch (e) {
    updateStat("errors");
    debugLog("Ack error: " + (e?.message || e));
  }
}

function queueAck(channelId, messageId) {
  const existing = pendingAcks.get(channelId);
  if (existing?.timer) clearTimeout(existing.timer);

  const timer = setTimeout(() => {
    pendingAcks.delete(channelId);
    ackMessage(channelId, messageId);
  }, DEBOUNCE_MS);

  pendingAcks.set(channelId, { messageId, timer });
}

function clearPendingAcks() {
  for (const [, entry] of pendingAcks) {
    if (entry.timer) clearTimeout(entry.timer);
  }
  pendingAcks.clear();
}

// ============================================================
// EVENT HANDLER
// ============================================================

function onMessageCreate(payload) {
  if (!store.enabled) return;

  try {
    if (isMessageEligible(payload)) {
      updateStat("matched");
      debugLog(
        `Eligible: id=${payload.message.id} ch=${payload.message.channel_id}`,
      );
      queueAck(payload.message.channel_id, payload.message.id);
    } else {
      updateStat("skipped");
    }
  } catch (e) {
    updateStat("errors");
    debugLog("Handler error: " + (e?.message || e));
  }
}

// ============================================================
// Subscribe & cleanup (scoped = auto-cleanup on unload)
// ============================================================

scoped.flux.subscribe("MESSAGE_CREATE", onMessageCreate);
scoped.onDispose(clearPendingAcks);

// ============================================================
// Lifecycle
// ============================================================

export function onLoad() {
  log("[AutoReadFilter] Plugin loaded");
}

export function onUnload() {
  clearPendingAcks();
  log("[AutoReadFilter] Plugin unloaded");
}

// ============================================================
// Settings UI
// ============================================================

function RuleCard(props) {
  const rule = () => props.rule;

  function getRegexError() {
    if (!rule().isRegex || !rule().text) return null;
    try {
      new RegExp(rule().text);
      return null;
    } catch (e) {
      return e.message;
    }
  }

  return (
    <div class="arf-rule">
      <div class="arf-rule-row">
        <TextBox
          value={rule().text}
          onInput={(v) => props.onUpdate("text", v)}
          placeholder="Enter keyword or regex pattern…"
        />
        <Button
          size={ButtonSizes.SMALL}
          color={ButtonColors.RED}
          onClick={props.onRemove}
          tooltip="Remove rule"
        >
          ✕
        </Button>
      </div>
      <div class="arf-rule-opts">
        <label>
          <input
            type="checkbox"
            checked={rule().caseInsensitive}
            onChange={(e) => props.onUpdate("caseInsensitive", e.target.checked)}
          />
          Case-insensitive
        </label>
        <label>
          <input
            type="checkbox"
            checked={rule().isRegex}
            onChange={(e) => props.onUpdate("isRegex", e.target.checked)}
          />
          Regex
        </label>
      </div>
      <Show when={getRegexError()}>
        <div class="arf-error">Invalid regex: {getRegexError()}</div>
      </Show>
    </div>
  );
}

export function settings() {
  const [testInput, setTestInput] = createSignal("");

  // --- Rule management ---
  function addRule() {
    const id = store.nextRuleId ?? 1;
    store.nextRuleId = id + 1;
    store.rules = [
      ...(store.rules || []),
      { id, text: "", caseInsensitive: false, isRegex: false },
    ];
  }

  function removeRule(id) {
    store.rules = (store.rules || []).filter((r) => r.id !== id);
  }

  function updateRule(id, key, value) {
    store.rules = (store.rules || []).map((r) =>
      r.id === id ? { ...r, [key]: value } : r,
    );
  }

  // --- Test matching ---
  function testResultText() {
    const content = testInput();
    if (!content) return { text: "Enter text above to test your rules.", cls: "arf-muted" };

    const rules = store.rules || [];
    if (rules.length === 0) return { text: "No rules configured.", cls: "arf-muted" };

    for (const rule of rules) {
      if (ruleMatchesContent(rule, content)) {
        const label = rule.isRegex ? `regex "${rule.text}"` : `"${rule.text}"`;
        return { text: `✓ Matched rule: ${label}`, cls: "arf-success" };
      }
    }
    return { text: "✗ No rules matched.", cls: "arf-error" };
  }

  // --- Render ---
  return (
    <div>
      {/* Master toggle */}
      <SwitchItem
        checked={store.enabled}
        onChange={(v) => (store.enabled = v)}
        note="When enabled, matching mention messages are automatically marked as read."
      >
        Enable Auto-Read Filter
      </SwitchItem>

      {/* ---- Rules ---- */}
      <Header tag={HeaderTags.H5}>FILTER RULES</Header>
      <div class="arf-muted" style={{ "margin-bottom": "8px" }}>
        Messages must match at least one rule to be auto-read.
      </div>

      <Index each={store.rules || []}>
        {(rule, idx) => (
          <RuleCard
            rule={rule()}
            onUpdate={(key, val) => updateRule(rule().id, key, val)}
            onRemove={() => removeRule(rule().id)}
          />
        )}
      </Index>

      <div class="arf-btn-row">
        <Button size={ButtonSizes.SMALL} onClick={addRule}>
          + Add Rule
        </Button>
      </div>

      {/* Test area */}
      <div class="arf-test-box">
        <Header tag={HeaderTags.H5}>TEST RULES</Header>
        <TextBox
          value={testInput()}
          onInput={setTestInput}
          placeholder="Paste message content to test against your rules…"
        />
        <div class={testResultText().cls}>{testResultText().text}</div>
      </div>

      <Divider mt mb />

      {/* ---- Mention types ---- */}
      <Header tag={HeaderTags.H5}>MENTION TYPES</Header>
      <SwitchItem
        checked={store.mentionDirect}
        onChange={(v) => (store.mentionDirect = v)}
        note="React to messages that directly @mention you."
      >
        Direct @mentions
      </SwitchItem>
      <SwitchItem
        checked={store.mentionRole}
        onChange={(v) => (store.mentionRole = v)}
        note="React to messages that mention a role you have."
      >
        Role mentions
      </SwitchItem>
      <SwitchItem
        checked={store.mentionEveryone}
        onChange={(v) => (store.mentionEveryone = v)}
        note="React to messages that use @everyone or @here."
      >
        @everyone / @here
      </SwitchItem>

      <Divider mt mb />

      {/* ---- Scope ---- */}
      <Header tag={HeaderTags.H5}>SCOPE</Header>
      <SwitchItem
        checked={store.scopeServers}
        onChange={(v) => (store.scopeServers = v)}
      >
        Servers (guild channels)
      </SwitchItem>
      <SwitchItem
        checked={store.scopeDMs}
        onChange={(v) => (store.scopeDMs = v)}
      >
        DMs / Group DMs
      </SwitchItem>
      <SwitchItem
        checked={store.scopeThreads}
        onChange={(v) => (store.scopeThreads = v)}
      >
        Threads
      </SwitchItem>

      <Divider mt mb />

      {/* ---- Channel filtering ---- */}
      <Header tag={HeaderTags.H5}>CHANNEL FILTERING</Header>
      <SwitchItem
        checked={store.inclusionMode === "include"}
        onChange={(v) => (store.inclusionMode = v ? "include" : "exclude")}
        note={
          store.inclusionMode === "include"
            ? "Only channels in the include list below will be auto-read."
            : "All channels are auto-read EXCEPT those in the exclude lists below."
        }
      >
        {store.inclusionMode === "include"
          ? "Inclusion mode (allowlist)"
          : "Exclusion mode (blocklist)"}
      </SwitchItem>

      <Show when={store.inclusionMode === "exclude"}>
        <div class="arf-section">
          <Header tag={HeaderTags.H5}>EXCLUDED GUILD IDS</Header>
          <TextBox
            value={store.excludedGuildIds}
            onInput={(v) => (store.excludedGuildIds = v)}
            placeholder="e.g. 123456789,987654321"
          />
          <div class="arf-muted">
            Comma-separated guild (server) IDs. Enable Developer Mode in
            Discord → right-click server → Copy Server ID.
          </div>
        </div>
        <div class="arf-section">
          <Header tag={HeaderTags.H5}>EXCLUDED CHANNEL IDS</Header>
          <TextBox
            value={store.excludedChannelIds}
            onInput={(v) => (store.excludedChannelIds = v)}
            placeholder="e.g. 123456789,987654321"
          />
          <div class="arf-muted">
            Comma-separated channel IDs. Right-click channel → Copy Channel ID.
          </div>
        </div>
      </Show>

      <Show when={store.inclusionMode === "include"}>
        <div class="arf-section">
          <Header tag={HeaderTags.H5}>INCLUDED CHANNEL IDS</Header>
          <TextBox
            value={store.includedChannelIds}
            onInput={(v) => (store.includedChannelIds = v)}
            placeholder="e.g. 123456789,987654321"
          />
          <div class="arf-muted">
            Only messages in these channels will be auto-read. Comma-separated.
          </div>
        </div>
      </Show>

      <Divider mt mb />

      {/* ---- Options ---- */}
      <Header tag={HeaderTags.H5}>OPTIONS</Header>
      <SwitchItem
        checked={store.ignoreBots}
        onChange={(v) => (store.ignoreBots = v)}
        note="When on, messages from bot accounts are never auto-read."
      >
        Ignore bot authors
      </SwitchItem>

      <Divider mt mb />

      {/* ---- Debug ---- */}
      <Header tag={HeaderTags.H5}>DEBUG</Header>
      <SwitchItem
        checked={store.debug}
        onChange={(v) => (store.debug = v)}
        note="Log match decisions and ack attempts to the DevTools console."
      >
        Debug logging
      </SwitchItem>

      <Show when={store.debug}>
        <div class="arf-stats">
          <div>Matched: {store.stats?.matched ?? 0}</div>
          <div>Acked: {store.stats?.acked ?? 0}</div>
          <div>Skipped: {store.stats?.skipped ?? 0}</div>
          <div>Errors: {store.stats?.errors ?? 0}</div>
        </div>
        <Button
          size={ButtonSizes.SMALL}
          onClick={() =>
            (store.stats = { matched: 0, acked: 0, skipped: 0, errors: 0 })
          }
        >
          Reset counters
        </Button>
      </Show>
    </div>
  );
}
