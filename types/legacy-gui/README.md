# types/legacy-gui (FROZEN - do not edit)

Verbatim copy of `@opencode/plugin@2.5.1` `dist/gui/` (the `gui()` vite build
preset, its provided-module lists and the GUI host types). Host 2.6.0 removed
the `@opencode/plugin/gui` exports, so this copy keeps the plugin's Desktop GUI
building until the GUI migration (backlog OI-2) removes the dependency.

Consumers (both must keep working):

- `tsconfig.gui.json` - `paths` maps `@opencode/plugin/gui` here for the
  gui typecheck;
- `vite.gui.config.mjs` - imports the `gui()` preset from `./vite.js` for
  `npm run build:gui`.

Do not edit anything in this directory: it is a pinned snapshot. The 36 host
files are verbatim from 2.5.1 - a diff of those against the 2.5.1 sources must
stay empty; this README is the only addition. The provided-module list inside
(`modules.js`) is frozen at 2.5.1 and must be re-verified against every host
bump - a host that stops providing one of those modules would make the bundle
load fine but break in the window.

Removal trigger: the GUI -> Psychoscript migration (backlog OI-2). This file
ships nowhere (the npm `files` list does not include `types/`).
