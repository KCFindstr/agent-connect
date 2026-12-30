/** Turns the copy into static HTML at build time, once per language. No client framework. */
import { SITE } from "../config.ts";
import {
  CAST, CAST_UI, GALLERY, FACILITIES, FACILITIES_UI, FOOTER, JOIN, LICENCES, NEWS, NOT_FOUND, PV, UI, WORLD,
  type Character, type Facility, type Lang, type Text, type Visual,
} from "./content.ts";

const ASSETS = "/src/assets";
const esc = (s: string): string => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const homeOf = (lang: Lang): string => (lang === "zh" ? "/" : "/en/");
const licencesOf = (lang: Lang): string => `${homeOf(lang)}licenses/`;
const external = (lang: Lang, href: string, inner: string, cls = ""): string =>
  `<a href="${esc(href)}" target="_blank" rel="noopener"${cls ? ` class="${cls}"` : ""}>${inner}<span class="sr">${esc(UI.external[lang])}</span></a>`;

interface ImgOptions { alt: string; w: number; h: number; cls?: string; eager?: boolean; srcset?: string; sizes?: string }
function img(src: string, o: ImgOptions): string {
  const extra = [
    o.cls ? ` class="${o.cls}"` : "",
    o.srcset ? ` srcset="${o.srcset}" sizes="${o.sizes ?? "100vw"}"` : "",
    o.eager ? ' fetchpriority="high"' : ' loading="lazy"',
  ].join("");
  return `<img src="${ASSETS}/${src}" alt="${esc(o.alt)}" width="${o.w}" height="${o.h}" decoding="async" draggable="false"${extra}>`;
}

const CHAR_SIZE: Record<Character["id"], readonly [number, number]> = {
  claude: [958, 1473], gpt: [1020, 1473], gemini: [1021, 1516], grok: [1013, 1523], deepseek: [944, 1528],
};
function charArt(id: Character["id"], alt: string, sizes: string, cls: string, eager = false): string {
  const [w, h] = CHAR_SIZE[id];
  return img(`chars/${id}.webp`, { alt, w, h, cls, eager, srcset: `${ASSETS}/chars/${id}-sm.webp 520w, ${ASSETS}/chars/${id}.webp ${w}w`, sizes });
}

