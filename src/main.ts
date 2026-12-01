import "./style.css";
import { registerSW } from "virtual:pwa-register";
import { marked } from "marked";
import type Anthropic from "@anthropic-ai/sdk";
import { Renderer, CHANNEL_COUNT, type CompileResult } from "./renderer";
import {
  ChannelManager,
  Sensors,
  deleteChannels,
  imageFromFile,
  imageThumbnail,
  loadChannels,
  saveChannels,
  type ChannelState,
} from "./inputs";
import { CodeEditor } from "./editor";
import { ShaderAgent } from "./agent";
import { EXAMPLES } from "./examples";
import {
  type ChatHistory,
  type Settings,
  type ShaderDoc,
  deleteShader,
  lastShaderId,
  listShaders,
  loadChat,
  loadSettings,
  newId,
  saveChat,
  saveSettings,
  saveShader,
  addVersion,
  loadVersions,
  type ShaderVersion,
} from "./storage";

type Block = Anthropic.Beta.BetaContentBlock;

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

// Escape raw HTML in Markdown so model output can never inject markup.
const escapeHtml = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
marked.use({ renderer: { html: ({ text }) => escapeHtml(text) } });
const md = (s: string) => marked.parse(s, { async: false }) as string;

const MODEL_NAMES: Record<string, string> = {
  "claude-opus-5-5": "Opus 5.5",
  "claude-sonnet-5-5": "Sonnet 5.5",
  "claude-haiku-5-5": "Haiku 5.5",
};

const SUGGESTIONS = [
  "Un océan au coucher du soleil avec des vagues raymarchées",
  "Un tunnel néon psychédélique",
  "Explique-moi ce que fait ce shader",
  "Une fractale de Mandelbrot zoomable avec la souris",
];

// ---------- State ----------
let settings: Settings;
let doc: ShaderDoc;
let history: ChatHistory = [];
let lastKnownCode: string | null = null; // code Claude has already seen or written
const agent = new ShaderAgent();

// ---------- Renderer & editor ----------
const renderer = new Renderer($("canvas"));
const channels = new ChannelManager(renderer);
const sensors = new Sensors(renderer);
let lastInputsSent: string | null = null; // <inputs> description Claude has already seen
let sentImageIds = new Set<string>(); // channel images already shown to Claude
const statusEl = $("status");
const setStatus = (text: string, kind: "" | "ok" | "err" | "busy" = "") => {
  statusEl.textContent = text;
  statusEl.className = `status ${kind}`;
};

const editor = new CodeEditor($("editor"), {
  onChange: () => {
    if (($("auto-compile") as HTMLInputElement).checked) scheduleCompile();
    scheduleSave();
  },
  onRun: () => compile(),
});

function compile(code = editor.code): CompileResult {
  const res = renderer.compile(code);
  if (res.ok) {
    editor.clearErrors();
    setStatus("Compilé ✓", "ok");
  } else {
    editor.showErrors(res.errors);
    const first = res.errors[0];
    setStatus(`${res.errors.length} erreur(s) — ${first.line ? `ligne ${first.line} : ` : ""}${first.message}`, "err");
  }
  return res;
}

let compileTimer = 0;
function scheduleCompile() {
  clearTimeout(compileTimer);
  compileTimer = window.setTimeout(() => compile(), 400);
}
let saveTimer = 0;
function scheduleSave() {
  clearTimeout(saveTimer);
  saveTimer = window.setTimeout(() => persistDoc(), 600);
}
let lastManualSnapshot = 0;
async function persistDoc() {
  doc.code = editor.code;
  doc.updatedAt = Date.now();
  await saveShader(doc);
  if (!agent.busy && Date.now() - lastManualSnapshot > 2 * 60 * 1000) {
    lastManualSnapshot = Date.now();
    await addVersion(doc.id, { code: doc.code, at: Date.now(), source: "manual" });
  }
  await refreshShaderList();
}

// Preview controls
const playBtn = $("btn-play");
playBtn.onclick = () => {
  renderer.setPlaying(!renderer.isPlaying);
  playBtn.textContent = renderer.isPlaying ? "⏸" : "▶";
};
$("btn-reset").onclick = () => renderer.reset();
$("btn-fullscreen").onclick = () => {
  const pane = $("pane-preview");
  if (document.fullscreenElement) document.exitFullscreen();
  else pane.requestFullscreen?.();
};
let lastHud = 0;
renderer.onFrame = (t, fps) => {
  const now = performance.now();
  if (now - lastHud < 100) return;
  lastHud = now;
  $("time").textContent = `${t.toFixed(2)}s`;
  $("fps").textContent = `${Math.round(fps)} fps`;
};
$("btn-compile").onclick = () => compile();

