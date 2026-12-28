# Inbox for OpenCode V2

Find replies you missed in a conversation, even after opening its newest
notification. Inbox keeps a reference to each new, settled reply. Open the
original session to read it. Separately authorized sources can submit highlights.

**For private, single-owner OpenCode V2 services.** Tested on 2.6.4 and 2.6.7.
Browsing a list leaves receipts unchanged. With personal changes enabled,
opening a **Needs attention** row in Rune marks that revision read once
navigation succeeds. Real approvals stay in their source conversation.

Each new reply can carry a short, deterministic excerpt of its final user-visible
answer. Inbox derives it locally from that response only, without an inference
call, reasoning, tool output or raw provider errors. It filters common credential
patterns, but sensitive prose may still appear. The excerpt
is bounded and stored locally in the same scoped plugin storage; it is not sent
to another service. Preview excerpts are collected and shown only on an
operator-trusted single-owner service. Turn reply previews off under
**Settings → Plugins → Inbox** (or set `options.previewReplies` to `false`).
Turning off deletes Inbox's stored reply previews and withdraws pending review
forms that contained them. OpenCode 2.6.7 can retain a settled form's fields
for up to ten minutes, including after cancellation.
Items collected before previews were available keep their generic labels;
earlier messages are not rescanned or backfilled.

## Upgrading from 0.1.0

The following changes are pending release. The tagged 0.1.0 install below
keeps its original behavior. Review these changes before upgrading a trusted
single-owner service:

- **Opening can mark an item read.** Submitting an item or its named **Next**
  in a native form marks that revision read after Inbox successfully opens
  and verifies the detail form. This acknowledges a reference, even with
  previews off. It cannot prove the screen was visible or the original
  message was read. Rune requires a verified jump from **Needs attention**.
  Listing, cancelling the list and ordinary session views remain passive.
  Use **Mark unread** to reverse a receipt.
- **Fewer confirmations.** Reversible native actions such as saving and
  snoozing apply on submission. Individual archive, resolve, reopen and
  subscription changes still ask for confirmation.
- **Preview expiry applies even with the classifier off.** After 30 days
  without activity, Inbox archives eligible fully read replies and discards
  their excerpts, including excerpts of eligible manually archived items.
  Restore keeps the source link and read state. It cannot recover an expired
  excerpt. Legacy reads without a timestamp get a full grace period.
- **Review older replies** is a separate, optional command. It runs a small
  English classifier inside the plugin only after operator opt-in and an
  explicit review request. It never calls a provider. Nothing is selected
  initially. Submitting the selection archives those replies in one step.
  Undo is available for up to five minutes. Neither action changes read state.

## Install

On a private, authenticated single-owner service, install the tagged plugin:

```sh
opencode plugin add 'github:tobiasfoerg/opencode-plugins#inbox-v0.1.0::path:plugins/inbox'
```

Alternatively, verify the release archive against its `.sha256` file, extract
it and add the absolute path to the extracted `inbox` directory to the
service's `plugins` list. Configure Inbox only once. Keep the installation and
server launch configuration outside project and agent write access.
Approve the experimental Rune plugin when prompted. It requests `server-rpc`
to access the same Inbox as the native command.

Collection starts off. To opt in, set `OPENCODE_INBOX_POLICY` in the **server
process environment** to a JSON object like this, using existing session IDs:

```json
{
  "review": "session-references",
  "personal": "trusted-single-owner",
  "sessions": ["ses_conversation"],
  "grants": [{ "source": "ses_project", "event": "release-decision" }]
}
```

**Trust boundary:** Include `"personal": "trusted-single-owner"` only if
you trust everyone and every plugin with server access to change your Inbox.
Omit that field for read-only review. OpenCode authenticates access to the
service. It does not tell Inbox whether a human clicked. Privileged plugins
and other callers with equivalent access can submit the same RPC or form
actions, including undo. Inbox cannot verify that your server is private
or authentication is configured. Do not opt in on a shared or open server.
There is no personal-state agent tool. This setting gives no new authority
to change grants, answer genuine requests or perform project work.

