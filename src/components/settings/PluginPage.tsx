import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { PluginPageContent } from "../../types/electron";
import logger from "../../utils/logger";
import { buildPluginPage } from "../../utils/pluginPage";

/** A plugin's own page. Its frame cannot reach the app, so the two only send messages. */
export default function PluginPage({ id, name }: { id: string; name: string }) {
  const frame = useRef<HTMLIFrameElement>(null);
  const edge = useRef<HTMLDivElement>(null);
  const [srcDoc, setSrcDoc] = useState("");
  const [height, setHeight] = useState(0);
  const [menu, setMenu] = useState<{ top: number; bottom: number; height: number }>();

  // The row keeps its normal height. Only the frame grows to fit the visible list.
  useLayoutEffect(() => {
    const el = frame.current;
    const border = edge.current;
    if (!el || !border || !menu) return;
    const pane = el.closest(".overflow-y-auto");
    if (!pane) return;
    const place = () => {
      const bounds = pane.getBoundingClientRect();
      const y = el.parentElement!.getBoundingClientRect().top;
      // Leave space for the shadow inside the scrolling pane.
      const above = Math.floor(y + menu.top - bounds.top) - 16;
      const below = Math.floor(bounds.bottom - y - menu.bottom) - 16;
      const up = below < menu.height && above > below;
      const size = Math.max(0, Math.min(menu.height, up ? above : below));
      const extra = Math.max(0, up ? size - menu.top : menu.bottom + size - height);
      el.style.top = up ? `-${extra}px` : "0";
      el.style.height = `${height + extra}px`;
      border.style.top = `${up ? menu.top - size : menu.bottom}px`;
      border.style.height = `${size}px`;
      el.contentWindow?.postMessage({ type: "place", up, size }, "*");
    };
    const outside = (event: PointerEvent) => {
      // Focusing a hotkey input starts recording keys. The first click just closes the list.
      if (event.target instanceof Element && event.target.closest('[role="button"][tabindex]'))
        event.preventDefault();
      el.contentWindow?.postMessage({ type: "dismiss" }, "*");
    };
    const resize = new ResizeObserver(place);
    resize.observe(pane);
    pane.addEventListener("scroll", place);
    // Let the Settings dialog see the press inside it before we prevent focus.
    window.addEventListener("pointerdown", outside);
    place();
    return () => {
      resize.disconnect();
      pane.removeEventListener("scroll", place);
      window.removeEventListener("pointerdown", outside);
      el.style.top = "";
    };
  }, [menu, height]);

  useEffect(() => {
    let page: PluginPageContent | null = null;
    let closed = false;
    const send = (message: object) => frame.current?.contentWindow?.postMessage(message, "*");
    const sendTargets = () =>
      page && send({ type: "targets", targets: page.targets, chosen: page.chosen });

    const onMessage = ({ source, data }: MessageEvent) => {
      // Any frame can send messages to this window. Only this one counts.
      if (!source || source !== frame.current?.contentWindow) return;
      if (data?.type === "ready") sendTargets();
      if (data?.type === "height" && typeof data.height === "number") setHeight(data.height);
      if (data?.type === "menu" && page?.fromApp) setMenu(data.menu);
      if (data?.type === "choose") void window.electronAPI.choosePluginTarget(id, data.id);
      if (data?.type === "call") {
        void window.electronAPI
          .callPluginPage(id, data.message)
          .catch((error) => ({ error: String(error) }))
          // No answer: the plugin was turned off, so this page goes away.
          .then((answer) => answer && send({ ...answer, type: "answer", id: data.id }));
      }
    };
    window.addEventListener("message", onMessage);

    const stopTargets = window.electronAPI.onPluginTarget?.((change) => {
      if (change.id !== id || !page) return;
      page = { ...page, targets: change.targets, chosen: change.target?.id };
      sendTargets();
    });

    const show = () => {
      setMenu(undefined);
      if (page) setSrcDoc(buildPluginPage(page.html, page.fromApp));
    };
    window.electronAPI.getPluginPage(id).then(
      (content) => {
        if (closed) return;
        page = content;
        show();
      },
      (error) => logger.warn("A plugin page did not load", { id, error: String(error) }, "plugins")
    );
    // The page has a copy of the app's colors, so a new theme needs a new page.
    const theme = new MutationObserver(show);
    theme.observe(document.documentElement, { attributeFilter: ["class", "lang"] });

    return () => {
      closed = true;
      window.removeEventListener("message", onMessage);
      stopTargets?.();
      theme.disconnect();
    };
  }, [id]);

  if (!srcDoc) return null;
  return (
    <div className="relative" style={{ height }}>
      <iframe
        ref={frame}
        title={name}
        sandbox="allow-scripts"
        srcDoc={srcDoc}
        className="block w-full"
        style={menu ? { position: "absolute", zIndex: 1 } : { height }}
      />
      {menu && (
        <div
          ref={edge}
          aria-hidden="true"
          className="floating-edge pointer-events-none absolute inset-x-0 z-[2] rounded-sm"
        />
      )}
    </div>
  );
}
