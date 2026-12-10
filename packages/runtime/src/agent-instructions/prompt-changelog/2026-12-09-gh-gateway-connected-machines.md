# gh on Connected Machines acts as the person where the machine's agent supports it

On a Connected Machine whose agent advertises `Capabilities.github_gateway_proxy`,
`gh` in a chat with Your GitHub repositories acts as the person
(docs/personal-github.md, "gh on Connected Machines"). Whether it does depends
on the machine's agent, so the system prompt's Connected Machine sentence no
longer says what `gh` uses; the workspace layout item (a history item, written
again only when the session moves or the machine's agent changes) says it.
The system prompt text is the same on every machine, so it stays cache-stable
per session; nothing changes per command.

Size: the system prompt sentence is 20 bytes shorter (190 to 170 bytes). On a
supporting machine, the layout's sentence about `gh` grows from 180 bytes (or
80 bytes, for a chat whose system prompt describes Connected Machines) to
255 bytes; on other machines it is unchanged.

The sentence (in the Connected Machine branch of the repository identities
block, which the legacy comparison does not render) was "For pull requests,
reviews and other GitHub API work on these repositories, use the
github_personal__* tools; gh and raw GitHub API calls on this machine use its
own login, not the person's." and is now "For pull requests, reviews and other
GitHub API work on these repositories, use the github_personal__* tools, or gh
where the workspace layout says it acts as the person." On a supporting
machine, the layout's sentence about `gh` reads "gh on this machine acts only
as the person through Your GitHub, for every repository; raw GitHub API calls
don't. In clones of the chat's Your GitHub repositories, pass
`--repo <owner>/<repo>` to gh and push with git before
`gh pr create --head <branch>`."
