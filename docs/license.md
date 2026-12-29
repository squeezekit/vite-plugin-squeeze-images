# License

The SqueezeKit packages are free for personal projects and for small companies. Larger companies pay for them, and that keeps the project alive.

This page counts for all of them. You can license one package, or the bundle with all of them:

| Package                                                                                    | What it makes smaller                                                            |
| ------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------- |
| [`vite-plugin-squeeze-images`](https://github.com/squeezekit/vite-plugin-squeeze-images)   | Images and favicons                                                              |
| [`vite-plugin-squeeze-fonts`](https://github.com/squeezekit/vite-plugin-squeeze-fonts)     | Web fonts                                                                        |
| [`vite-plugin-squeeze-3d`](https://github.com/squeezekit/vite-plugin-squeeze-3d)           | glTF models                                                                      |
| [`vite-plugin-squeeze-audio`](https://github.com/squeezekit/vite-plugin-squeeze-audio)     | Sounds and music                                                                 |
| [`vite-plugin-squeeze-video`](https://github.com/squeezekit/vite-plugin-squeeze-video)     | Videos                                                                           |
| [`vite-plugin-squeeze`](https://github.com/squeezekit/vite-plugin-squeeze), **the bundle** | Everything above, with `squeezeWeb()` for websites and `squeezeGame()` for games |
| [`squeezekit`](https://github.com/squeezekit/squeezekit)                                   | Finished websites, whatever tool has built them                                  |

They share code in [`core`](https://github.com/squeezekit/core). Every license covers it. The command `squeezekit` belongs to the bundle and is not sold alone. Its part `squeezekit scan` is free for everyone.

The source code is public. You can read it, change it and use it in your projects. The license is the [Business Source License 1.1](../LICENSE), which is not an open source license, because it limits who can use the packages for free.

This page explains the license in simple words. If something here differs from the `LICENSE` file of a package, the file counts.

## Do I have to pay?

| You are                                                                         | Cost                           |
| ------------------------------------------------------------------------------- | ------------------------------ |
| A person with a personal project                                                | Free                           |
| A freelancer or a company with up to US $500,000 a year **and** up to 50 people | Free                           |
| A company with more than US $500,000 a year **or** more than 50 people          | [From US $49 a month](#prices) |
| Anyone who only tries a package, or uses it for development and in tests        | Free                           |
| Anyone who uses `squeezekit scan`                                               | Free                           |
| A school, a non-profit or a public office: the same limits as for a company     | Depends on size                |

- The amount is the largest of your revenue, your budget and the funding you received in the last 12 months.
- Employees and contractors count. Companies that belong together count as one.
- When you grow past a limit, you have 90 days to buy a license.

The packages do not check any of this. They have no license key and send no data. We trust you.

## I build sites for clients

Then the size of your client counts too. You need no license when you and your client are both within the limits. If your client is larger, the client needs a paid license.

## Who owns the files?

You do. The license is about the packages, not about the images, fonts, models, sounds and videos they create. You can keep using them, also when your company grows or when you stop using a package.

## What is not allowed?

- Offering a package, or a changed version of it, as a product or service that competes with it. This is also true for free products.
- Publishing a copy under another license. Every copy and every changed version keeps this license.

You can change the packages for your own projects, and [pull requests](../CONTRIBUTING.md) are welcome.

## Prices

| License    | For companies with                                          | One package                      | Bundle: all packages             |
| ---------- | ----------------------------------------------------------- | -------------------------------- | -------------------------------- |
| Team       | more than US $500,000 a year **or** more than 50 people     | US $49 a month or $490 a year    | US $99 a month or $990 a year    |
| Business   | more than US $1 million a year **or** more than 100 people  | US $149 a month or $1,490 a year | US $299 a month or $2,990 a year |
| Enterprise | more than US $10 million a year **or** more than 250 people | US $499 a month or $4,990 a year | US $999 a month or $9,990 a year |

A year costs as much as ten months.

The bundle covers websites and games. It also covers every single package, the `squeezekit` command, and new packages that come later. It costs about as much as two packages.

If more than one row fits, the last one counts. For example, a company with US $600,000 a year and 120 people needs a Business license.

One license covers one company with all its projects and developers. It lasts for as long as you pay for it.

## How to buy a license

Licenses are sold on [GitHub Sponsors](https://github.com/sponsors/caglarenes). Choose the one with the right name and price:

- **For a month:** it is under "Monthly". It renews until you cancel it.
- **For a year:** it is under "One-time". It lasts for 12 months and does not renew by itself.

Pay with the GitHub organization of your company, so that the license belongs to the company. The receipt from GitHub is your proof. With a license for one package, you choose the package, and you do not have to tell us which one.

Do you have a question, or do you need another way to pay? [Open an issue](https://github.com/squeezekit/vite-plugin-squeeze-images/issues/new?title=Company%20license) with the title "Company license". Issues are public, so do not write anything confidential.

## Refunds

You can use everything for free in development and in tests, so please try it before you pay. That is why payments are not refunded.

- When you cancel, your license lasts until the end of the time you have paid for.
- Did you pay twice, or choose the wrong license? [Open an issue](https://github.com/squeezekit/vite-plugin-squeeze-images/issues/new?title=Company%20license) within 14 days, and we correct it.

## Every version becomes MIT

Four years after its release, a version changes to the [MIT license](https://opensource.org/license/mit), and all limits end for it. For example, a version from January 2027 becomes MIT in January 2031.

## Older versions

New limits do not change the license of older versions of `vite-plugin-squeeze-images`:

- Version 0.2.0 is free up to US $1 million a year and 100 people.
- Versions before 0.2.0 were published as `@squeezekit/vite-plugin-image` under the MIT license.
