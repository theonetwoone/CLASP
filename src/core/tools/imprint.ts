import { extname } from "node:path";
import { drawImprint } from "./imprint-renderer";
import { drawSolid } from "./imprint-solid";

// Pure compiler. No browser, script execution, asset fetch or file access here.
// Serialized into the generated artifact too, for edits made by the host page.
export function checkScene(scene: any): void {
  function check(ok: unknown, why: string): asserts ok {
    if (!ok) throw new Error(why);
  }
  function keys(value: any, names: string, label: string) {
    check(value && typeof value === "object" && !Array.isArray(value), label + " must be an object");
    const allowed = new Set(names.split(" "));
    for (const key of Object.keys(value)) check(allowed.has(key), label + " has an unknown property " + key);
  }
  const real = (n: unknown, a: number, b: number) => typeof n === "number" && Number.isFinite(n) && n >= a && n <= b;
  const color = (s: unknown) => typeof s === "string" && /^#[\da-f]{6}$/i.test(s);
  keys(scene, "width height title background grain light layers", "scene");
  const { width, height, layers } = scene;
  check([width,height].every(n => Number.isInteger(n) && real(n,1,8192)) && width*height <= 8388608,
    "Use whole pixel dimensions up to 8192 per side and 8388608 pixels total");
  if ("title" in scene) check(typeof scene.title === "string" && scene.title.length <= 512, "Use a short plain text title");
  if ("background" in scene) check(color(scene.background) || scene.background === "transparent", "Choose #rrggbb or transparent for background");
  if ("grain" in scene) check(real(scene.grain,0,1), "grain must be 0 to 1");
  if ("light" in scene) check(real(scene.light,-36000,36000), "Use degrees for light");
  check(Array.isArray(layers) && layers.length > 0 && layers.length <= 512, "Supply 1 to 512 layers");
  const extras: Record<string,string> = {rect:"radius", ellipse:"", path:"d", text:"text font", solid:"profile yaw pitch roll"};
  let area = 0;
  layers.forEach((l: any, i: number) => {
    const id = "layers[" + i + "] ";
    check(typeof l?.type === "string" && Object.hasOwn(extras,l.type), id + "needs type rect, ellipse, path, text or solid");
    keys(l, "type x y w h fill rotate opacity material depth rough texture " + (l.type === "solid" ? "" : "bevel ") + extras[l.type], id.trim());
    check(real(l.x,-65536,65536) && real(l.y,-65536,65536) && real(l.w,0.01,16384) && real(l.h,0.01,16384), id + "needs x,y and positive w,h");
    check(color(l.fill), id + "needs fill #rrggbb");
    const solid = l.type === "solid";
    const choices = solid ? ["chrome","satin","rubber"] : ["chrome","satin","rubber","glass","glow","paper","ink"];
    if ("material" in l) check(choices.includes(l.material), id + "choose " + choices.join(", "));
    for (const k of ["opacity","texture","rough"]) if (k in l) check(real(l[k],0,1), id+k+" must be 0 to 1");
    for (const k of ["rotate","yaw","pitch","roll"]) if (k in l) check(real(l[k],-36000,36000), id+k+" must be degrees");
    for (const k of ["radius","bevel","depth"]) if (k in l) check(real(l[k],0,k==="radius"?16384:512), id+k+" is outside the pixel range");
    const rot = (l.rotate ?? 0)*Math.PI/180;
    const c = Math.abs(Math.cos(rot)), s = Math.abs(Math.sin(rot));
    area += solid ? l.w*l.h : Math.min(width,l.w*c+l.h*s)*Math.min(height,l.w*s+l.h*c);
    check(area <= 134217728, id + "reduce the number or resolution of overlapping layers");
    if (l.type === "path") check(typeof l.d === "string" && l.d.length <= 65536 && /^\s*[Mm][MmZzLlHhVvCcSsQqTtAa0-9eE+.,\s-]+$/.test(l.d) && /\d/.test(l.d), id + "needs local SVG path data d");
    if (l.type === "text") {
      check(typeof l.text === "string" && l.text.trim() && l.text.length <= 2048, id + "needs nonempty text");
      if ("font" in l) check(typeof l.font === "string" && l.font.length <= 256, id + "needs a CSS font string");
    }
    if (solid) {
      check(l.w<=4096 && l.h<=4096 && l.w*l.h<=8388608, id + "reduce projection size");
      check(Array.isArray(l.profile) && real(l.profile.length,2,256) && l.profile.every((p:any) =>
        Array.isArray(p) && p.length===2 && real(p[0],0,1e6) && real(p[1],-1e6,1e6)) &&
        l.profile.some((p:number[])=>p[0]>0) && l.profile.some((p:number[])=>p[1]!==l.profile[0][1]),
        id + "needs 2 to 256 [nonnegative radius, height] pairs with nonzero radius and height span");
    }
  });
}

