import { useEffect, useRef, useState } from "react";
import type { PluginPageContent } from "../../types/electron";
import logger from "../../utils/logger";
import { buildPluginPage } from "../../utils/pluginPage";

const MAX_HEIGHT_PX = 420;

/** A plugin's own page. Its frame cannot reach the app, so the two only send messages. */
export default function PluginPage({ id, name }: { id: string; name: string }) {
  const frame = useRef<HTMLIFrameElement>(null);
  const [srcDoc, setSrcDoc] = useState("");
  const [height, setHeight] = useState(0);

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
      if (data?.type === "height") setHeight(Math.min(data.height, MAX_HEIGHT_PX));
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

    const show = () => page && setSrcDoc(buildPluginPage(page.html));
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
    <iframe
      ref={frame}
      title={name}
      sandbox="allow-scripts"
      srcDoc={srcDoc}
      className="block w-full"
      style={{ height }}
    />
  );
}
