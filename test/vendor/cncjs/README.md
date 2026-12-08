# CNCjs 1.11.5 expression translation (test fixture)

Unmodified copies of the files CNCjs 1.11.5's Grbl controller uses to translate
`[expression]` substitutions in G-code it feeds, from the `cncjs@1.11.5` npm
package (`dist/cncjs/server/...`). The tests check that every line the widget
sends passes `translate-expression` unchanged: CNCjs cannot evaluate the
controller's `#` parameters, so it leaves `[#…]` for the controller.

- `server/lib/evaluate-expression.js`
- `server/lib/translate-expression.js`

`server/lib/logger.js` is a stand-in for CNCjs's winston logger that records
errors. CNCjs is MIT licensed, Copyright (c) 2015-2017 Cheton Wu; see `LICENSE`
in this directory. They are not part of the npm package.
