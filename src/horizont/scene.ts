// The curve: a canvas that draws only when something moves. No frame is
// requested at rest, so an idle page costs nothing. No personal amount is ever
// drawn here (privacy mode can only blur the DOM): amounts live in the HTML.

import { easeInOut, easeOut, lastAt, mixView, timeTicks, valueAt, type View } from "./camera";

export interface PastPoint {
  ts: number;
  value: number;
  invested: number;
}
export interface FuturePoint {
  ts: number;
  pess: number;
  real: number;
  opt: number;
  /** The median in that day's own forint; absent without inflation. */
  nominal?: number;
}
export type Rgb = [number, number, number];

export interface Geometry {
  width: number;
  height: number;
  xOf(ts: number): number;
  tsOf(x: number): number;
  /** The curve's height at a time (the median in the future). */
  yAt(ts: number): number;
}

interface Tween {
  from: number;
  to: number;
  start: number;
  ms: number;
}
type TweenKey = "zoom" | "reveal" | "open";

const PAD_TOP = 56;
const PAD_BOTTOM = 34;
const ZOOM_MS = 950;
/** Slower than this per frame on average: draw fewer pixels from then on. */
const SLOW_FRAME_MS = 24;

const rgba = (c: Rgb, a: number) => `rgba(${c[0] | 0},${c[1] | 0},${c[2] | 0},${a})`;
const mix = (a: number, b: number, k: number) => a + (b - a) * k;

export class Scene {
  private ctx: CanvasRenderingContext2D;
  private raf = 0;
  private w = 0;
  private h = 0;
  private dpr = 1;
  private lite = false;
  private past: PastPoint[] = [];
  private future: FuturePoint[] = [];
  private now = 0;
  private from: View = { span: 1, nowAt: 0.5 };
  private to: View = { span: 1, nowAt: 0.5 };
  private view: View = this.to;
  private tint: Rgb = [255, 255, 255];
  private tintFrom: Rgb = this.tint;
  private tintTo: Rgb = this.tint;
  /** 0: the future is a flat line (a monthly forecast says nothing about days); 1: drawn. */
  private ahead = 0;
  private aheadFrom = 0;
  private aheadTo = 0;
  /** 0: the range fits the curve; 1: the invested money is on the picture too. */
  private base = 0;
  private baseFrom = 0;
  private baseTo = 0;
  /** 1: the line in the day's own forint is drawn too. */
  private own = 0;
  private ownFrom = 0;
  private ownTo = 0;
  private lo = 0;
  private hi = 1;
  private cursor: number | null = null;
  private tweens = new Map<TweenKey, Tween>();
  private values: Record<TweenKey, number> = { zoom: 1, reveal: 0, open: 0 };
  private lastFrame = 0;
  private frames: number[] = [];
  private canvas: HTMLCanvasElement;
  private opts: {
    still: () => boolean;
    onFrame: (g: Geometry) => void;
    onSlow: () => void;
  };

  constructor(canvas: HTMLCanvasElement, opts: Scene["opts"]) {
    this.canvas = canvas;
    this.opts = opts;
    this.ctx = canvas.getContext("2d")!;
  }

  destroy() {
    cancelAnimationFrame(this.raf);
    this.raf = 0;
  }

  get moving() {
    return this.tweens.size > 0;
  }

  get nowTs() {
    return this.now;
  }

  /** The window being zoomed to has changed a little: arrive at the new one. */
  retarget(view: View) {
    this.to = view;
    this.request();
  }

  resize(w: number, h: number) {
    this.w = w;
    this.h = h;
    // A slow machine moves at half the detail and gets the sharp picture at rest.
    this.dpr = Math.min(window.devicePixelRatio || 1, this.lite && this.tweens.size ? 1 : 2);
    this.canvas.width = Math.round(w * this.dpr);
    this.canvas.height = Math.round(h * this.dpr);
    // At once: a resized canvas is empty until the next frame.
    if (w > 0 && h > 0) this.draw();
  }

