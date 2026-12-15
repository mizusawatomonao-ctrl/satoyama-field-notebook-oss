# Third-party notices

Satoyama Field Notebook's original material for which the maintainer has the
necessary rights is licensed under the MIT License (see [LICENSE](LICENSE)).
Third-party material retains its applicable license and copyright notices.

## Third-party material included in the source tree

The generated Next.js agent guidance in `AGENTS.md` includes material from
Next.js 16.3.4, licensed under the MIT License. Its upstream copyright and
permission notice is reproduced in [licenses/Next.js-MIT.txt](licenses/Next.js-MIT.txt).
The project's MIT notice does not replace the upstream notice.

The configuration in `supabase/config.toml` and `supabase/.gitignore` uses
Supabase CLI initialization templates (reference version 2.117.0).
The generic TypeScript helpers in `src/lib/supabase/database.generated.ts`
correspond to the `@supabase/postgrest-typegen` 0.2.0 template.
Both MIT notices are reproduced below. The project supplies its own schema.

The two notebook icons in `public/icons/` were drawn for this project from
simple geometric shapes. They are covered by the project license to the
extent applicable.

## Dependencies obtained separately

This source distribution declares dependencies in `package.json` and its lockfile.
The following is a guide to selected dependencies with relevant license or
redistribution considerations; it is not an exhaustive inventory of the dependency
tree. Consult the exact version of each upstream package and its accompanying
license and notice files, including platform-specific and transitive dependencies.

| Dependency | Version | Applicable upstream terms and reference |
| --- | --- | --- |
| FFmpeg.wasm core (`@ffmpeg/core`) | 0.12.10 | GPL-2.0-or-later; includes a GPL-enabled FFmpeg build. [Upstream release and source references](https://github.com/ffmpegwasm/ffmpeg.wasm/releases/tag/v12.15) · [FFmpeg legal information](https://ffmpeg.org/legal.html) |
| Sharp | 0.35.4 | Apache-2.0 for the wrapper; native components have separate terms. [Upstream source](https://github.com/lovell/sharp/tree/v0.35.4) |
| Sharp libvips Linux x64 package | 1.3.3 | LGPL-3.0-or-later; other platform builds may differ. [Upstream build project](https://github.com/lovell/sharp-libvips/tree/v1.3.3) |
| ExifReader | 4.44.1 | MPL-2.0. [Versioned package metadata](https://registry.npmjs.org/exifreader/4.44.1) · [Mozilla MPL guidance](https://www.mozilla.org/en-US/MPL/2.0/FAQ/) |
| piexifjs (test dependency) | 1.0.6 | MIT. [Versioned package metadata](https://registry.npmjs.org/piexifjs/1.0.6) |
| combine-errors (transitive dependency) | 3.0.3 | The fixed-version README identifies MIT; verify the exact version's permission notice and attribution before redistributing it. [Versioned package metadata](https://registry.npmjs.org/combine-errors/3.0.3) |

## Distribution scope

The initial release of this repository is source only. It does not bundle
`node_modules`, compiled applications, native libraries, WebAssembly dependency
binaries, or container images. Dependency declarations do not replace the
licenses of the packages they reference.

If you distribute built applications, JavaScript or WebAssembly bundles, native
libraries, containers, or other executable forms, evaluate the licenses of the
actual components and the distribution method. Preserve required notices and
provide corresponding source or source availability information as required.
These considerations include GPL-enabled FFmpeg builds, LGPL components of
native image processing packages, and MPL-covered JavaScript delivered to
browsers. This notice is not a determination that every combination or built
artifact meets all applicable terms.

## Supabase CLI template notice

```text
MIT License

Copyright (c) 2021 Supabase, Inc. and contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Supabase postgrest-typegen template notice

```text
MIT License

Copyright (c) 2025 Supabase

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
