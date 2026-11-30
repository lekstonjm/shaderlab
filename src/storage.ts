import { get, set, del } from "idb-keyval";
import type Anthropic from "@anthropic-ai/sdk";

export interface ShaderDoc {
  id: string;
  title: string;
  code: string;
  updatedAt: number;
}

export interface Settings {
  apiKey: string;
  model: string;
  effort: "low" | "medium" | "high" | "xhigh" | "max";
  sendCapture: boolean;
}

export const DEFAULT_SETTINGS: Settings = {
  apiKey: "",
  model: "claude-opus-5-5",
  effort: "medium",
  sendCapture: true,
};

export type ChatHistory = Anthropic.Beta.BetaMessageParam[];

const INDEX_KEY = "shaders:index";
const SETTINGS_KEY = "settings";
const LAST_KEY = "shaders:last";

export async function listShaders(): Promise<ShaderDoc[]> {
  const docs = ((await get<ShaderDoc[]>(INDEX_KEY)) ?? []).slice();
  return docs.sort((a, b) => b.updatedAt - a.updatedAt);
}

export async function saveShader(doc: ShaderDoc) {
  const docs = (await get<ShaderDoc[]>(INDEX_KEY)) ?? [];
  const i = docs.findIndex((d) => d.id === doc.id);
  if (i >= 0) docs[i] = doc;
  else docs.push(doc);
  await set(INDEX_KEY, docs);
  await set(LAST_KEY, doc.id);
}

export async function deleteShader(id: string) {
  const docs = ((await get<ShaderDoc[]>(INDEX_KEY)) ?? []).filter((d) => d.id !== id);
  await set(INDEX_KEY, docs);
  await del(`chat:${id}`);
}

export const lastShaderId = () => get<string>(LAST_KEY);

export const loadChat = async (id: string) => (await get<ChatHistory>(`chat:${id}`)) ?? [];
export const saveChat = (id: string, history: ChatHistory) => set(`chat:${id}`, history);

export async function loadSettings(): Promise<Settings> {
  return { ...DEFAULT_SETTINGS, ...((await get<Partial<Settings>>(SETTINGS_KEY)) ?? {}) };
}
export const saveSettings = (s: Settings) => set(SETTINGS_KEY, s);

export const newId = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
