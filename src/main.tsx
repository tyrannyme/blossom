import "@fontsource-variable/fraunces";
import "@fontsource-variable/geist";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { claimSingleTab } from "./app/single-tab";
import { Studio } from "./app/studio";
import { completeOAuth } from "./assist/oauth";
import { App } from "./ui/App";
import "./ui/app.css";

const root = document.getElementById("root");
if (root === null) throw new Error("The page has no root element.");

function showMessage(text: string): HTMLElement {
  const message = document.createElement("main");
  message.className = "fatal";
  message.textContent = text;
  root?.append(message);
  return message;
}

const parameters = new URLSearchParams(location.search);
const code = parameters.get("code");

if (code !== null) {
  // This tab exists only to finish connecting. The painting is in the tab that opened it.
  history.replaceState(null, "", location.pathname);
  completeOAuth(code, parameters.get("state"))
    .then(() => {
      showMessage("OpenRouter is connected. You can close this tab.");
      window.close();
    })
    .catch((error: unknown) => {
      showMessage(error instanceof Error ? error.message : "Could not connect OpenRouter.");
    });
} else {
  let waiting: HTMLElement | undefined;
  void claimSingleTab(() => {
    waiting = showMessage("Blossom is open in another tab. Close that tab and this one will open.");
  }).then((claimed) => {
    if (!claimed) {
      showMessage("Blossom is open in another tab. Close that tab, then reload this one.");
      return;
    }
    waiting?.remove();
    const studio = new Studio();
    if (import.meta.env.MODE === "e2e") {
      (window as unknown as { studio: Studio }).studio = studio;
    }
    createRoot(root).render(
      <StrictMode>
        <App studio={studio} />
      </StrictMode>,
    );
  });
}