  setData(past: PastPoint[], future: FuturePoint[], now: number) {
    const first = this.past.length === 0 && past.length > 0;
    const opened = this.future.length === 0 && future.length > 0;
    this.past = past;
    this.future = future;
    this.now = now;
    if (first) this.tween("reveal", 0, 1, 1300);
    if (opened) this.tween("open", 0, 1, 1100);
    if (!future.length) this.values.open = 0;
    this.request();
  }

  setView(view: View, tint: Rgb, base: number, ahead: number, own: number, animate: boolean) {
    this.from = this.view;
    this.tintFrom = this.tint;
    this.baseFrom = this.base;
    this.aheadFrom = this.ahead;
    this.aheadTo = ahead;
    this.ownFrom = this.own;
    this.ownTo = own;
    this.to = view;
    this.tintTo = tint;
    this.baseTo = base;
    if (animate) this.tween("zoom", 0, 1, ZOOM_MS);
    else {
      this.tweens.delete("zoom");
      this.values.zoom = 1;
    }
    this.request();
  }

  setCursor(ts: number | null) {
    if (ts === this.cursor) return;
    this.cursor = ts;
    this.request();
  }

  private tween(key: TweenKey, from: number, to: number, ms: number) {
    if (this.opts.still()) {
      this.tweens.delete(key);
      this.values[key] = to;
      return;
    }
    this.values[key] = from;
    // The start is taken from the first frame: a slow commit must not eat the animation.
    this.tweens.set(key, { from, to, start: 0, ms });
    this.frames = [];
    this.lastFrame = 0;
    if (this.lite) this.resize(this.w, this.h);
  }

  private request() {
    if (!this.raf && this.w > 0) this.raf = requestAnimationFrame(this.frame);
  }

  private frame = (t: number) => {
    this.raf = 0;
    for (const [key, tw] of this.tweens) {
      if (!tw.start) tw.start = t;
      const k = Math.min(1, (t - tw.start) / tw.ms);
      this.values[key] = mix(tw.from, tw.to, key === "zoom" ? easeInOut(k) : easeOut(k));
      if (k >= 1) this.tweens.delete(key);
    }
    this.draw();
    if (this.tweens.size) {
      this.measure(t);
      this.request();
    } else if (this.lite) this.resize(this.w, this.h);
  };

  /** Drops the resolution once if this machine can't keep up. */
  private measure(t: number) {
    if (this.lite) return;
    if (this.lastFrame) this.frames.push(t - this.lastFrame);
    this.lastFrame = t;
    if (this.frames.length < 14) return;
    const mean = this.frames.reduce((s, x) => s + x, 0) / this.frames.length;
    this.frames = [];
    if (mean <= SLOW_FRAME_MS) return;
    this.lite = true;
    this.opts.onSlow();
    this.resize(this.w, this.h);
  }

  private geometry(): Geometry {
    const { w, h, view, now, lo, hi } = this;
    const t0 = now - view.span * view.nowAt;
    const plot = h - PAD_TOP - PAD_BOTTOM;
    return {
      width: w,
      height: h,
      xOf: (ts) => ((ts - t0) / view.span) * w,
      tsOf: (x) => t0 + (x / w) * view.span,
      yAt: (ts) => {
        const v = ts <= now || !this.future.length ? valueAt(this.past, ts, (p) => p.value) : this.level(valueAt(this.future, ts, (p) => p.real));
        return PAD_TOP + plot * (1 - (v - lo) / (hi - lo));
      },
    };
  }

  /** A future value as drawn. */
  private level(v: number) {
    return mix(this.future[0].real, v, this.ahead);
  }

  /** The same day in its own forint; rises out of the median as it appears. */
  private ownValue(p: FuturePoint) {
    return mix(p.real, p.nominal ?? p.real, this.own * this.values.open);
  }

