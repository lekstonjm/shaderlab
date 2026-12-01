import Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import type { ChatHistory, Settings } from "./storage";
import type { CapturedFrame, CompileResult } from "./renderer";

type BetaContentBlock = Anthropic.Beta.BetaContentBlock;
type BetaToolResultBlockParam = Anthropic.Beta.BetaToolResultBlockParam;

const MAX_STEPS = 8; // max consecutive API calls per user message (auto-fix loop)
const MAX_CAPTURES = 6;
const DEFAULT_CAPTURE_TIMES = [0.5, 2, 4, 8]; // iTime values captured when Claude does not choose

const SYSTEM_PROMPT = `You are the assistant built into ShaderLab, a Shadertoy-style live GLSL editor.
The user writes fragment shaders and sees the result rendered live next to the code. Your job is to write, modify, explain and debug those shaders.

## Shader format (WebGL2 / GLSL ES 3.00)
The user's code is inserted into a template that already declares:
  #version 300 es, precision highp float/int,
  uniform vec3 iResolution;  // viewport resolution in pixels (z = 1)
  uniform float iTime;       // seconds since start
  uniform float iTimeDelta;  // seconds since previous frame
  uniform float iFrameRate;
  uniform int   iFrame;
  uniform vec4  iMouse;      // xy = current pixel coords while dragging, zw = click position (negative once released)
  uniform vec4  iDate;       // year, month (0-11), day, seconds since midnight
  uniform sampler2D iChannel0..iChannel3;  // user inputs: images or live camera (see <inputs>), sample with texture(iChannelN, uv)
  uniform vec3  iChannelResolution[4];     // size in pixels of each channel (1x1 black when empty)
  uniform int   iTouchCount;               // number of fingers / pressed pointers (0-5)
  uniform vec4  iTouch[5];                 // per pointer: xy = current pixel position, zw = where it started
  uniform vec4  iGesture;                  // x = zoom factor (pinch / mouse wheel, starts at 1), y = rotation in radians (two-finger twist), zw = pan in pixels (two-finger drag); reset with the preview's reset button
  uniform vec3  iAcceleration;             // accelerometer incl. gravity in m/s^2, device axes (x right, y up along the screen, z out of the screen); (0,0,0) when unavailable
  uniform vec3  iOrientation;              // device orientation in radians: alpha (compass), beta (front/back tilt), gamma (left/right tilt); (0,0,0) when unavailable
and a main() that calls:
  void mainImage(out vec4 fragColor, in vec2 fragCoord);
So the code must define mainImage and must NOT redeclare these uniforms, #version, precision or main(). Helper functions, #define and const are fine.
Textures are vertically flipped on upload so texture(iChannel0, fragCoord / iResolution.xy) shows an image upright; images repeat (wrap) and have mipmaps. There are no multipass buffers, cubemaps or audio. Alpha is ignored.
Which inputs are connected is described in an <inputs> block in the user's message (and images are shown to you once). Only rely on channels that are connected; if the user asks for an effect needing an image or the camera that isn't connected, tell them which iChannel to set up (tap a slot under the preview). For sensors, fall back gracefully when they read zero (e.g. desktop): use iMouse or time instead.
On a phone the preview is in portrait; fit images with their aspect ratio (iChannelResolution) rather than stretching them.

## How to work
- To change what is rendered, call the set_shader tool with the COMPLETE shader source (never a diff or a fragment). This replaces the editor content and compiles it immediately.
- The tool result tells you whether it compiled. On errors, fix them and call set_shader again. When it compiles you may receive frames rendered at the user's preview resolution at different iTime values (downscaled full views, plus a 1:1 center crop to check fine details): compare them to judge the animation (motion, flicker, pulses) as well as the look, and iterate if the result does not match the request (black screen, wrong colors, artifacts, nothing moving). Use capture_times to choose which moments to inspect, e.g. to catch a short event.
- When the user's current code is provided in <current_shader>, build on it unless they ask for something new.
- Keep shaders reasonably fast for a laptop GPU (bounded loops, e.g. <= 128 raymarching steps).
- Write clear code with short comments. Do not paste the full code in your text replies: it is already in the editor.
- Answer in the user's language, concisely. For explanations without code changes, just answer without calling the tool.`;

const SetShaderInput = z.object({
  code: z.string().min(1),
  title: z.string().optional(),
  capture_times: z.array(z.number().min(0).max(600)).max(MAX_CAPTURES).optional(),
});

