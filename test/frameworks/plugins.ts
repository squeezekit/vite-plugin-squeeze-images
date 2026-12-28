import squeezeImages from '../../src/index.ts'

/** Small widths and a fast encoder keep the tests short. `PLAIN` builds without the plugin. */
export const plugins = () =>
  process.env['PLAIN']
    ? []
    : squeezeImages({
        widths: [100, 200],
        effort: 'balanced',
        encode: { avif: { effort: 0 }, webp: { effort: 0 } },
      })
