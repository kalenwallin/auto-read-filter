# AutoReadFilter — Spec

## Summary
Add a Legcord (Shelter) plugin that automatically marks a mention as read when the incoming message both:
1) mentions the current user (direct mention and/or selected mention types), and
2) contains a configurable string/pattern.

Primary use-case: auto-clear “noisy”/automated pings that include a known marker (e.g., bot footer, tag, or keyword).

## Goals
- Auto-acknowledge (mark as read) matching mention messages without user interaction.
- Provide configurable matching rules (strings, optional regex) and scope controls (guild/channel/DM).
- Be safe-by-default (opt-in, clear UI, easy disable, conservative matching).
- Minimize Discord API calls (debounce/coalesce acks per-channel).

## Non-goals
- Suppressing notifications (OS/desktop) or preventing the ping from happening.
- Deleting messages, blocking pings, or muting channels.
- Any “selfbot” login/token automation outside the normal client runtime.

## Risks & constraints
- **Discord Terms of Service:** client modifications may violate Discord’s ToS and can carry account risk. This spec assumes the user accepts that risk and prefers a client-side plugin over any token-based automation.
- **Internal APIs change:** Discord/Legcord/Shelter internals can change without notice; the acknowledge implementation must be resilient (module discovery + fallback + graceful failure).

## User stories
- As a user, I can enter one or more keywords so that pings containing them are automatically cleared.
- As a user, I can restrict the feature to specific guilds/channels (or exclude some).
- As a user, I can enable debug logging to confirm what was matched and what was acknowledged.

## Functional requirements

### 1) Match criteria
The plugin considers an incoming message “eligible” only if all are true:
- Message is a normal message event (not system-only events) and has `id`, `channel_id`, and `content`.
- Message includes a mention for the current user, according to settings:
  - `Direct @me` (default: **on**)
  - `Role mentions` (default: **off**)
  - `@everyone/@here` (default: **off**)
- Message content matches at least one configured rule:
  - **Substring match** (default): `content.includes(rule)`
  - Optional: case-insensitive substring
  - Optional: regex rule (explicitly toggled per rule; invalid regex must be rejected/disabled)
- Optional: ignore bot authors (default: **off**, because many unwanted pings are bot-generated; make it user-selectable).

### 2) Scope controls
Settings must allow scoping where auto-read applies:
- `Allowed contexts`:
  - Servers (guild channels)
  - DMs / Group DMs
  - Threads
- `Inclusion mode`:
  - “All channels except excluded” (default)
  - “Only included channels”
- Lists:
  - `Excluded guild IDs`
  - `Excluded channel IDs`
  - `Included channel IDs` (used when inclusion mode is “only included”)

### 3) Read/ack behavior
When a message is eligible:
- The plugin marks the message/channel as read by invoking the client’s internal “acknowledge message” action.
- If multiple eligible messages arrive quickly in the same channel, the plugin should only ack the newest eligible message after a short debounce (e.g., 250–500ms) to reduce calls.
- The plugin must be idempotent (acknowledging an already-acked message should not error).
- Failures should not crash the client; errors are logged (and optionally surfaced in debug UI).

### 4) UX & configuration
Provide a settings UI (in Shelter plugin settings) with:
- Master toggle: `Enabled`
- Rule editor:
  - Add/remove rules
  - For each rule: text, “case-insensitive”, “treat as regex”
  - Validation and “test this rule” input (optional but strongly preferred)
- Mention types toggles (direct/role/everyone/here)
- Scope selection (servers/DMs/threads) and inclusion/exclusion lists
- Debug toggle:
  - Log match decisions and ack attempts to console
  - Optional counters: matched/acked/skipped/errors

### 5) Data persistence
- Persist settings using the supported Shelter settings storage mechanism.
- Version settings with a `schemaVersion` number and a simple migration path for future changes.

## Technical approach (Shelter / Legcord)

### Event source
Listen for new messages via Flux/Dispatcher:
- Subscribe to the dispatcher event used for new messages (commonly something like `MESSAGE_CREATE`).
- Extract `message` payload and run it through match + scope filters.

### Current user id
Resolve current user id via a user store/module exposed by Shelter’s webpack/module system.

### Acknowledge implementation (preferred → fallback)
Use internal client actions rather than raw REST calls.

1. **Preferred:** Find and call the internal read-state/message ack action.
   - Typical shapes: `ackMessage(channelId, messageId, ...)`, `ack(channelId, messageId)`, or dispatcher action like `MESSAGE_ACK`.