// ---------- Shader documents ----------
const select = $<HTMLSelectElement>("shader-select");
const titleInput = $<HTMLInputElement>("shader-title");

async function refreshShaderList() {
  const docs = await listShaders();
  select.innerHTML = "";
  for (const d of docs) {
    const o = document.createElement("option");
    o.value = d.id;
    o.textContent = d.title || "Sans titre";
    select.appendChild(o);
  }
  select.value = doc.id;
}

async function openDoc(d: ShaderDoc) {
  agent.stop();
  doc = d;
  titleInput.value = d.title;
  editor.load(d.code);
  lastManualSnapshot = Date.now();
  await addVersion(d.id, { code: d.code, at: Date.now(), source: "open" });
  compile();
  renderer.reset();
  history = await loadChat(d.id);
  lastKnownCode = null;
  lastInputsSent = null;
  sentImageIds = new Set();
  channels.releaseAll();
  const docId = d.id;
  loadChannels(d.id).then((cfg) => {
    if (doc.id !== docId) return;
    channels.setAll(cfg, (i, e) => notice("error", `iChannel${i} : ${e.message}`));
  });
  renderHistory();
  await saveShader(d);
  await refreshShaderList();
}

async function createDoc(title: string, code: string, channelCfg?: ChannelState[]) {
  const id = newId();
  if (channelCfg) await saveChannels(id, channelCfg);
  await openDoc({ id, title, code, updatedAt: Date.now() });
}

select.onchange = async () => {
  const d = (await listShaders()).find((x) => x.id === select.value);
  if (d) {
    await persistDoc();
    await openDoc(d);
  }
};
titleInput.onchange = () => rename(titleInput.value);
async function rename(name: string) {
  doc.title = name.trim() || "Sans titre";
  titleInput.value = doc.title;
  await persistDoc();
}

// Overflow menu (mobile): rename, duplicate, history, delete.
const menu = $("menu");
const menuBtn = $("btn-menu");
const setMenu = (open: boolean) => {
  menu.hidden = !open;
  menuBtn.setAttribute("aria-expanded", String(open));
};
menuBtn.onclick = (e) => {
  e.stopPropagation();
  setMenu(menu.hidden);
};
document.addEventListener("click", () => setMenu(false));
menu.querySelectorAll<HTMLButtonElement>("button").forEach((b) => {
  b.onclick = () => {
    setMenu(false);
    const action = b.dataset.action!;
    if (action === "rename") {
      const name = prompt("Nouveau nom du shader :", doc.title);
      if (name !== null) rename(name);
    } else {
      $(action).click();
    }
  };
});
$("btn-new").onclick = async () => {
  await persistDoc();
  await createDoc("Nouveau shader", EXAMPLES[0].code);
};
$("btn-undo").onclick = () => editor.undo();
$("btn-redo").onclick = () => editor.redo();

$("btn-duplicate").onclick = async () => {
  await persistDoc();
  await createDoc(`${doc.title || "Sans titre"} (copie)`, editor.code, channels.configs.slice());
};

// ---------- Version history ----------
const historyDialog = $<HTMLDialogElement>("history-dialog");
$("history-close").onclick = () => historyDialog.close();

const SOURCE_LABEL: Record<ShaderVersion["source"] | "chat" | "example", string> = {
  open: "À l'ouverture",
  manual: "Modification manuelle",
  claude: "Écrit par Claude",
  "before-claude": "Avant une modification de Claude",
  "before-restore": "Avant une restauration",
  chat: "Écrit par Claude (conversation)",
  example: "Exemple d'origine",
};

