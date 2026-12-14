// Debug: label floor cells with grid coords and log seats, homes and objects.
import { el } from "../core";
import { layer as filmLayer } from "../overlay";
import { layer, project } from "../puppet";
import type { Segment } from "./index";

export const probe: Segment = {
  build(film, app) {
    film.duration = 1;
    film.at(0, () => {
      const chars = layer();
      const dump = {
        entities: [...chars.entities.values()].map((e) => ({ key: e.key, pos: e.pos, placement: e.placement, mood: e.mood })),
        homes: [...chars.homes.entries()].map(([id, h]) => ({ id, point: h.point, placement: h.placement })),
        objects: app.guild.getState().snapshot?.objects.map((o) => `${o.id} ${o.kind} ${o.gx},${o.gz} r${o.rot}`),
        walkable: [...chars.idleWorld.walkable].sort().join(" "),
        blocked: [...chars.idleWorld.blocked].sort().join(" "),
      };
      console.log(JSON.stringify(dump));
      const root = filmLayer();
      for (let gx = -1; gx <= 12; gx += 1) {
        for (let gz = -1; gz <= 10; gz += 1) {
          const p = project(gx + 0.5, 0, gz + 0.5);
          const tag = el("div", "", root, `${gx},${gz}`);
          tag.style.cssText = `position:absolute;left:${p.x}px;top:${p.y}px;transform:translate(-50%,-50%);font:700 10px monospace;color:#fff;background:rgba(40,20,60,.65);padding:0 2px;border-radius:3px`;
        }
      }
    });
  },
};
