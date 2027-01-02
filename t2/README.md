# The market as a node on T2

- `list { kinds?, ready_only?, brief?, git_url? }` gives the catalog of what is in Mind Palace; `brief`, a line for each. `add { git_url, ref?, subpath? }` takes in the
  packages of a repository. Only Max may add. Nothing of a package is ever run here.
- It keeps nothing itself. A package is one item of type `package`: its entry in the catalog, its text, and `package.tar`.
- `add { git_url }` also takes the address of a model's file on Hugging Face, as its page shows it:
  `https://huggingface.co/OWNER/NAME/blob/main/FILE.gguf`. It answers at once, and the download goes on by itself, after a stop
  too. `list` has `fetching` while it does. The model is kept in the store as one item, with its version, hash and licence, and is
  then called `local:NAME`. The market gives the node `reasoner` what the store holds, and takes away what Max retires there
  (`./aul.sh ask mind-palace retire`). `not_loaded` says what that server could not take, and why.
- `MARKET_MODEL_GB` is the most one model may have. Without it: 40. Six times its size must be free for an hour.
- `MARKET_HOSTS` in `settings.env` names the hosts it may fetch from. Without it: `github.com gitlab.com codeberg.org huggingface.co`.
- Tests: `node --test t2/*.test.mjs`. They need Git and GNU tar.
