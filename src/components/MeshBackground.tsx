import { useEffect, useRef } from "react";
import { usePlayer } from "../store/player";
import type { RGB } from "../lib/palette";

/**
 * Real-time gradient mesh from the artwork palette, rendered with a WebGL fragment shader.
 * Four colour fields drift on slow Lissajous paths with domain warping; palette changes
 * cross-fade over ~1.2 s. A touch of dithering prevents banding in the dark gradients.
 *
 * With "Animate background" off (or reduced motion requested) the loop stops once the
 * colours settle and only redraws on palette changes and resizes.
 */
const VERT = `attribute vec2 p; void main(){ gl_Position = vec4(p,0.,1.); }`;
const FRAG = `
precision highp float;
uniform vec2 u_res;
uniform float u_t;
uniform vec3 u_c[4];
float hash(vec2 p){ return fract(sin(dot(p, vec2(12.9898,78.233))) * 43758.5453); }
float noise(vec2 p){
  vec2 i = floor(p), f = fract(p);
  vec2 u = f*f*(3.-2.*f);
  return mix(mix(hash(i), hash(i+vec2(1,0)), u.x), mix(hash(i+vec2(0,1)), hash(i+vec2(1,1)), u.x), u.y);
}
void main(){
  vec2 uv = gl_FragCoord.xy / u_res;
  vec2 q = uv * vec2(u_res.x/u_res.y, 1.);
  float t = u_t * 0.06;
  // domain warp
  q += 0.18 * vec2(noise(q*2.2 + t), noise(q*2.2 - t + 7.3)) - 0.09;
  vec2 c0 = vec2(0.25 + 0.20*sin(t*1.3), 0.30 + 0.20*cos(t*1.1));
  vec2 c1 = vec2(0.95 + 0.25*cos(t*0.9), 0.25 + 0.25*sin(t*1.7));
  vec2 c2 = vec2(0.60 + 0.30*sin(t*0.7+2.), 0.85 + 0.15*cos(t*1.3));
  vec2 c3 = vec2(1.40 + 0.20*cos(t*1.1+1.), 0.80 + 0.20*sin(t*0.8));
  float w0 = 1./pow(distance(q,c0)+0.08, 2.2);
  float w1 = 1./pow(distance(q,c1)+0.08, 2.2);
  float w2 = 1./pow(distance(q,c2)+0.08, 2.2);
  float w3 = 1./pow(distance(q,c3)+0.08, 2.2);
  vec3 col = (u_c[0]*w0 + u_c[1]*w1 + u_c[2]*w2 + u_c[3]*w3) / (w0+w1+w2+w3);
  col *= 0.72 + 0.1*uv.y;               // gentle vignette toward the bottom
  col += (hash(gl_FragCoord.xy + u_t) - 0.5) / 255.;
  gl_FragColor = vec4(col, 1.);
}`;

function compile(gl: WebGLRenderingContext, type: number, src: string) {
  const s = gl.createShader(type)!;
  gl.shaderSource(s, src);
  gl.compileShader(s);
  return s;
}

export function MeshBackground() {
  const canvas = useRef<HTMLCanvasElement>(null);
  const palette = usePlayer((s) => s.palette);
  const animate = usePlayer((s) => s.appearance.animateBackground);
  const target = useRef<RGB[]>(palette);
  target.current = palette;
  const reduced = typeof matchMedia !== "undefined" && matchMedia("(prefers-reduced-motion: reduce)").matches;
  const animRef = useRef(animate && !reduced);
  animRef.current = animate && !reduced;
  const wake = useRef(() => {});
  // Palette or animation changes restart the loop if it went idle.
  useEffect(() => wake.current(), [palette, animate]);

  useEffect(() => {
    const cv = canvas.current!;
    const gl = cv.getContext("webgl", { antialias: false, premultipliedAlpha: false });
    if (!gl) return;
    const prog = gl.createProgram()!;
    const vs = compile(gl, gl.VERTEX_SHADER, VERT);
    const fs = compile(gl, gl.FRAGMENT_SHADER, FRAG);
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    gl.useProgram(prog);
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    const loc = gl.getAttribLocation(prog, "p");
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
    const uRes = gl.getUniformLocation(prog, "u_res");
    const uT = gl.getUniformLocation(prog, "u_t");
    const uC = gl.getUniformLocation(prog, "u_c");

    const current = target.current.map((c) => [...c]) as RGB[];
    let id = 0;
    let t = 0;
    let last = performance.now();
    // Render at reduced resolution: it is blurred anyway, and it keeps GPU cost tiny.
    const scale = 0.35;
    const resize = () => {
      cv.width = Math.max(2, Math.floor(cv.clientWidth * scale));
      cv.height = Math.max(2, Math.floor(cv.clientHeight * scale));
      gl.viewport(0, 0, cv.width, cv.height);
      wake.current();
    };
    const ro = new ResizeObserver(resize);

    const frame = (now: number) => {
      const dt = Math.min(0.1, (now - last) / 1000);
      last = now;
      if (animRef.current) t += dt;
      const k = 1 - Math.exp(-dt * 2.5);
      const flat: number[] = [];
      let settled = true;
      for (let i = 0; i < 4; i++) {
        for (let j = 0; j < 3; j++) {
          const d = target.current[i][j] - current[i][j];
          if (Math.abs(d) > 0.5) settled = false;
          current[i][j] += d * k;
          flat.push(current[i][j] / 255);
        }
      }
      gl.uniform2f(uRes, cv.width, cv.height);
      gl.uniform1f(uT, t);
      gl.uniform3fv(uC, flat);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      id = animRef.current || !settled ? requestAnimationFrame(frame) : 0;
    };
    wake.current = () => {
      if (id) return;
      last = performance.now();
      id = requestAnimationFrame(frame);
    };
    ro.observe(cv);
    resize();
    return () => {
      cancelAnimationFrame(id);
      wake.current = () => {};
      ro.disconnect();
      gl.deleteBuffer(buf);
      gl.deleteProgram(prog);
      gl.deleteShader(vs);
      gl.deleteShader(fs);
    };
  }, []);

  return (
    <div className="pointer-events-none absolute inset-0 overflow-hidden" style={{ opacity: "var(--win-alpha)" }}>
      <canvas
        ref={canvas}
        className="absolute -inset-[10%] h-[120%] w-[120%]"
        style={{ filter: "blur(var(--mesh-blur)) saturate(1.25)" }}
      />
      <div className="absolute inset-0 bg-black/25" />
    </div>
  );
}
