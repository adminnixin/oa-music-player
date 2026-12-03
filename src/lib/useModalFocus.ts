import { useLayoutEffect, useRef, type RefObject } from "react";

const stack: HTMLElement[] = [];
const selector = 'button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), a[href], [tabindex]:not([tabindex="-1"])';

/** Focus the topmost dialog, contain Tab/focus, and restore its opener on close. */
export function useModalFocus(open: boolean, ref: RefObject<HTMLElement | null>, onClose: () => void) {
  const close = useRef(onClose);
  close.current = onClose;
  useLayoutEffect(() => {
    const panel = ref.current;
    if (!open || !panel) return;
    panel.inert = false;
    const previous = document.activeElement as HTMLElement | null;
    stack.push(panel);
    const items = () => [...panel.querySelectorAll<HTMLElement>(selector)].filter((el) => el.getClientRects().length > 0);
    const focusFirst = () => (items()[0] ?? panel).focus();
    if (!panel.contains(document.activeElement)) focusFirst();
    const key = (e: KeyboardEvent) => {
      if (stack.at(-1) !== panel) return;
      if (e.key === "Escape") { e.preventDefault(); e.stopImmediatePropagation(); close.current(); }
      else if (e.key === "Tab") {
        const available = items();
        const current = available.indexOf(document.activeElement as HTMLElement);
        const next = e.shiftKey ? current - 1 : current + 1;
        e.preventDefault(); e.stopImmediatePropagation();
        (available[(next + available.length) % available.length] ?? panel).focus();
      }
    };
    const contain = (e: FocusEvent) => {
      if (stack.at(-1) === panel && !panel.contains(e.target as Node)) focusFirst();
    };
    document.addEventListener("keydown", key, true);
    document.addEventListener("focusin", contain);
    return () => {
      stack.splice(stack.indexOf(panel), 1);
      document.removeEventListener("keydown", key, true);
      document.removeEventListener("focusin", contain);
      // AnimatePresence keeps the closing panel mounted. React's commit can also
      // restore its old focused child after layout-effect cleanup; restore on the
      // next frame and make the exiting panel unfocusable immediately.
      panel.inert = true;
      requestAnimationFrame(() => {
        const active = stack.at(-1);
        if (previous?.isConnected && (!active || active.contains(previous))) previous.focus();
      });
    };
  }, [open, ref]);
}