async function openHistory() {
  await persistDoc();
  const entries: { code: string; at: number | null; source: keyof typeof SOURCE_LABEL }[] = [];
  const seen = new Set<string>();
  const push = (e: (typeof entries)[number]) => {
    if (seen.has(e.code)) return;
    seen.add(e.code);
    entries.push(e);
  };
  for (const v of (await loadVersions(doc.id)).reverse()) push(v);
  // Every shader Claude wrote in this conversation, newest first.
  const chatCodes: string[] = [];
  for (const m of history) {
    if (m.role !== "assistant" || typeof m.content === "string") continue;
    for (const b of m.content) {
      const code = b.type === "tool_use" ? (b.input as { code?: unknown })?.code : undefined;
      if (typeof code === "string") chatCodes.push(code);
    }
  }
  for (const code of chatCodes.reverse()) push({ code, at: null, source: "chat" });
  const ex = EXAMPLES.find((e) => e.title === doc.title);
  if (ex) push({ code: ex.code, at: null, source: "example" });

  $("history-title").textContent = doc.title;
  const list = $("history-list");
  list.innerHTML = "";
  if (entries.length === 0) list.appendChild(el("div", "muted", "Aucune version enregistrée."));
  const current = editor.code;
  for (const e of entries) {
    const item = el("div", `history-item${e.code === current ? " current" : ""}`);
    const info = el("div", "info");
    const head = el("span");
    head.textContent = SOURCE_LABEL[e.source] + (e.code === current ? " · actuelle" : "");
    const meta = el("small");
    meta.textContent = [
      e.at ? new Date(e.at).toLocaleString("fr-FR", { dateStyle: "short", timeStyle: "short" }) : "",
      `${e.code.split("\n").length} lignes`,
    ]
      .filter(Boolean)
      .join(" · ");
    const snippet = el("pre");
    snippet.textContent = e.code.split("\n").filter((l) => l.trim()).slice(0, 2).join("\n");
    info.append(head, meta, snippet);
    const restore = el("button", "small") as HTMLButtonElement;
    restore.textContent = "Restaurer";
    restore.disabled = e.code === current;
    restore.onclick = async () => {
      await addVersion(doc.id, { code: editor.code, at: Date.now(), source: "before-restore" });
      editor.setCode(e.code);
      compile();
      await persistDoc();
      historyDialog.close();
    };
    const copy = el("button", "small ghost") as HTMLButtonElement;
    copy.textContent = "Copier";
    copy.title = "Créer un nouveau shader avec cette version";
    copy.onclick = async () => {
      historyDialog.close();
      await persistDoc();
      await createDoc(`${doc.title || "Sans titre"} (version)`, e.code);
    };
    item.append(info, restore, copy);
    list.appendChild(item);
  }
  historyDialog.showModal();
}
$("btn-history").onclick = () => openHistory();

$("btn-delete").onclick = async () => {
  if (!confirm(`Supprimer « ${doc.title} » et sa conversation ?`)) return;
  await deleteShader(doc.id);
  await deleteChannels(doc.id);
  const rest = await listShaders();
  if (rest.length) await openDoc(rest[0]);
  else await createDoc(EXAMPLES[0].title, EXAMPLES[0].code);
};

// ---------- Chat rendering ----------
const messagesEl = $("messages");
const input = $<HTMLTextAreaElement>("chat-input");
const sendBtn = $<HTMLButtonElement>("btn-send");

const el = (tag: string, cls = "", html = "") => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (html) e.innerHTML = html;
  return e;
};
const scrollDown = () => (messagesEl.scrollTop = messagesEl.scrollHeight);

function renderAssistant(container: HTMLElement, blocks: Block[], streaming: boolean) {
  container.innerHTML = "";
  blocks.forEach((b, i) => {
    const last = i === blocks.length - 1;
    if (b.type === "thinking") {
      if (!b.thinking) {
        if (streaming && last) container.appendChild(el("div", "chip busy", '<span class="dots">Réflexion</span>'));
        return;
      }
      const d = el("details", "thinking") as HTMLDetailsElement;
      d.open = streaming && last;
      d.appendChild(el("summary", "", streaming && last ? '<span class="dots">Réflexion</span>' : "Réflexion"));
      const body = el("div");
      body.textContent = b.thinking;
      d.appendChild(body);
      container.appendChild(d);
    } else if (b.type === "text") {
      if (b.text) container.appendChild(el("div", "md", md(b.text)));
    } else if (b.type === "tool_use") {
      const code = (b.input as { code?: unknown })?.code;
      const lines = typeof code === "string" ? code.split("\n").length : 0;
      const label =
        streaming && last
          ? `<span class="dots">✏️ Écriture du shader (${lines} lignes)</span>`
          : `✏️ Shader écrit (${lines} lignes)`;
      container.appendChild(el("div", "chip", label));
    } else if (b.type === "fallback") {
      container.appendChild(el("div", "notice", `Basculé sur ${escapeHtml(b.to.model)}`));
    }
  });
}

