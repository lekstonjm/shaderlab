// Shadertoy-compatible WebGL2 renderer.
// User code defines `void mainImage(out vec4 fragColor, in vec2 fragCoord)`.

export interface ShaderError {
  line: number; // 1-based line in the user's code (0 if unknown)
  message: string;
}

export type CompileResult = { ok: true } | { ok: false; errors: ShaderError[] };

const PREFIX = `#version 300 es
precision highp float;
precision highp int;
uniform vec3  iResolution;
uniform float iTime;
uniform float iTimeDelta;
uniform float iFrameRate;
uniform int   iFrame;
uniform vec4  iMouse;
uniform vec4  iDate;
out vec4 shaderlab_FragColor;
`;
const PREFIX_LINES = PREFIX.split("\n").length - 1;

const SUFFIX = `
void main() {
  vec4 color = vec4(0.0, 0.0, 0.0, 1.0);
  mainImage(color, gl_FragCoord.xy);
  shaderlab_FragColor = vec4(color.rgb, 1.0);
}
`;

const VERTEX = `#version 300 es
in vec2 position;
void main() { gl_Position = vec4(position, 0.0, 1.0); }
`;

const UNIFORMS = ["iResolution", "iTime", "iTimeDelta", "iFrameRate", "iFrame", "iMouse", "iDate"] as const;
type UniformName = (typeof UNIFORMS)[number];

export class Renderer {
  readonly canvas: HTMLCanvasElement;
  private gl: WebGL2RenderingContext;
  private program: WebGLProgram | null = null;
  private uniforms: Partial<Record<UniformName, WebGLUniformLocation | null>> = {};
  private vao: WebGLVertexArrayObject;

  private playing = true;
  private time = 0;
  private frame = 0;
  private lastTs = 0;
  private fps = 60;
  private mouse = [0, 0, 0, 0];
  private mouseDown = false;
  private rafId = 0;
  onFrame?: (time: number, fps: number) => void;

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
    const gl = canvas.getContext("webgl2", { antialias: false, preserveDrawingBuffer: false });
    if (!gl) throw new Error("WebGL2 n'est pas disponible sur ce navigateur.");
    this.gl = gl;

    const vao = gl.createVertexArray()!;
    gl.bindVertexArray(vao);
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    // One oversized triangle covering the viewport.
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    this.vao = vao;

