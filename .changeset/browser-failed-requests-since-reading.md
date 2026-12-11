---
"@opengeni/browserd": patch
"@opengeni/runtime": patch
---

Browser readings now say which page requests failed, and only report what is new since the agent's last reading of the tab.

- An agent's browser action and observation results name the requests that failed since its last reading of the tab, up to three, with method, URL (without query, fragment or credentials) and error, for example `- failed request: POST https://upload.example/status: net::ERR_NETWORK_CHANGED`, and say how many more `browser_debug` lists. Before, they only repeated a count kept since the tab opened.
- The console error, page error, failed request and download counts in those results cover what happened since the agent's last reading of the same tab ("Since your last reading, the page reported …"). The first reading of a tab still reports its totals. Code Mode results and structured output are unchanged.
- A full-page screenshot no longer records a failed request (`net::ERR_CACHE_MISS`, no URL) on pages served `no-store`. Chrome's inspector re-reads the document from its cache during the capture; browserd now ignores failures of requests the tab never saw start.
