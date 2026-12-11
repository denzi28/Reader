// Is the browser drawing without hardware acceleration? Asked once, before anything draws: WebGL that the
// browser refuses with failIfMajorPerformanceCaveat, or a software renderer (SwiftShader, llvmpipe…).
// Such a browser starts in fast mode (see fastMode.ts) unless the reader has switched fast mode off.

function detect(): boolean {
  if (typeof document === 'undefined') return false;
  try {
    const canvas = document.createElement('canvas');
    const opts = { failIfMajorPerformanceCaveat: true };
    const gl = (canvas.getContext('webgl2', opts) || canvas.getContext('webgl', opts)) as WebGLRenderingContext | null;
    if (!gl) return true;
    const info = gl.getExtension('WEBGL_debug_renderer_info');
    const renderer = String(info ? gl.getParameter(info.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER));
    gl.getExtension('WEBGL_lose_context')?.loseContext();
    return /swiftshader|llvmpipe|softpipe|software|basic render|mesa offscreen/i.test(renderer);
  } catch {
    return false;
  }
}

export const softwareGraphics = detect();

/**
 * Keeps WebGL from the page, so the Liquid Glass components keep their plain CSS look instead of drawing
 * glass on the processor. Called as the app starts when fast mode is on.
 */
export function withholdWebGL() {
  const proto = HTMLCanvasElement.prototype as HTMLCanvasElement & { __liteGfx?: boolean };
  if (proto.__liteGfx) return;
  proto.__liteGfx = true;
  const getContext = proto.getContext;
  proto.getContext = function (this: HTMLCanvasElement, type: string, ...rest: unknown[]) {
    if (type === 'webgl2' || type === 'webgl' || type === 'experimental-webgl') return null;
    return (getContext as (...a: unknown[]) => RenderingContext | null).call(this, type, ...rest);
  } as typeof proto.getContext;
}