const TOOLS: Anthropic.Beta.BetaToolUnion[] = [
  {
    name: "set_shader",
    description:
      "Replace the shader in the editor with the given complete GLSL source (defining mainImage), compile it and render it. Returns compile errors with line numbers, or success (optionally with frames captured at several iTime values).",
    eager_input_streaming: true,
    input_schema: {
      type: "object",
      properties: {
        code: { type: "string", description: "The complete shader source code." },
        title: { type: "string", description: "Optional short title for the shader (when creating a new one)." },
        capture_times: {
          type: "array",
          items: { type: "number" },
          description: `Optional iTime values in seconds (0-600, at most ${MAX_CAPTURES}) at which to capture frames. Default: ${DEFAULT_CAPTURE_TIMES.join(", ")}.`,
        },
      },
      required: ["code"],
    },
  },
];

export interface AgentCallbacks {
  /** A new assistant turn started streaming. */
  onTurnStart(): void;
  /** Snapshot of the in-progress assistant content, called on every delta. */
  onContent(blocks: BetaContentBlock[]): void;
  /** Live preview of the code being written by the tool call (partial). */
  onCodeStreaming(code: string): void;
  /** Apply a finished shader: set editor, compile, return the result. */
  applyShader(code: string, title?: string): CompileResult;
  /** Render frames of the current shader at the given iTime values. */
  capture(times: number[]): CapturedFrame[];
  /** A tool result has been produced (for display), with the frames sent to Claude. */
  onToolResult(ok: boolean, summary: string, frames?: CapturedFrame[]): void;
  onNotice(kind: "info" | "error", text: string): void;
  /** Persist the history after each step. */
  persist(history: ChatHistory): void;
}

export class ShaderAgent {
  private controller: AbortController | null = null;

  get busy() {
    return this.controller !== null;
  }

  stop() {
    this.controller?.abort();
  }

  async send(
    history: ChatHistory,
    userText: string,
    currentCode: string | null,
    settings: Settings,
    cb: AgentCallbacks,
    context: Anthropic.Beta.BetaContentBlockParam[] = [],
  ) {
    const client = new Anthropic({ apiKey: settings.apiKey, dangerouslyAllowBrowser: true });
    this.controller = new AbortController();
    const signal = this.controller.signal;

    const text = currentCode
      ? `<current_shader>\n${currentCode}\n</current_shader>\n\n${userText}`
      : userText;
    history.push({ role: "user", content: [...context, { type: "text", text }] });
    cb.persist(history);

    let jsonRetries = 0;
    try {
      for (let step = 0; step < MAX_STEPS; step++) {
        cb.onTurnStart();
        const stream = client.beta.messages.stream(
          {
            model: settings.model,
            max_tokens: 64000,
            system: SYSTEM_PROMPT,
            tools: TOOLS,
            messages: history,
            thinking: { type: "adaptive", display: "summarized" },
            output_config: { effort: settings.effort },
            cache_control: { type: "ephemeral" },
            betas: ["server-side-fallback-2026-07-01"],
            fallbacks: "default",
          },
          { signal },
        );

        stream.on("streamEvent", (event, snapshot) => {
          cb.onContent(snapshot.content);
          if (event.type === "content_block_delta" && event.delta.type === "input_json_delta") {
            const block = snapshot.content[event.index];
            if (block?.type === "tool_use") {
              const code = (block.input as { code?: unknown })?.code;
              if (typeof code === "string") cb.onCodeStreaming(code);
            }
          }
        });

        let message: Anthropic.Beta.BetaMessage;
        try {
          message = await stream.finalMessage();
          jsonRetries = 0;
        } catch (err) {
          // Tool input that could not be parsed at all, or a dropped connection: re-issue the turn.
          if (err instanceof Anthropic.APIError || signal.aborted || jsonRetries++ >= 2) throw err;
          cb.onNotice("info", "Réponse interrompue, nouvelle tentative…");
          continue;
        }
        cb.onContent(message.content);

        if (message.content.length > 0) {
          history.push({ role: "assistant", content: message.content });
          cb.persist(history);
        }

        if (message.stop_reason === "refusal") {
          cb.onNotice("error", "Claude a décliné cette demande.");
          return;
        }
        if (message.stop_reason === "pause_turn") continue;

        const toolUses = message.content.filter(
          (b): b is Anthropic.Beta.BetaToolUseBlock => b.type === "tool_use",
        );
        if (toolUses.length === 0) return; // end_turn or other terminal stop

        if (message.stop_reason === "max_tokens") {
          cb.onNotice("error", "La réponse a été tronquée (max_tokens) : le shader n'a pas été appliqué.");
          // Close the dangling tool_use so the history stays valid.
          history.push({
            role: "user",
            content: toolUses.map((t) => ({
              type: "tool_result" as const,
              tool_use_id: t.id,
              is_error: true,
              content: "Output was truncated by max_tokens; the shader was not applied.",
            })),
          });
          cb.persist(history);
          return;
        }

        const results: BetaToolResultBlockParam[] = toolUses.map((tool) => this.runTool(tool, settings, cb));
        history.push({ role: "user", content: results });
        cb.persist(history);
      }
      cb.onNotice("info", `Arrêt après ${MAX_STEPS} étapes. Envoie un message pour continuer.`);
    } catch (err) {
      if (signal.aborted || err instanceof Anthropic.APIUserAbortError) {
        cb.onNotice("info", "Arrêté.");
      } else if (err instanceof Anthropic.AuthenticationError) {
        cb.onNotice("error", "Clé API invalide. Vérifie-la dans les réglages.");
      } else if (err instanceof Anthropic.PermissionDeniedError) {
        cb.onNotice("error", "Accès refusé pour cette clé API / ce modèle.");
      } else if (err instanceof Anthropic.RateLimitError) {
        cb.onNotice("error", "Limite de requêtes atteinte, réessaie dans un moment.");
      } else if (err instanceof Anthropic.BadRequestError) {
        cb.onNotice("error", `Requête invalide : ${err.message}`);
      } else if (err instanceof Anthropic.APIError) {
        cb.onNotice("error", `Erreur API ${err.status ?? ""} : ${err.message}`);
      } else {
        cb.onNotice("error", `Erreur : ${(err as Error).message ?? String(err)}`);
      }
      // If the last assistant turn has unanswered tool calls, answer them so the history stays valid.
      closeDanglingToolUses(history);
      cb.persist(history);
    } finally {
      this.controller = null;
    }
  }

