# Third-party notices

This is an independent extension package pair (`cortico-world-workbuddy-native` and `cortico-provider-workbuddy-native`). Runtime code does not import DSH, Cordis, pi-ai, or any WorkBuddy desktop component.

Portions of protocol handling, headers, device derivation, and DSML recovery were adapted with reference to [`dsh-connect-workbuddy`](https://github.com/dingminhua/dsh-connect-workbuddy) 5.37.0 by LaoDing/dingminhua (commit `c6053b71998a49d67e1f41bbd13aceba152e4c92`). Input/output SHA-256 values for ported pure helpers are tracked in `src/vendor/provenance.json`.

| Delivered file | Upstream reference | Notes |
| --- | --- | --- |
| `src/vendor/body.js` | `src/upstream.ts` | Selected pure request preparation, prompt rewrites, tool schema normalization, and `declaredTools`; TS types removed; imports restricted to pure helpers and `node:crypto`. |
| `src/vendor/dsml-recovery.js` | `src/dsml-recovery.ts` | Pure DSML recovery module with TS types removed. |
| `src/vendor/headers.js` | `src/upstream.ts` | Selected identity/header helpers with strict region checks; no device-token reader or worker runtime copied. |
| `src/vendor/device-id.js` | `src/device-id.ts` | Pure deterministic device derivation with TS types removed; device salt persisted inside this package's DPAPI-encrypted vault. |
| `src/vendor/off-thinking.js` | `src/off-thinking.ts` | Pure reasoning-tier rules with TS types removed. |
| `src/body.js` | `src/upstream.ts` & Cortico `native-input` contract | Cortico Responses adapter supporting text/tool/multimodal input when explicitly enabled. |
| `src/urls.js`, `src/wire.js` | `src/cn-gateway.ts`, `src/upstream.ts` | Native `fetch` transport with separate Chat/billing origins, strict HTTPS/brand checks, `redirect: error`, and endpoint/account/session-scoped affinity. |
| `src/models.js` | `src/upstream.ts`, `src/native-modality.ts` | Dynamic CLI/App catalog parsing with modality/promo metadata; excludes generation-media routers. |
| `src/oauth.js` | `src/oauth.ts` | Instance-scoped cancellable OAuth flow with in-vault persistence and offline QR rendering in the WebUI client. |
| `src/errors.js` | `src/upstream.ts`, `src/probe.ts`, `src/queue.ts` | Bounded error classifier producing sanitized DTOs instead of raw upstream error payloads. |
| `src/client.js`, `src/accounts.js`, `src/pool.js` | `src/shim.ts` | Encrypted multi-account leases, version-checked serialized commits, refresh singleflight, same-model pool failover, and priority-chain model fallback. |
| `src/credits.js`, `src/wire.js` | `src/upstream.ts` | Paged personal/enterprise credit parsing keeping unknown/partial/stale states explicit. |
| `src/activities.js`, `src/jobs.js` | `src/upstream.ts` | Cancellable scheduler, status-before-claim verification, and persisted idempotency/progress records. |
| `src/prices.js`, `src/queue.js` | `src/upstream.ts`, `src/promo.ts`, `src/queue.ts` | Bounded promo-window pricing parser and read-only queue inspection. |
| `tests/fixtures/*` | — | Synthetic offline protocol/DSML fixtures containing artificial values only. |

Upstream `dsh-connect-workbuddy` acknowledges `corrinehu/dsh-workbuddy-connect` (MIT, Copyright (c) 2026 Corrine Hu) for wire/header/error behavior, and `Sliverkiss/workbuddy2api` as a protocol reference. The DSML scanner, ignored-region handling, parameter parser, and stream buffer derive from `hawklithm/workbuddy2api/src/codebuddy_proxy/dsml_parser.py` (MIT, Copyright (c) 2026 Mayer). Those upstream attributions remain intact.

Cortico framework contracts are imported from the installed host at runtime rather than bundled. Local Cortico framework declarations reference MIT License, Copyright (c) 2026 Phantivia. Coopanion application sources retain their upstream AGPL-3.0-or-later license.

## MIT license text for the incorporated MIT portions

MIT License

Copyright (c) 2026 LaoDing

Copyright (c) 2026 Corrine Hu

Copyright (c) 2026 Mayer

Copyright (c) 2026 Phantivia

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
