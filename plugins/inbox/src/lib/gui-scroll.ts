import ui from "@opencode/ui";

/** Per-window position only. The native virtual list owns wheel, touch and
 * accessibility scrolling. The adjacent draggable track seeks by row. */
export function listScroll(refresh: () => void, focus: (id: string) => void) {
    let position = 0;
    let span = 0;
    let target: number | undefined;
    let reveal = "";
    let pendingFocus = "";
    return {
        reveal(id: string, keyboard = false) {
            reveal = id;
            pendingFocus = keyboard ? id : "";
            target = undefined;
        },
        reset() {
            position = span = 0;
            target = 0;
            reveal = pendingFocus = "";
        },
        render(v: View, props: UiVirtualListProps, index: number, current: () => boolean) {
            const { count } = props;
            const size = Math.max(0.06, Math.min(1, (span || 1) / count));
            const seek = v.Handler((event: UiEvent) => {
                if (
                    !current() ||
                    event.cancelled ||
                    typeof event.fy !== "number" ||
                    !Number.isFinite(event.fy) ||
                    size === 1
                )
                    return;
                const fraction = Math.min(1, Math.max(0, (event.fy - size / 2) / (1 - size)));
                const first = Math.round(fraction * (count - (span || 1)));
                // Rune reveals the nearest edge of a row. Aim at the trailing
                // edge on the way down and the leading edge on the way up.
                target = fraction > position ? first + (span || 1) - 1 : first;
                reveal = pendingFocus = "";
                refresh();
            });
            return ui.row(
                { key: "rows", w: "full", grow: 1, shrink: true, minH: 0, role: "list", label: "Inbox items" },
                [
                    ui.virtualList({
                        ...props,
                        grow: 1,
                        shrink: true,
                        minW: 0,
                        minH: 0,
                        h: "full",
                        scrollY: true,
                        scrollToIndex: reveal && index >= 0 ? index : target,
                        onVisibleRows: v.Handler(({ first, last }: UiEvent) => {
                            if (!current() || first === undefined || last === undefined || last <= first) return;
                            if (pendingFocus && first <= index && index < last) {
                                focus(pendingFocus);
                                pendingFocus = "";
                            }
                            if (span === last - first) return;
                            span = last - first;
                            refresh();
                        }),
                        onScroll: v.Handler((event: UiEvent) => {
                            if (!current() || typeof event.fy !== "number" || !Number.isFinite(event.fy)) return;
                            const next = Math.max(0, Math.min(1, event.fy));
                            if (next === position && !reveal && target === undefined) return;
                            position = next;
                            // Release the one-shot instruction so revisiting the same
                            // index after a manual scroll also reveals it.
                            target = undefined;
                            reveal = "";
                            refresh();
                        }),
                    }),
                    size < 1 &&
                        ui.col(
                            {
                                key: "scroll-track",
                                w: 12,
                                h: "full",
                                px: 3,
                                radius: 6,
                                shrink: false,
                                hover: "surface-hover",
                                cursor: "grab",
                                help: "Drag to scroll Inbox",
                                onDrag: seek,
                            },
                            [
                                ui.box({ h: `${100 * position * (1 - size)}%`, shrink: false }),
                                ui.box({
                                    key: "scroll-thumb",
                                    w: "full",
                                    h: `${100 * size}%`,
                                    radius: 3,
                                    fill: "text-weaker",
                                    shrink: false,
                                }),
                            ],
                        ),
                ],
            );
        },
    };
}
