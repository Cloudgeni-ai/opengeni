# Code structure

How source files are laid out, and the guard that keeps them that way:
`bun run check:code-structure`. It runs on every pull request with the
generated-file checks and takes a few seconds.

## Where code goes

- **A file is named after what it is responsible for**, and holds only that. When
  a file grows past what one name covers, it becomes a folder with that name and
  one module per responsibility. Numbered parts and `utils`-style files don't
  count as a split.
- **`index.ts` only exports.** It names each export, so sharing a helper between
  two modules of a folder doesn't publish it.
- **Modules import each other directly**, never through their own package's
  `index.ts`. That is what keeps import cycles out.
- **A type or function lives where its concept lives.** The place that uses it
  most isn't necessarily its home.
- **Prefer separate parts with a narrow interface over another layer in a class
  chain.** Some large classes are chains of classes that extend each other,
  because that kept their public type when they were split. In such a chain
  every layer can reach all state. New code gets its own module or class that
  is handed only what it needs.

## One home for each helper

| Helper | Home |
| --- | --- |
| Checks and conversions of plain values (`isRecord`, `errorMessage`) | `@opengeni/contracts/values`: no dependencies, works in browsers and on servers |
| Values that need Node, such as SHA-256 digests | `src/digests.ts` of the package, because `@opengeni/contracts` runs in browsers too |
| Something about one domain, used in one package | A module of that domain in the package |
| Something about one domain, used in several packages | The lowest package that owns the concept, exported from there |
| Command-line and file helpers of repository scripts | `scripts/lib/` |

Look there before writing a helper. A copy that has drifted a little is worse
than one shared function, because nobody knows which of the two is right. Two
functions that share a name and behave differently are as confusing, so a helper
that has to differ also gets another name.

## What the guard checks

| Finding | What to do |
| --- | --- |
| A hand-written file over 2,000 lines | Split it by responsibility, as above. |
| Modules that import each other in a circle | Move what both need into a third module. Loading one of them first can otherwise read a value before it exists. Type-only and dynamic imports don't count. |
| The same function in two files | Keep one copy in its home and import it. |
| A function with the name of a helper in `@opengeni/contracts/values` | Import that one; the message says where it is. If yours has to behave differently, give it a name that says how. |
| An exported function, constant or class that nothing else mentions | Delete it, or drop `export` if its own file uses it. Types, names marked `@deprecated` and names that published packages export don't count. Two kinds look unused and are not: a name the docs offer to hosts or operators, and a declaration whose only job is to make the type check fail. |

Tests, generated files and vendored code are left out. Rust and JavaScript files
only have the size rule.

`scripts/code-structure-baseline.json` lists what is still allowed. It only
shrinks: a finding that isn't on the list fails, and so does an entry the code
no longer needs. `bun scripts/check-code-structure.ts --update` removes such
entries and never adds one. When two pull requests both shrank the list, the
merge batcher runs that command to resolve the conflict.
