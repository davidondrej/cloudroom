(() => {
  const frame = document.querySelector("[data-workspace-fixture]");
  const label = document.querySelector("[data-workspace-target]");
  if (!frame || !label) return;
  const preview = frame.closest(".workspace-preview");
  const resize = preview?.querySelector("[data-workspace-resize]");
  if (resize) {
    resize.hidden = false;
    resize.addEventListener("click", () => {
      const expanded = preview.toggleAttribute("data-expanded");
      resize.textContent = expanded ? "Restore preview size" : "Expand preview";
    });
  }
  // The sandbox deliberately assigns an opaque origin. The WindowProxy binds the sender.
  const origin = "null";
  window.addEventListener("message", event => {
    if (event.origin !== origin || event.source !== frame.contentWindow) return;
    const message = event.data;
    if (message?.type !== "bapx-workspace-preview-target" ||
        !["local", "cloud"].includes(message.target)) return;
    label.dataset.workspaceTarget = message.target;
    for (const word of label.querySelectorAll("[data-target-word]")) {
      if (word.dataset.targetWord === message.target) word.removeAttribute("aria-hidden");
      else word.setAttribute("aria-hidden", "true");
    }
  });
})();
