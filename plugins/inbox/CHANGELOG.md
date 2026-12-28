# Inbox changelog

## Unreleased

- Review older replies on demand with an optional, in-process classifier. Choose which suggestions to archive in one form. Undo the batch from the list without changing read states.
- In `/inbox`, submit a specific item to open it and mark its displayed revision read on trusted services. Use **Mark unread**, **Back** or the named **Next** from the item. Listing, cancelling the list and direct session views leave receipts alone.
- Return to the updated list after an action. Keep confirmation for archive, manual follow-up decisions and subscription changes.
- Keep **Inbox** and **Needs attention** together across sessions and screens. Reserve space for three previews so navigation stays in place. Fold the heading to reclaim the space; Rune remembers the choice across windows. The heading shows the full count when known.
- Scroll the Rune panel independently of its controls. Switch between newest and oldest first, with open decisions pinned.
- On trusted services, opening a **Needs attention** row from either Rune surface marks just the displayed revision read after navigation succeeds. Other filters and native form browsing remain passive.
- Confirm **Mark all read** or **Mark all unread** for the current filter. Undo restores only the changed receipts and refuses a stale batch.
- Recheck captured decisions and committed reverts without scanning history. Archive fully read, unsaved ordinary replies after 30 days of inactivity on trusted services. Restore keeps the source link and read state; expired previews are discarded.

## 0.1.0

### Review replies and decisions

- Opt in to collect new, settled replies from selected conversations on one OpenCode service. Authorize project highlights separately by source, event and work. Collection starts off and never imports earlier history.
- Select the `/inbox` command on supported clients to review items in native forms. Browse every filtered view with Next page and Previous page, then return to the same view after reviewing or updating an item.
- Open the experimental Rune panel from the sidebar. See the top three items needing attention, jump to a source message, step through unread replies and use keyboard shortcuts. In 0.1.0, reading required an explicit action.
- Keep unread, saved and action states independent. On trusted servers, mark a specific revision read, save, snooze, archive or resolve a manual follow-up. Rune supports Undo. Genuine requests must be answered in their source conversation.

### Before enabling

- Use only on a private, authenticated single-owner service. Review is read-only by default. Setting `personal` to `trusted-single-owner` allows personal changes by clients and privileged plugins with service access. Inbox cannot verify a human click.
- Trusted services can show bounded local reply previews. Sensitive prose may appear. Disabling previews deletes stored excerpts and withdraws pending review forms. The host can retain settled form fields for up to ten minutes on OpenCode 2.6.7.
- Revocation, source deletion and authorized retraction remove affected entries. Inbox reports capture gaps. It sends no push notifications or analytics and starts no model turns.
