import { useEffect, useRef } from 'react';

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'area[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  'iframe',
  'object',
  'embed',
  '[contenteditable="true"]',
  '[tabindex]:not([tabindex="-1"])'
].join(', ');

// Track open modal tokens so stacked modals (e.g. a lightbox above a form modal)
// only trap focus and handle Escape on the topmost modal.
const openModalStack = [];

function getFocusableElements(container) {
  if (!container) return [];
  return Array.from(container.querySelectorAll(FOCUSABLE_SELECTOR)).filter((el) => {
    if (el.hasAttribute('disabled') || el.hasAttribute('hidden')) return false;
    if (el.getAttribute('aria-hidden') === 'true') return false;
    if (typeof window !== 'undefined') {
      const style = window.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden') return false;
    }
    return true;
  });
}

export function useModalA11y(isOpen, onClose, containerRef) {
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const previousFocusRef = useRef(null);
  const tokenRef = useRef(Symbol('modal'));

  useEffect(() => {
    if (!isOpen) return undefined;

    const token = tokenRef.current;
    openModalStack.push(token);

    if (
      typeof document !== 'undefined' &&
      document.activeElement &&
      typeof document.activeElement.focus === 'function'
    ) {
      previousFocusRef.current = document.activeElement;
    }

    const rafId =
      typeof requestAnimationFrame === 'function'
        ? requestAnimationFrame(() => {
            const container = containerRef?.current;
            if (!container) return;
            if (!container.contains(document.activeElement)) {
              const autoFocusEl = container.querySelector('[autofocus]');
              const focusable = getFocusableElements(container);
              if (autoFocusEl && typeof autoFocusEl.focus === 'function') {
                autoFocusEl.focus();
              } else if (focusable.length > 0) {
                focusable[0].focus();
              } else {
                if (!container.hasAttribute('tabindex')) {
                  container.setAttribute('tabindex', '-1');
                }
                container.focus();
              }
            }
          })
        : null;

    function handleKeyDown(event) {
      if (openModalStack[openModalStack.length - 1] !== token) return;

      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        onCloseRef.current?.();
        return;
      }

      if (event.key !== 'Tab') return;

      const container = containerRef?.current;
      if (!container) return;

      const focusable = getFocusableElements(container);
      if (focusable.length === 0) {
        event.preventDefault();
        if (!container.hasAttribute('tabindex')) {
          container.setAttribute('tabindex', '-1');
        }
        container.focus();
        return;
      }

      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      const active = document.activeElement;

      if (event.shiftKey) {
        if (active === first || !container.contains(active)) {
          event.preventDefault();
          last.focus();
        }
      } else if (active === last || !container.contains(active)) {
        event.preventDefault();
        first.focus();
      }
    }

    document.addEventListener('keydown', handleKeyDown);

    return () => {
      if (rafId !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rafId);
      }
      document.removeEventListener('keydown', handleKeyDown);

      const idx = openModalStack.lastIndexOf(token);
      if (idx !== -1) {
        openModalStack.splice(idx, 1);
      }

      const prev = previousFocusRef.current;
      previousFocusRef.current = null;
      if (prev && typeof prev.focus === 'function' && prev.isConnected !== false) {
        prev.focus();
      }
    };
  }, [isOpen, containerRef]);
}

export default useModalA11y;