    this.bindMouse();
    new ResizeObserver(() => this.resize()).observe(canvas);
    this.resize();
    this.rafId = requestAnimationFrame(this.loop);
  }

  compile(userCode: string): CompileResult {
    const gl = this.gl;
    const vs = this.makeShader(gl.VERTEX_SHADER, VERTEX);
    const fs = this.makeShader(gl.FRAGMENT_SHADER, PREFIX + userCode + SUFFIX);
    if (!gl.getShaderParameter(fs, gl.COMPILE_STATUS)) {
      const log = gl.getShaderInfoLog(fs) ?? "Erreur de compilation inconnue";
      gl.deleteShader(vs);
      gl.deleteShader(fs);
      return { ok: false, errors: parseLog(log, userCode) };
    }
    const prog = gl.createProgram()!;
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.bindAttribLocation(prog, 0, "position");
    gl.linkProgram(prog);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      const log = gl.getProgramInfoLog(prog) ?? "Erreur d'édition de liens";
      gl.deleteProgram(prog);
      return { ok: false, errors: parseLog(log, userCode) };
    }
    if (this.program) gl.deleteProgram(this.program);
    this.program = prog;
    this.uniforms = {};
    for (const name of UNIFORMS) this.uniforms[name] = gl.getUniformLocation(prog, name);
    this.frame = 0;
    if (!this.playing) this.draw(0);
    return { ok: true };
  }

  get isPlaying() {
    return this.playing;
  }

  setPlaying(p: boolean) {
    this.playing = p;
    this.lastTs = 0;
  }

  reset() {
    this.time = 0;
    this.frame = 0;
    if (!this.playing) this.draw(0);
  }

  /** Renders the current frame and returns it as a downscaled JPEG (base64, no data: prefix). */
  capture(maxSize = 512): string {
    this.draw(0);
    const { width, height } = this.canvas;
    const scale = Math.min(1, maxSize / Math.max(width, height));
    const c = document.createElement("canvas");
    c.width = Math.max(1, Math.round(width * scale));
    c.height = Math.max(1, Math.round(height * scale));
    c.getContext("2d")!.drawImage(this.canvas, 0, 0, c.width, c.height);
    return c.toDataURL("image/jpeg", 0.85).split(",")[1];
  }

  get currentTime() {
    return this.time;
  }

  destroy() {
    cancelAnimationFrame(this.rafId);
  }

  private makeShader(type: number, src: string) {
    const s = this.gl.createShader(type)!;
    this.gl.shaderSource(s, src);
    this.gl.compileShader(s);
    return s;
  }

  private resize() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.max(1, Math.round(this.canvas.clientWidth * dpr));
    const h = Math.max(1, Math.round(this.canvas.clientHeight * dpr));
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
      if (!this.playing) this.draw(0);
    }
  }

  private loop = (ts: number) => {
    this.rafId = requestAnimationFrame(this.loop);
    if (!this.playing) return;
    const dt = this.lastTs ? Math.min((ts - this.lastTs) / 1000, 0.1) : 1 / 60;
    this.lastTs = ts;
    this.time += dt;
    this.fps = this.fps * 0.95 + (1 / Math.max(dt, 1e-4)) * 0.05;
    this.draw(dt);
    this.frame++;
    this.onFrame?.(this.time, this.fps);
  };

  private draw(dt: number) {
    const gl = this.gl;
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    if (!this.program) {
      gl.clearColor(0, 0, 0, 1);
      gl.clear(gl.COLOR_BUFFER_BIT);
      return;
    }
    gl.useProgram(this.program);
    gl.bindVertexArray(this.vao);
    const u = this.uniforms;
    const now = new Date();
    gl.uniform3f(u.iResolution ?? null, this.canvas.width, this.canvas.height, 1);
    gl.uniform1f(u.iTime ?? null, this.time);
    gl.uniform1f(u.iTimeDelta ?? null, dt);
    gl.uniform1f(u.iFrameRate ?? null, this.fps);
    gl.uniform1i(u.iFrame ?? null, this.frame);
    gl.uniform4fv(u.iMouse ?? null, this.mouse);
    gl.uniform4f(
      u.iDate ?? null,
      now.getFullYear(),
      now.getMonth(),
      now.getDate(),
      now.getHours() * 3600 + now.getMinutes() * 60 + now.getSeconds() + now.getMilliseconds() / 1000,
    );
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  private bindMouse() {
    const pos = (e: PointerEvent) => {
      const r = this.canvas.getBoundingClientRect();
      const sx = this.canvas.width / r.width;
      const sy = this.canvas.height / r.height;
      return [(e.clientX - r.left) * sx, (r.bottom - e.clientY) * sy];
    };
    this.canvas.addEventListener("pointerdown", (e) => {
      this.canvas.setPointerCapture(e.pointerId);
      this.mouseDown = true;
      const [x, y] = pos(e);
      this.mouse = [x, y, x, y];
    });
    this.canvas.addEventListener("pointermove", (e) => {
      if (!this.mouseDown) return;
      const [x, y] = pos(e);
      this.mouse[0] = x;
      this.mouse[1] = y;
    });
    const up = () => {
      if (!this.mouseDown) return;
      this.mouseDown = false;
      // Shadertoy convention: z/w become negative once the button is released.
      this.mouse[2] = -Math.abs(this.mouse[2]);
      this.mouse[3] = -Math.abs(this.mouse[3]);
    };
    this.canvas.addEventListener("pointerup", up);
    this.canvas.addEventListener("pointercancel", up);
  }
}

function parseLog(log: string, userCode: string): ShaderError[] {
  const userLines = userCode.split("\n").length;
  const errors: ShaderError[] = [];
  for (const raw of log.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    // Typical formats: "ERROR: 0:12: 'foo' : undeclared identifier"
    const m = line.match(/^(?:ERROR|WARNING):\s*\d+:(\d+):\s*(.*)$/);
    if (m) {
      let l = parseInt(m[1], 10) - PREFIX_LINES;
      if (l < 1 || l > userLines) l = 0;
      errors.push({ line: l, message: m[2] });
    } else if (!/^\s*\d+ compilation errors?/.test(line)) {
      errors.push({ line: 0, message: line });
    }
  }
  return errors.length ? errors : [{ line: 0, message: log }];
}
