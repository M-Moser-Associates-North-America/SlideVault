'use client';

import { useEffect, useRef, useState } from 'react';
import type { Location } from '../contracts/runtime';
import { useRuntime } from './state';

/**
 * Says "your click was heard" while the next page is on its way: a thin line at the top, and a mark on
 * what was pressed (a card, a tab, Back or Forward) for its own styles to show. It ends when the new
 * location arrives. It only listens, so no link or button needs to know about it.
 */
export function NavLoading() {
  const { runtime } = useRuntime();
  const here = runtime.location;
  /* Where the person was when they set off: the page is loading for as long as that is still where we are. */
  const [from, setFrom] = useState<Location | null>(null);
  const now = useRef(here);
  const path = useRef('');
  const marked = useRef<(() => void) | null>(null);
  const timer = useRef<number | undefined>(undefined);
  /* Arrived. Forget where we set off from: Home is the same value every visit, and would look like "still there" later. */
  if (from && from !== here) setFrom(null);

  useEffect(() => {
    now.current = here;
    path.current = window.location.pathname;
    return () => {
      marked.current?.();
      marked.current = null;
      window.clearTimeout(timer.current);
    };
  }, [here]);

  useEffect(() => {
    const start = () => {
      setFrom(now.current);
      window.clearTimeout(timer.current);
      /* A move that never arrives must not leave the line running. */
      timer.current = window.setTimeout(() => {
        marked.current?.();
        setFrom(null);
      }, 15000);
    };
    const mark = (el: Element) => {
      marked.current?.();
      const card = el.closest('.vcard');
      /* In a row of tabs only the pressed one stays lit. */
      const left = el.closest('nav')?.querySelector('a[aria-current="page"]');
      el.setAttribute('data-going', '');
      if (left !== el) left?.setAttribute('data-left', '');
      card?.classList.add('is-going');
      marked.current = () => {
        el.removeAttribute('data-going');
        left?.removeAttribute('data-left');
        card?.classList.remove('is-going');
      };
    };
    /* Capture, so this runs before the link takes over the click. */
    const click = (e: MouseEvent) => {
      const el = (e.target as Element | null)?.closest('.slidevault a[href], .slidevault .hist-btn');
      if (!el || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      if (el instanceof HTMLAnchorElement) {
        if (el.target === '_blank' || el.hasAttribute('download') || el.origin !== window.location.origin || el.pathname === window.location.pathname) return;
        start();
      }
      mark(el);
    };
    /* Back and Forward, from our buttons or the browser's. The same address means only a pop-up closing. */
    const pop = () => {
      if (window.location.pathname !== path.current) start();
    };
    document.addEventListener('click', click, true);
    window.addEventListener('popstate', pop);
    return () => {
      document.removeEventListener('click', click, true);
      window.removeEventListener('popstate', pop);
    };
  }, []);

  return (
    <div role="status">
      {from === here && (
        <div className="nav-loading">
          <span className="sr-only">Loading page…</span>
        </div>
      )}
    </div>
  );
}
