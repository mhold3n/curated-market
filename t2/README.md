# The market as a node on T2

- `list { kinds?, ready_only?, brief?, git_url? }` gives the catalog of what is in Mind Palace; `brief`, a line for each. `add { git_url, ref?, subpath? }` takes in the
  packages of a repository. Only Max may add. Nothing of a package is ever run here.
- It keeps nothing itself. A package is one item of type `package`: its entry in the catalog, its text, and `package.tar`.
- `MARKET_HOSTS` in `settings.env` names the hosts it may fetch from. Without it: `github.com gitlab.com codeberg.org`.
- Tests: `node --test t2/*.test.mjs`. They need Git and GNU tar.
