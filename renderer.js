const SHADER = `
struct Scale { x: f32, y: f32 };
@group(0) @binding(0) var frameTexture: texture_2d<f32>;
@group(0) @binding(1) var frameSampler: sampler;
@group(0) @binding(2) var<uniform> scale: Scale;
struct VertexOut { @builtin(position) position: vec4<f32>, @location(0) uv: vec2<f32> };
@vertex fn vertexMain(@builtin(vertex_index) index: u32) -> VertexOut {
  var positions = array<vec2<f32>, 6>(
    vec2<f32>(-1.0, -1.0), vec2<f32>(1.0, -1.0), vec2<f32>(-1.0, 1.0),
    vec2<f32>(-1.0, 1.0), vec2<f32>(1.0, -1.0), vec2<f32>(1.0, 1.0)
  );
  var uvs = array<vec2<f32>, 6>(
    vec2<f32>(0.0, 1.0), vec2<f32>(1.0, 1.0), vec2<f32>(0.0, 0.0),
    vec2<f32>(0.0, 0.0), vec2<f32>(1.0, 1.0), vec2<f32>(1.0, 0.0)
  );
  var out: VertexOut;
  out.position = vec4<f32>(positions[index] * vec2<f32>(scale.x, scale.y), 0.0, 1.0);
  out.uv = uvs[index];
  return out;
}
@fragment fn fragmentMain(input: VertexOut) -> @location(0) vec4<f32> {
  return textureSample(frameTexture, frameSampler, input.uv);
}`;