  /** The value range on screen, read off the curve in every frame, so it glides with the zoom. */
  private fit(t0: number, t1: number) {
    let lo = Infinity;
    let hi = -Infinity;
    let floor = Infinity;
    const see = (v: number) => {
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    };
    const { past, future, now } = this;
    const open = this.values.open;
    const pastEnd = Math.min(t1, now);
    for (const ts of [Math.max(t0, past[0].ts), pastEnd]) {
      see(valueAt(past, ts, (p) => p.value));
      floor = Math.min(floor, valueAt(past, ts, (p) => p.invested));
    }
    for (let i = lastAt(past, t0) + 1; i < past.length && past[i].ts <= pastEnd; i++) {
      see(past[i].value);
      if (past[i].invested < floor) floor = past[i].invested;
    }
    if (future.length) {
      const band = (p: FuturePoint) => {
        see(this.level(this.ownValue(p)));
        see(this.level(mix(p.real, p.pess, open)));
        see(this.level(mix(p.real, p.opt, open)));
      };
      for (let i = lastAt(future, t0) + 1; i < future.length && future[i].ts <= t1; i++) band(future[i]);
      band({
        ts: t1,
        pess: valueAt(future, t1, (p) => p.pess),
        real: valueAt(future, t1, (p) => p.real),
        opt: valueAt(future, t1, (p) => p.opt),
        nominal: valueAt(future, t1, (p) => p.nominal ?? p.real),
      });
    }
    if (floor < lo) lo = mix(lo, floor, this.base);
    const room = Math.max((hi - lo) * 0.06, Math.abs(hi) * 0.002, 1);
    this.lo = lo - room;
    this.hi = hi + room;
  }

