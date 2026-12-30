<script setup lang="ts">
/** The first page: every card and line of copy comes from the front matter of index.md. */
import { useData } from "vitepress";
import { VPLink } from "vitepress/theme-without-fonts";

interface Card { art: string; title: string; text: string; link: string }
interface Shelf { title: string; all: { text: string; link: string }; cards: Card[] }

const { frontmatter } = useData<{ heading: string; lede: string; start: { text: string; link: string }[]; shelves: Shelf[] }>();
const files = import.meta.glob<string>("../../../src/assets/sprites/*.webp", { eager: true, query: "?url", import: "default" });
const art = (name: string): string | undefined => files[`../../../src/assets/sprites/${name}.webp`];
</script>

<template>
  <div class="landing">
    <header>
      <h1>{{ frontmatter.heading }}</h1>
      <p>{{ frontmatter.lede }}</p>
      <div class="landing-start">
        <VPLink v-for="link in frontmatter.start" :key="link.link" :href="link.link">{{ link.text }}</VPLink>
      </div>
    </header>
    <section v-for="shelf in frontmatter.shelves" :key="shelf.title">
      <div class="landing-shelf">
        <h2>{{ shelf.title }}</h2>
        <VPLink :href="shelf.all.link">{{ shelf.all.text }}</VPLink>
      </div>
      <ul>
        <li v-for="card in shelf.cards" :key="card.link">
          <VPLink :href="card.link">
            <img :src="art(card.art)" alt="" loading="lazy" decoding="async" />
            <span><strong>{{ card.title }}</strong>{{ card.text }}</span>
          </VPLink>
        </li>
      </ul>
    </section>
  </div>
</template>
