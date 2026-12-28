# Working on this repository

`@squeezekit/vite-plugin-squeeze-images` is a Vite plugin that rewrites images to responsive AVIF and WebP markup. This file is for people and AI agents who change the plugin. To use the plugin in a project, read `llms.txt`.

## Commands

```bash
npm install
npm test                             # all tests
npx vp test run test/html.test.ts    # one file
npm run test:frameworks              # real projects with SvelteKit, React Router and Nuxt
npm run check                        # formatting, lint and types
npm run fix                          # fix formatting and lint
npm run build                        # dist/, with tsdown
```

`node playground/images.mjs` creates the sample images. After that, `npx vite build playground/react` builds a playground.

Run `npm run check` and `npm test` before you say that something is done.

## Code

| File                | Task                                                                                                |
| ------------------- | --------------------------------------------------------------------------------------------------- |
| `src/index.ts`      | Entry. Returns seven Vite plugins: markup, Markdown, MDX, SvelteKit, CSS marking, output, `public/` |
| `src/options.ts`    | Option types with their editor documentation, defaults, validation, environment                     |
| `src/context.ts`    | What the transforms share in one build                                                              |
| `src/resolve.ts`    | Which image files the core looks for                                                                |
| `src/srcset.ts`     | Reads `srcset` values                                                                               |
| `src/picture.ts`    | Decides on formats, widths and `sizes`                                                              |
| `src/targets.ts`    | Which formats the target browsers need                                                              |
| `src/encoder.ts`    | sharp, and the names of files in the cache                                                          |
| `src/svg.ts`        | Makes SVG files smaller with SVGO from the user's project                                           |
| `src/search.ts`     | Raises the quality until details stay, and the search with `effort: 'paranoid'`                     |
| `src/similarity.ts` | Measures how similar two images look                                                                |
| `src/rewrite.ts`    | Edits an `<img>` or `<picture>`, the same for all file types                                        |
| `src/favicon.ts`    | Completes the icon links of an HTML file and web app manifests                                      |
| `src/apng.ts`       | Reads the pictures of animated PNG files                                                            |
| `src/gif.ts`        | Finds GIF files that sharp shows in another way than browsers                                       |
| `src/public.ts`     | Makes images in `public/` smaller under their own name                                              |
| `src/clean.ts`      | Makes a file smaller without a change to any pixel                                                  |
| `src/preload.ts`    | Lets `<link rel="preload" as="image">` load what the image loads                                    |
| `src/icons.ts`      | Draws icons with sharp and packs ICO files                                                          |
| `src/transforms/`   | One file per file type. Finds images and describes the syntax as a `Dialect`                        |
| `src/standalone.ts` | Replaces what Vite does when Rolldown or Rollup runs the plugin alone                               |
| `src/report.ts`     | What is printed after a build                                                                       |
| `types/`            | Completion for `data-srcset-*` attributes, published as it is                                       |

