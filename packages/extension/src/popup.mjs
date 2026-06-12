const enabled = document.getElementById("enabled");
const status = document.getElementById("status");

enabled.addEventListener("change", async () => {
  enabled.disabled = true;
  const response = await sendMessage({
    type: "setLocalBridgeEnabled",
    enabled: enabled.checked,
  });
  render(response);
});

sendMessage({ type: "getStatus" }).then(render);

function render(response) {
  enabled.disabled = false;
  if (!response?.ok) {
    status.textContent = response?.error || "Unavailable";
    return;
  }
  enabled.checked = response.localBridgeEnabled === true;
  status.textContent = response.connected
    ? "Connected"
    : response.relayUrl
      ? "Ready"
      : "Waiting for local broker";
}

function sendMessage(message) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(message, (response) => {
      const error = chrome.runtime.lastError?.message;
      resolve(error ? { ok: false, error } : response);
    });
  });
}
