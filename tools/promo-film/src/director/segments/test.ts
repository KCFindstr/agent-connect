// Pipeline check: the campus with a slow zoom and one title.
import { camera } from "../camera";
import { el, ease } from "../core";
import { layer } from "../overlay";
import type { Segment } from "./index";

export const test: Segment = {
  build(film) {
    film.duration = 4;
    camera.move(film, 0.2, 3.2, { cx: 760, cy: 380, s: 1.8 }, ease.inOut);
    film.at(1, () => {
      el("div", "film-test-title", layer(), "Agent Connect! Re: Code");
    });
  },
};
