import { SITE } from "../config.ts";

const root = document.documentElement;
const calm = matchMedia("(prefers-reduced-motion: reduce)");
const all = <T extends Element = HTMLElement>(sel: string, from: ParentNode = document): T[] => [...from.querySelectorAll<T>(sel)];
const one = <T extends Element = HTMLElement>(sel: string, from: ParentNode = document): T | null => from.querySelector<T>(sel);

/* ── Entrance: two oak doors swing open once per visit ─────────── */

function openDoors(): void {
  const KEY = "acr.door";
  let seen = true;
  try {
    seen = sessionStorage.getItem(KEY) !== null;
    sessionStorage.setItem(KEY, "1");
  } catch {
    // Storage is blocked: skip the entrance instead of replaying it on every page.
  }
  if (seen || calm.matches || location.hash !== "" || scrollY > 40) {
    root.classList.add("entered");
    return;
  }
  const doors = document.createElement("div");
  doors.className = "doors";
  doors.setAttribute("aria-hidden", "true");
  doors.innerHTML = '<div class="door door-l"><i></i></div><div class="door door-r"><i></i></div><div class="door-star"></div>';
  document.body.append(doors);
  let started = false;
  const open = (): void => {
    if (started) return;
    started = true;
    doors.classList.add("open");
    root.classList.add("entered");
    setTimeout(() => doors.remove(), 1300);
  };
  const art = all<HTMLImageElement>(".kv img, .party img").map((i) => i.decode().catch(() => undefined));
  const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
  void Promise.all([Promise.race([Promise.all(art), wait(2400)]), wait(550)]).then(open);
  for (const type of ["pointerdown", "keydown", "wheel"] as const) addEventListener(type, open, { once: true, passive: true });
}

/* ── Key visual parallax ───────────────────────────────────────── */

function parallax(): void {
  const hero = one("[data-hero]");
  if (!hero || calm.matches) return;
  let tx = 0, x = 0, frame = 0;
  const draw = (): void => {
    x += (tx - x) * 0.08;
    hero.style.setProperty("--px", x.toFixed(4));
    hero.style.setProperty("--sy", Math.min(scrollY / hero.offsetHeight, 1).toFixed(4));
    frame = Math.abs(tx - x) > 0.002 ? requestAnimationFrame(draw) : 0;
  };
  const queue = (): void => {
    if (frame === 0 && scrollY < hero.offsetHeight) frame = requestAnimationFrame(draw);
  };
  if (matchMedia("(pointer: fine)").matches) {
    hero.addEventListener("pointermove", (e) => {
      tx = (e.clientX / innerWidth) * 2 - 1;
      queue();
    });
  }
  addEventListener("scroll", queue, { passive: true });
}

/* ── Navigation ────────────────────────────────────────────────── */

function navigation(): void {
  const nav = one("[data-nav]");
  const toggle = one<HTMLButtonElement>("[data-nav-toggle]");
  if (!nav || !toggle) return;
  const set = (open: boolean): void => {
    nav.classList.toggle("is-open", open);
    toggle.setAttribute("aria-expanded", String(open));
    toggle.textContent = (open ? toggle.dataset["close"] : toggle.dataset["open"]) ?? "";
  };
  toggle.addEventListener("click", () => set(!nav.classList.contains("is-open")));
  nav.addEventListener("click", (e) => {
    if (e.target instanceof Element && e.target.closest("a")) set(false);
  });
  document.addEventListener("pointerdown", (e) => {
    if (nav.classList.contains("is-open") && e.target instanceof Node && !nav.contains(e.target)) set(false);
  });
  nav.addEventListener("focusout", (e) => {
    if (e.relatedTarget instanceof Node && !nav.contains(e.relatedTarget)) set(false);
  });
  addEventListener("keydown", (e) => {
    if (e.key === "Escape" && nav.classList.contains("is-open")) {
      set(false);
      toggle.focus();
    }
  });
  const links = all<HTMLAnchorElement>('.nav-list a[href^="#"]');
  const sections = all("main > section");
  let active = "";
  const highlight = (): void => {
    const line = Math.max(80, innerHeight * 0.25);
    const id = sections.find((s) => s.getBoundingClientRect().bottom > line)?.id;
    if (!id || active === id) return;
    active = id;
    nav.classList.toggle("is-stuck", id !== "top");
    for (const a of links) {
      if (a.hash === `#${id}`) a.setAttribute("aria-current", "location");
      else a.removeAttribute("aria-current");
    }
  };
  addEventListener("scroll", highlight, { passive: true });
  addEventListener("resize", highlight);
  highlight();
}

/* ── Tab lists: arrow keys, Home and End ───────────────────────── */

function tabs(list: Element, pick: (tab: HTMLElement) => void): void {
  const items = all('[role="tab"]', list);
  const go = (tab: HTMLElement, focus: boolean): void => {
    for (const t of items) {
      t.setAttribute("aria-selected", String(t === tab));
      t.tabIndex = t === tab ? 0 : -1;
    }
    if (focus) tab.focus();
    if (list.scrollWidth > list.clientWidth) {
      list.scrollTo({ left: tab.offsetLeft - (list.clientWidth - tab.offsetWidth) / 2, behavior: calm.matches ? "auto" : "smooth" });
    }
    pick(tab);
  };
  for (const [i, tab] of items.entries()) {
    tab.addEventListener("click", () => go(tab, false));
    tab.addEventListener("keydown", (e) => {
      const step: Record<string, number> = { ArrowRight: i + 1, ArrowDown: i + 1, ArrowLeft: i - 1, ArrowUp: i - 1, Home: 0, End: items.length - 1 };
      const to = step[e.key];
      const next = to === undefined ? undefined : items.at(to % items.length);
      if (!next) return;
      e.preventDefault();
      go(next, true);
    });
  }
}