function renderHistory() {
  messagesEl.innerHTML = "";
  if (history.length === 0) {
    const empty = el(
      "div",
      "empty",
      `<p>Demande à Claude de créer ou modifier ton shader. Il écrit le code, le compile, regarde le rendu et corrige ses erreurs tout seul.</p>`,
    );
    for (const s of SUGGESTIONS) {
      const b = el("button", "ghost") as HTMLButtonElement;
      b.textContent = s;
      b.onclick = () => {
        input.value = s;
        input.focus();
      };
      empty.appendChild(b);
    }
    messagesEl.appendChild(empty);
    return;
  }
  for (const m of history) {
    const blocks = typeof m.content === "string" ? [{ type: "text", text: m.content } as const] : (m.content ?? []);
    if (m.role === "user") {
      const sent: Thumb[] = [];
      for (const b of blocks) {
        if (b.type === "image" && b.source.type === "base64") {
          sent.push({ label: "Image envoyée", data: b.source.data, caption: "image" });
        } else if (b.type === "text") {
          if (b.text.startsWith("<inputs>") || /^iChannel\d image/.test(b.text)) continue;
          const text = b.text.replace(/^<current_shader>[\s\S]*?<\/current_shader>\s*/, "");
          const u = el("div", "msg user");
          u.textContent = text;
          if (sent.length) u.appendChild(thumbStrip(sent.splice(0)));
          messagesEl.appendChild(u);
        } else if (b.type === "tool_result") {
          messagesEl.appendChild(toolChip(!b.is_error, b.is_error ? "Erreur de compilation" : "Shader compilé ✓"));
          if (Array.isArray(b.content)) {
            const frames: Thumb[] = [];
            let label = "";
            for (const c of b.content) {
              if (c.type === "text") label = c.text;
              else if (c.type === "image" && c.source.type === "base64") frames.push({ label, data: c.source.data });
            }
            if (frames.length) messagesEl.appendChild(thumbStrip(frames));
          }
        }
      }
    } else {
      const a = el("div", "msg assistant");
      renderAssistant(a, blocks as Block[], false);
      messagesEl.appendChild(a);
    }
  }
  scrollDown();
}

interface Thumb {
  label: string;
  data: string;
  caption?: string;
}

/** Row of the frames sent to Claude; tap one to enlarge it. */
function thumbStrip(frames: Thumb[]) {
  const strip = el("div", "thumbs");
  for (const f of frames) {
    const fig = el("figure");
    const img = document.createElement("img");
    img.src = `data:image/jpeg;base64,${f.data}`;
    img.alt = f.label;
    img.loading = "lazy";
    const m = f.label.match(/iTime = ([\d.]+)s/);
    const cap = el("figcaption");
    cap.textContent = f.caption ?? (m ? `${m[1]}s` : "") + (f.label.startsWith("Detail") ? " · détail" : "");
    fig.append(img, cap);
    fig.onclick = () => fig.classList.toggle("big");
    strip.appendChild(fig);
  }
  return strip;
}

const toolChip = (ok: boolean, text: string) => {
  const c = el("div", `chip ${ok ? "ok" : "err"}`);
  c.textContent = text;
  return c;
};

function notice(kind: "info" | "error", text: string) {
  const n = el("div", `notice ${kind}`);
  n.textContent = text;
  messagesEl.appendChild(n);
  scrollDown();
}

// ---------- Sending ----------
function setBusy(busy: boolean) {
  sendBtn.textContent = busy ? "Stop" : "Envoyer";
  sendBtn.classList.toggle("primary", !busy);
  editor.setReadOnly(busy);
}