export class FrameRenderer {
  constructor(canvas, onChange = () => {}) {
    this.canvas = canvas;
    this.onChange = onChange;
    this.mode = "auto";
    this.active = "";
    this.nearest = true;
    this.lastFrame = null;
  }
  async init(mode = "auto") {
    if (this.active && this.active !== mode && mode !== "auto") this.replaceCanvas();
    this.mode = mode;
    const choices = mode === "auto" ? ["webgpu", "webgl2", "2d"] : [mode, "webgl2", "2d"].filter((item, index, list) => list.indexOf(item) === index);
    let lastError;
    for (const choice of choices) {
      try {
        if (choice === "webgpu") await this.initWebGPU();
        else if (choice === "webgl2") this.initWebGL2();
        else this.init2D();
        this.active = choice;
        this.onChange(choice);
        if (this.lastFrame) this.present(this.lastFrame);
        return choice;
      } catch (error) {
        lastError = error;
        if (choice !== choices.at(-1)) this.replaceCanvas();
      }
    }
    throw new Error(`Could not initialize a display renderer: ${lastError?.message || "unknown error"}`);
  }
  replaceCanvas() {
    const replacement = this.canvas.cloneNode(false);
    this.canvas.replaceWith(replacement);
    this.canvas = replacement;
    this.onCanvas?.(replacement);
    this.context = null;
    this.context2d = null;
    this.gl = null;
    this.device = null;
    this.texture = null;
  }
  async initWebGPU() {
    if (!navigator.gpu) throw new Error("WebGPU is not available.");
    const adapter = await navigator.gpu.requestAdapter();
    if (!adapter) throw new Error("No WebGPU adapter is available.");
    this.device = await adapter.requestDevice();
    this.context = this.canvas.getContext("webgpu");
    if (!this.context) throw new Error("Could not create a WebGPU canvas context.");
    this.format = navigator.gpu.getPreferredCanvasFormat();
    this.context.configure({ device: this.device, format: this.format, alphaMode: "opaque" });
    const shader = this.device.createShaderModule({ code: SHADER });
    this.pipeline = this.device.createRenderPipeline({
      layout: "auto",
      vertex: { module: shader, entryPoint: "vertexMain" },
      fragment: { module: shader, entryPoint: "fragmentMain", targets: [{ format: this.format }] },
      primitive: { topology: "triangle-list" }
    });
    this.sampler = this.device.createSampler({ magFilter: this.nearest ? "nearest" : "linear", minFilter: this.nearest ? "nearest" : "linear" });
    this.vertexUniform = this.device.createBuffer({ size: 8, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    this.texture = null;
  }
  initWebGL2() {
    this.gl = this.canvas.getContext("webgl2", { alpha: false, antialias: false });
    if (!this.gl) throw new Error("WebGL2 is not available.");
    const gl = this.gl;
    const vertex = this.compileShader(gl, gl.VERTEX_SHADER, `#version 300 es
      in vec2 position; in vec2 uv; out vec2 texcoord; uniform vec2 scale;
      void main(){ gl_Position=vec4(position*scale,0.0,1.0); texcoord=uv; }`);
    const fragment = this.compileShader(gl, gl.FRAGMENT_SHADER, `#version 300 es
      precision mediump float; in vec2 texcoord; out vec4 color; uniform sampler2D frame;
      void main(){ color=texture(frame,texcoord); }`);
    this.glProgram = gl.createProgram();
    gl.attachShader(this.glProgram, vertex);
    gl.attachShader(this.glProgram, fragment);
    gl.linkProgram(this.glProgram);
    if (!gl.getProgramParameter(this.glProgram, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(this.glProgram) || "WebGL2 shader link failed.");
    gl.useProgram(this.glProgram);
    this.glTexture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.glTexture);
    const indices = new Float32Array([-1,-1,0,1, 1,-1,1,1, -1,1,0,0, -1,1,0,0, 1,-1,1,1, 1,1,1,0]);
    const buffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(gl.ARRAY_BUFFER, indices, gl.STATIC_DRAW);
    const stride = 16;
    const pos = gl.getAttribLocation(this.glProgram, "position");
    const uv = gl.getAttribLocation(this.glProgram, "uv");
    gl.enableVertexAttribArray(pos);
    gl.vertexAttribPointer(pos, 2, gl.FLOAT, false, stride, 0);
    gl.enableVertexAttribArray(uv);
    gl.vertexAttribPointer(uv, 2, gl.FLOAT, false, stride, 8);
    this.scaleLocation = gl.getUniformLocation(this.glProgram, "scale");
    this.glFilter();
  }
  compileShader(gl, type, source) {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(shader) || "WebGL2 shader compile failed.");
    return shader;
  }
  init2D() {
    this.context2d = this.canvas.getContext("2d", { alpha: false });
    if (!this.context2d) throw new Error("Canvas 2D is not available.");
    this.active = "2d";
  }
  setNearest(nearest) {
    this.nearest = nearest;
    if (this.active === "webgpu" && this.device) {
      this.sampler = this.device.createSampler({ magFilter: nearest ? "nearest" : "linear", minFilter: nearest ? "nearest" : "linear" });
    }
    if (this.active === "webgl2") this.glFilter();
    if (this.lastFrame) this.present(this.lastFrame);
  }
  glFilter() {
    if (!this.glTexture || !this.gl) return;
    this.gl.bindTexture(this.gl.TEXTURE_2D, this.glTexture);
    const filter = this.nearest ? this.gl.NEAREST : this.gl.LINEAR;
    this.gl.texParameteri(this.gl.TEXTURE_2D, this.gl.TEXTURE_MIN_FILTER, filter);
    this.gl.texParameteri(this.gl.TEXTURE_2D, this.gl.TEXTURE_MAG_FILTER, filter);
    this.gl.texParameteri(this.gl.TEXTURE_2D, this.gl.TEXTURE_WRAP_S, this.gl.CLAMP_TO_EDGE);
    this.gl.texParameteri(this.gl.TEXTURE_2D, this.gl.TEXTURE_WRAP_T, this.gl.CLAMP_TO_EDGE);
  }
  resize(width, height) {
    const ratio = window.devicePixelRatio || 1;
    const bounds = this.canvas.getBoundingClientRect();
    const canvasWidth = Math.max(1, Math.round(bounds.width * ratio));
    const canvasHeight = Math.max(1, Math.round(bounds.height * ratio));
    if (this.canvas.width !== canvasWidth || this.canvas.height !== canvasHeight) {
      this.canvas.width = canvasWidth;
      this.canvas.height = canvasHeight;
      if (this.active === "webgpu" && this.context) this.context.configure({ device: this.device, format: this.format, alphaMode: "opaque" });
    }
    const sourceAspect = width / height;
    const viewportAspect = canvasWidth / canvasHeight;
    return viewportAspect > sourceAspect ? [sourceAspect / viewportAspect, 1] : [1, viewportAspect / sourceAspect];
  }
  present(frame) {
    this.lastFrame = frame;
    const source = frame instanceof ImageData ? this.imageDataCanvas(frame) : frame;
    const width = frame.width;
    const height = frame.height;
    const scale = this.resize(width, height);
    if (this.active === "webgpu") {
      this.presentWebGPU(source, width, height, scale).catch(async (error) => {
        console.warn("WebGPU frame presentation failed; switching to WebGL2:", error);
        await this.init("webgl2");
      });
    } else if (this.active === "webgl2") {
      const gl = this.gl;
      gl.viewport(0, 0, this.canvas.width, this.canvas.height);
      gl.uniform2f(this.scaleLocation, ...scale);
      gl.bindTexture(gl.TEXTURE_2D, this.glTexture);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
      gl.drawArrays(gl.TRIANGLES, 0, 6);
    } else if (this.active === "2d") {
      const context = this.context2d;
      const ratio = Math.min(this.canvas.width / width, this.canvas.height / height);
      const drawWidth = Math.round(width * ratio);
      const drawHeight = Math.round(height * ratio);
      context.fillStyle = "#000";
      context.fillRect(0, 0, this.canvas.width, this.canvas.height);
      context.imageSmoothingEnabled = !this.nearest;
      context.drawImage(source, Math.floor((this.canvas.width - drawWidth) / 2), Math.floor((this.canvas.height - drawHeight) / 2), drawWidth, drawHeight);
    }
  }
  imageDataCanvas(imageData) {
    if (!this.sourceCanvas) this.sourceCanvas = document.createElement("canvas");
    this.sourceCanvas.width = imageData.width;
    this.sourceCanvas.height = imageData.height;
    this.sourceCanvas.getContext("2d").putImageData(imageData, 0, 0);
    return this.sourceCanvas;
  }
  async presentWebGPU(source, width, height, scale) {
    if (!this.texture || this.textureWidth !== width || this.textureHeight !== height) {
      this.texture?.destroy();
      this.texture = this.device.createTexture({
        size: [width, height],
        format: "rgba8unorm",
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST
      });
      this.textureWidth = width;
      this.textureHeight = height;
    }
    this.device.queue.copyExternalImageToTexture({ source }, { texture: this.texture }, [width, height]);
    this.device.queue.writeBuffer(this.vertexUniform, 0, new Float32Array(scale));
    const bindGroup = this.device.createBindGroup({
      layout: this.pipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: this.texture.createView() },
        { binding: 1, resource: this.sampler },
        { binding: 2, resource: { buffer: this.vertexUniform } }
      ]
    });
    const encoder = this.device.createCommandEncoder();
    const pass = encoder.beginRenderPass({
      colorAttachments: [{ view: this.context.getCurrentTexture().createView(), clearValue: { r: 0, g: 0, b: 0, a: 1 }, loadOp: "clear", storeOp: "store" }]
    });
    pass.setPipeline(this.pipeline);
    pass.setBindGroup(0, bindGroup);
    pass.draw(6);
    pass.end();
    this.device.queue.submit([encoder.finish()]);
  }
}