function show(panels: HTMLElement[], active: (panel: HTMLElement) => boolean): void {
  for (const p of panels) p.toggleAttribute("data-active", active(p));
}

function gallery(): void {
  // Use the image URL Vite emitted, including its production content hash.
  for (const link of all<HTMLAnchorElement>("a.full-shot")) {
    const image = one<HTMLImageElement>("img", link);
    if (image) link.href = image.src;
  }
  const list = one(".gallery-tabs");
  if (!list) return;
  const panels = all(".picture");
  tabs(list, (tab) => show(panels, (panel) => panel.id === tab.getAttribute("aria-controls")));
}

/* ── Companions ────────────────────────────────────────────────── */

function companions(): void {
  const section = one("[data-cast]");
  const picker = section && one(".picker", section);
  if (!section || !picker) return;
  const panels = all("[data-profile]", section);
  tabs(picker, (tab) => {
    const id = tab.dataset["pick"] ?? "";
    section.dataset["cast"] = id;
    show(panels, (p) => p.dataset["profile"] === id);
  });
  for (const link of all<HTMLAnchorElement>("[data-char]")) {
    link.addEventListener("click", () => one(`[data-pick="${link.dataset["char"] ?? ""}"]`, picker)?.click());
  }
  for (const panel of panels) {
    const quote = one("[data-lines]", panel);
    const text = quote && one("p", quote);
    if (!quote || !text) continue;
    const lines = JSON.parse(quote.dataset["lines"] ?? "[]") as string[];
    let at = 0;
    const poke = (): void => {
      at = (at + 1) % lines.length;
      text.textContent = lines[at] ?? "";
      if (calm.matches) return;
      one("img", panel)?.animate(
        [{ transform: "none" }, { transform: "scale(1.04, .95)" }, { transform: "translateY(-3%) scale(.98, 1.03)" }, { transform: "none" }],
        { duration: 420, easing: "cubic-bezier(.34,1.56,.64,1)" },
      );
      quote.animate([{ transform: "scale(.96)" }, { transform: "none" }], { duration: 260, easing: "cubic-bezier(.34,1.56,.64,1)" });
    };
    for (const b of all("[data-poke]", panel)) b.addEventListener("click", poke);
  }
}

/* ── Guildhouse theme and time ─────────────────────────────────── */

function world(): void {
  const section = one("#world");
  if (!section) return;
  const wire = (attr: "theme" | "time"): void => {
    const buttons = all(`[data-set-${attr}]`, section);
    for (const b of buttons) {
      b.addEventListener("click", () => {
        section.dataset[attr] = b.getAttribute(`data-set-${attr}`) ?? "";
        for (const other of buttons) other.setAttribute("aria-pressed", String(other === b));
      });
    }
  };
  wire("theme");
  wire("time");
}

function facilities(): void {
  const map = one(".map");
  if (!map) return;
  const panels = all("[data-plan]");
  tabs(map, (tab) => {
    show(panels, (p) => p.dataset["plan"] === tab.dataset["facility"]);
    one("[data-plan][data-active]")?.scrollIntoView({ block: "nearest", behavior: calm.matches ? "auto" : "smooth" });
  });
}

/* ── PV and copy buttons ───────────────────────────────────────── */

function pv(): void {
  const screen = one("[data-screen]");
  const button = screen && one(".pv-play", screen);
  if (!screen || !button) return;
  button.addEventListener("click", () => {
    if (SITE.pv.kind === "video") {
      const video = document.createElement("video");
      Object.assign(video, { src: button.dataset["pvVideo"] ?? "", controls: true, playsInline: true });
      screen.replaceChildren(video);
      video.focus();
      void video.play().catch(() => undefined);
    } else if (SITE.pv.kind === "embed") {
      const frame = document.createElement("iframe");
      frame.src = button.dataset["pvEmbed"] ?? "";
      frame.title = button.dataset["title"] ?? "";
      frame.allow = "autoplay; fullscreen; picture-in-picture";
      frame.allowFullscreen = true;
      screen.replaceChildren(frame);
      frame.focus();
    }
  });
}

function copyButtons(): void {
  for (const b of all("[data-copy]")) {
    const label = b.textContent ?? "";
    let reset = 0;
    const copy = async (): Promise<void> => {
      try {
        // On plain http `navigator.clipboard` is undefined, so this throws and lands in the fallback too.
        await navigator.clipboard.writeText(b.dataset["copy"] ?? "");
        b.textContent = b.dataset["done"] ?? label;
        clearTimeout(reset);
        reset = window.setTimeout(() => (b.textContent = label), 1600);
      } catch {
        // Clipboard refused: select the command so Ctrl+C works.
        const code = b.parentElement && one("code", b.parentElement);
        if (code) getSelection()?.selectAllChildren(code);
      }
    };
    b.addEventListener("click", () => {
      void copy();
    });
  }
}

openDoors();
parallax();
navigation();
gallery();
companions();
world();
facilities();
pv();
copyButtons();