  private draw() {
    const { ctx, w, h, dpr, past, future, now } = this;
    const zoom = this.values.zoom;
    this.view = mixView(this.from, this.to, zoom);
    this.tint = [0, 1, 2].map((i) => mix(this.tintFrom[i], this.tintTo[i], zoom)) as Rgb;
    this.base = mix(this.baseFrom, this.baseTo, zoom);
    this.ahead = mix(this.aheadFrom, this.aheadTo, zoom);
    this.own = mix(this.ownFrom, this.ownTo, zoom);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    if (!past.length) return;

    const t0 = now - this.view.span * this.view.nowAt;
    const t1 = t0 + this.view.span;
    this.fit(t0, t1);
    const g = this.geometry();
    const plotH = h - PAD_TOP - PAD_BOTTOM;
    const yOf = (v: number) => PAD_TOP + plotH * (1 - (v - this.lo) / (this.hi - this.lo));
    const floorY = h - PAD_BOTTOM;
    const nowX = g.xOf(now);
    const { tint } = this;
    const warm: Rgb = [255, 250, 242];

    // Time scale.
    ctx.font = "11px 'Inter Variable', system-ui, sans-serif";
    ctx.textAlign = "center";
    ctx.lineWidth = 1;
    for (const tick of timeTicks(t0, t1, w)) {
      const x = g.xOf(tick.ts);
      if (x < 24 || x > w - 24) continue;
      ctx.fillStyle = rgba(warm, 0.72);
      ctx.fillText(tick.label, x, h - 12);
      ctx.fillStyle = rgba(warm, 0.08);
      ctx.fillRect(Math.round(x), PAD_TOP, 1, plotH);
    }

    // What is still ahead: the band between the unlucky and the lucky tenth.
    if (future.length) {
      const open = this.values.open;
      const upTo = Math.min(future.length - 1, lastAt(future, t1) + 1);
      const fade = ctx.createLinearGradient(nowX, 0, w, 0);
      fade.addColorStop(0, rgba(tint, 0.5));
      fade.addColorStop(1, rgba(tint, 0.1));
      ctx.beginPath();
      ctx.moveTo(g.xOf(future[0].ts), yOf(future[0].real));
      for (let i = 1; i <= upTo; i++) ctx.lineTo(g.xOf(future[i].ts), yOf(this.level(mix(future[i].real, future[i].opt, open))));
      for (let i = upTo; i > 0; i--) ctx.lineTo(g.xOf(future[i].ts), yOf(this.level(mix(future[i].real, future[i].pess, open))));
      ctx.closePath();
      ctx.fillStyle = fade;
      ctx.fill();
      ctx.beginPath();
      ctx.moveTo(g.xOf(future[0].ts), yOf(future[0].real));
      for (let i = 1; i <= upTo; i++) ctx.lineTo(g.xOf(future[i].ts), yOf(this.level(future[i].real)));
      ctx.setLineDash([2, 6]);
      ctx.lineCap = "round";
      ctx.lineWidth = 2;
      ctx.strokeStyle = rgba(warm, 0.85 * open);
      ctx.stroke();
      const own = this.own * open;
      if (own > 0.02 && future[upTo].nominal != null) {
        ctx.beginPath();
        ctx.moveTo(g.xOf(future[0].ts), yOf(future[0].real));
        for (let i = 1; i <= upTo; i++) ctx.lineTo(g.xOf(future[i].ts), yOf(this.level(this.ownValue(future[i]))));
        ctx.setLineDash([9, 6]);
        ctx.lineCap = "butt";
        ctx.lineWidth = 1.5;
        ctx.strokeStyle = rgba(tint, own);
        ctx.stroke();
        ctx.textAlign = "right";
        ctx.fillStyle = rgba(warm, 0.85 * own);
        ctx.fillText("akkori forintban", Math.min(w - 8, g.xOf(future[upTo].ts)), yOf(this.level(this.ownValue(future[upTo]))) - 12);
      }
      ctx.setLineDash([]);
    }

    // The past, drawn in from the left on the first showing.
    const reveal = this.values.reveal;
    const first = Math.max(0, lastAt(past, t0));
    const path = (pick: (p: PastPoint) => number) => {
      ctx.beginPath();
      let lastX = -Infinity;
      for (let i = first; i < past.length; i++) {
        const x = g.xOf(past[i].ts);
        // Several points on one pixel add nothing but work.
        if (x - lastX < 1 && i < past.length - 1) continue;
        lastX = x;
        if (i === first) ctx.moveTo(x, yOf(pick(past[i])));
        else ctx.lineTo(x, yOf(pick(past[i])));
      }
    };
    ctx.save();
    if (reveal < 1) {
      ctx.beginPath();
      ctx.rect(0, 0, nowX * reveal, h);
      ctx.clip();
    }
    path((p) => p.value);
    ctx.lineJoin = "round";
    ctx.lineWidth = 9;
    ctx.strokeStyle = rgba(tint, 0.16);
    ctx.stroke();
    ctx.lineWidth = 2.25;
    ctx.strokeStyle = rgba(warm, 1);
    ctx.stroke();
    ctx.lineTo(nowX, floorY);
    ctx.lineTo(g.xOf(past[first].ts), floorY);
    ctx.closePath();
    const ground = ctx.createLinearGradient(0, PAD_TOP, 0, floorY);
    ground.addColorStop(0, rgba(tint, 0.3));
    ground.addColorStop(1, rgba(tint, 0));
    ctx.fillStyle = ground;
    ctx.fill();
    if (this.base > 0.02) {
      path((p) => p.invested);
      ctx.lineWidth = 1.25;
      ctx.strokeStyle = rgba(warm, 0.5 * this.base);
      ctx.stroke();
    }
    ctx.restore();

    ctx.fillStyle = rgba(warm, 0.35);
    ctx.fillRect(Math.round(nowX), PAD_TOP - 20, 1, plotH + 20);

    if (this.cursor != null) {
      const x = g.xOf(this.cursor);
      ctx.fillStyle = rgba(warm, 0.8);
      ctx.fillRect(Math.round(x), PAD_TOP - 20, 1, plotH + 20);
      ctx.beginPath();
      ctx.arc(x, g.yAt(this.cursor), 5, 0, Math.PI * 2);
      ctx.fillStyle = rgba(warm, 1);
      ctx.fill();
    }
    this.opts.onFrame(g);
  }
}