let preparing = false;
async function send() {
  if (preparing) return;
  if (agent.busy) {
    agent.stop();
    return;
  }
  const text = input.value.trim();
  if (!text) return;
  if (!settings.apiKey) {
    openSettings();
    return;
  }
  input.value = "";
  if (history.length === 0) messagesEl.innerHTML = "";
  const u = el("div", "msg user");
  u.textContent = text;
  messagesEl.appendChild(u);
  scrollDown();

  const code = editor.code;
  const includeCode = code !== lastKnownCode ? code : null;
  lastKnownCode = code;
  const docId = doc.id;
  setBusy(true);
  preparing = true;
  let context: Anthropic.Beta.BetaContentBlockParam[];
  try {
    context = await buildInputsContext();
  } finally {
    preparing = false;
  }
  const sentImages = context.flatMap((c) =>
    c.type === "image" && c.source.type === "base64" ? [{ label: "Image envoyée", data: c.source.data, caption: "image" }] : [],
  );
  if (sentImages.length) u.appendChild(thumbStrip(sentImages));

  let current: HTMLElement | null = null;
  let pending: Block[] | null = null;
  let raf = 0;
  let codeRaf = 0;
  let pendingCode: string | null = null;
  let codeBeforeStream: string | null = null;

  await agent.send(history, text, includeCode, settings, {
    onTurnStart() {
      current = el("div", "msg assistant", '<div class="chip busy"><span class="dots">Claude réfléchit</span></div>');
      messagesEl.appendChild(current);
      scrollDown();
    },
    onContent(blocks) {
      pending = blocks;
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        if (current && pending?.length) {
          const nearBottom = messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight < 80;
          renderAssistant(current, pending, true);
          if (nearBottom) scrollDown();
        }
      });
    },
    onCodeStreaming(c) {
      pendingCode = c;
      if (codeRaf) return;
      codeRaf = requestAnimationFrame(() => {
        codeRaf = 0;
        if (pendingCode !== null) {
          if (codeBeforeStream === null) codeBeforeStream = editor.code;
          editor.setCode(pendingCode, false, false);
        }
        setStatus("Claude écrit le shader…", "busy");
      });
    },
    applyShader(c, title) {
      cancelAnimationFrame(codeRaf);
      codeRaf = 0;
      pendingCode = null;
      // Put back the pre-stream code (outside undo history) so one "undo" reverts Claude's change.
      const before = codeBeforeStream ?? editor.code;
      codeBeforeStream = null;
      editor.setCode(before, false, false);
      editor.setCode(c);
      lastKnownCode = c;
      addVersion(docId, { code: before, at: Date.now() - 1, source: "before-claude" }).then(() =>
        addVersion(docId, { code: c, at: Date.now(), source: "claude" }),
      );
      if (title && (doc.title === "Nouveau shader" || doc.title === "Sans titre" || !doc.title)) {
        doc.title = title;
        titleInput.value = title;
      }
      scheduleSave();
      return compile(c);
    },
    capture: (times) => renderer.captureFrames(times),
    onToolResult(ok, summary, frames) {
      if (current) renderAssistant(current, pending ?? [], false);
      messagesEl.appendChild(toolChip(ok, summary));
      if (frames?.length) {
        messagesEl.appendChild(
          thumbStrip(frames.map((f) => ({ label: `${f.kind === "crop" ? "Detail" : "Frame"} at iTime = ${f.time}s`, data: f.data }))),
        );
      }
      scrollDown();
    },
    onNotice: notice,
    persist: (h) => saveChat(docId, h),
  }, context);

  cancelAnimationFrame(raf);
  if (current && pending) renderAssistant(current, pending, false);
  const cur = current as HTMLElement | null;
  if (cur && !cur.textContent?.trim() && !cur.querySelector("details")) cur.remove();
  setBusy(false);
  if (!statusEl.classList.contains("err")) compile();
}

$("chat-form").onsubmit = (e) => {
  e.preventDefault();
  send();
};
input.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    send();
  }
});
$("btn-clear-chat").onclick = async () => {
  if (agent.busy) agent.stop();
  history = [];
  lastKnownCode = null;
  await saveChat(doc.id, history);
  renderHistory();
};

// ---------- Settings ----------
const dialog = $<HTMLDialogElement>("settings-dialog");
function openSettings() {
  $<HTMLInputElement>("set-key").value = settings.apiKey;
  $<HTMLSelectElement>("set-model").value = settings.model;
  $<HTMLSelectElement>("set-effort").value = settings.effort;
  $<HTMLInputElement>("set-capture").checked = settings.sendCapture;
  dialog.showModal();
}
dialog.addEventListener("close", async () => {
  if (dialog.returnValue !== "save") return;
  settings = {
    apiKey: $<HTMLInputElement>("set-key").value.trim(),
    model: $<HTMLSelectElement>("set-model").value,
    effort: $<HTMLSelectElement>("set-effort").value as Settings["effort"],
    sendCapture: $<HTMLInputElement>("set-capture").checked,
  };
  await saveSettings(settings);
  updateModelLabel();
});
$("btn-settings").onclick = openSettings;
const updateModelLabel = () =>
  ($("model-label").textContent = `${MODEL_NAMES[settings.model] ?? settings.model} · effort ${settings.effort}`);