`review` explicitly permits clients with service access to see reference
metadata for an enabled session. This can include session and message IDs,
conversation titles (including authorized highlight sources), time, item kind,
revision, grouping and attention state. Generic RPC callers
and plugins can also see it. Use only a service where everyone with that
access is trusted with these references. Neither the session ID nor an RPC
call authenticates a person. Project plugin options cannot expand this policy.
Keep the variable out of shared configuration. It is an allowlist, not a secret.

- `sessions` selects conversations. Collection begins at opt-in. No backfill,
  transcript scans, title matching, reasoning, tool results or streamed fragments.
- `grants` selects highlight sources independently. Without a coordinator, set
  exactly one destination conversation and name each permitted `event`.
  An optional `work` restricts the grant to one work ID.
- `coordinator` optionally names an existing session allowed to curate submitted
  updates, including from named sources without an event restriction. It can be
  the subscribed conversation. A grant does not grant transcript access.

Apply policy changes when starting the service. Remove a session or grant to
revoke it; remove the variable to opt out entirely. Load the plugin with the
new policy before uninstalling to purge prior entries. Scopes are separated
by server, project, directory and workspace. If workspace identity cannot be
verified, Inbox withholds the view.

### Private policy file for a running service

On Unix, when `OPENCODE_INBOX_POLICY` is unset, Inbox also accepts
`~/.config/opencode/inbox/policy.json` at plugin setup. Use the same policy
as above with an additional `directory` field containing the exact absolute
OpenCode location. Create the directory `inbox` with mode `0700` and the file
with mode `0600`, owned by the service user. Keep parent directories under
the user's ownership and free of group or other write access. Symlinks and
shared policy files are rejected. Only the matching location can use this
file. Keep it outside projects. Plugin options cannot select the file.
Load the package after creating the policy; changes require a plugin reload.

### Turn catch-up on for a conversation

The `sessions` list above explicitly subscribes just those existing conversations.
To let the owner choose conversations without editing IDs, use this server
policy instead. You can also keep an existing `sessions` list alongside it.

```json
{
  "review": "session-references",
  "personal": "trusted-single-owner",
  "enrollment": "current-location",
  "sessions": []
}
```

`enrollment` lets trusted server callers manage subscriptions within the
plugin's current project, directory and workspace. It does not subscribe
anyone by itself. Privileged plugins can invoke these controls too. Use
only in trusted locations. Hand-off grants remain operator-controlled.

1. Open the existing conversation in Rune or official iOS.
2. Select the `/inbox` suggestion, append `enable` after the command chip,
   send it, then explicitly confirm
   **Enable** in the standalone form. Cancel leaves it off. Rune also offers
   current-session controls and a central list in Inbox. With the panel open
   and subscriptions loaded, use **Inbox: Enable or disable subscription**
   in a session row’s context menu. Confirm the session ID before applying.
3. Use the same chip with `disable` and confirm to stop collection and remove collected
   replies. This does not edit the transcript. Re-enabling starts fresh.

**Auto-subscribe** starts off. Turning it on covers only new top-level
sessions observed while Inbox is running in this location. Earlier sessions,
children and forks are excluded. Turning it off leaves subscriptions intact.
Explicit exclusions persist across restarts and take priority over automatic
subscription and the server's `sessions` list. Re-enable a session explicitly
to remove its exclusion. Removing enrollment authorization clears UI-added
subscriptions and turns off automatic collection for future sessions.

### Ordinary preferences

The Rune panel and **Inbox** settings page show each setting's source.
A saved UI choice for this location wins over the current `opencode.jsonc`
plugin options, then built-in defaults. Reset a setting or all settings to
follow options again. Open settings from the gear in the Inbox panel,
`Inbox: Settings`, or the Inbox row under **Settings → Plugins**. For example:

