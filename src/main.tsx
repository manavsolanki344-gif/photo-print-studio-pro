/*
 * ══════════════════════════════════════════════════════════════
 *  POLYFILLS — make the app work on Windows 7 / old browsers
 * ══════════════════════════════════════════════════════════════
 */

// 1) Promise.withResolvers — needed by PDF.js v5
if (typeof (Promise as any).withResolvers === "undefined") {
  (Promise as any).withResolvers = function <T>() {
    let resolve!: (value: T | PromiseLike<T>) => void;
    let reject!: (reason?: any) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  };
}

// 2) globalThis — missing in IE11 / very old Edge
if (typeof globalThis === "undefined") {
  (window as any).globalThis = window;
}

// 3) structuredClone — missing in older Chrome (<98) / Firefox (<94) / Safari (<15.4)
if (typeof structuredClone === "undefined") {
  (window as any).structuredClone = function (obj: any) {
    return JSON.parse(JSON.stringify(obj));
  };
}

// 4) Array.at — missing in Chrome <92 / Firefox <90 / Safari <15.4
if (!Array.prototype.at) {
  Array.prototype.at = function (n: number) {
    n = Math.trunc(n) || 0;
    if (n < 0) n += this.length;
    if (n < 0 || n >= this.length) return undefined;
    return this[n];
  };
}

// 5) Object.hasOwn — missing in older browsers
if (typeof (Object as any).hasOwn === "undefined") {
  (Object as any).hasOwn = function (obj: any, prop: string) {
    return Object.prototype.hasOwnProperty.call(obj, prop);
  };
}

// 6) String.prototype.replaceAll — missing in Chrome <85 / Firefox <77 / Safari <13.1
if (!(String.prototype as any).replaceAll) {
  (String.prototype as any).replaceAll = function (search: string | RegExp, replace: string): string {
    if (typeof search === "string") {
      return this.split(search).join(replace);
    }
    return this.replace(search, replace);
  };
}

/*
 * ══════════════════════════════════════════════════════════════
 *  APP BOOTSTRAP
 * ══════════════════════════════════════════════════════════════
 */

import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./index.css";
import App from "./App";

// Security: clean up all blob URLs when user leaves the page
window.addEventListener("beforeunload", function () {
  var imgs = document.querySelectorAll("img[src^='blob:']");
  for (var i = 0; i < imgs.length; i++) {
    try {
      URL.revokeObjectURL((imgs[i] as HTMLImageElement).src);
    } catch (e) {
      /* ignore */
    }
  }
  var printRoot = document.getElementById("print-root");
  if (printRoot) printRoot.innerHTML = "";
});

// Security: disable right-click on canvas
document.addEventListener("contextmenu", function (e) {
  var target = e.target as HTMLElement;
  if (target.tagName === "CANVAS" || target.closest("[data-secure]")) {
    e.preventDefault();
  }
});

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