2. **Fallback:** If no internal ack action is found, call the internal HTTP API wrapper the client uses to POST the ack endpoint.
   - Do not require user tokens or external scripts; rely on the logged-in client context only.

### Debounce/coalescing
Maintain a `Map<channelId, { latestMessageId, timer }>`:
- On eligible message: update `latestMessageId`, (re)start a short timer.
- On timer fire: ack `latestMessageId` and clear entry.

### Logging & safety
- Wrap module lookups and ack calls in try/catch.
- Never throw from dispatcher handlers.
- In debug mode, log:
  - why a message was skipped (no mention, no rule match, excluded scope, etc.)
  - when ack is attempted and whether it succeeded.

## Edge cases
- Messages with embeds/attachments but minimal `content` (rule match should be on content only unless later expanded).
- Edited messages: do **not** ack on edit events by default (prevents surprises); can be a future enhancement.
- Threads: `channel_id` refers to the thread id; treat it like a channel for acking.
- Role mentions: ensure role mention detection doesn’t accidentally match `@everyone`/`@here`.
- Already-focused channel: Discord may already ack; plugin should still behave safely (no loops).
- Rate limits: coalescing per channel is required; optionally add a global “max acks per minute” guard in debug builds if needed.

## Acceptance criteria (Definition of Done)
- When enabled and configured with rule `X`, a message that mentions the user and contains `X` is automatically cleared as unread/mention in the client UI within ~1s.
- A mention message without `X` remains unread as usual.
- Excluded channels/guilds never auto-ack.
- Settings persist across client restarts.
- Plugin does not visibly degrade performance in active servers (no noticeable UI lag).

## Manual testing checklist (post-implementation)
Perform these in a test server/DM where you can generate mentions safely.

### Setup
1. Install/enable the plugin in Legcord → Shelter → Plugins.
2. Open plugin settings and enable `Enabled`.
3. Add a rule: `AUTOREAD_TEST`.
4. Ensure mention types: `Direct @me = on`, others off.
5. Ensure scope: Servers on, DMs off (initially), “All channels except excluded”.

### Core behavior
1. In a server channel, have another account (or a bot) send: `@you hello AUTOREAD_TEST`.
   - Expected: the mention/unread indicator clears automatically shortly after arrival.
2. Send: `@you hello` (no keyword).
   - Expected: mention stays unread/visible until you manually read it.
3. Send: `hello AUTOREAD_TEST` (keyword but no mention).
   - Expected: no auto-read action.

### Case sensitivity
1. Set the rule to case-sensitive and send `@you autoread_test`.
   - Expected: does **not** auto-read.
2. Toggle “case-insensitive” and resend.
   - Expected: auto-reads.

### Regex (if implemented)
1. Add a regex rule like `AUTO(read|READ)_TEST` and send `@you AUTOREAD_TEST`.
   - Expected: auto-reads.
2. Enter an invalid regex.
   - Expected: UI blocks save or disables that rule; no crashes.

### Scope controls
1. Exclude the current channel id (via UI “Exclude this channel” or manual entry).
2. Send `@you AUTOREAD_TEST` in that channel.
   - Expected: does **not** auto-read.
3. Send the same message in a non-excluded channel.
   - Expected: auto-reads.

### Mention types
1. If you can test role mentions: toggle “Role mentions = on”.
2. Mention a role you have (and thus you receive a mention) with the keyword.
   - Expected: auto-reads when role-mentions enabled; does not when disabled.
3. Toggle `@everyone/@here` (only if you have permission to test) and validate behavior similarly.

### DMs / Group DMs
1. Toggle DMs on.
2. In a DM, send a message that includes the keyword (DMs don’t “mention” in the same way; expected behavior must match implementation decision):
   - If DM mode is “treat any incoming DM as eligible when keyword matches”: expect auto-read.
   - If DM mode still requires an explicit mention object: expect no auto-read.
   - Document which behavior is implemented and ensure it matches the UI text.

### Debounce/coalescing
1. Send 5 matching mention messages rapidly in the same channel.
   - Expected: no noticeable lag; console shows at most ~1 ack per debounce window per channel.

### Persistence
1. Restart Legcord.
2. Verify plugin is enabled and rules/scopes are preserved.

### Disable / safety
1. Turn off `Enabled`.
2. Send a matching mention message.
   - Expected: no auto-read.