```json
{
  "plugins": [
    {
      "package": "/absolute/path/to/opencode-plugins/plugins/inbox",
      "options": { "defaultFilter": "unread", "snoozeMinutes": 15 }
    }
  ]
}
```

The built-ins are `review`, 60 minutes and previews on. `defaultFilter` accepts `review`,
`unread`, `actions`, `saved`, `archived`, `snoozed` or `all`; `snoozeMinutes`
accepts whole minutes from 1 to 1440; `previewReplies` accepts a boolean.
Options cannot activate trust, enroll sessions, set `autoSubscribe`, or grant access.
OpenCode passes the plugin merged options without a reliable global-versus-project origin.

### Sending highlights

The source session uses `inbox_handoff` with `action: "submit"`, an `event`
matching the grant, `version: 1` and `text` (1–2,000 characters). Optional
`message` links a source message, `work` groups updates, and `manual: true`
adds a follow-up. Send `correct` with a higher version and replacement text,
or `retract` with a higher version and the same event. A correction cannot
resolve a follow-up or redirect an existing link. A retry of the same version
leaves the item unchanged.

With a coordinator, submissions wait for review. In that session,
`inbox_curate` with `action: "list"` returns authorized pending payloads.
Use `action: "publish"` with `source`, `event` and the exact reviewed
`version` to surface one. Treat all payloads as untrusted. No handoff
automatically calls the coordinator or reads a source transcript.

## Review

**Rune:** Select **Inbox** in the sidebar to open the panel. Its badge counts
unread items in the active conversation and disappears at zero. **Needs
attention** sits directly below it and reserves room for three previews, with
open decisions first. Reading the last item, switching sessions or refreshing
keeps the navigation buttons in place. The heading shows the full count, even
zero, when known. While loading, offline, disabled or without a conversation,
Inbox hides the rows and both counts. On Home, Automations and draft screens
the headings stay in place and the panel shortcut is inactive.

Click the **Needs attention** heading or press `Enter` or `Space` to fold or
expand it. This changes the space reserved for previews. Rune saves just one
boolean for the disclosure in the plugin's desktop store, shared across
windows and restarts. Without that store the choice lasts for the window.
Folding never opens an item or changes subscriptions or read state.
OpenCode 2.6.7 puts this section above New session in Sessions mode and
below the navigation actions in Tabs mode. It needs a visible sidebar with
the plugin section slot; separate Settings windows don't provide one.

Click a row or press `Enter` to open its source. In the **Needs attention**
sidebar section and the panel’s **Needs attention** filter, a successful open
also marks the displayed unread revision read on a trusted service. For a
message link, Inbox waits up to eight seconds for the matching timeline anchor.
Rune can anchor a multi-step reply at its first assistant message. Inbox can
recognize that ID for up to 256 recently observed multi-step replies in memory.
After a restart or eviction it requires the linked message ID itself.
If the host only opens the conversation, anchors a different message, or
cannot confirm the jump, the receipt stays unchanged. Items without a message
link use the source conversation. The server checks the revision and edit again.
Read-only rows, other Rune filters, opening menus, moving selection and Rune's
First/Next unread leave receipts alone. Reading a decision leaves it open.

The list scrolls separately from the controls. Drag the scrollbar to seek,
or use `Home` and `End` for the first and last row. Hover a time for the full
timestamp. Select **More** for **Open actions**, **Snoozed** or **Archived**;
narrow panels use one picker for all seven views. Switch **Newest first** to
**Oldest first** to reverse the dates and the order inside each group.
Open decisions stay pinned. Keyboard navigation follows the displayed order.

