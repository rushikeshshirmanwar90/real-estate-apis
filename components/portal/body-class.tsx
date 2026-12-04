"use client";

import { useEffect } from "react";

/** Adds classes to <body> while mounted, so portalled dialogs and menus pick them up too. */
export function BodyClass({ className }: { className: string }) {
  useEffect(() => {
    const classes = className.split(/\s+/).filter(Boolean);
    document.body.classList.add(...classes);
    return () => document.body.classList.remove(...classes);
  }, [className]);
  return null;
}
