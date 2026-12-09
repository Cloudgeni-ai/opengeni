---
"@opengeni/db": patch
"@opengeni/core": patch
---

Sending messages no longer makes an organization's other requests wait. Every message held the organization's membership lock exclusively, so each one queued every other message, chat creation and authenticated request of the organization behind it. Messages, chats created by a product's end users, and linked-user requests now hold it shared, and the linked-user recheck inside them reads under the shared lock too, so nothing upgrades it. Membership changes still hold it exclusively, so every check stays ordered against them. Model requests, lease renewals and placements on one subscription account also no longer wait for each other: migration 1951 makes the disconnect guard take the account's refresh lock shared, and request reservations take it shared too. Disconnect, connect, sharing changes, credential refresh and an administrator's provider reads (one at a time per account, by design) still take it exclusively.
