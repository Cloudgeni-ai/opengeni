# Review of "one home per helper" (#9621)

These scripts check that a branch which replaces copied helpers with shared ones changes no behaviour. Use two checkouts, `<old>` (the base) and `<new>` (the branch), both after `bun install`. Run everything from the root of `<new>`; `<here>` is this folder.

```sh
git diff --name-only --no-renames <base commit> HEAD -- '*.ts' '*.tsx' '*.mts' > files.txt
bun <here>/compare.ts <old> . same.json $(cat files.txt)
bun <here>/show.ts same.json
bun <here>/moved.ts same.json
N=4000 bun <here>/random-calls.ts same.json
bun <here>/public-api.ts <old> .
bun <here>/import-cycles.ts <old> .
```

- `compare.ts` compares every declaration in the changed files, without types, comments and local names, and follows each name to its definition. Every pair whose code differs ends up in `same.json`. On this repository it takes about 9 minutes on a busy machine and 8 GB of memory.
- `show.ts` prints those pairs, old and new, with equal ones together. Read all of them.
- `moved.ts` lists the constants, classes and stateful functions that moved, and the exports that are gone.
- `random-calls.ts` calls the old and new version of each differing function with `N` random values each and prints every difference (`DIFF`). Judge each one by whether a caller can pass such a value. `SKIP` means a function wasn't tested.
- `public-api.ts` compares the exported names of every package that isn't private.
- `import-cycles.ts` lists new import circles, and entry points that now load more code or new packages.

`mistakes.ts <test files>` plants 20 mistakes in `packages/contracts/src/values.ts`, one at a time, and says which ones those tests miss. `mistakes-near-users.ts` tries most of them again on the tests nearest to the code that uses each helper. Both change that file and put it back, so run them in a checkout without other work.

The scripts read `@babel/parser` and `@babel/traverse` 7.29.8 from `node_modules/.bun`; change the version in the first lines if the lockfile has another.