// ---------- Mobile tabs ----------
const layout = document.querySelector<HTMLElement>(".layout")!;
document.querySelectorAll<HTMLButtonElement>(".tabs button").forEach((b) => {
  b.onclick = () => {
    layout.dataset.tab = b.dataset.tab;
    document.querySelectorAll(".tabs button").forEach((x) => x.classList.toggle("active", x === b));
    if (b.dataset.tab === "code") editor.view.requestMeasure();
  };
});

// ---------- Boot ----------
(async () => {
  settings = await loadSettings();
  updateModelLabel();
  let docs = await listShaders();
  if (docs.length === 0) {
    for (const [i, ex] of [...EXAMPLES].reverse().entries()) {
      await saveShader({ id: newId(), title: ex.title, code: ex.code, updatedAt: Date.now() + i });
    }
    docs = await listShaders();
  }
  const last = await lastShaderId();
  await openDoc(docs.find((d) => d.id === last) ?? docs[0]);
  if (!settings.apiKey) notice("info", "Ajoute ta clé API Anthropic dans ⚙ Réglages pour discuter avec Claude.");
})();

window.addEventListener("beforeunload", () => {
  doc.code = editor.code;
  doc.updatedAt = Date.now();
  saveShader(doc);
});

// ---------- App updates ----------
const updateSW = registerSW({
  immediate: true,
  onNeedRefresh() {
    const bar = el("div", "update-bar", "<span>Nouvelle version disponible</span>");
    const btn = el("button", "primary small") as HTMLButtonElement;
    btn.textContent = "Mettre à jour";
    btn.onclick = () => {
      if (agent.busy) agent.stop();
      updateSW(true);
    };
    bar.appendChild(btn);
    document.body.appendChild(bar);
  },
  onRegisteredSW(_url, reg) {
    // Check for a new version every hour while the app stays open.
    if (reg) setInterval(() => reg.update(), 60 * 60 * 1000);
  },
});
$("app-version").textContent = `Version ${__APP_VERSION__}`;

// ---------- Inputs: channels (images / camera), gestures, sensors ----------
const channelBar = $("channels");
const channelMenu = $("channel-menu");
const fileInput = $<HTMLInputElement>("file-input");
let menuChannel = 0;

function renderChannelBar() {
  channelBar.innerHTML = "";
  for (let i = 0; i < CHANNEL_COUNT; i++) {
    const cfg = channels.configs[i];
    const slot = el("button", `channel-slot${cfg ? " filled" : ""}`) as HTMLButtonElement;
    slot.title = `iChannel${i}`;
    const prev = channels.previews[i];
    if (prev instanceof HTMLImageElement) {
      const img = document.createElement("img");
      img.src = prev.src;
      slot.appendChild(img);
    } else if (prev instanceof HTMLVideoElement) {
      // Mirror the live camera in the slot (same stream, no extra permission).
      const v = document.createElement("video");
      v.muted = true;
      v.playsInline = true;
      v.srcObject = prev.srcObject;
      v.play().catch(() => {});
      slot.appendChild(v);
    } else {
      slot.append(cfg?.kind === "camera" ? "📷" : "+");
    }
    const label = el("span");
    label.textContent = `iChannel${i}`;
    slot.appendChild(label);
    slot.onclick = (e) => {
      e.stopPropagation();
      menuChannel = i;
      const r = slot.getBoundingClientRect();
      const pane = $("pane-preview").getBoundingClientRect();
      channelMenu.style.left = `${Math.min(r.left - pane.left, pane.width - 200)}px`;
      channelMenu.style.bottom = `${pane.bottom - r.top + 6}px`;
      channelMenu.hidden = false;
    };
    channelBar.appendChild(slot);
  }
}
channels.onChange = renderChannelBar;
renderChannelBar();
document.addEventListener("click", () => (channelMenu.hidden = true));