`@squeezekit/core` contains what all SqueezeKit plugins share: the cache, finding files, reading CSS, checks of options and the report. Its code is in [squeezekit/core](https://github.com/squeezekit/core). To try a change there, run `npm run build` in it and `npm install --no-save ../core` here.

[docs/how-it-works.md](docs/how-it-works.md) explains the build steps.

## Rules

- Never create output URLs in markup. Refer to files in the cache with `?no-inline` and let Vite do the rest. This is what makes `base`, SSR and hashing work.
- Leave an element exactly as it was when something about it is not understood: throw `Skip` with a reason that helps the user. Real errors go to `context.fail`.
- Only change the attributes that need it. Use `magic-string` edits, and never print a whole syntax tree.
- Keep behavior that all file types share in `src/rewrite.ts`, not in a transform.
- `vue`, `svelte` and `svgo` are optional. Only load them from the user's project.
- Never delete files from the cache of a user.
- The license is BUSL-1.1, see [docs/license.md](docs/license.md). This page counts for all SqueezeKit packages, and their `LICENSE` files link to it, so never move it. Do not call the project open source. Do not copy code from other projects, and only add dependencies with a permissive license such as MIT or Apache 2.0, because company licenses are sold.
- Do not change the terms in `LICENSE` below the parameters. The Business Source License forbids it.

## Things that are easy to get wrong

- Plugins do not see files loaded with `@import` in CSS. That is why CSS is only marked in `transform` and changed in `generateBundle`.
- `image-set()` has to be written after minification, or the minifier removes the line for older browsers.
- In production builds, Vue makes the id of scoped styles from the code of a component. That is why `src/transforms/vue.ts` writes `Encoder.shortName()` instead of the path of the cache, and `resolveId` finds the file. Vue only does this with `NODE_ENV=production`, and tests have to set that.
- `vue/compiler-sfc` caches parsed files, and compiling changes them. `src/transforms/vue.ts` passes its own `sourceRoot` to get a separate copy.
- Markdown needs three ways. mdsvex and `unplugin-vue-markdown` create a component first, and the transforms for Svelte and Vue change that. VitePress compiles Markdown and Vue in one step, so `src/transforms/markdown.ts` changes the source. MDX is changed after it is compiled, because a `<picture>` in the source loses its paragraph and the component that users set for `img`.
- For Markdown, a tag that is alone on its line is a block, and everything else is a part of a paragraph. A new `<picture>` has to stay what the original was. `test/markdown.test.ts` compares the elements around it. Lezer does not know that `<img />` alone on a line is a block.
- Code that a Markdown tool created has other lines than the file of the author. `context.lineOf` finds the right one for messages.
- VitePress keeps one Markdown renderer for all builds in a process, with the settings of the first one. Tests call `disposeMdItInstance()`.
- New `<source>` elements are `hidden`. Without it, each one becomes an item in grid and flex layouts when the `<picture>` has `display: contents`. Write `hidden` without a value, because React leaves out `hidden=""`.
- Browsers prefer ICO, SVG or PNG in different situations. Read `docs/favicon.md` before you change the order or the attributes of icon links.
- Chromium leaves out icon links with `media` that does not fit, and then takes the last one with the best size. Firefox and WebKit do not look at `media`. So with dark mode, every created icon needs its `media`, and the light ones come last.
- `favicon.ico` is written twice: with a hash for the link, and as `/favicon.ico` for programs that do not read the HTML.
- A preload link needs the same candidates, `sizes` and type as the first `<source>`, or browsers load two files. Every way to change an image has to say in `shown` what browsers load first.
- `test/frameworks` has its own `package.json`, so that `npm install` stays fast. CI runs these tests in a separate job. Run them when you change `src/index.ts` or `src/favicon.ts`.
- SvelteKit reads `app.html` without Vite, and writes it into a script. `src/transforms/sveltekit.ts` makes HTML from that and back. The script is in `.svelte-kit/generated`, and a new version of SvelteKit can change it.
- Icons in components have no `index.html`, so `Dialect` writes them. In lists of objects, commas separate links and attributes.
- Chromium only prefers an SVG icon when its URL ends with `.svg`. So icons in components never become a part of the script, although Vite does that with small files.
- Nuxt gives Vite no `publicDir`, resolves the config twice, and writes a `prefetch` link for each file in the metadata of a chunk. `withPublicDir()` and `stopPrefetching()` of the core solve that.
- The plugin can be used twice in one config. An instance must not process files that another one created, or remove its CSS markers and `data-srcset-*` attributes.
- More effort does not always give smaller files. AVIF 6 is often larger than 4 when both look the same. Compare files with the same `similarity()`, not with the same quality number, before you change `EFFORTS`.
- The bytes of an AVIF depend on the number of threads. `THREADS` in `src/encoder.ts` keeps them the same on every computer. Changing it changes the file names of all users.
- `similarity()` only compares, and encoders can trick it. Look at enlarged crops of photos, drawings and noise before you change it, `GOAL` or a setting of the paranoid search. The search needs `strict`, or it finds files with stains.
- We tried about 1,900 variants of `similarity()`, and none of them notices painted skin. `CAREFUL_AVIF_QUALITY` solves that. Check faces by eye when you change it.
- Raise `SEARCH_VERSION` when you change `similarity()` or `src/search.ts`. Otherwise users keep old files from their cache.
- Vite decides by the size of the original whether an image becomes a part of the page. `context.inlines` repeats that decision, and `?inline` or `?no-inline` makes sure that Vite does the same for the new file.
- In CSS, Vite has already inlined images when the plugin sees them. `shrinkInlined` encodes them again, and must not do it twice when the plugin is used twice.
- Read `target` and the inline limit from `config.environments.client`. A server build has its own target, and would create other markup.
- URLs in CSS can have any form because of `base` and `renderBuiltUrl`. Compare them with the names in the bundle, and never cut off a fixed prefix.
- Only `app` may remove originals from the output. On websites, a server or a manifest can still use them.
- Without Vite, `configResolved` never runs and `this.environment` does not exist. Check `standalone` before you use it.
- Images in `public/` are written with `order: 'post'`, so that other plugins with files of the same name come first. `squeezeGame()` puts textures there.
- sharp only reads the first picture of an animated PNG, so `src/apng.ts` puts all of them together. `join` needs `animated: true` twice, or `resize()` squeezes all pictures into a single one without an error.
- Mistakes in a lossy animation add up from one picture to the next. Compare the pictures of the finished file, and never encode single ones to find the quality.
- Raise `ANIMATION_VERSION` when animated PNG and WebP files give other files.
- SVGO removes every `id` that a file does not use itself, and the drawing looks the same. `src/public.ts` leaves such files alone, because they can be sprites.
- A broken file in `public/` only gives a warning with `public: 'clean'`. Nobody asked for it, and it must not stop a build.
- Raise `CLEAN_VERSION` when `src/clean.ts` gives other files.
- `rolldown` and `rollup` are only installed for `test/standalone.test.ts`.
- Run the tests in one process. They share `test/.tmp`.
- Images of a component are encoded at the same time and are ready in any order. Elements must not share anything that counts or collects in that order, so `Imports.forElements()` creates one list for each. `test/order.test.ts` checks this.
- Results must not depend on the speed or the number of cores. In `src/search.ts`, work that runs at the same time only sees what was known before it started, so `BATCH` is a constant.
- sharp 0.36 will write JPEG XL, but reject SVG and JPEG XL files as input by default. `src/icons.ts`, `src/svg.ts` and the paranoid search read them.
- In dev, files in the cache are named before they exist. `Encoder.prepare` creates the name, `resolveId` lets scripts import it, and a middleware encodes it. Vite resolves each import a second time without `?no-inline`.
- `sass` stays on version 1, because Vite 8.4 does not accept version 2. Vite 8.5 will.
- `vp pack` replaces Vite with the version inside Vite+. The package is built with `tsdown`, and tested with the real Vite.

## Documentation

- `docs/options.md` has to match `src/options.ts`, and `skills/squeezekit-image/references/options.md` has to be a copy of it. `test/docs.test.ts` checks both, and also types and links in all documents.
- Write short sentences in simple English.

## SqueezeKit packages

The other packages (fonts, 3D, audio, video and the bundle) follow the same conventions: `@squeezekit/vite-plugin-squeeze-<topic>` as name, `squeeze<Topic>()` as export, for example `squeezeImages()`, the option names `include`, `exclude`, `encode`, `cacheDir`, `concurrency`, `onError` and `report`, environment variables that start with `SQUEEZEKIT_<TOPIC>_`, the cache in `node_modules/.cache/squeezekit/<topic>`, and `squeezekit-<topic>` as skill name.