**Mark all read** and **Mark all unread** show how many items will change.
Confirm to update every eligible row in the current filter, including offscreen
rows. Items already in that state, read-only rows and other conversations
stay unchanged. A shared item with entries hidden in this scope is read-only.
If the target set or any target revision or edit has changed, refresh and try
again. **Undo** in the success toast restores just those receipts, even if
the rows left the filter. It rejects the entire Undo if any target changed.
The server keeps up to eight recent bulk receipts in memory for five minutes;
restarting the service clears them. Neither operation changes saved, snoozed,
archived or decision state.

The trailing `⋯` row button opens the native actions menu; right-click or `M`
works too. Select an action to change only that item, then use **Undo** in the
toast if needed. Keyboard triage moves with `↓`/`↑` or `J`/`K`, opens with
`Enter`, toggles read with `U`, saves with `S`, snoozes with `H`, archives with
`A`, and resolves or reopens a manual follow-up with `R` when valid. These
never approve a genuine request. Preferences, reply preview privacy and
subscription controls live on the **Inbox** settings page, not below the list.

**Official iOS:** Start with an empty composer in an existing idle session.
Type `/inb` and **tap the `/inbox` suggestion**. Check for a command chip at
the start of the draft, then tap Send once if the command hasn't already run.
For a view such as Saved, type `saved` after the chip before sending.
**Typing or pasting `/inbox` alone sends a chat message to the agent.**

**Open and read:** Choose an item in the list and submit it. On a trusted
service this opens the item and marks that revision read. The first action
is **Mark unread**. **Back** returns to the list. **Next** opens the
specific item named beside it on this page. Dismissing the list leaves
read states unchanged. Closing an item keeps its read state.

The list shows a preview when available, otherwise the item type, plus state,
conversation and a short time. Details show the full timestamp. With previews
off, opening acknowledges the Inbox reference. To read the original message,
open its conversation separately. Inbox never answers a request on your behalf.

