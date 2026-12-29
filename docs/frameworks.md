# HTML, React, Vue, Svelte, Markdown, CSS and apps

The plugin finds images in your source files, so it needs to know at build time which file an image is. In short:

| You write                         | HTML | React | Vue | Svelte |
| --------------------------------- | ---- | ----- | --- | ------ |
| `src="./a.jpg"`                   | Yes  | Yes   | Yes | Yes    |
| `src="/a.jpg"` (from `public/`)   | Yes  | Yes   | Yes | Yes    |
| `src="@/a.jpg"` (an alias)        | No   | Yes   | Yes | Yes    |
| `import a from './a.jpg'` and `a` |      | Yes   | Yes | Yes    |
| A value computed at runtime       |      | No    | No  | No     |

## HTML

All `<img>` and `<picture>` elements in your HTML entry files are processed, including those inside `<noscript>` and `<template>`. Add `vite-ignore` or `data-srcset-ignore` to an element to skip it.

A `<link rel="icon">` becomes [a complete set of icons](favicon.md). A `<link rel="preload" as="image">` [loads the new file](recipes.md#load-the-most-important-image-first).

Backgrounds in a `<style>` element or a `style` attribute are not processed. Move them to a CSS file.

## React and other JSX

```tsx
import hero from './hero.jpg'

export function Hero({ title }: { title: string }) {
  return <img src={hero} alt={title} className="hero" />
}
```

A relative `src="./hero.jpg"` works as well. Vite alone does not support that in JSX; the plugin adds the import for you, in dev too.

- `key` moves to the new `<picture>`. `ref`, `className` and event handlers stay on the `<img>`.
- `<img src={hero} {...props} />` is skipped, because the props could replace `src`. `<img {...props} src={hero} />` works, but gets no `width` and `height`.
- Your own components, such as `<Image src="…">`, are not touched. Put the `<img>` with a fixed source where it is used, or accept a ready-made element as a prop.

## Vue

```vue
<script setup>
import hero from './hero.jpg'
</script>

<template>
  <img src="./hero.jpg" alt="" />
  <img :src="hero" alt="" />
</template>
```

- `v-if`, `v-else`, `v-for`, `key` and slot attributes move to the new `<picture>`.
- Images are only recognized in imports from `<script setup>`.
- Do not turn off `transformAssetUrls` in the Vue plugin. Generated files are resolved with it.
- Pug templates are not processed.

## Svelte

```svelte
<script>
  import hero from './hero.jpg'
</script>

<img src="./hero.jpg" alt="" />
<img src={hero} alt="" />
```

A relative `src="./hero.jpg"` works in dev and in builds. Svelte alone would need an import for it.

## Markdown and MDX

```md
![The harbor in the morning](./harbor.jpg)
```

An image in Markdown gets the same `<picture>` as an `<img>`, and stays in its paragraph, table or link. This works with:

| Tool                                                                            | Files                                                      |
| ------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| [VitePress](https://vitepress.dev) 2                                            | `.md`                                                      |
| [`@mdx-js/rollup`](https://mdxjs.com/packages/rollup/) 3                        | `.mdx`, and `.md` when MDX compiles it                     |
| [mdsvex](https://mdsvex.com) 1.2                                                | `.svx`, and others in `extensions` of mdsvex and of Svelte |
| [`unplugin-vue-markdown`](https://github.com/unplugin/unplugin-vue-markdown) 32 | `.md`                                                      |

For mdsvex and `unplugin-vue-markdown`, put `squeezeImages()` behind their plugin. The build warns you when the order is wrong. In VitePress, add the plugin to `vite.plugins` in `.vitepress/config.js`:

```js
import squeezeImages from '@squeezekit/vite-plugin-squeeze-images'

export default {
  vite: {
    plugins: [squeezeImages()],
  },
}
```

- `<img>` and `<picture>` in these files work too. In VitePress, `:src` with an imported image does not.
- In VitePress, attributes in braces stay, such as `![Logo](./logo.png){width=200}`. You can also use them for [the settings of a single image](per-image.md).
- A relative `./harbor.jpg` works in MDX. MDX alone would need another plugin for it.
- In MDX, your own component for `img` still gets the image. It shows the new files when it renders an `<img>`. When it puts another element around it, browsers do not see the `<source>` elements, and load WebP instead of AVIF.
- In VitePress, `![…](…)` in a heading stays as it is, because VitePress makes the link to the heading from its text. An `<img>` in a heading works.
- Files that VitePress includes with `<!-- @include: ./part.md -->` stay as they are.
- VitePress with `markdown: { html: false }` does not allow a `<picture>`, so all images stay as they are.

To leave Markdown files alone, use [`markdown: false`](options.md#markdown).

Astro is not supported. It has its own [`<Picture>` component](https://docs.astro.build/en/guides/images/) for the same task.

## CSS

```css
.hero {
  background: #222 url('./hero.jpg') center / cover;
}
```

becomes:

```css
.hero {
  background: #222 url('/assets/hero.webp') center / cover;
  background: #222
    image-set(url('/assets/hero.avif') type('image/avif'), url('/assets/hero.webp') type('image/webp'))
    center / cover;
}
```

Browsers without support for `image-set()` with `type()` use the first line. Vite still copies `hero.jpg` to the output, but no page loads it.

This works for CSS, Sass, Less, Stylus and CSS Modules, for files loaded with `@import` or `@use`, and for `<style>` in Vue and Svelte components. CSS cannot choose an image by width, so backgrounds only get new formats and keep their size. Declarations that already use `image-set()`, custom properties (`--hero: url(…)`) and CSS imported with `?inline` are left alone.

## Frameworks based on Vite

SvelteKit, React Router, Nuxt and others compile components with Vite, and the plugin processes those the same way. We test every change with small projects in SvelteKit 3, React Router 8 and Nuxt 4. If something does not work with another framework, please [open an issue](https://github.com/squeezekit/vite-plugin-squeeze-images/issues).

Icons in components work too. [This is how to write them](favicon.md#icons-in-components-and-frameworks).

### SvelteKit and React Router

Add the plugin next to the one of the framework:

```js
import { sveltekit } from '@sveltejs/kit/vite'
import { defineConfig } from 'vite'
import squeezeImages from '@squeezekit/vite-plugin-squeeze-images'

export default defineConfig({
  plugins: [sveltekit(), squeezeImages()],
})
```

In `app.html` of SvelteKit, images and icons are processed when their URL starts with `%sveltekit.assets%/`:

```html
<link rel="icon" href="%sveltekit.assets%/logo.svg" /> <img src="%sveltekit.assets%/splash.jpg" alt="" />
```

### Nuxt

Add the plugin to `vite.plugins` in `nuxt.config.ts`:

```js
import squeezeImages from '@squeezekit/vite-plugin-squeeze-images'

export default defineNuxtConfig({
  vite: { plugins: [squeezeImages()] },
})
```

Images in components work with paths such as `~/assets/hero.jpg` and `/hero.jpg`. Three things are different, because Nuxt copies the folder `public/` itself:

- The option [`public`](options.md#public) does nothing.
- There is no copy of the icon at `/favicon.ico`. Browsers find it through the links.
- Web app manifests get no icons.

Nuxt writes the `<style>` of Vue components into the HTML, and backgrounds in there stay as they are. Put them into a stylesheet that you add to [`css`](https://nuxt.com/docs/api/nuxt-config#css), or turn this off with `features: { inlineStyles: false }`.

Nuxt normally lets browsers load all files of a page early. The plugin turns that off for its images, because a browser only needs one of the sizes.

Nuxt hides the report. To see it, add `logLevel: 'info'` next to `plugins`.

## Mobile apps with Capacitor

Capacitor puts the output of `vite build` into an app. Turn on [`app`](options.md#app) for that build, so each image becomes one small file instead of many:

```bash
SQUEEZEKIT_IMAGE_APP=1 npx vite build
npx cap sync
```

If the project is only an app, write `squeezeImages({ app: true })` into the Vite config instead. In our small test project, the images went from 441 kB to 30 kB, without the original in `public/`.

- **Import images or use relative paths.** Everything in `public/` is copied into the app, also when a smaller version exists. The build lists those files. [`public: 'encode'`](options.md#public) makes them smaller when you cannot move them.
- **Choose the phones you support.** Vite's default output needs iOS 16.4 and Chrome 111. Capacitor 9 also runs on iOS 16.0, and on Android with a WebView from version 60. Set [`build.target`](https://vite.dev/config/build-options.html#build-target) to what you support, such as `['chrome111', 'ios16.4']`, and [`android.minWebViewVersion`](https://capacitorjs.com/docs/config) to the same version of Chrome. With `ios16` in the target, images become WebP instead of AVIF.
- **Tablets** have more pixels than phones. Use `widths: [2400]` if large images look soft there.
- **App icons and splash screens** are not a part of the web build. [`@capacitor/assets`](https://github.com/ionic-team/capacitor-assets) creates them.

We tried this with Capacitor 9.2 in the iOS 27 simulator. We have not run it on an Android device yet.

## Vite+

Vite+ contains Vite, so there is nothing special to do:

```js
import { defineConfig } from 'vite-plus'
import squeezeImages from '@squeezekit/vite-plugin-squeeze-images'

export default defineConfig({
  plugins: [squeezeImages()],
})
```

We tried `vp build`, `vp dev` and `vp pack` with version 1.12.

## Rolldown and Rollup without Vite

The plugin also works in Rolldown and Rollup, and in tools that use them, such as tsdown and `vp pack`. This is for libraries of components. Vite has to be installed, but does not run.

```js
// rolldown.config.js
import squeezeImages from '@squeezekit/vite-plugin-squeeze-images'

export default {
  input: 'src/index.jsx',
  external: [/^react/],
  plugins: [squeezeImages()],
}
```

- Images in JSX, Vue and Svelte components are processed. HTML files, CSS and favicons need Vite.
- Only imports in processed `<img>` elements work. For other imports of images, add a plugin that loads them.
- Rollup cannot read JSX. Put the plugin that compiles it after this one.
- The plugin uses the types of Vite, which fit Rolldown but not Rollup. In a `rollup.config.ts`, write `squeezeImages() as never`.
- The formats follow Vite's default target. Use [`formats`](options.md#formats) to change them.
- Scripts find their images with `import.meta.url`, so use the output format `es`.

In [library mode](https://vite.dev/guide/build.html#library-mode), Vite puts all images into the scripts and stylesheets of the library. The plugin then uses one small version of each image.

## Angular

Angular is not supported. `ng build` uses esbuild, and Vite is only its [server for development](https://angular.dev/tools/cli/build-system-migration), so Vite plugins never see your templates. For Angular, use [`NgOptimizedImage`](https://angular.dev/guide/image-optimization) with an image CDN.
