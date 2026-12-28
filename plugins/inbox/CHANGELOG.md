# Inbox changelog

## Unreleased

## 0.2.0

### Before upgrading a trusted service

- In `/inbox`, submitting an item or its named **Next** marks the displayed revision read after the server opens and verifies the detail form. This works even with previews off. It cannot confirm that a person saw the message. Listing, cancelling the list and direct session views leave receipts alone. Use **Mark unread** to reverse a receipt, or **Back** to return to the list.
- Apply reversible native actions on submission and return to the refreshed list. Individual archive, manual follow-up decisions and subscription changes still require confirmation.
- **Automatic retention applies even when the optional classifier is off.** Archive eligible fully read, unsaved ordinary replies after 30 days of inactivity. Discard expired previews, including those on eligible manually archived replies. Restore preserves the source link and read state but cannot recover an expired excerpt. Legacy reads without dates get a full grace period.

### Review and recovery

- **Review older replies** starts off. With explicit operator approval and previews enabled, an in-process English classifier checks existing filtered excerpts on demand. No provider calls, transcript scans or automatic actions. Check the suggestions: a newer reply may still leave work outstanding. Submit the selected replies to archive them, then undo the batch for up to five minutes without changing read states.
- Keep **Inbox** and **Needs attention** together across sessions and screens. Reserve space for three previews so navigation stays in place. Fold the heading to reclaim the space; Rune remembers the choice across windows. The heading shows the full count when known.
- Scroll the Rune panel independently of its controls. Switch between newest and oldest first, with open decisions pinned.
- On trusted services, opening a **Needs attention** row in the Rune sidebar or panel marks just the displayed revision read after navigation succeeds. Other Rune filters remain passive.
- Confirm **Mark all read** or **Mark all unread** for the current filter. Undo restores only the changed receipts and refuses a stale batch.
- Use **Undo** for a single item in the Rune sidebar or panel while the list is refreshing. A newer edit still takes precedence. Undoing **Unsnooze** restores the original deadline if it is still in the future.
- Recheck captured decisions and committed reverts without scanning history. Preserve previews known to postdate a delayed revert. Keep archive Undo available after a failed storage write.

## 0.1.0

### Review replies and decisions

- Opt in to collect new, settled replies from selected conversations on one OpenCode service. Authorize project highlights separately by source, event and work. Collection starts off and never imports earlier history.
- Select the `/inbox` command on supported clients to review items in native forms. Browse every filtered view with Next page and Previous page, then return to the same view after reviewing or updating an item.
- Open the experimental Rune panel from the sidebar. See the top three items needing attention, jump to a source message, step through unread replies and use keyboard shortcuts. Opening a conversation or an item never marks it read.
- Keep unread, saved and action states independent. On trusted servers, mark a specific revision read, save, snooze, archive or resolve a manual follow-up. Rune supports Undo. Genuine requests must be answered in their source conversation.

### Before enabling

- Use only on a private, authenticated single-owner service. Review is read-only by default. Setting `personal` to `trusted-single-owner` allows personal changes by clients and privileged plugins with service access. Inbox cannot verify a human click.
- Trusted services can show bounded local reply previews. Sensitive prose may appear. Disabling previews deletes stored excerpts and withdraws pending review forms. The host can retain settled form fields for up to ten minutes on OpenCode 2.6.7.
- Revocation, source deletion and authorized retraction remove affected entries. Inbox reports capture gaps. It sends no push notifications or analytics and starts no model turns.
