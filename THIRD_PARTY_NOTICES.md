# Third-Party Notices

`dsh-im-weixin` is licensed under the MIT License (see `LICENSE`).
It includes or adapts the following third-party code.

## DeepSeek Harness (dsh)

`lib/im-connector-host.js`, `lib/client.js`, and the pinned bundles under `vendor/`
are derived from the DeepSeek Harness experimental IM UI package
`@deepseek-ai/dsh-client-ui-im-connector` (0.3.0-rc.2), with Weixin-specific
modifications in `scripts/build-client.mjs`.

- Copyright (c) 2026 DeepSeek
- Licensed under the MIT License (reproduced below)

## ZCode

Parts of `lib/ilink.js` are adapted from ZCode's Weixin provider and registration
implementation (`zai-org/ZCode`, commit `82a618d43999f50b22115cfba5d602ec2c6b9e8b`).

- Copyright the ZCode authors
- Licensed under the Apache License, Version 2.0 (a copy is included at `LICENSES/Apache-2.0.txt`)

## MIT License (DeepSeek Harness)

MIT License

Copyright (c) 2026 DeepSeek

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
