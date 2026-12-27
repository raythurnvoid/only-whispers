import garamond from "@fontsource-variable/eb-garamond/files/eb-garamond-latin-wght-normal.woff2?inline";
import floating from "../styles/floating.css?inline";

// The page may only use what is in it: nothing from the internet and nothing from the disk.
const CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  "img-src data:",
  "font-src data:",
  "form-action 'none'",
  "base-uri 'none'",
].join("; ");

// The colors of the app that a page can use, for example var(--color-primary).
const COLORS = [
  "foreground",
  "muted-foreground",
  "border",
  "border-hover",
  "input",
  "popover",
  "popover-foreground",
  "primary",
  "destructive",
].map((name) => `--color-${name}`);

// The look of the rows in Settings.
const STYLE = `
@font-face {
  font-family: "EB Garamond Variable";
  font-weight: 400 800;
  src: url(${garamond}) format("woff2");
}
* { box-sizing: border-box; }
html { scrollbar-color: var(--color-border-hover) transparent; }
body {
  margin: 0;
  color: var(--color-foreground);
  font: 16px/1.5 "EB Garamond Variable", "Noto Sans", Georgia, serif;
  font-size-adjust: 0.46;
  overflow-wrap: break-word;
}
button, input, select, textarea {
  border: 1px solid var(--color-border);
  border-radius: 2px;
  background: var(--color-input);
  color: inherit;
  font: inherit;
}
:focus-visible { outline: 2px solid var(--color-primary); outline-offset: -2px; }
::placeholder { color: var(--color-muted-foreground); opacity: 1; }
`;

// What a page can use to talk to the app. docs/plugins.md has the guide.
const BRIDGE = `
window.plugin = (() => {
  const calls = new Map();
  const listeners = [];
  let targets;
  const send = (message) => parent.postMessage(message, "*");
  addEventListener("message", ({ source, data }) => {
    if (source !== parent) return;
    if (data.type === "targets") {
      targets = { targets: data.targets, chosen: data.chosen };
      for (const listener of listeners) listener(targets);
    } else if (calls.has(data.id)) {
      const { resolve, reject } = calls.get(data.id);
      calls.delete(data.id);
      if (data.error === undefined) resolve(data.result);
      else reject(new Error(data.error));
    }
  });
  // The frame in Settings gets the height of the page.
  addEventListener("DOMContentLoaded", () => {
    const page = document.documentElement;
    const measure = () => send({ type: "height", height: Math.ceil(page.getBoundingClientRect().height) });
    new ResizeObserver(measure).observe(page);
    measure();
  });
  send({ type: "ready" });
  return {
    onTargets(listener) {
      listeners.push(listener);
      if (targets) listener(targets);
    },
    choose(id) {
      send({ type: "choose", id });
    },
    call(message) {
      return new Promise((resolve, reject) => {
        // Not 1, 2, 3: an answer from before a reload of the page must not fit a new call.
        const id = Math.random();
        calls.set(id, { resolve, reject });
        send({ type: "call", id, message });
      });
    },
  };
})();
`;

/** The page of a plugin with the rule above, the look of the app now, and the bridge to the app. */
export function buildPluginPage(html: string, fromApp = false) {
  const app = getComputedStyle(document.body);
  const colors = COLORS.map((name) => `${name}: ${app.getPropertyValue(name)};`).join(" ");
  const { lang, classList } = document.documentElement;
  return [
    `<!doctype html><html lang="${lang}" class="${classList.contains("dark") ? "dark" : ""}"${fromApp ? " data-floating" : ""}>`,
    `<meta http-equiv="Content-Security-Policy" content="${CSP}">`,
    `<style>:root { ${colors} } ${STYLE}${fromApp ? floating : ""}</style>`,
    `<script>${BRIDGE}</script>`,
    html,
  ].join("\n");
}