function makeMount(scene: any, checkScene: typeof import("./imprint").checkScene, drawImprint: typeof import("./imprint-renderer").drawImprint,
                   drawSolid: typeof import("./imprint-solid").drawSolid) {
  return function mount(canvas: any, source: any = scene) {
    const surfaces = {};
    function draw(patch: any = {}) {
      const { rough, ...rest } = patch;
      const scene = { ...source, ...rest };
      if (rough !== undefined) scene.layers = scene.layers.map((l:any) => ({...l,rough}));
      checkScene(scene);
      if (canvas.width !== scene.width) canvas.width = scene.width;
      if (canvas.height !== scene.height) canvas.height = scene.height;
      if (scene.title) canvas.setAttribute?.("aria-label", scene.title);
      drawImprint(canvas,scene,surfaces,drawSolid);
    }
    draw();
    return {draw, scene:source};
  };
}

export function compileImprint(content: string, dest: string): string {
  const ext = extname(dest).toLowerCase();
  if (![".html",".js",".mjs"].includes(ext)) throw new Error("Choose .html, .js or .mjs");
  const scene = JSON.parse(content);
  checkScene(scene);
  const json = JSON.stringify(scene,null,2).replace(/</g,"\\u003c");
  // Closure-free functions. Do not rely on TS's generated CommonJS import names.
  const body = [
    '"use strict";', 'const scene = '+json+';',
    checkScene.toString(), drawImprint.toString(), drawSolid.toString(),
    "const mount = (" + makeMount.toString() + ")(scene,checkScene,drawImprint,drawSolid);",
  ].join("\n\n");
  if (ext === ".mjs") return body+"\nexport { scene, mount };\n";
  const js = "(()=>{\n"+body+"\nglobalThis.Imprint = { scene, mount };\n})();\n";
  if (ext === ".js") return js;
  const title = String(scene.title || "Imprint").replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;");
  return '<!doctype html>\n<meta charset="utf-8">\n<meta name="viewport" content="width=device-width, initial-scale=1">\n<title>'+title+
    '</title>\n<style>body{margin:0}canvas{display:block;width:100%;height:auto}</style>\n'+
    '<canvas role="img" width="'+scene.width+'" height="'+scene.height+'">'+title+'</canvas>\n<script>\n'+js+
    'const canvas = document.querySelector("canvas");\n'+
    'function showRenderError(error) {\n'+
    '  const notice = document.createElement("p");\n'+
    '  notice.setAttribute("role","alert");\n'+
    '  notice.style.cssText = "margin:0;padding:1.5rem;background:#fff;color:#161616;font:16px/1.5 system-ui;overflow-wrap:anywhere";\n'+
    '  notice.textContent = "This artwork could not be displayed." + (Imprint.scene.layers.some(layer => layer.type === "solid")\n'+
    '    ? " Its 3D layers require WebGL2. Try reloading in a browser with WebGL2 support." : " Try reloading the page.");\n'+
    '  canvas.replaceWith(notice);\n'+
    '  console.error(error);\n'+
    '}\n'+
    'let artwork;\n'+
    'try {\n'+
    '  artwork = Imprint.mount(canvas);\n'+
    '  if(document.fonts?.status==="loading") document.fonts.ready.then(()=>artwork.draw()).catch(showRenderError);\n'+
    '} catch(error) { showRenderError(error); }\n</script>\n';
}

export const imprintGuide = [
  "Imprint makes custom artwork in a project from JSON. Use it when material, form or lettering serves this task. Keep controls, live text and navigation in the DOM. No network, asset provider, server or dependency.",
  "Start from what must be recognized at the actual display size. Observe the reference's silhouette, negative space, aspect, light source, surface response and depth order. Separate what to borrow from what the user wants changed. Translate observations into geometry and relationships. Invent the subject and composition for this brief. Skip effects that do not support it.",
  "Call write_file with format=imprint, path and content (a JSON string). Use mode=create or replace. A .html file opens standalone. A .js file exposes Imprint.mount(canvas). A .mjs file exports {mount,scene}. Compose your own page around the graphic. Mount once after fonts load. The returned object has .scene and .draw({light,rough,layers}) with optional overrides of the initial scene. Redraw on meaningful changes, cache for motion and animate transforms separately. Use canvas.toBlob for a raster export.",
  "Scene {width,height,title?,background?,light?,grain?,layers:[...]}. Use whole pixels, #rrggbb background or transparent, grain 0..1. Light in degrees points toward the source (0 right, 90 down, 225 upper left). Layer order is back to front.",
  "Layer {type,x,y,w,h,fill,material?,depth?,bevel?,rotate?,opacity?,rough?,texture?}. Top left x,y and positive w,h in scene pixels, fill #rrggbb, rotate degrees around center. depth and bevel in px, opacity/texture/rough in 0..1. Materials ink (default), paper, glass, chrome, satin, rubber, glow. Glass bends earlier layers, so put detail behind it. Use depth for contact shadows, adjust bevel for edge highlights, use texture at final scale.",
  "Types rect (optional radius), ellipse, path (d is SVG path data in local pixels from the box origin), text (text plus optional CSS font, ink fitted into the box), solid (WebGL2, chrome/satin (default)/rubber, no bevel, optional pitch/yaw/roll degrees, profile of 2..256 [radius,height] points from bottom to top, height up, radius nonnegative. Return to the first point for a ring).",
  "Inspect the actual render in the page at target sizes. Check contours, occlusion, lighting, focus, legibility, overflow and interaction. Compare against the requested properties and adjust the specific layer. A successful write proves only that the file was saved."
].join("\n");
