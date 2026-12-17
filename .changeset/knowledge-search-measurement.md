---
"@opengeni/api-router": patch
---

Knowledge search and reads now publish content-free metrics: searches by surface, mode actually used, fallback reason and result count, search duration, failures of searches that started, and answered entry reads. Requests rejected by input validation and reads refused because an agent's Memory is off are not counted. No result, contract or stored data changes.