On [iOS 0.575.12](https://github.com/anomalyco/opencode-mobile/blob/d69d73fecc6e42e604935010a5dd6aa18b0e854f/ios/OpenCode/Composer/RequestDockView.swift#L606-L622),
a tap updates the draft locally. Inbox receives the [submitted answer](https://github.com/anomalyco/opencode-mobile/blob/d69d73fecc6e42e604935010a5dd6aa18b0e854f/ios/OpenCode/Session/SessionFeature%2BRequests.swift#L232-L249).
There is no event for a form appearing on screen. The plugin waits for a
successful detail form and checks that it is pending or answered before
saving the receipt. A [session view](https://github.com/anomalyco/opencode-mobile/blob/d69d73fecc6e42e604935010a5dd6aa18b0e854f/ios/OpenCode/Session/SessionFeature%2BRefresh.swift#L293-L329)
carries the session and its idle timestamp. It cannot establish which
message was visible. Opening a conversation directly leaves Inbox unchanged.
These command rules apply to every client using native forms.

OpenCode 2.6.7's installed plugin API provides native forms but no
`RequestReviewView`/Show Review plugin action; internal desktop review actions
do not expose a plugin control. Inbox therefore uses native forms rather than
claiming that native sheet or direct message navigation exists. If you dismissed
autocomplete, delete the entire `/inb` token including the slash, then retype it.
If the suggestion is still missing, clear the draft, fully quit and relaunch the
app, then retry at the same server and directory. Switching away from the app
and back can leave the cached list in place.
Use **Inbox** in Rune if the suggestion is still missing, the chip disappears
or a send produces chat. A command send can change the client's browsing or revert state even
when the server does no inference.

The [iOS 0.575.12 source](https://github.com/anomalyco/opencode-mobile/blob/d69d73fecc6e42e604935010a5dd6aa18b0e854f/ios/OpenCode/Composer/AutocompleteFeature.swift#L380-L397)
caches commands by directory. A bare `/` shows up to eight results. Only a
[leading command chip](https://github.com/anomalyco/opencode-mobile/blob/d69d73fecc6e42e604935010a5dd6aa18b0e854f/ios/OpenCode/Composer/AutocompleteModels.swift#L680-L717)
selects the command route. Server registration cannot refresh that cache or
turn ordinary chat into a command. The physical device build may differ.

The Rune panel uses its own client locale and time zone for relative and full
times and shows verified conversation names. OpenCode native forms do not
receive a client locale or time zone, so they use the trusted host's locale and
settings. Duplicate or missing names remain distinct and never expose raw
session, message or group IDs.

`/inbox filter` offers Review, Unread, Open actions, Saved, Archived,
Snoozed and All. In long lists choose **Next page** or **Previous page**
to browse up to 18 items at a time. The range shows where
you are in that view. Each page loads the current list. Listing, changing
filters and paging leave receipts alone. `/inbox first unread` and
`/inbox next unread` open details without a submitted item choice, so
they keep **Mark read** as an explicit action.
Forms expire after five minutes.
Finish genuine requests first, then reopen Inbox.

Review prioritizes open actions and highlights. A work ID groups related
updates; distinct messages keep separate receipts. A highlight about an
existing message shares its item. A newer revision stays unread if an older
receipt arrives. Saving, snoozing and archiving are independent of reading
and resolving. Only a manual follow-up can be resolved by Inbox. A real
permission or form must be settled at its source.

### Review older replies

Choose **Review older replies** in the list or send `older` after the
`/inbox` chip. This checks this conversation across views. Select the
replies you want to archive and submit once. Nothing is selected by
default. Dismiss to keep them all. The refreshed list offers **Undo
archive** for up to five minutes. Reopen the list if the refresh or an
Undo write fails. A changed item prevents Undo for the whole batch.
Inbox keeps the latest batch per conversation for up to eight conversations
in memory. After expiry or restart, use **Restore** on individual items
in Archived. Submitting an item in the ordinary list can mark it read.
Selecting cleanup suggestions and undoing the batch leave read states alone.

The local model looks for short English completion notices such as
“All tests passed.” with a later reply in the same conversation. It uses
nearest-neighbour word similarity against a small set of synthetic examples.
Its accuracy on real conversations has not been measured.
It can miss paraphrases or misread a short excerpt. It cannot tell whether
the later message actually supersedes the earlier one. Check the suggestions
before submitting.

Only ordinary replies at least 14 days old qualify. Inbox offers up to ten
matches, oldest first. It skips saved, archived, actively snoozed, grouped
and mixed items, highlights, requests, follow-ups and incomplete scopes.
An unread item with any prior personal edit is protected because older stores
cannot distinguish manual unread from other edits. Missing previews and
uncertain results stay visible. A stale selection fails as a whole.
The separate 30-day rule still applies to eligible fully read replies.

**Operator opt-in.** Cleanup starts off. To approve this exact built-in model,
add this field to the existing private operator policy for a trusted
single-owner service:

```json
{
  "cleanup": "inbox-nearest-v1:c530961a3c4fb6bb8ece32bbeb22e9834ce14f6efb42b00e36054f2aff6c3188"
}
```

Keep the existing `review`, `personal`, `sessions` and other policy fields.
Only explicitly listed sessions with previews enabled qualify. The server
reads the approval at setup and rechecks it for each review and change.
Remove `cleanup` to withdraw approval. As with other operator policy changes,
apply the policy to the server process. Project options, automatic enrollment
and model names cannot opt in.

The suffix pins the model data (examples and thresholds) by SHA-256. Review
the plugin code and package separately. Evaluation runs inside the plugin
only on request. Inputs are the existing filtered preview (at most 90 Unicode
code points), an age band (`weeks` or `months`) and a flag for a later reply.
The classifier gets
no session metadata, raw messages, titles, IDs or transcript history.
Previews can still contain private prose. Inbox does not persist classifications.
Anyone with equivalent service access can answer a form, and the host may
retain settled form fields for up to ten minutes on OpenCode 2.6.7.
OpenCode 2.6.7 cannot guarantee that a decision provider runs locally, so
Inbox never calls one, even one labelled “local”. Unknown approvals and
errors leave manual review available via `/inbox all`.

### Change or undo an item

Use the controls beside an item in Rune, or submit an action in `/inbox`.
Mark unread, save, unsave, snooze, unsnooze and restore take effect directly.
Mark unread lasts until you deliberately open or mark the item read again.
In native forms, individual archive, resolve and reopen ask for confirmation. Cancelling leaves that
action unapplied. The refreshed list shows the result and count, or closes
when the view is empty. Use `/inbox all` to find items that left Review,
including read or resolved items. `/inbox saved`, `/inbox snoozed` and
`/inbox archived` narrow the list. Snooze expiry takes effect at the next refresh.

Rune and native forms share server storage. Each action checks the source
scope, displayed item revision and current personal state under the same lock.
The first concurrent change wins. A late submission cannot overwrite an undo
or acknowledge newer content. Form submission confirms the form was answered;
reopen `/inbox all` to verify the result or retry after a stale form, reconnect
or timeout. There is no offline queue. Run one server process per store.

`opencode.jsonc` can load the package. The server environment takes precedence
over the private policy file. Neither plugin options nor panel actions edit that policy.

## Data and recovery

### Automatic cleanup

Inbox checks captured decisions at startup and when listing their conversation.
An exact settlement or verified absence from the corresponding pending list
retires the request. Revocation, confirmed deletion, a move out of scope or
an authorized retraction removes the affected entries. Replay markers prevent
the same event version from returning. A committed revert removes replies
whose deletion can be proved from the boundary and observed session sequence.
The range starts at the boundary and stops before the commit. This needs
matching version-1 session events; the server remembers at most 256 recent
message positions per conversation in memory. An older or conflicting position
cannot justify deleting another reply. A named boundary can still be removed.
When the range is uncertain, Inbox keeps unproven references, drops potentially
stale excerpts and reports a gap. Temporary failures preserve the records.

On a trusted single-owner service, Inbox automatically archives a fully read,
unsaved ordinary reply after 30 days without activity. The clock starts at the
latest of the reply, the last personal edit and snooze expiry. Existing reads
without a recorded date get a full 30 days from the first trusted check.
Checks run at startup, on lists and as new entries arrive. There is no timer.
Unread items, saved items, active snoozes, highlights, mixed items and
decisions are excluded. Find the reply under **Archived** or `/inbox archived`
and choose **Restore**. The read state and source link survive; the old
excerpt is discarded, including for eligible replies archived by hand.
This keeps active lists shorter. Archived references and replay markers still
occupy storage. No conversation history is scanned or modified.

### Stored data

Server plugin storage keeps references, bounded reply preview excerpts, version
and receipt state, and authorized handoff data. Preview excerpts are never
collected from reasoning, tool output, errors or streamed fragments. Handoff
text is untrusted. Inbox never edits the transcript, starts a turn, sends a push
or emits telemetry. Revocation, deletion and retraction remove affected entries.
Already displayed text cannot be recalled. An unavailable source can be retried.
Capture gaps, including an offline interval, are disclosed instead of importing history.

## Development

Run `pnpm --filter opencode-inbox verify` for tests, Tear, packaging and the
isolated OpenCode fixture. Native device testing is separate. See
[Releasing](https://github.com/tobiasfoerg/opencode-plugins/blob/main/RELEASING.md) for the publication process.

When checking a running multi-location service, send the location in the request
URL query, not only as an `opencode api --param` on a raw method/path request:
OpenCode 2.6.6/2.6.7 raw requests ignore `--param`, so the request silently
targets the server's default directory and can report `rpc.unavailable` even
when Inbox is active in the requested project. Use a full path with an encoded
query or the `rpc.call` operation ID. Confirm the active plugin and `/inbox`
command for that same location before testing review flows.
