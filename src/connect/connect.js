"use strict";

const api = window.siloDesktop;
const form = document.getElementById("connect-form");
const urlInput = document.getElementById("url");
const nameInput = document.getElementById("name");
const submit = document.getElementById("submit");
const errorBox = document.getElementById("error");
const saved = document.getElementById("saved");
const list = document.getElementById("server-list");

function cleanError(err) {
  const text = String((err && err.message) || err || "Something went wrong.");
  // ipcRenderer.invoke wraps errors as "Error invoking remote method 'x': Error: msg".
  return text.replace(/^Error invoking remote method '[^']+': (Error: )?/, "");
}

function showError(message) {
  errorBox.textContent = message;
  errorBox.hidden = !message;
}

function busy(on, label) {
  submit.disabled = on;
  submit.querySelector("span").textContent = on ? label || "Connecting…" : "Connect to Silo";
  for (const b of list.querySelectorAll("button")) b.disabled = on;
}

function renderServers(servers) {
  list.replaceChildren();
  saved.hidden = servers.length === 0;
  for (const server of servers) {
    const li = document.createElement("li");
    li.className = "server";

    const open = document.createElement("button");
    open.type = "button";
    open.className = "open";
    const title = document.createElement("strong");
    title.textContent = server.name || server.url;
    const sub = document.createElement("span");
    sub.textContent = server.url;
    open.append(title, sub);
    open.addEventListener("click", async () => {
      showError("");
      busy(true, `Opening ${server.name || server.url}…`);
      try {
        await api.open(server.id);
      } catch (err) {
        showError(cleanError(err));
        busy(false);
      }
    });

    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "remove";
    remove.textContent = "Remove";
    remove.title = `Forget ${server.url}`;
    remove.addEventListener("click", async () => {
      renderServers(await api.remove(server.id));
    });

    li.append(open, remove);
    list.append(li);
  }
}

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  showError("");
  if (!urlInput.value.trim()) {
    showError("Enter your Silo server address.");
    urlInput.focus();
    return;
  }
  busy(true);
  try {
    await api.connect(urlInput.value, nameInput.value);
  } catch (err) {
    showError(cleanError(err));
    busy(false);
    urlInput.focus();
  }
});

(async () => {
  const params = new URLSearchParams(location.search);
  if (params.get("error")) showError(params.get("error"));
  if (!api) {
    showError("Granary's bridge is unavailable. Please restart the app.");
    return;
  }
  renderServers(await api.servers());
})();