async function setChannel(i: number, cfg: ChannelState) {
  const docId = doc.id;
  try {
    await channels.set(i, cfg);
  } catch (e) {
    const err = e as Error;
    const msg =
      err.name === "NotAllowedError"
        ? "accès à la caméra refusé (autorise-le dans les réglages du navigateur)"
        : err.name === "NotFoundError" || err.name === "OverconstrainedError"
          ? "aucune caméra correspondante"
          : err.message;
    notice("error", `iChannel${i} : ${msg}`);
  }
  if (doc.id === docId) await saveChannels(docId, channels.configs.slice());
}

channelMenu.querySelectorAll<HTMLButtonElement>("button").forEach((b) => {
  b.onclick = (e) => {
    e.stopPropagation();
    channelMenu.hidden = true;
    const action = b.dataset.ch!;
    if (action === "image") fileInput.click();
    else if (action === "none") setChannel(menuChannel, null);
    else setChannel(menuChannel, { kind: "camera", facing: action === "camera-user" ? "user" : "environment" });
  };
});
fileInput.onchange = async () => {
  const file = fileInput.files?.[0];
  fileInput.value = "";
  if (!file) return;
  try {
    await setChannel(menuChannel, await imageFromFile(file));
  } catch (e) {
    notice("error", `iChannel${menuChannel} : ${(e as Error).message}`);
  }
};

// Motion sensors: listen from startup (Android); the 📱 button asks for permission where needed (iOS).
const sensorsBtn = $<HTMLButtonElement>("btn-sensors");
const refreshSensorsBtn = () => {
  sensorsBtn.classList.toggle("on", sensors.active);
  sensorsBtn.title = sensors.active ? "Capteurs de mouvement actifs" : "Activer les capteurs de mouvement";
};
sensors.onActive = () => {
  sensorsBtn.hidden = false;
  refreshSensorsBtn();
};
sensors.listen();
if (sensors.supported && navigator.maxTouchPoints > 0) {
  sensorsBtn.hidden = false;
  refreshSensorsBtn();
}
sensorsBtn.onclick = async () => {
  if (sensors.active) {
    notice("info", "Capteurs de mouvement actifs : iAcceleration et iOrientation sont disponibles.");
    return;
  }
  if (!(await sensors.requestAccess())) {
    notice("error", "Accès aux capteurs de mouvement refusé.");
  } else {
    setTimeout(() => {
      if (!sensors.active) notice("info", "Aucun capteur de mouvement détecté sur cet appareil.");
    }, 1500);
  }
  refreshSensorsBtn();
};

/** Describe the connected inputs for Claude (only when they changed), plus images it hasn't seen. */
async function buildInputsContext(): Promise<Anthropic.Beta.BetaContentBlockParam[]> {
  const lines: string[] = [];
  channels.configs.forEach((cfg, i) => {
    const size = renderer.channelSize(i);
    if (!cfg) lines.push(`iChannel${i}: empty`);
    else if (cfg.kind === "image") lines.push(`iChannel${i}: image "${cfg.name}" (${cfg.width}x${cfg.height})`);
    else
      lines.push(
        `iChannel${i}: live camera (${cfg.facing === "user" ? "front/selfie" : "back"})${size.width > 1 ? ` ${size.width}x${size.height}` : ""}`,
      );
  });
  lines.push(`Touch screen: ${navigator.maxTouchPoints > 0 ? "yes (iTouch, iGesture pinch/rotate/pan)" : "no (mouse: iMouse, wheel zoom in iGesture.x)"}`);
  lines.push(`Motion sensors (iAcceleration, iOrientation): ${sensors.active ? "active" : "not available"}`);
  const desc = `<inputs>\n${lines.join("\n")}\n</inputs>`;
  const blocks: Anthropic.Beta.BetaContentBlockParam[] = [];
  if (desc !== lastInputsSent) {
    blocks.push({ type: "text", text: desc });
    lastInputsSent = desc;
  }
  for (const [i, cfg] of channels.configs.entries()) {
    if (cfg?.kind !== "image" || sentImageIds.has(cfg.id)) continue;
    try {
      const data = await imageThumbnail(cfg);
      blocks.push({ type: "text", text: `iChannel${i} image ("${cfg.name}"):` });
      blocks.push({ type: "image", source: { type: "base64", media_type: "image/jpeg", data } });
      sentImageIds.add(cfg.id);
    } catch {
      /* image unreadable: skip */
    }
  }
  return blocks;
}