export function renderPage(lang: Lang, logoSvg: string): string {
  const x = (text: Text): string => esc(text[lang]);
  const ext = (href: string, inner: string, cls = ""): string => external(lang, href, inner, cls);
  const heading = (id: string, text: Text): string => `<h2 class="title" id="${id}-title"><span>${x(text)}</span></h2>`;
  const other: Lang = lang === "zh" ? "en" : "zh";

  const nav = `
<a class="skip" href="#main">${x(UI.skip)}</a>
<header class="nav" data-nav>
  <a class="nav-crest" href="#top" aria-label="Agent Connect! Re: Code">${img("icons/shield.webp", { alt: "", w: 160, h: 174, eager: true })}<span>Agent Connect!</span></a>
  <button class="nav-toggle" type="button" aria-expanded="false" aria-controls="nav-list" data-nav-toggle data-open="${x(UI.menu)}" data-close="${x(UI.close)}">${x(UI.menu)}</button>
  <nav id="nav-list" class="nav-list">
    ${UI.nav.map((n) => `<a href="#${n.id}">${x(n.label)}</a>`).join("")}
    <a href="${SITE.links.docs[lang]}">${x(UI.docs)}</a>
    <a class="nav-lang" href="${homeOf(other)}" hreflang="${other === "zh" ? "zh-CN" : "en"}" lang="${other === "zh" ? "zh-CN" : "en"}" aria-label="${x(UI.langSwitchLabel)}">${x(UI.langSwitch)}</a>
    <a class="nav-join" href="#join">${x(UI.join)}</a>
  </nav>
</header>`;

  const cast: readonly Character["id"][] = ["gpt", "claude", "gemini", "grok", "deepseek"];
  const nameOf = (id: Character["id"]): Text => CAST.find((c) => c.id === id)?.name ?? { zh: id, en: id };
  const hero = `
<section class="hero" id="top" data-hero>
  <div class="kv" aria-hidden="true">
    ${img("kv/sky.webp", { alt: "", w: 1819, h: 1024, cls: "kv-sky", eager: true })}
    ${img("kv/hall.webp", { alt: "", w: 1819, h: 1024, cls: "kv-hall", eager: true })}
    <div class="petals">${"<i></i>".repeat(12)}</div>
  </div>
  <h1 class="logo">${logoSvg}</h1>
  <a class="logo-tag" href="#news"><b>Ver ${SITE.version}</b>${x(UI.badge)}</a>
  <div class="party">
    ${cast.map((id) => `<a class="party-${id}" href="#cast" data-char="${id}" aria-label="${x(nameOf(id))}">${charArt(id, "", "(max-width: 700px) 46vw, 26vw", "", true)}</a>`).join("\n    ")}
  </div>
  <div class="dock">
    <p><strong>${x(UI.tagline)}</strong><span>${x(UI.subline)}</span></p>
    <div class="dock-actions">
      <a class="btn btn-rose" href="#join">${x(UI.join)}</a>
      <a class="btn btn-sky" href="#gallery">${x(UI.seeGallery)}</a>
    </div>
  </div>
</section>`;

  const shot = (name: string, alt: Text): string => {
    const path = `shots/${name}-${lang}.webp`;
    return `<a class="full-shot" target="_blank" rel="noopener">${img(path, { alt: alt[lang], w: 1200, h: 750 })}<span class="sr">${x(UI.external)}</span></a>`;
  };
  const gallery = `
<section class="gallery" id="gallery" aria-labelledby="gallery-title">
  <div class="wrap">
    ${heading("gallery", GALLERY.heading)}
    <p class="lede">${x(GALLERY.caption)}<span class="gallery-hint">${x(GALLERY.hint)}</span></p>
    <div class="gallery-tabs" role="tablist" aria-labelledby="gallery-title">
      ${GALLERY.pictures.map((pic, i) => `<button type="button" role="tab" id="photo-${pic.id}" aria-controls="picture-${pic.id}" aria-selected="${i === 0}" tabindex="${i === 0 ? 0 : -1}">${x(pic.tab)}</button>`).join("")}
    </div>
    ${GALLERY.pictures.map((pic, i) => `<figure id="picture-${pic.id}" class="picture" role="tabpanel" aria-labelledby="photo-${pic.id}"${i === 0 ? ' data-active=""' : ""}>
      ${shot(pic.id, pic.alt)}
      <figcaption>${x(pic.body)}</figcaption>
    </figure>`).join("")}
  </div>
</section>`;

  const news = `
<section class="news" id="news" aria-labelledby="news-title">
  <div class="wrap">
    ${heading("news", NEWS.heading)}
    <div class="board">
      <article class="note note-lead">
        <div class="note-art" aria-hidden="true">${charArt("grok", "", "240px", "")}${charArt("deepseek", "", "240px", "")}</div>
        <div class="note-text">
          <p class="note-date"><b>${SITE.version}</b><time datetime="${SITE.releaseDate}">${SITE.releaseDate}</time></p>
          <h3>${x(NEWS.lead.title)}</h3>
          <p>${x(NEWS.lead.body)}</p>
          <ul>${NEWS.lead.items.map((i) => `<li>${x(i)}</li>`).join("")}</ul>
          ${ext(SITE.links.changelog, x(NEWS.more), "link")}
        </div>
      </article>
      <div class="note-side">
        ${NEWS.notes.map((n) => `<article class="note"><p class="note-date">${x(n.date)}</p><h3>${x(n.title)}</h3><p>${x(n.body)}</p></article>`).join("\n        ")}
        <div class="board-props" aria-hidden="true">${img("sprites/plant.webp", { alt: "", w: 360, h: 463 })}${img("sprites/cat.webp", { alt: "", w: 293, h: 458 })}</div>
      </div>
    </div>
  </div>
</section>`;

  const profile = (c: Character, i: number): string => `
    <article class="profile" id="char-${c.id}" data-profile="${c.id}" role="tabpanel" aria-labelledby="tab-${c.id}"${i === 0 ? ' data-active=""' : ""}>
      <p class="profile-latin" style="--len:${c.latin.length}" aria-hidden="true">${esc(c.latin)}</p>
      <div class="profile-art">
        <button type="button" data-poke aria-label="${x(CAST_UI.poke)} ${x(c.name)}">${charArt(c.id, `${c.name[lang]} (${c.latin})`, "(max-width: 900px) 80vw, 44vw", "")}</button>
      </div>
      <div class="profile-text">
        <p class="profile-title">${x(c.title)}${c.isNew ? `<em>${x(CAST_UI.isNew)}</em>` : ""}</p>
        <h3>${x(c.name)}</h3>
        <blockquote data-lines="${esc(JSON.stringify(c.lines.map((l) => l[lang])))}"><p aria-live="polite">${x(c.lines[0] ?? { zh: "", en: "" })}</p><button type="button" class="poke" data-poke>${x(CAST_UI.poke)}</button></blockquote>
        <p class="profile-intro">${x(c.intro)}</p>
        <dl><div><dt>${x(c.baseLabel)}</dt><dd>${x(c.base)}</dd></div><div><dt>${x(CAST_UI.craft)}</dt><dd>${x(c.craft)}</dd></div></dl>
      </div>
    </article>`;
  const companions = `
<section class="cast" id="cast" aria-labelledby="cast-title" data-cast="${CAST[0]?.id ?? ""}">
  <div class="cast-bg" aria-hidden="true"></div>
  <div class="wrap">
    ${heading("cast", CAST_UI.heading)}
    <div class="profiles">${CAST.map(profile).join("")}</div>
    <div class="picker" role="tablist" aria-label="${x(CAST_UI.select)}">
      ${CAST.map((c, i) => `<button type="button" role="tab" id="tab-${c.id}" data-pick="${c.id}" aria-controls="char-${c.id}" aria-selected="${i === 0}" tabindex="${i === 0 ? 0 : -1}">${img(`portraits/${c.id}.webp`, { alt: "", w: 256, h: 256 })}<span>${x(c.name).replace(/-chan$/, "")}</span>${c.isNew ? `<em>${x(CAST_UI.isNew)}</em>` : ""}</button>`).join("\n      ")}
    </div>
  </div>
</section>`;

  const world = `
<section class="world" id="world" aria-labelledby="world-title" data-theme="fantasy" data-time="day">
  <div class="wrap">
    ${heading("world", WORLD.heading)}
    <p class="lede">${x(WORLD.body)}</p>
    <div class="world-controls">
      <div class="seg" role="group" aria-label="${x(WORLD.themeLabel)}">${WORLD.themes.map((w, i) => `<button type="button" data-set-theme="${w.id}" aria-pressed="${i === 0}">${x(w.name)}</button>`).join("")}</div>
      <div class="seg seg-time" role="group" aria-label="${x(WORLD.timeLabel)}"><button type="button" data-set-time="day" aria-pressed="true">${x(WORLD.day)}</button><button type="button" data-set-time="night" aria-pressed="false">${x(WORLD.night)}</button></div>
    </div>
    <div class="room">
      ${WORLD.themes.flatMap((w) => (["day", "night"] as const).map((time) => img(`scenes/${w.id}-${time}-${lang}.webp`, { alt: `${w.name[lang]} (${WORLD[time][lang]})`, w: 1840, h: 1087, cls: `room-img room-${w.id}-${time}` }))).join("\n      ")}
    </div>
    <div class="world-lines">${WORLD.themes.map((w) => `<p data-line="${w.id}">${x(w.line)}<small>${x(WORLD.caption)}</small></p>`).join("")}</div>
  </div>
</section>`;

  const visual = (v: Visual): string => {
    switch (v.kind) {
      case "shot":
        return `<figure class="v-shot">${shot(v.name, v.alt)}</figure>`;
      case "phones":
        return `<figure class="v-phones">${img(`shots/phone-${lang}.webp`, { alt: v.alt[lang], w: 520, h: 1040 })}${img(`shots/phone2-${lang}.webp`, { alt: "", w: 520, h: 1040 })}</figure>`;
      case "sprites":
        return `<ul class="v-sprites">${v.items.map((s) => `<li>${img(`sprites/${s.src}.webp`, { alt: "", w: 360, h: 420 })}<span>${x(s.label)}</span></li>`).join("")}</ul>`;
      case "treats":
        return `<ul class="v-treats">${v.items.map((s) => `<li>${img(`icons/${s.icon}.webp`, { alt: "", w: 160, h: 170 })}<span>${x(s.label)}</span>${s.price ? `<b>${img("icons/coin.webp", { alt: lang === "zh" ? "金币" : "coins", w: 160, h: 166 })}${s.price}</b>` : ""}</li>`).join("")}</ul>`;
      case "wakes":
        return `<ul class="v-wakes">${v.items.map((s) => `<li><code>${esc(s.code)}</code><span>${x(s.label)}</span></li>`).join("")}</ul>`;

    }
  };
  const node = (f: Facility, i: number): string =>
    `<button type="button" role="tab" class="node" id="node-${f.id}" data-facility="${f.id}" aria-controls="fac-${f.id}" aria-selected="${i === 0}" tabindex="${i === 0 ? 0 : -1}" style="--x:${f.x}%;--y:${f.y}%"><span class="node-iso">${img(`sprites/tile-${f.tile}.webp`, { alt: "", w: 360, h: 190, cls: "node-tile" })}${img(`sprites/${f.sprite}.webp`, { alt: "", w: 360, h: 460, cls: "node-sprite" })}</span><span class="node-name">${x(f.mapLabel ?? f.name)}${f.isNew ? `<em>${x(FACILITIES_UI.isNew)}</em>` : ""}</span></button>`;
  const route = `M${FACILITIES.map((f) => `${f.x * 10} ${(f.y * 5.6).toFixed(0)}`).join(" L")}`;
  const facilities = `
<section class="facilities" id="facilities" aria-labelledby="facilities-title">
  <div class="wrap">
    ${heading("facilities", FACILITIES_UI.heading)}
    <p class="lede">${x(FACILITIES_UI.body)}</p>
    <div class="tour">
      <div class="map" role="tablist" aria-label="${x(FACILITIES_UI.heading)}">
        <svg class="map-route" viewBox="0 0 1000 560" preserveAspectRatio="none" aria-hidden="true"><path d="${route}"/></svg>
        ${FACILITIES.map(node).join("\n        ")}
      </div>
      <div class="plans">
        ${FACILITIES.map((f, i) => `<article class="plan" id="fac-${f.id}" role="tabpanel" aria-labelledby="node-${f.id}" data-plan="${f.id}"${i === 0 ? ' data-active=""' : ""}><div class="plan-visual">${visual(f.visual)}</div><div class="plan-text"><h3>${x(f.name)}</h3><p>${x(f.body)}</p><ul class="facts">${f.facts.map((k) => `<li>${x(k)}</li>`).join("")}</ul></div></article>`).join("\n        ")}
      </div>
    </div>
  </div>
</section>`;

  const poster = (inner: string): string =>
    `<div class="pv-poster">${img("kv/sky.webp", { alt: "", w: 1819, h: 1024, cls: "pv-sky" })}${charArt("grok", "", "30vw", "pv-a")}${charArt("deepseek", "", "30vw", "pv-b")}${inner}</div>`;
  const pvBody = (): string => {
    switch (SITE.pv.kind) {
      case "none":
        return "";
      case "video":
        return poster(`<button type="button" class="pv-play" data-pv-video="${esc(SITE.pv.src)}">${x(PV.play)}</button>`);
      case "embed":
        return poster(`<button type="button" class="pv-play" data-pv-embed="${esc(SITE.pv.src)}" data-title="${x(PV.frameTitle)}">${x(PV.play)}</button>`);
    }
  };
  const pv = SITE.pv.kind === "none" ? "" : `
<section class="pv" id="pv" aria-labelledby="pv-title">
  <div class="wrap">
    ${heading("pv", PV.heading)}
    <div class="stage"><div class="screen" data-screen>${pvBody()}</div></div>
  </div>
</section>`;

  const join = `
<section class="join" id="join" aria-labelledby="join-title">
  <div class="wrap">
    ${heading("join", JOIN.heading)}
    <div class="form">
      <div class="form-main">
        <ol class="steps">${JOIN.steps.map((s) => `<li><h3>${x(s.title)}</h3><p>${x(s.body)}</p></li>`).join("")}</ol>
        <div class="seal">
          ${ext(SITE.links.releases, x(JOIN.download), "btn btn-rose btn-big")}
          <p>${x(JOIN.platforms)}</p>
        </div>
        <p class="alpha">${x(JOIN.alpha)}</p>
        <p class="fine">${x(JOIN.unsigned)}</p>
      </div>
      <div class="roster">
        <h3>${x(JOIN.rosterHeading)}</h3>
        <ul>${JOIN.roster.map((r) => `<li>${img(`portraits/${r.char}.webp`, { alt: "", w: 256, h: 256 })}<div><b>${r.url === null ? esc(r.name) : ext(r.url, esc(r.name))}</b><code aria-label="${x(JOIN.rosterCommand)}">${esc(r.command)}</code></div><button type="button" class="copy" data-copy="${esc(r.command)}" data-done="${x(JOIN.copied)}">${x(JOIN.copy)}</button></li>`).join("")}</ul>
        <details><summary>${x(JOIN.source)}</summary><p>${x(JOIN.sourceBody)}</p><pre><code>${JOIN.sourceCommands.map(esc).join("\n")}</code></pre></details>
        <p class="links"><a class="link" href="${SITE.links.docs[lang]}">${x(JOIN.docs)}</a>${ext(SITE.links.repo, x(JOIN.repo), "link")}${ext(SITE.links.issues, x(JOIN.issues), "link")}</p>
      </div>
    </div>
  </div>
</section>`;

  const footer = `
<footer class="footer">
  <div class="wrap">
    <p>${x(FOOTER.disclaimer)}</p>
    <p class="footer-end"><a href="${licencesOf(lang)}">${x(FOOTER.licences)}</a><a href="#top">${x(FOOTER.top)}</a><span>Agent Connect! Re: Code ${SITE.version}</span></p>
  </div>
</footer>`;

  return `${nav}\n<main id="main">${hero}${news}${companions}${world}${gallery}${facilities}${pv}${join}\n</main>${footer}`;
}

