import { get, set, del } from "idb-keyval";
import { CHANNEL_COUNT, type Renderer } from "./renderer";

// ---------- Channels (iChannel0..3): images and camera ----------

export type ChannelConfig =
  | { kind: "image"; id: string; name: string; blob: Blob; width: number; height: number }
  | { kind: "camera"; facing: "user" | "environment" };

export type ChannelState = ChannelConfig | null;

const MAX_IMAGE_SIZE = 2048;

export const loadChannels = async (docId: string): Promise<ChannelState[]> => {
  const saved = (await get<ChannelState[]>(`channels:${docId}`)) ?? [];
  return Array.from({ length: CHANNEL_COUNT }, (_, i) => saved[i] ?? null);
};
export const saveChannels = (docId: string, ch: ChannelState[]) => set(`channels:${docId}`, ch);
export const deleteChannels = (docId: string) => del(`channels:${docId}`);

function loadImage(blob: Blob): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const url = URL.createObjectURL(blob);
    img.onload = () => resolve(img);
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error("Image illisible"));
    };
    img.src = url;
  });
}

/** Decode a user-picked file, downscale it if needed, and return a channel config. */
export async function imageFromFile(file: File): Promise<ChannelConfig> {
  const img = await loadImage(file);
  let blob: Blob = file;
  let { naturalWidth: w, naturalHeight: h } = img;
  URL.revokeObjectURL(img.src);
  const k = Math.min(1, MAX_IMAGE_SIZE / Math.max(w, h));
  if (k < 1 || !/^image\/(png|jpeg|webp|gif)$/.test(file.type)) {
    w = Math.round(w * k);
    h = Math.round(h * k);
    const c = document.createElement("canvas");
    c.width = w;
    c.height = h;
    c.getContext("2d")!.drawImage(img, 0, 0, w, h);
    blob = await new Promise<Blob>((res, rej) => c.toBlob((b) => (b ? res(b) : rej(new Error("Conversion impossible"))), "image/jpeg", 0.92));
  }
  return { kind: "image", id: Math.random().toString(36).slice(2, 10), name: file.name, blob, width: w, height: h };
}

/** Small JPEG (base64) of an image channel, for Claude. */
export async function imageThumbnail(cfg: Extract<ChannelConfig, { kind: "image" }>, max = 512): Promise<string> {
  const img = await loadImage(cfg.blob);
  const k = Math.min(1, max / Math.max(img.naturalWidth, img.naturalHeight));
  const c = document.createElement("canvas");
  c.width = Math.max(1, Math.round(img.naturalWidth * k));
  c.height = Math.max(1, Math.round(img.naturalHeight * k));
  c.getContext("2d")!.drawImage(img, 0, 0, c.width, c.height);
  URL.revokeObjectURL(img.src);
  return c.toDataURL("image/jpeg", 0.85).split(",")[1];
}

/** Binds channel configs to the renderer, owning object URLs and camera streams. */
export class ChannelManager {
  private states: ChannelState[] = Array(CHANNEL_COUNT).fill(null);
  private urls: (string | null)[] = Array(CHANNEL_COUNT).fill(null);
  private streams: (MediaStream | null)[] = Array(CHANNEL_COUNT).fill(null);
  /** Preview element per channel (image or live video), for the UI. */
  readonly previews: (HTMLImageElement | HTMLVideoElement | null)[] = Array(CHANNEL_COUNT).fill(null);
  onChange?: () => void;

  constructor(private renderer: Renderer) {}

  get configs() {
    return this.states;
  }

  async setAll(states: ChannelState[], onError: (i: number, e: Error) => void) {
    for (let i = 0; i < CHANNEL_COUNT; i++) {
      try {
        await this.set(i, states[i] ?? null);
      } catch (e) {
        onError(i, e as Error);
      }
    }
  }

  async set(i: number, cfg: ChannelState) {
    this.release(i);
    this.states[i] = cfg;
    try {
      if (cfg?.kind === "image") {
        const img = await loadImage(cfg.blob);
        this.urls[i] = img.src;
        this.previews[i] = img;
        this.renderer.setChannel(i, img);
      } else if (cfg?.kind === "camera") {
        if (!navigator.mediaDevices?.getUserMedia) throw new Error("Caméra non disponible sur ce navigateur");
        const stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: cfg.facing, width: { ideal: 1280 }, height: { ideal: 720 } },
          audio: false,
        });
        const video = document.createElement("video");
        video.muted = true;
        video.playsInline = true;
        video.srcObject = stream;
        await video.play();
        this.streams[i] = stream;
        this.previews[i] = video;
        this.renderer.setChannel(i, video);
      } else {
        this.renderer.setChannel(i, null);
      }
    } finally {
      this.onChange?.();
    }
  }

  /** Stop cameras and free textures (when switching shader). */
  releaseAll() {
    for (let i = 0; i < CHANNEL_COUNT; i++) {
      this.release(i);
      this.states[i] = null;
      this.renderer.setChannel(i, null);
    }
    this.onChange?.();
  }

  private release(i: number) {
    this.streams[i]?.getTracks().forEach((t) => t.stop());
    this.streams[i] = null;
    if (this.urls[i]) URL.revokeObjectURL(this.urls[i]!);
    this.urls[i] = null;
    this.previews[i] = null;
  }
}

// ---------- Motion sensors ----------

type PermissionFn = () => Promise<"granted" | "denied">;
const permissionFn = (cls: unknown) => (cls as { requestPermission?: PermissionFn } | undefined)?.requestPermission;

export class Sensors {
  /** True once at least one sensor event has been received. */
  active = false;
  private listening = false;
  onActive?: () => void;

  constructor(private renderer: Renderer) {}

  get supported() {
    return "DeviceMotionEvent" in window || "DeviceOrientationEvent" in window;
  }

  /**
   * Attach the listeners. On Android events flow right away; on iOS nothing arrives
   * until requestAccess() has been granted from a tap.
   */
  listen() {
    if (this.listening || !this.supported) return;
    this.listening = true;
    const mark = () => {
      if (!this.active) {
        this.active = true;
        this.onActive?.();
      }
    };
    window.addEventListener("devicemotion", (e) => {
      const a = e.accelerationIncludingGravity;
      if (!a || a.x === null || a.x === undefined) return;
      this.renderer.setAcceleration(a.x ?? 0, a.y ?? 0, a.z ?? 0);
      mark();
    });
    const rad = Math.PI / 180;
    window.addEventListener("deviceorientation", (e) => {
      if (e.beta === null) return;
      this.renderer.setOrientation((e.alpha ?? 0) * rad, (e.beta ?? 0) * rad, (e.gamma ?? 0) * rad);
      mark();
    });
  }

  /** Ask for permission where the browser requires it (iOS). Must be called from a tap. */
  async requestAccess(): Promise<boolean> {
    this.listen();
    const motion = permissionFn(window.DeviceMotionEvent);
    const orient = permissionFn(window.DeviceOrientationEvent);
    try {
      const results = await Promise.all([motion?.() ?? "granted", orient?.() ?? "granted"]);
      return results.some((r) => r === "granted");
    } catch {
      return false;
    }
  }
}