  private runTool(
    tool: Anthropic.Beta.BetaToolUseBlock,
    settings: Settings,
    cb: AgentCallbacks,
  ): BetaToolResultBlockParam {
    if (tool.name !== "set_shader") {
      return { type: "tool_result", tool_use_id: tool.id, is_error: true, content: `Unknown tool ${tool.name}` };
    }
    const parsed = SetShaderInput.safeParse(tool.input);
    if (!parsed.success) {
      cb.onToolResult(false, "Entrée d'outil invalide");
      return {
        type: "tool_result",
        tool_use_id: tool.id,
        is_error: true,
        content: JSON.stringify({ INVALID_JSON: JSON.stringify(tool.input) }),
      };
    }
    const result = cb.applyShader(parsed.data.code, parsed.data.title);
    if (!result.ok) {
      const msg = result.errors.map((e) => (e.line ? `line ${e.line}: ${e.message}` : e.message)).join("\n");
      cb.onToolResult(false, `Erreur de compilation (${result.errors.length})`);
      return {
        type: "tool_result",
        tool_use_id: tool.id,
        is_error: true,
        content: `Compilation failed. The previous working shader is still displayed.\n${msg}`,
      };
    }
    const content: BetaToolResultBlockParam["content"] = [
      { type: "text", text: "Compiled successfully and is now rendering." },
    ];
    let frames: CapturedFrame[] = [];
    if (settings.sendCapture) {
      const times = parsed.data.capture_times?.length ? parsed.data.capture_times : DEFAULT_CAPTURE_TIMES;
      try {
        frames = cb.capture(times);
      } catch (e) {
        content.push({ type: "text", text: `Frame capture failed: ${(e as Error).message}` });
      }
      for (const f of frames) {
        const label =
          f.kind === "full"
            ? `Frame at iTime = ${f.time}s, full view (rendered at ${f.sourceWidth}x${f.sourceHeight}, the user's preview resolution, shown downscaled to ${f.width}x${f.height}):`
            : `Detail at iTime = ${f.time}s: ${f.width}x${f.height} crop of the center at native resolution (1:1 pixels):`;
        content.push({ type: "text", text: label });
        content.push({ type: "image", source: { type: "base64", media_type: "image/jpeg", data: f.data } });
      }
    }
    cb.onToolResult(true, "Shader compilé ✓", frames);
    return { type: "tool_result", tool_use_id: tool.id, content };
  }
}

function closeDanglingToolUses(history: ChatHistory) {
  const last = history[history.length - 1];
  if (!last || last.role !== "assistant" || typeof last.content === "string") return;
  const ids = last.content.filter((b) => b.type === "tool_use").map((b) => (b as { id: string }).id);
  if (ids.length === 0) return;
  history.push({
    role: "user",
    content: ids.map((id) => ({
      type: "tool_result" as const,
      tool_use_id: id,
      is_error: true,
      content: "Interrupted before the tool could run.",
    })),
  });
}