export function renderLicences(lang: Lang): string {
  const x = (text: Text): string => esc(text[lang]);
  const other: Lang = lang === "zh" ? "en" : "zh";
  const section = (s: (typeof LICENCES.sections)[number]): string =>
    `<section><h2>${x(s.heading)}</h2><ul>${s.items.map((parts) => `<li>${parts.map((p) => ("href" in p && p.href !== undefined ? external(lang, p.href, x(p.text)) : x(p.text))).join("")}</li>`).join("")}</ul></section>`;
  return `<main class="legal"><div class="legal-paper">
  <p class="legal-nav"><a href="${homeOf(lang)}">${x(LICENCES.back)}</a><a href="${licencesOf(other)}" hreflang="${other === "zh" ? "zh-CN" : "en"}" lang="${other === "zh" ? "zh-CN" : "en"}" aria-label="${x(UI.langSwitchLabel)}">${x(UI.langSwitch)}</a></p>
  <h1>${x(LICENCES.title)}</h1>
  ${LICENCES.sections.map(section).join("\n  ")}
  <p class="links"><a class="link" href="/licenses.txt">${x(LICENCES.fullTexts)}</a>${external(lang, SITE.links.notice, x(LICENCES.notice), "link")}</p>
</div></main>`;
}

export type Page = "home" | "licences";
export function renderHead(lang: Lang, page: Page = "home"): string {
  const pathOf = page === "home" ? homeOf : licencesOf;
  const url = `${SITE.url}${pathOf(lang)}`;
  const title = page === "home" ? esc(UI.title[lang]) : `${esc(LICENCES.title[lang])} | Agent Connect! Re: Code`;
  const description = esc(UI.description[lang]);
  return `<title>${title}</title>
<meta name="description" content="${description}">
<link rel="canonical" href="${url}">
<link rel="alternate" hreflang="zh-CN" href="${SITE.url}${pathOf("zh")}">
<link rel="alternate" hreflang="en" href="${SITE.url}${pathOf("en")}">
<link rel="alternate" hreflang="x-default" href="${SITE.url}${pathOf("zh")}">
<meta property="og:type" content="website">
<meta property="og:site_name" content="Agent Connect! Re: Code">
<meta property="og:title" content="${title}">
<meta property="og:description" content="${description}">
<meta property="og:url" content="${url}">
<meta property="og:locale" content="${lang === "zh" ? "zh_CN" : "en_US"}">
<meta property="og:image" content="${SITE.url}/og.jpg">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta name="twitter:card" content="summary_large_image">`;
}

export function renderNotFound(): string {
  const line = (lang: Lang): string => `<div lang="${lang === "zh" ? "zh-CN" : "en"}"><h1>${esc(NOT_FOUND.title[lang])}</h1><p>${esc(NOT_FOUND.body[lang])}</p><a class="btn ${lang === "zh" ? "btn-rose" : "btn-sky"}" href="${homeOf(lang)}">${esc(NOT_FOUND.home[lang])}</a></div>`;
  return `<main class="lost">${charArt("deepseek", "", "300px", "lost-art", true)}<div class="lost-text">${line("zh")}${line("en")}</div></main>`;
}
