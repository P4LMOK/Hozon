<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="hozon-logo-transparent.png">
    <img src="hozon-logo.png" alt="保存 Hozon" width="480">
  </picture>
</p>

# 保存 Hozon

A plugin repository of novel sources for **LN-mihon**. A plugin is a small JavaScript file that teaches the app how to read
one novel website: popular list, search, novel details with the chapter list, and chapter content.

*Hozon (保存) means "preservation" or "storage".*

## What is in this repository
- `plugins/<language>/`: plugin source code, grouped by language.
- `plugins/multisrc/`: templates for sites that run on the same engine (one template, many sites).
- `scripts/`: the index builder and the plugin runtime builder.
- Branch `dist`: the build output that the app reads (`.dist/plugins.min.json`, `.dist/runtime.js`, and the compiled plugins).

## Index address
`https://raw.githubusercontent.com/P4LMOK/Hozon/dist/.dist/plugins.min.json`

Sources marked `"nsfw": true` in the index are intended for adult audiences and are hidden by default in the app.

## Plugin status
Plugins are tested automatically from inside the app (popular list, novel details, chapter). Some sites use bot protection
(Cloudflare, captcha), have changed address, or are gone, so not every plugin is guaranteed to work.

## What this repository does not do
Hozon contains code only. It does not store, copy, or provide novel text, covers, or book files. Rights to the content belong to
their respective owners. Hozon does not bypass paywalls, paid logins, or DRM.

## Removal requests
Site owners or rights holders who want a plugin removed: open an Issue in this repository titled "Removal request" and include the
plugin name and the site address. Requests will be acted on.

## License and credits
Hozon contains code from [lnreader-plugins](https://github.com/LNReader/lnreader-plugins), licensed under the MIT License,
Copyright (c) 2021 Rajarshee Chatterjee and LNReader contributors. The full license text is in [LICENSE](LICENSE), and a short
summary of where the code comes from is in [NOTICE.md](NOTICE.md).

Hozon is a separate project and is **not affiliated** with LNReader. Its plugin format is intentionally compatible with the
LNReader plugin format.
